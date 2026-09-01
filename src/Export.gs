/**
 * Export builder — turning activation state into the file Transit reads.
 *
 * The uploaded file IS the allowlist. Thunder Bay Transit's PIM pulls it six
 * times a day and any badge missing from it is deactivated by the next pull, so
 * a wrong file does not fail loudly: it silently takes people off buses over the
 * following three hours. Everything here exists to make that outcome require a
 * deliberate human decision rather than a bug.
 *
 * FORMAT IS NOT YET CONFIRMED. The token itself is verified — bare
 * facility-code + badge concatenation, checked against real `pimid` values —
 * but line ending, ordering and whether a header row is present are inferred,
 * not observed. The EXPORT_* config carries those guesses, and
 * compareWithLegacyExport_() exists to settle them against a real legacy file
 * before cutover. Do not flip MASTER_WRITE_ENABLED on the strength of a guess.
 */

var EXPORT_HISTORY_HEADERS = [
  'Timestamp', 'ActiveStudents', 'Tokens', 'Status', 'DropPct', 'Notes'
];

/** Script Property holding a one-shot approval for a blocked export. */
var EXPORT_APPROVAL_KEY_ = 'EXPORT_APPROVED_COUNT';

/**
 * Build the credential tokens. Pure.
 *
 * Every badge is emitted once per facility code, so output is 2x the active
 * count. That is intended and permanent: we cannot tell which physical card
 * batch a credential belongs to, so it is registered under both.
 *
 * The ORDER is facility-major, matching the real legacy file: all 2922 tokens
 * in student order, then all 1943 tokens in the same student order. See
 * EXPORT_GROUP_BY_FACILITY.
 *
 * Badges are re-validated here even though activation already checked them.
 * The legacy export accepted anything truthy and would ship '2922Opt-in' to
 * Transit as a credential; this is the last point before the file leaves and it
 * is cheap to check twice. A rejected badge is RETURNED rather than thrown,
 * because failing the whole export over one bad cell would take ten thousand
 * people off the bus to punish one typo.
 */
function buildExportTokens_(activeRows, cfg) {
  var rejected = [];

  // Validate once, in student order, so a badge rejected under one facility
  // code cannot be accepted under the other.
  var badges = [];
  (activeRows || []).forEach(function (r) {
    var badge = String(r.badgeId == null ? '' : r.badgeId).trim();
    if (!isPlausibleBadgeId_(badge, cfg.MIN_BADGE_DIGITS, cfg.MAX_BADGE_DIGITS)) {
      rejected.push({ studentId: r.studentId, badgeId: badge });
      return;
    }
    badges.push(badge);
  });

  // FACILITY-MAJOR. The real legacy file is all 2922 tokens in student order,
  // then all 1943 tokens in the SAME student order -- not one student's pair
  // followed by the next student's. Looping students on the outside produced
  // 2922X, 1943X, 2922Y, which differs from the legacy file on every line
  // after the first even when the students are identical.
  var emitAll = function (emit) {
    if (cfg.EXPORT_GROUP_BY_FACILITY) {
      (cfg.FACILITY_CODES || []).forEach(function (fc) {
        badges.forEach(function (b) { emit(fc, b); });
      });
      return;
    }
    badges.forEach(function (b) {
      (cfg.FACILITY_CODES || []).forEach(function (fc) { emit(fc, b); });
    });
  };

  var seen = {};
  var tokens = [];
  emitAll(function (fc, badge) {
    var t = pimToken_(fc, badge);
    if (cfg.EXPORT_DEDUPE_TOKENS) {
      if (seen[t]) return;
      seen[t] = true;
    }
    tokens.push(t);
  });

  if (cfg.EXPORT_SORT) tokens.sort();
  return { tokens: tokens, rejected: rejected };
}

/** Render tokens to the file body. Pure. */
function renderExportFile_(tokens, cfg) {
  var eol = cfg.EXPORT_LINE_ENDING === 'crlf' ? String.fromCharCode(13, 10) : String.fromCharCode(10);
  var body = tokens.join(eol);
  return body + (cfg.EXPORT_TRAILING_NEWLINE && tokens.length ? eol : '');
}

/**
 * Compare our output against a real legacy file. Pure.
 *
 * This is the Phase 5 gate made mechanical: "byte-identical to the legacy
 * script for a full week" is not something to eyeball across 20,000 lines. It
 * reports the set difference separately from ordering and line endings, so
 * "same students, different order" is distinguishable from "we are about to
 * deactivate eighty people".
 */
function compareWithLegacyExport_(ourText, legacyText) {
  var split = function (t) {
    return String(t == null ? '' : t).split(/\r\n|\r|\n/).filter(function (l) { return l !== ''; });
  };
  var ours = split(ourText);
  var theirs = split(legacyText);

  var setOf = function (a) {
    var m = {};
    a.forEach(function (x) { m[x] = true; });
    return m;
  };
  var ourSet = setOf(ours);
  var theirSet = setOf(theirs);

  var onlyInOurs = ours.filter(function (x) { return !theirSet[x]; });
  var onlyInLegacy = theirs.filter(function (x) { return !ourSet[x]; });

  var eolOf = function (t) {
    if (/\r\n/.test(t)) return 'crlf';
    if (/\n/.test(t)) return 'lf';
    return 'none';
  };

  return {
    identical: ourText === legacyText,
    sameSet: onlyInOurs.length === 0 && onlyInLegacy.length === 0,
    orderDiffers: ours.join(' ') !== theirs.join(' '),
    onlyInOurs: onlyInOurs,
    onlyInLegacy: onlyInLegacy,
    ourLineEnding: eolOf(ourText),
    legacyLineEnding: eolOf(legacyText),
    ourCount: ours.length,
    legacyCount: theirs.length
  };
}

/**
 * THE CIRCUIT BREAKER.
 *
 * Blocks the export when the active count DROPS by more than
 * CIRCUIT_BREAKER_DROP_PCT. Growth of any size always passes: the roster climbs
 * from a few hundred to ~10,000 through September as students enrol, and a
 * breaker that fired on growth would block every day of the busiest month.
 *
 * At the annual rollover the count collapses and this WILL block. That is
 * correct and deliberate. Do not widen the threshold or add a seasonal bypass:
 * from the data alone a near-total drop is indistinguishable between "new
 * academic year" and "the ingest just wiped the sheet", and the second one
 * de-provisions every student within about three hours. One human approval a
 * year is the entire point.
 *
 * @param approvedCount a count previously recorded by approveBlockedExport()
 * @returns {{ok, reason, dropPct}}, or throws
 */
function assertExportSane_(current, previous, cfg, approvedCount) {
  // An empty allowlist deactivates the entire student body. There is no
  // legitimate reason to send one, so unlike a large drop — which at rollover
  // is genuine — this is deliberately NOT approvable.
  if (!current) {
    throw new Error(
      'BLOCKED: refusing to send an empty export. An empty file is a valid ' +
      'allowlist containing nobody, so Transit would deactivate every student ' +
      'at the next pull. Fix the upstream problem; there is no approval for this.'
    );
  }

  if (previous == null) {
    return { ok: true, reason: 'no previous export to compare against', dropPct: 0 };
  }
  if (current >= previous) {
    return { ok: true, reason: 'count grew or held steady', dropPct: 0 };
  }

  var dropPct = ((previous - current) / previous) * 100;
  if (dropPct <= cfg.CIRCUIT_BREAKER_DROP_PCT) {
    return { ok: true, reason: 'drop within tolerance', dropPct: dropPct };
  }

  // An approval names the exact count it was given for. Approving "the next
  // export" would also wave through a different, worse drop that happened to
  // land in the same window.
  if (approvedCount != null && Number(approvedCount) === current) {
    return { ok: true, reason: 'human-approved for exactly this count', dropPct: dropPct };
  }

  throw new Error(
    'BLOCKED: active badges fell from ' + previous + ' to ' + current + ' (' +
    dropPct.toFixed(1) + '%, limit ' + cfg.CIRCUIT_BREAKER_DROP_PCT + '%). ' +
    'Sending this would deactivate ' + (previous - current) + ' students at the ' +
    'next PIM pull. If this is the annual rollover and the number is right, run ' +
    'approveBlockedExport(' + current + ') and re-run. If it is not, the ingest ' +
    'or the master is broken — do not approve it.'
  );
}

/**
 * Record a one-shot human approval for a blocked export.
 *
 * Deliberately requires the caller to type the expected count: it forces
 * whoever approves to have looked at the number, and it means a stale approval
 * cannot wave through a later, different drop. Consumed on use.
 */
function approveBlockedExport(expectedCount) {
  if (expectedCount == null || isNaN(Number(expectedCount))) {
    throw new Error('approveBlockedExport(count) needs the exact active count you are approving.');
  }
  PropertiesService.getScriptProperties()
    .setProperty(EXPORT_APPROVAL_KEY_, String(Number(expectedCount)));
  var msg = 'Export approved for exactly ' + Number(expectedCount) +
    ' active badges. This approval is single-use and is consumed by the next export.';
  console.log(msg);
  return msg;
}

function readExportApproval_() {
  var v = PropertiesService.getScriptProperties().getProperty(EXPORT_APPROVAL_KEY_);
  return v == null || v === '' ? null : Number(v);
}

function clearExportApproval_() {
  PropertiesService.getScriptProperties().deleteProperty(EXPORT_APPROVAL_KEY_);
}

/** The active-badge count of the last export that actually sent. */
function lastSentExportCount_() {
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName('ExportHistory');
  if (!sheet || sheet.getLastRow() < 2) return null;
  var rows = readObjects_(sheet, EXPORT_HISTORY_HEADERS).rows;
  for (var i = rows.length - 1; i >= 0; i--) {
    if (String(field_(rows[i], 'Status')) === 'SENT') {
      return Number(field_(rows[i], 'ActiveStudents'));
    }
  }
  return null;
}

/**
 * Build the export from current activation state.
 *
 * Reads the Badges tab written by runActivation() rather than recomputing, so
 * the file and the activation log always describe the same run. Writes only
 * ExportHistory. Sends nothing — handing the file to Transit is the existing
 * Azure job's business, and it only ever receives what this returns.
 */
function buildExport() {
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);
  return withLock_(function () {
    var active = readBadgeState_().filter(function (b) { return b.active; });
    var built = buildExportTokens_(active, cfg);
    var previous = lastSentExportCount_();
    var approval = readExportApproval_();

    var now = new Date();
    var check;
    try {
      check = assertExportSane_(active.length, previous, cfg, approval);
    } catch (e) {
      // A blocked export is recorded, not just thrown. Nobody should have to
      // find out from an execution log why the bus passes stopped updating.
      appendRows_('ExportHistory', EXPORT_HISTORY_HEADERS, [{
        Timestamp: now, ActiveStudents: active.length, Tokens: built.tokens.length,
        Status: 'BLOCKED',
        DropPct: previous ? ((previous - active.length) / previous) * 100 : 0,
        Notes: e.message
      }]);
      throw e;
    }

    // A used approval is spent whether or not it was the thing that let this
    // run through, so it can never apply to a second export.
    if (approval != null) clearExportApproval_();

    var content = renderExportFile_(built.tokens, cfg);

    appendRows_('ExportHistory', EXPORT_HISTORY_HEADERS, [{
      Timestamp: now, ActiveStudents: active.length, Tokens: built.tokens.length,
      Status: 'BUILT', DropPct: check.dropPct,
      Notes: check.reason +
        (built.rejected.length ? '; rejected badges: ' + built.rejected.length : '') +
        (approval != null ? '; consumed approval for ' + approval : '')
    }]);

    if (built.rejected.length) {
      console.warn('Rejected ' + built.rejected.length + ' implausible badge(s) at export: ' +
        built.rejected.slice(0, 10).map(function (r) {
          return r.studentId + '/"' + r.badgeId + '"';
        }).join(', '));
    }

    console.log('Export built: ' + active.length + ' active students, ' +
      built.tokens.length + ' tokens (' + check.reason + ').');

    return {
      filename: cfg.EXPORT_FILENAME,
      content: content,
      activeStudents: active.length,
      tokens: built.tokens.length,
      rejected: built.rejected,
      check: check
    };
  });
}
