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
 * @param tokenCount    credentials actually in the file, when known
 * @returns {{ok, reason, dropPct}}, or throws
 */
function assertExportSane_(current, previous, cfg, approvedCount, tokenCount) {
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

  // The student count and the FILE can disagree, and only the file is sent.
  // Every active student's badge being rejected by isPlausibleBadgeId_, or a
  // FACILITY_CODES property that parses to [], yields zero tokens while
  // `current` still reads ten thousand -- so the check above passes, the drop
  // checks below compare student counts that never moved, and a zero-byte
  // allowlist ships as SENT. Guarding the count is not guarding the file.
  if (tokenCount != null && !tokenCount) {
    throw new Error(
      'BLOCKED: ' + current + ' active student(s) produced ZERO credentials, so ' +
      'the file is empty and would deactivate every student at the next pull. ' +
      'The student count is intact, which means the badges are not: check ' +
      'FACILITY_CODES and the MIN/MAX_BADGE_DIGITS bounds. Not approvable.'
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

var LAST_SENT_DIGEST_KEY_ = 'LAST_SENT_DIGEST';

/**
 * Fingerprint of the file, so an unchanged allowlist is not re-sent hourly.
 *
 * A digest rather than re-reading LastExportFile: comparing eight thousand
 * rows every hour to learn that nothing moved costs more than the send it
 * saves.
 */
function exportDigest_(content) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, content,
                                 Utilities.Charset.UTF_8)
    .map(function (b) { return ('0' + (b & 0xFF).toString(16)).slice(-2); })
    .join('');
}

function readLastSentDigest_() {
  return PropertiesService.getScriptProperties()
    .getProperty(LAST_SENT_DIGEST_KEY_) || '';
}

function writeLastSentDigest_(digest) {
  PropertiesService.getScriptProperties()
    .setProperty(LAST_SENT_DIGEST_KEY_, digest);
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
      check = assertExportSane_(active.length, previous, cfg, approval,
                                built.tokens.length);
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

// --- Diffing against the live legacy export -------------------------------

/**
 * Where the legacy file gets pasted for comparison.
 *
 * A tab rather than the Drive file the legacy script writes, deliberately.
 * Reading My Drive needs a Drive OAuth scope, and every scope this project
 * declares is one every user of the web app has to grant -- the same problem
 * that is already holding the student page back. One paste a week is a better
 * trade than putting Drive on ten thousand students' consent screens.
 *
 * Paste the whole file into A1. Sheets splits it one token per row, which is
 * the shape this reads, and the tab then doubles as a record of exactly what
 * was diffed.
 */
var LEGACY_EXPORT_TAB = 'LegacyExport';
var LEGACY_DIFF_TAB = 'LegacyDiff';
var LEGACY_DIFF_HEADERS = ['Timestamp', 'Side', 'Token', 'BadgeID', 'StudentID', 'Reason'];

/** The pasted legacy file, one token per row of column A. */
function readLegacyExportTokens_() {
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName(LEGACY_EXPORT_TAB);
  if (!sheet || sheet.getLastRow() < 1) return [];
  return sheet.getRange(1, 1, sheet.getLastRow(), 1).getValues()
    .map(function (r) { return String(r[0] == null ? '' : r[0]).trim(); })
    .filter(String);
}

/**
 * Explain a difference rather than just counting it. Pure.
 *
 * A raw diff says "370 tokens differ", which is not a fact anybody can act on.
 * Every legacy token belongs to a student, and that student has an activation
 * decision with reasons attached -- so the interesting output is
 * "212 OPTED_OUT, 90 NO_QUALIFYING_FEE, 68 CAMPUS_NOT_EXPORTED", which is a
 * conversation about whether the new rule is right.
 *
 * @param ours   token list this system built
 * @param legacy token list from the legacy file
 * @param byBadge badge -> { studentId, reasons } from the Badges tab
 */
function classifyLegacyDiff_(ours, legacy, byBadge, cfg) {
  var oursSet = {}, legacySet = {};
  (ours || []).forEach(function (t) { oursSet[t] = (oursSet[t] || 0) + 1; });
  (legacy || []).forEach(function (t) { legacySet[t] = (legacySet[t] || 0) + 1; });

  function badgeOf(token) {
    var fc = (cfg.FACILITY_CODES || []).filter(function (c) {
      return token.indexOf(String(c)) === 0;
    })[0];
    return fc ? token.slice(String(fc).length) : token;
  }

  var rows = [];
  var byReason = {};
  var seenStudent = {};

  Object.keys(legacySet).forEach(function (t) {
    if (oursSet[t]) return;
    var badge = badgeOf(t);
    var hit = byBadge[badge] || {};

    // Three distinct states, and collapsing them loses the gate's whole point:
    //   badge absent from our state      -> NOT_IN_OUR_MASTER, the alarming one
    //   badge present with reasons       -> those reasons, the intended exclusions
    //   badge present, active, no reason -> we meant to send them and did not,
    //     which only happens when isPlausibleBadgeId_ rejected the badge at
    //     build time. Reporting that as NOT_IN_OUR_MASTER hides a student we
    //     believe is eligible behind a label saying we have never heard of them.
    var reason;
    if (!byBadge[badge]) {
      reason = 'NOT_IN_OUR_MASTER';
    } else {
      reason = hit.reasons || 'ACTIVE_BUT_NOT_EXPORTED';
    }
    rows.push({ side: 'LEGACY_ONLY', token: t, badgeId: badge,
                studentId: hit.studentId || '', reason: reason });
    // Counted per STUDENT, not per token: every student appears under both
    // facility codes and would otherwise double every figure.
    //
    // Falls back to the BADGE, never the token. A badge absent from our master
    // has no studentId to group by, and that is precisely the NOT_IN_OUR_MASTER
    // case -- keying on the token there would count each student twice and
    // double the headline figure in the one reason that dominates a real diff.
    // One badge is one student; two facility tokens are not.
    var key = (hit.studentId || 'badge:' + badge) + '|' + reason;
    if (!seenStudent[key]) {
      seenStudent[key] = true;
      byReason[reason] = (byReason[reason] || 0) + 1;
    }
  });

  var addedRows = [];
  Object.keys(oursSet).forEach(function (t) {
    if (legacySet[t]) return;
    var badge = badgeOf(t);
    var hit = byBadge[badge] || {};
    addedRows.push({ side: 'OURS_ONLY', token: t, badgeId: badge,
                     studentId: hit.studentId || '', reason: 'we would activate' });
  });

  return {
    legacyOnly: rows, oursOnly: addedRows, byReason: byReason,
    oursCount: (ours || []).length, legacyCount: (legacy || []).length
  };
}

/**
 * Diff this system's export against the legacy file, and explain every
 * difference.
 *
 * Read-only: reads the Badges tab and the pasted legacy file, writes only our
 * own LegacyDiff tab.
 *
 * BYTE-IDENTICAL IS NOT THE GOAL, and not because the legacy export was
 * wrong. Its `if (rfid)` test was sound while badge numbers only reached
 * column L by a student coming to the office: the eligibility check happened
 * at the desk before the cell was written, so a non-empty cell meant
 * "approved". The TSC feed is what ends that -- once badges arrive
 * automatically, the column stops recording an approval and starts recording
 * a card.
 *
 * The old file is therefore the union of every approval ever granted, with no
 * exit path; ours is who qualifies today. They SHOULD differ. The gate is that
 * every difference is explained and intended, which is what byReason gives.
 */
function runLegacyDiff() {
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);
  return withLock_(function () {
    var legacy = readLegacyExportTokens_();
    if (!legacy.length) {
      throw new Error('Nothing in the "' + LEGACY_EXPORT_TAB + '" tab. Paste the ' +
        'legacy LakeheadTransitCards.txt into cell A1 — Sheets splits it one ' +
        'token per row, which is what this reads.');
    }

    var state = readBadgeState_();
    if (!state.length) {
      throw new Error('The Badges tab is empty. Run runActivation() first — the ' +
        'diff compares what WE would send, and that is what activation decides.');
    }

    var byBadge = {};
    state.forEach(function (b) {
      if (b.badgeId) byBadge[b.badgeId] = { studentId: b.studentId, reasons: b.reasons };
    });

    var active = state.filter(function (b) { return b.active; });
    var built = buildExportTokens_(active, cfg);
    var mech = compareWithLegacyExport_(
      renderExportFile_(built.tokens, cfg), legacy.join('\n'));
    var cls = classifyLegacyDiff_(built.tokens, legacy, byBadge, cfg);

    var now = new Date();
    replaceRows_(LEGACY_DIFF_TAB, LEGACY_DIFF_HEADERS,
      cls.legacyOnly.concat(cls.oursOnly).map(function (r) {
        return { Timestamp: now, Side: r.side, Token: r.token, BadgeID: r.badgeId,
                 StudentID: r.studentId, Reason: r.reason };
      }));

    var reasons = Object.keys(cls.byReason).sort(function (a, b) {
      return cls.byReason[b] - cls.byReason[a];
    });
    var summary = 'Legacy diff: ours ' + cls.oursCount + ' tokens, legacy ' +
      cls.legacyCount + '.\n' +
      '  identical: ' + (mech.identical ? 'YES' : 'no') + '\n' +
      '  in legacy but not ours: ' + cls.legacyOnly.length + ' token(s)\n' +
      (reasons.length
        ? reasons.map(function (r) {
            return '      ' + cls.byReason[r] + ' student(s): ' + r;
          }).join('\n') + '\n'
        : '') +
      '  in ours but not legacy: ' + cls.oursOnly.length + ' token(s)' +
      (cls.oursOnly.length
        ? ' — READ THESE. We would send somebody the legacy export does not.'
        : '') + '\n' +
      '  Byte-identical is NOT the target. The legacy file is the union of ' +
      'every approval ever granted at the counter, with nothing that ever ' +
      'removed one; this is who qualifies today. Every line above should be ' +
      'a difference you meant.';

    console.log(summary);
    return { mechanical: mech, byReason: cls.byReason,
             legacyOnly: cls.legacyOnly.length, oursOnly: cls.oursOnly.length,
             summary: summary };
  });
}

// --- Transmission to Transit ----------------------------------------------

/**
 * POST the file to the Azure Function that fronts Transit's SFTP server.
 *
 * Returns the outcome rather than throwing on an HTTP error: a failed upload
 * has to be RECORDED, and an exception thrown from here would lose the
 * response body that says why. Only a genuine network failure throws, and the
 * caller catches that too.
 *
 * The payload shape is the existing Azure Function's, unchanged --
 * { filename, mimeType, contentBase64 }. This leg is being taken over, not
 * redesigned, and the far side is not ours to change.
 */
function transmitExport_(filename, content, cfg) {
  var res = UrlFetchApp.fetch(cfg.TRANSMIT_URL, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({
      filename: filename,
      mimeType: 'text/plain',
      contentBase64: Utilities.base64Encode(content, Utilities.Charset.UTF_8)
    }),
    muteHttpExceptions: true
  });
  var code = res.getResponseCode();
  return { ok: code >= 200 && code < 300, code: code, body: res.getContentText() };
}

/** Keep a readable copy of what was sent, without needing a Drive scope. */
function saveLastExport_(filename, content, when, cfg) {
  var rows = content.split('\n').map(function (t) { return { Token: t }; });
  replaceRows_(cfg.LAST_EXPORT_TAB || 'LastExportFile',
    ['Token'], rows);
  var sheet = getSpreadsheet_().getSheetByName(cfg.LAST_EXPORT_TAB || 'LastExportFile');
  if (sheet) {
    sheet.getRange(1, 1).setNote(filename + ' sent ' + when +
      ' — ' + rows.length + ' lines, ' + content.length + ' bytes');
  }
  return rows.length;
}

/**
 * Build the export and send it to Transit.
 *
 * SEPARATE from buildExport() on purpose. Building is safe to run at any time
 * and sits in the daily pipeline; sending is the one action in this system
 * that reaches ten thousand riders, and it should be a thing somebody chose to
 * do rather than a step that happens to follow another one.
 *
 * DRY_RUN is the outbound interlock, the counterpart of MASTER_WRITE_ENABLED
 * for the spreadsheet. While it is true this refuses, so the existing Azure
 * job stays the only thing Transit hears from.
 *
 * Everything the export builder already guards still applies, because this
 * calls it: the circuit breaker, the empty-file rule, the single-use approval.
 * A blocked build throws before anything is transmitted.
 */
function sendExport() {
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);

  if (cfg.DRY_RUN) {
    throw new Error(
      'BLOCKED: DRY_RUN is true, so nothing is transmitted. This is the outbound ' +
      'interlock — the existing Azure job is still what reaches Transit, and two ' +
      'systems sending the same file is worse than either sending it alone. ' +
      'Set DRY_RUN false in Script Properties only when Phase 5 is approved.'
    );
  }
  requireConfig_(['TRANSMIT_URL']);

  // Builds, runs the circuit breaker, and records BUILT. Throws before we
  // reach the network if the breaker blocks.
  var built = buildExport();
  var now = new Date();

  // The pipeline sends every hour; the roster does not change every hour.
  // Transit holds the previous file until a new one replaces it, so re-posting
  // identical bytes moves nothing at the farebox — it only fills ExportHistory
  // with sends that did not change anybody's access, which is exactly the log
  // somebody reads when they need to know when access DID change.
  //
  // The breaker and every other guard have already run above, so a skip here
  // is never a skipped check.
  var digest = exportDigest_(built.content);
  if (cfg.EXPORT_SKIP_UNCHANGED && digest === readLastSentDigest_()) {
    var same = 'Export unchanged since the last accepted send (' +
      built.activeStudents + ' active students, ' + built.tokens +
      ' credentials). Nothing transmitted; Transit already holds this file.';
    console.log(same);
    return { sent: false, unchanged: true, activeStudents: built.activeStudents,
             tokens: built.tokens, bytes: built.content.length, summary: same };
  }

  var result;
  try {
    result = transmitExport_(built.filename, built.content, cfg);
  } catch (e) {
    appendRows_('ExportHistory', EXPORT_HISTORY_HEADERS, [{
      Timestamp: now, ActiveStudents: built.activeStudents, Tokens: built.tokens,
      Status: 'SEND_FAILED', DropPct: built.check.dropPct,
      Notes: 'Network error: ' + e.message
    }]);
    sendAlert_('U-Pass export FAILED to send',
      'The file was built but could not be transmitted.\n\n' + e.message +
      '\n\nTransit still holds the previous file, so nobody has lost a pass — ' +
      'but nothing new reaches them until this succeeds.', cfg);
    throw e;
  }

  saveLastExport_(built.filename, built.content, now, cfg);
  // Only after the far side accepted it. Recording the digest on a failed send
  // would make the next hour treat a file Transit never received as delivered.
  if (result.ok) writeLastSentDigest_(digest);

  appendRows_('ExportHistory', EXPORT_HISTORY_HEADERS, [{
    Timestamp: now, ActiveStudents: built.activeStudents, Tokens: built.tokens,
    Status: result.ok ? 'SENT' : 'SEND_FAILED', DropPct: built.check.dropPct,
    Notes: (result.ok ? 'HTTP ' + result.code : 'HTTP ' + result.code + ': ' +
      String(result.body).slice(0, 300))
  }]);

  var summary = (result.ok ? 'Export SENT to Transit: ' : 'Export send FAILED (HTTP ' +
    result.code + '): ') + built.activeStudents + ' active students, ' +
    built.tokens + ' credentials, ' + built.content.length + ' bytes.';
  console.log(summary);

  if (!result.ok) {
    sendAlert_('U-Pass export was refused (HTTP ' + result.code + ')',
      summary + '\n\n' + String(result.body).slice(0, 1000) +
      '\n\nTransit still holds the previous file.', cfg);
    throw new Error(summary);
  }

  return { sent: true, code: result.code, activeStudents: built.activeStudents,
           tokens: built.tokens, bytes: built.content.length, summary: summary };
}
