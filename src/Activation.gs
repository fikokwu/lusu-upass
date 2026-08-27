/**
 * Badge matching and the activation engine — the decision layer.
 *
 * Everything upstream (ingest, data quality) prepares the master list. This
 * file answers the only question Transit cares about: which credentials belong
 * in tomorrow morning's allowlist.
 *
 * Two properties matter more than anything else here.
 *
 *   Every decision carries its reasons. The legacy script computed activation
 *   inline inside the export loop, so a student who fell out of the file left
 *   no record of why. When someone was refused at the farebox there was nothing
 *   to look at. Here an inactive student always has a reason code, and a
 *   student who goes from active to inactive is logged as a DEACTIVATE with
 *   that code attached.
 *
 *   Nothing touches the master. Before cutover we cannot write Active /
 *   ActivatedAt to UPass_Master_list, so activation state lives in our own
 *   Badges tab — a shadow of what the master will hold at Phase 5. The legacy
 *   script cannot see that tab, so running this as often as we like changes
 *   nothing about who boards a bus today.
 */

/** Our shadow of the master's future Active/ActivatedAt columns. */
var BADGES_HEADERS = ['StudentID', 'BadgeID', 'Active', 'Reasons', 'FirstSeen', 'LastChanged'];

/** Append-only history of state changes. Never truncated. */
var ACTIVATION_LOG_HEADERS = ['Timestamp', 'StudentID', 'BadgeID', 'PreviousBadgeID', 'Transition', 'Reason'];

/**
 * Why a student is not in the allowlist. Always a code, never a bare false —
 * "not active" is not an answer anyone can act on at a service counter.
 */
var INACTIVE_REASONS = {
  NO_STUDENT_ID:        'NO_STUDENT_ID',
  NO_QUALIFYING_FEE:    'NO_QUALIFYING_FEE',
  NO_BADGE:             'NO_BADGE',
  BADGE_NOT_PLAUSIBLE:  'BADGE_NOT_PLAUSIBLE',
  CAMPUS_BLANK:         'CAMPUS_BLANK',
  CAMPUS_NOT_EXPORTED:  'CAMPUS_NOT_EXPORTED',
  DUPLICATE_STUDENT_ROW:'DUPLICATE_STUDENT_ROW',
  DUPLICATE_BADGE:      'DUPLICATE_BADGE',
  STUDENT_ROW_MISSING:  'STUDENT_ROW_MISSING'
};

var TRANSITIONS = {
  ACTIVATE:   'ACTIVATE',
  DEACTIVATE: 'DEACTIVATE',
  REPLACE:    'REPLACE',
  UNCHANGED:  'UNCHANGED'
};

/**
 * Decide one row. Pure.
 *
 * Collects ALL failing reasons rather than stopping at the first, because the
 * report is read by a person fixing the record: a student with no fee AND no
 * badge needs both dealt with, and reporting only "NO_QUALIFYING_FEE" sends
 * them away to pay and then be refused again for the card.
 */
function activationDecision_(row, cfg) {
  var studentId = normalizeStudentId_(field_(row, cfg.COL_STUDENT_ID));
  var badge  = String(field_(row, cfg.COL_BADGE_ID) == null ? '' : field_(row, cfg.COL_BADGE_ID)).trim();
  var campus = String(field_(row, cfg.COL_CAMPUS)   == null ? '' : field_(row, cfg.COL_CAMPUS)).trim();
  var reasons = [];

  if (!studentId) reasons.push(INACTIVE_REASONS.NO_STUDENT_ID);

  // Non-zero, never a threshold or a specific amount — see Config.gs.
  var paid = cfg.QUALIFYING_FEE_COLUMNS.some(function (c) {
    return isNonZeroFee_(field_(row, c));
  });
  if (!paid) reasons.push(INACTIVE_REASONS.NO_QUALIFYING_FEE);

  if (!badge) {
    reasons.push(INACTIVE_REASONS.NO_BADGE);
  } else if (!isPlausibleBadgeId_(badge, cfg.MIN_BADGE_DIGITS, cfg.MAX_BADGE_DIGITS)) {
    // The legacy export accepted anything truthy here and would have shipped
    // '2922Opt-in' to Transit as a credential.
    reasons.push(INACTIVE_REASONS.BADGE_NOT_PLAUSIBLE);
  }

  // Blank campus gets its own code, distinct from a known non-Thunder-Bay one.
  // 173 of 371 staging rows are blank, and "we do not know" is a different
  // problem from "this student is in Orillia" — one is a data gap to chase,
  // the other is a correct exclusion.
  if (!campus) {
    reasons.push(INACTIVE_REASONS.CAMPUS_BLANK);
  } else if (cfg.EXPORT_CAMPUSES.indexOf(campus) === -1) {
    reasons.push(INACTIVE_REASONS.CAMPUS_NOT_EXPORTED);
  }

  return {
    studentId: studentId,
    badgeId: badge,
    campus: campus,
    paid: paid,
    _row: row._row,
    active: reasons.length === 0,
    reasons: reasons
  };
}

/**
 * Decide every row, resolving collisions between them. Pure.
 *
 * @returns {{decisions, active, counts}}
 */
function computeActivation_(rows, cfg) {
  var decisions = [];
  var seenStudent = {};
  var badgeOwner = {};

  rows.forEach(function (r) {
    var d = activationDecision_(r, cfg);

    // One student, one decision. Duplicate rows are reported by the
    // data-quality scan; here the point is that a stale second row must not
    // override the first row's state — with two rows for one student the
    // outcome would otherwise depend on sheet ordering.
    if (d.studentId) {
      if (seenStudent[d.studentId]) {
        d.active = false;
        d.reasons = d.reasons.concat([INACTIVE_REASONS.DUPLICATE_STUDENT_ROW]);
      } else {
        seenStudent[d.studentId] = d._row;
      }
    }

    // Two rows claiming one badge. Deliberately we keep the FIRST active rather
    // than deactivating both: PIM keys on the credential token, not on a person,
    // so the physical card exists and someone is carrying it. Emitting it once
    // keeps that rider moving, while DUPLICATE_BADGE in the data-quality scan
    // puts a human on the bookkeeping error. Deactivating both would take a real
    // cardholder off the bus to punish a clerical mistake.
    if (d.active) {
      if (badgeOwner[d.badgeId]) {
        d.active = false;
        d.reasons = d.reasons.concat([INACTIVE_REASONS.DUPLICATE_BADGE]);
      } else {
        badgeOwner[d.badgeId] = d;
      }
    }

    decisions.push(d);
  });

  var active = decisions.filter(function (d) { return d.active; });
  var byReason = {};
  decisions.forEach(function (d) {
    d.reasons.forEach(function (x) { byReason[x] = (byReason[x] || 0) + 1; });
  });

  return {
    decisions: decisions,
    active: active,
    counts: {
      rows: rows.length,
      active: active.length,
      inactive: decisions.length - active.length,
      byReason: byReason
    }
  };
}

/**
 * What changed since the last run. Pure.
 *
 * @param previousActive [{studentId, badgeId}] — only those previously ACTIVE
 * @param decisions      output of computeActivation_
 *
 * DEACTIVATE is the dangerous direction: it is the transition that takes a
 * person off a bus, so every one of them carries the reason that caused it.
 */
function diffActivations_(previousActive, decisions) {
  var prevById = {};
  var prevIds = [];
  (previousActive || []).forEach(function (p) {
    var id = normalizeStudentId_(p.studentId);
    if (!id) return;
    if (!prevById.hasOwnProperty(id)) prevIds.push(id);
    prevById[id] = String(p.badgeId == null ? '' : p.badgeId).trim();
  });

  var out = [];
  var handled = {};

  decisions.forEach(function (d) {
    if (!d.studentId || handled[d.studentId]) return;
    handled[d.studentId] = true;

    var was = prevById.hasOwnProperty(d.studentId) ? prevById[d.studentId] : null;

    if (d.active && was === null) {
      out.push({ studentId: d.studentId, badgeId: d.badgeId, previousBadgeId: '',
                 transition: TRANSITIONS.ACTIVATE, reason: '' });
    } else if (d.active && was === d.badgeId) {
      out.push({ studentId: d.studentId, badgeId: d.badgeId, previousBadgeId: was,
                 transition: TRANSITIONS.UNCHANGED, reason: '' });
    } else if (d.active) {
      // A replacement card. The export is a full allowlist, so the old token
      // simply stops being sent and Transit deactivates it on the next pull —
      // but it must be visible, because a card the student still carries has
      // just stopped working.
      out.push({ studentId: d.studentId, badgeId: d.badgeId, previousBadgeId: was,
                 transition: TRANSITIONS.REPLACE, reason: '' });
    } else if (was !== null) {
      out.push({ studentId: d.studentId, badgeId: '', previousBadgeId: was,
                 transition: TRANSITIONS.DEACTIVATE, reason: d.reasons.join('+') });
    }
    // Inactive and never active: nothing changed, nothing to log.
  });

  // Previously active, and now absent from the master altogether. This is the
  // signature of a bad ingest having deleted rows rather than of students
  // leaving, so it gets its own reason instead of being lumped in with the
  // ordinary deactivations a reviewer would skim past.
  prevIds.forEach(function (id) {
    if (handled[id]) return;
    out.push({ studentId: id, badgeId: '', previousBadgeId: prevById[id],
               transition: TRANSITIONS.DEACTIVATE, reason: INACTIVE_REASONS.STUDENT_ROW_MISSING });
  });

  return out;
}

/** Count transitions by type, for a readable summary. */
function summariseTransitions_(transitions) {
  var counts = {};
  transitions.forEach(function (t) { counts[t.transition] = (counts[t.transition] || 0) + 1; });
  return counts;
}

/**
 * Match an incoming badge feed against the master. Pure.
 *
 * The feed is keyed by student ID, and Colleague zero-pads where the master
 * does not, so BOTH sides go through normalizeStudentId_. Getting this wrong
 * does not fail loudly — it makes every row an orphan, and the run reports
 * success while matching nobody. Hence assertOrphanRateAcceptable_ below.
 *
 * @returns {{toSet, replacements, unchanged, orphans, invalid, blank, matchable}}
 */
function matchBadges_(feedRows, masterRows, cfg) {
  var byId = {};
  masterRows.forEach(function (m) {
    var id = normalizeStudentId_(field_(m, cfg.COL_STUDENT_ID));
    if (id && !byId[id]) byId[id] = m;
  });

  var result = {
    toSet: [], replacements: [], unchanged: 0,
    orphans: [], invalid: [], blank: 0, matchable: 0
  };

  feedRows.forEach(function (f) {
    var id = normalizeStudentId_(field_(f, cfg.COL_FEED_STUDENT_ID));
    var badge = String(field_(f, cfg.COL_FEED_BADGE_ID) == null ? '' : field_(f, cfg.COL_FEED_BADGE_ID)).trim();

    if (!id) { result.blank++; return; }
    result.matchable++;

    if (!isPlausibleBadgeId_(badge, cfg.MIN_BADGE_DIGITS, cfg.MAX_BADGE_DIGITS)) {
      result.invalid.push({ studentId: id, badgeId: badge });
      return;
    }

    var m = byId[id];
    if (!m) { result.orphans.push({ studentId: id, badgeId: badge }); return; }

    var current = String(field_(m, cfg.COL_BADGE_ID) == null ? '' : field_(m, cfg.COL_BADGE_ID)).trim();
    if (!current) {
      result.toSet.push({ studentId: id, badgeId: badge, _row: m._row });
    } else if (current === badge) {
      result.unchanged++;
    } else {
      result.replacements.push({ studentId: id, badgeId: badge, previousBadgeId: current, _row: m._row });
    }
  });

  return result;
}

/** Orphans as a percentage of feed rows that had a usable student ID. */
function orphanRate_(result) {
  if (!result.matchable) return 0;
  return (result.orphans.length / result.matchable) * 100;
}

/**
 * Refuse to proceed on an implausible orphan rate.
 *
 * A feed where most rows match nothing almost never means the card office
 * issued cards to strangers. It means the two sides are keyed differently — a
 * padding change, a renamed ID column, or simply the wrong file. Continuing
 * would leave those students without a badge in the master, drop them from the
 * next export, and deactivate them at Transit within about three hours.
 *
 * Small feeds are exempt: on a five-row test file a single genuine orphan is
 * 20% and would block for no reason.
 */
function assertOrphanRateAcceptable_(result, cfg) {
  if (result.matchable < cfg.MIN_ORPHAN_SAMPLE) return;
  var pct = orphanRate_(result);
  if (pct <= cfg.ORPHAN_ALERT_PCT) return;
  throw new Error(
    'BLOCKED: ' + result.orphans.length + ' of ' + result.matchable + ' badge-feed rows (' +
    pct.toFixed(1) + '%) matched no student in the master, over the ' + cfg.ORPHAN_ALERT_PCT +
    '% limit. This is almost always an ID-format mismatch (zero-padding, a renamed ' +
    'ID column, or the wrong file) rather than that many unknown students. ' +
    'Examples: ' + result.orphans.slice(0, 5).map(function (o) {
      return o.studentId + '/' + o.badgeId;
    }).join(', ')
  );
}

/**
 * Lay the card-office badge feed over the master rows. Pure; does not mutate.
 *
 * Before cutover we cannot write UPASSID to the master, so a badge that exists
 * only in the feed would read as NO_BADGE and the student would never reach
 * the export. This applies the BadgeFeed shadow in memory instead, exactly as
 * Badges shadows Active/ActivatedAt.
 *
 * The feed wins where it has an entry, because the card office is the
 * authority on which credential a student is physically carrying and the
 * master's value may be a stale one from the legacy pipeline. Students absent
 * from the feed keep whatever the master holds — the overlay only ever adds
 * information, so a partial feed cannot blank anybody's badge.
 *
 * At Phase 5 this becomes a real write to the master and the shadow retires.
 */
function applyBadgeFeedOverlay_(masterRows, feedByStudent, cfg) {
  var badgeKey = normalize_(cfg.COL_BADGE_ID);
  var idKey = normalize_(cfg.COL_STUDENT_ID);
  var feed = feedByStudent || {};
  var added = 0, replaced = 0, unchanged = 0;

  var rows = (masterRows || []).map(function (r) {
    var id = normalizeStudentId_(r[idKey]);
    if (!id) return r;

    var next = feed[id];
    if (!next) return r;

    var current = String(r[badgeKey] == null ? '' : r[badgeKey]).trim();
    if (current === next) { unchanged++; return r; }

    if (current) replaced++; else added++;

    var copy = {};
    Object.keys(r).forEach(function (k) { copy[k] = r[k]; });
    copy[badgeKey] = next;
    return copy;
  });

  return { rows: rows, added: added, replaced: replaced, unchanged: unchanged };
}

/** Read our shadow state from the Badges tab. Returns [] on first ever run. */
function readBadgeState_() {
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName('Badges');
  if (!sheet || sheet.getLastRow() < 2) return [];
  return readObjects_(sheet, BADGES_HEADERS).rows.map(function (r) {
    return {
      studentId: String(field_(r, 'StudentID') == null ? '' : field_(r, 'StudentID')).trim(),
      badgeId:   String(field_(r, 'BadgeID')   == null ? '' : field_(r, 'BadgeID')).trim(),
      active:    String(field_(r, 'Active')).toLowerCase() === 'true',
      firstSeen: field_(r, 'FirstSeen'),
      lastChanged: field_(r, 'LastChanged')
    };
  });
}

/**
 * Compute activation, log what changed, and refresh the Badges shadow state.
 *
 * READS the master; WRITES only our own tabs. Safe to run at any time before
 * cutover — assertWritable_ guarantees it, and the legacy script is unaffected
 * because it does not know these tabs exist.
 */
function runActivation() {
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);
  return withLock_(function () {
    var master = getMasterSheet_();
    var required = [cfg.COL_STUDENT_ID, cfg.COL_CAMPUS, cfg.COL_BADGE_ID]
      .concat(cfg.QUALIFYING_FEE_COLUMNS);
    var read = readObjects_(master, required);

    // The card office's badges live in our own BadgeFeed tab until cutover, so
    // overlay them before deciding anything — otherwise a student whose card
    // exists only in the feed reads as NO_BADGE and never reaches the export.
    var overlay = applyBadgeFeedOverlay_(read.rows, readBadgeFeed_(), cfg);

    var result = computeActivation_(overlay.rows, cfg);

    var previous = readBadgeState_();
    var previousActive = previous.filter(function (p) { return p.active; });
    var transitions = diffActivations_(previousActive, result.decisions);

    // Preserve FirstSeen across runs: it is the only record of when a student
    // first became eligible, and the master cannot hold it yet.
    var prevById = {};
    previous.forEach(function (p) {
      var id = normalizeStudentId_(p.studentId);
      if (id) prevById[id] = p;
    });

    var now = new Date();
    var changedIds = {};
    transitions.forEach(function (t) {
      if (t.transition !== TRANSITIONS.UNCHANGED) changedIds[t.studentId] = true;
    });

    var badgeRows = result.decisions
      .filter(function (d) { return d.studentId; })
      .map(function (d) {
        var was = prevById[d.studentId];
        return {
          StudentID: d.studentId,
          BadgeID: d.badgeId,
          Active: d.active,
          Reasons: d.reasons.join(', '),
          FirstSeen: (was && was.firstSeen) ? was.firstSeen : now,
          LastChanged: changedIds[d.studentId] ? now : ((was && was.lastChanged) ? was.lastChanged : now)
        };
      });

    // Log real changes only. UNCHANGED is ~10,000 rows every run and would bury
    // the handful of transitions a person actually needs to see.
    var logRows = transitions
      .filter(function (t) { return t.transition !== TRANSITIONS.UNCHANGED; })
      .map(function (t) {
        return {
          Timestamp: now, StudentID: t.studentId, BadgeID: t.badgeId,
          PreviousBadgeID: t.previousBadgeId, Transition: t.transition, Reason: t.reason
        };
      });

    replaceRows_('Badges', BADGES_HEADERS, badgeRows);
    appendRows_('ActivationLog', ACTIVATION_LOG_HEADERS, logRows);

    var tCounts = summariseTransitions_(transitions);
    var summary = 'Activation: ' + result.counts.active + ' active of ' +
      result.counts.rows + ' rows (master untouched).\n' +
      '  badge feed overlay: ' + overlay.added + ' added, ' + overlay.replaced +
      ' replaced, ' + overlay.unchanged + ' already matching\n' +
      '  transitions: ' + Object.keys(tCounts).sort().map(function (k) {
        return k + ' ' + tCounts[k];
      }).join(', ') + '\n' +
      '  inactive reasons:\n' +
      Object.keys(result.counts.byReason).sort().map(function (k) {
        return '    ' + k + ': ' + result.counts.byReason[k];
      }).join('\n');
    console.log(summary);

    return {
      counts: result.counts,
      transitions: tCounts,
      overlay: { added: overlay.added, replaced: overlay.replaced, unchanged: overlay.unchanged },
      active: result.counts.active,
      summary: summary
    };
  });
}
