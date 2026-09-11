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
  STUDENT_ROW_MISSING:  'STUDENT_ROW_MISSING',
  NOT_CURRENT_STUDENT:  'NOT_CURRENT_STUDENT',
  OPTED_OUT:            'OPTED_OUT'
};

/**
 * What each reason code means to a person, and what they do about it.
 *
 * The CODE stays — it is short, greppable, stable across releases, and it is
 * how the counter and a student refer to the same problem without describing
 * it differently. But a code alone tells a staff member nothing about what to
 * do next, and 'NO_QUALIFYING_FEE' in particular reads as an accusation rather
 * than as "the levy has not been applied to this account".
 *
 * So every code carries a label and an action, both written for someone
 * standing at a counter with a student in front of them. Pure, so the wording
 * is reviewable in a test rather than buried in a template.
 */
var REASON_TEXT_ = {
  NO_STUDENT_ID: {
    label: 'No student number on this row',
    action: 'The row cannot be matched to anyone. Fix the student number in the master list.'
  },
  NO_QUALIFYING_FEE: {
    label: 'Bus fee not applied',
    action: 'No U-Pass levy or opt-in fee is on this account. Either the levy has not been ' +
            'assessed yet, or the student needs to opt in and pay at the LUSU counter.'
  },
  NO_BADGE: {
    label: 'No card on file',
    action: 'No card number has reached us for this student. Issue a card, or check the ' +
            'Badge feed tab — the card office file may not have arrived.'
  },
  BADGE_NOT_PLAUSIBLE: {
    label: 'Card number looks wrong',
    // %s is the live range from config, not a number typed in here. This text
    // said "4-10" for a day after MIN_BADGE_DIGITS dropped to 2 for the short
    // card numbers TSC issues, so it was telling staff to re-read cards that
    // were fine.
    action: 'The card number on file is not %s digits, so Transit would reject it. ' +
            'Re-read the number from the physical card.'
  },
  CAMPUS_BLANK: {
    label: 'Campus not recorded',
    action: 'Nobody knows which campus this student is at, so eligibility cannot be ' +
            'decided either way. Chase the registrar record.'
  },
  CAMPUS_NOT_EXPORTED: {
    label: 'Not a Thunder Bay student',
    action: 'This student is at another campus, so the Thunder Bay U-Pass does not apply. ' +
            'Working as intended — no action.'
  },
  DUPLICATE_STUDENT_ROW: {
    label: 'Duplicate row for this student',
    action: 'Another row for the same student is being used instead. Merge the rows so it ' +
            'is not left to whichever one sits higher in the sheet.'
  },
  DUPLICATE_BADGE: {
    label: 'Card is shared with another student',
    action: 'This card number is recorded against someone else too. The first row keeps it ' +
            'and this one does not — somebody is carrying a card that will not work.'
  },
  OPTED_OUT: {
    label: 'Opted out of the U-Pass',
    action: 'This student was approved to opt out and refunded, so the levy on ' +
            'their account no longer entitles them to ride. They can come back ' +
            'by paying the fee at the office — record it as an opt-in and the ' +
            'pass is restored.'
  },
  NOT_CURRENT_STUDENT: {
    label: 'No longer a current student',
    action: 'The registrar has not sent this student for ' + '' +
            'several consecutive weeks, which usually means they graduated or ' +
            'withdrew. If they are still enrolled this is a registrar record ' +
            'problem, not a U-Pass one — send them to the Registrar first.'
  },
  STUDENT_ROW_MISSING: {
    label: 'Student row has disappeared',
    action: 'This student was active but their row is no longer in the master list. That is ' +
            'the signature of an ingest deleting rows, not of a student leaving. Escalate.'
  }
};

/**
 * Label and action for one reason code. Pure.
 *
 * An UNKNOWN code is echoed rather than swallowed: a code added to
 * INACTIVE_REASONS and forgotten here must show up as itself on the page, not
 * disappear and leave a student with no explanation at all.
 */
function reasonText_(code) {
  var key = String(code == null ? '' : code);
  var t = REASON_TEXT_[key];
  var cfg = CONFIG_();
  return {
    code: key,
    label: t ? t.label : key,
    action: t
      ? t.action.replace('%s', cfg.MIN_BADGE_DIGITS + '-' + cfg.MAX_BADGE_DIGITS)
      : 'No guidance recorded for this code yet.'
  };
}

var TRANSITIONS = {
  ACTIVATE:   'ACTIVATE',
  DEACTIVATE: 'DEACTIVATE',
  REPLACE:    'REPLACE',
  UNCHANGED:  'UNCHANGED'
};

/**
 * Does an EnrolType cell carry any of these values? Pure.
 *
 * Substring rather than equality, because the column holds several tokens at
 * once ('Opt-in, Bursary'), and normalised on both sides so spacing, case and
 * punctuation cannot make 'Opt-Out Fee Refunded' miss its own entry.
 */
function enrolMatches_(enrolType, values) {
  var hay = normalize_(enrolType);
  if (!hay) return false;
  return (values || []).some(function (v) {
    var needle = normalize_(v);
    return needle && hay.indexOf(needle) !== -1;
  });
}

/**
 * Split an EnrolType cell into its individual values. Pure.
 *
 * The column carries several at once -- 'Auto Enrol, Opt-Out Fee Refunded' --
 * so anything deciding whether a cell is safe to overwrite has to look at the
 * tokens, not at the whole string.
 */
function enrolTokens_(enrolType) {
  return String(enrolType == null ? '' : enrolType)
    .split(/[,;/|]+/)
    .map(function (t) { return t.trim(); })
    .filter(String);
}

/**
 * What EnrolType the registrar levy implies, or null to leave the cell alone.
 * Pure.
 *
 * The registrar has an opinion about exactly one thing: whether they charged
 * this student. So only the two DERIVED values are ever overwritten. A cell
 * holding anything else records a decision a person made -- an approved
 * opt-out, a payment at the counter, a staff or HUM101 or IAP entitlement --
 * and none of those are the registrar's to revise.
 *
 * Getting this wrong is not a cosmetic error. Stamping 'Auto Enrolled' onto every
 * row with a levy would put every approved opt-out straight back on the bus at
 * the next ingest: their refund happens in tuition, so SLBUS is still non-zero
 * and is stamped back from the weekly file every run. The marker is the only
 * record that they opted out, and this is what stops the ingest erasing it.
 */
function deriveEnrolType_(currentEnrol, slbus, cfg) {
  // Spelling first, and on every cell. A renamed value has to reach rows the
  // derivation itself will not touch -- 'Auto Enrol, Opt-Out Fee Refunded' is
  // a human decision and stays one, but the one stale token in it still gets
  // corrected while the opt-out marker beside it is left exactly where it is.
  var spelled = normaliseEnrolSpelling_(currentEnrol, cfg);
  var current = enrolTokens_(currentEnrol).join(', ');

  var tokens = enrolTokens_(spelled);
  var derived = (cfg.ENROL_DERIVED_VALUES || []).map(normalize_);
  var allDerived = tokens.every(function (t) {
    return derived.indexOf(normalize_(t)) !== -1;
  });

  // A human's decision lives here. Correct its spelling and nothing else.
  if (!allDerived) return spelled === current ? null : spelled;

  var next = isNonZeroFee_(slbus) ? cfg.ENROL_AUTO_TEXT : cfg.ENROL_NOT_ENROLLED_TEXT;
  return next === current ? null : next;
}

/**
 * Rewrite renamed EnrolType values, token by token. Pure.
 *
 * Order and everything else in the cell survive: only a token that IS an old
 * spelling is replaced, and a token that merely contains one is not. Without
 * that, renaming 'Auto Enrol' would also mangle any future value that happened
 * to start with the same words.
 */
function normaliseEnrolSpelling_(enrolType, cfg) {
  var aliases = {};
  (cfg.ENROL_ALIASES || []).forEach(function (a) {
    if (a && a.from) aliases[normalize_(a.from)] = a.to;
  });

  return enrolTokens_(enrolType).map(function (t) {
    var to = aliases[normalize_(t)];
    return to == null ? t : to;
  }).join(', ');
}

/**
 * The campus an entitlement implies, or '' when it implies nothing. Pure.
 *
 * HUM101 and IAP are Thunder Bay programmes, so being on one settles the
 * campus question by itself. 'Staff' does not: staff work at Orillia too.
 */
function impliedCampus_(enrolType, cfg) {
  var hit = (cfg.ENROL_IMPLIES_CAMPUS || []).filter(function (r) {
    return enrolMatches_(enrolType, [r.enrol]);
  })[0];
  return hit ? hit.campus : '';
}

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

  var enrol = String(field_(row, cfg.COL_ENROL_TYPE) == null
    ? '' : field_(row, cfg.COL_ENROL_TYPE));

  // Some EnrolType values entitle a student to ride with no fee at all.
  // Empty by default, so this changes nothing until somebody confirms which.
  if (!paid && enrolMatches_(enrol, cfg.ENROL_FEE_EXEMPT)) paid = true;

  if (!paid) reasons.push(INACTIVE_REASONS.NO_QUALIFYING_FEE);

  // An APPROVED OPT-OUT beats a fee that is still sitting in the row.
  //
  // This is the case the fee columns cannot express. A student charged through
  // tuition who is approved to opt out is refunded, but SLBUS belongs to the
  // registrar and is stamped back from the weekly file on every ingest — so
  // the amount stays, and reading fees alone leaves every refunded student
  // riding for free. The marker in EnrolType is the only durable record of the
  // decision, which is exactly why it is read here.
  //
  // _optedInThisYear is the way back: paying at the office restores the pass,
  // and the counter's dated ledger is what proves the payment came AFTER the
  // opt-out. Without it a student who paid to rejoin would be refused by their
  // own historical marker.
  if (enrolMatches_(enrol, cfg.ENROL_OPTED_OUT) && !row._optedInThisYear) {
    reasons.push(INACTIVE_REASONS.OPTED_OUT);
  }

  if (!badge) {
    reasons.push(INACTIVE_REASONS.NO_BADGE);
  } else if (!isPlausibleBadgeId_(badge, cfg.MIN_BADGE_DIGITS, cfg.MAX_BADGE_DIGITS)) {
    // The legacy export accepted anything truthy here and would have shipped
    // '2922Opt-in' to Transit as a credential.
    reasons.push(INACTIVE_REASONS.BADGE_NOT_PLAUSIBLE);
  }

  // Absent from the registrar's current file for STALE_ROW_INGESTS consecutive
  // ingests. Its own code, never folded into NO_QUALIFYING_FEE: "you graduated"
  // and "you did not pay" send a student to completely different places, and
  // one of those places is the Registrar rather than our counter.
  //
  // Marked on the row by applyNotCurrentOverlay_ rather than derived here,
  // because deciding it needs the ingest history and this function is pure.
  if (row._notCurrent) reasons.push(INACTIVE_REASONS.NOT_CURRENT_STUDENT);

  // An entitlement can settle the campus when the column does not. 954 rows on
  // the real master have no campus at all, and a HUM101 or IAP student among
  // them is not an unknown — the programme only runs at Thunder Bay.
  //
  // Only a BLANK is filled. A row saying HUM101 and ORIL is a contradiction,
  // and resolving it towards Thunder Bay would put an Orillia student on a
  // Thunder Bay bus on the strength of a data-entry error. DataQuality reports
  // that case instead.
  var campusImplied = false;
  if (!campus) {
    var implied = impliedCampus_(field_(row, cfg.COL_ENROL_TYPE), cfg);
    if (implied) { campus = implied; campusImplied = true; }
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
    campusImplied: campusImplied,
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
 * At Phase 5 this becomes a real write to the master — see
 * runBadgeWriteThrough(), which writes exactly what this lays over the rows.
 * The overlay stays regardless: it is what keeps the export correct between
 * a feed arriving and anybody choosing to write the master.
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

var BADGE_WRITEBACK_TAB = 'BadgeWriteback';
var BADGE_WRITEBACK_HEADERS =
  ['Timestamp', 'StudentID', 'Row', 'PreviousBadge', 'NewBadge', 'Action', 'By'];

/**
 * Which master rows the effective badges would change. Pure.
 *
 * The same source applyBadgeFeedOverlay_ reads, so what gets written is exactly
 * what the export has already been computed against -- the write cannot make
 * the master disagree with the file.
 *
 * NEVER blanks a cell. A student missing from the feed keeps whatever the
 * master holds, because a partial file is indistinguishable from a student
 * whose card did not change, and clearing on absence would take somebody off
 * the bus for a file that simply did not mention them.
 *
 * Implausible badges are REJECTED rather than written. The shadow can hold a
 * malformed value harmlessly -- buildExportTokens_ filters it at the door --
 * but the master is read by the legacy script, by staff at the counter and by
 * every report, and junk written there outlives whatever produced it.
 */
function planBadgeWriteThrough_(masterRows, effectiveBadges, cfg) {
  var idKey = normalize_(cfg.COL_STUDENT_ID);
  var badgeKey = normalize_(cfg.COL_BADGE_ID);
  var feed = effectiveBadges || {};

  var changes = [];
  var rejected = [];
  var adds = 0, replacements = 0;

  (masterRows || []).forEach(function (r) {
    var id = normalizeStudentId_(r[idKey]);
    if (!id) return;

    var next = feed[id];
    if (!next) return;

    var current = String(r[badgeKey] == null ? '' : r[badgeKey]).trim();
    if (current === String(next).trim()) return;

    if (!isPlausibleBadgeId_(next, cfg.MIN_BADGE_DIGITS, cfg.MAX_BADGE_DIGITS)) {
      rejected.push({ studentId: id, badgeId: String(next) });
      return;
    }

    if (current) replacements++; else adds++;
    changes.push({
      studentId: id, row: r._row, previous: current,
      next: String(next).trim(), action: current ? 'REPLACE' : 'ADD'
    });
  });

  return { changes: changes, adds: adds, replacements: replacements,
           rejected: rejected };
}

/**
 * Write the card office's badges through to the master's UPASSID column.
 *
 * This is what applyBadgeFeedOverlay_ has been standing in for. The overlay
 * exists because before cutover we could not write the master, so a badge that
 * lived only in the feed had to be laid over the rows in memory. Once the
 * master is ours to write, the shadow stops being the only place the card
 * office's answer is recorded.
 *
 * TWO LOCKS, because this one is genuinely dangerous.
 *
 * The danger is not us -- it is the LEGACY script. It exports column L with
 * `if (rfid)`: no fee test, no campus test, no opt-out test. Writing several
 * thousand badges into that column while the legacy sender is still on a timer
 * hands Transit every one of our additions with none of our removals, on the
 * legacy's next run, through a path none of this project's guards sit on. So:
 *
 *   1. BADGE_WRITE_THROUGH_ENABLED must be true, and its comment says plainly
 *      what has to be off first.
 *   2. { apply: true, expect: N } must name the exact number of changes, the
 *      same contract approveBlockedExport() uses. A plan that has moved since
 *      you read it refuses rather than writing a number you never saw.
 *
 * Called bare it is a PREVIEW and writes nothing.
 *
 * @param options {{ apply?: boolean, expect?: number, unattended?: boolean }}
 *   unattended — for the scheduled pipeline. Drops the expect contract, which
 *   nothing automated can satisfy, and enforces BADGE_WRITE_THROUGH_MAX_PER_RUN
 *   in its place.
 */
function runBadgeWriteThrough(options) {
  var opts = options || {};
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);

  if (!cfg.BADGE_WRITE_THROUGH_ENABLED) {
    throw new Error(
      'BLOCKED: BADGE_WRITE_THROUGH_ENABLED is false, so nothing is written to ' +
      cfg.COL_BADGE_ID + '. Turn it on ONLY after the legacy sender is off — the ' +
      'legacy export ships column L with no eligibility rule at all, so filling ' +
      'that column while it is still running sends our additions without our ' +
      'removals.'
    );
  }

  return withLock_(function () {
    var master = getMasterSheet_();
    var read = readObjects_(master, [cfg.COL_STUDENT_ID, cfg.COL_BADGE_ID]);
    var plan = planBadgeWriteThrough_(read.rows, readEffectiveBadges_(), cfg);

    var shape = plan.changes.length + ' change(s): ' + plan.adds + ' add(s), ' +
      plan.replacements + ' replacement(s)' +
      (plan.rejected.length ? ', ' + plan.rejected.length +
        ' implausible badge(s) refused' : '');

    // NAMED, not just counted. These come from the card office feed, so they
    // are not the same rows DataQuality reports as IMPLAUSIBLE_BADGE — that
    // scan reads the master's own column. A count with no values is a problem
    // nobody can go and fix.
    if (plan.rejected.length) {
      shape += '\n  refused (kept out of ' + cfg.COL_BADGE_ID + ', ' +
        cfg.MIN_BADGE_DIGITS + '-' + cfg.MAX_BADGE_DIGITS + ' digits required): ' +
        plan.rejected.slice(0, 20).map(function (r) {
          return r.studentId + ' -> "' + r.badgeId + '"';
        }).join(', ') +
        (plan.rejected.length > 20 ? ', and ' + (plan.rejected.length - 20) + ' more' : '');
    }

    if (!opts.apply) {
      var preview = 'Badge write-through PREVIEW (master untouched) — ' + shape +
        '.\n  Nothing is written. To apply, run ' +
        'runBadgeWriteThrough({ apply: true, expect: ' + plan.changes.length + ' }) ' +
        '— and only once the legacy sender is off.';
      console.log(preview);
      return { applied: false, planned: plan.changes.length, adds: plan.adds,
               replacements: plan.replacements, rejected: plan.rejected,
               summary: preview };
    }

    if (opts.unattended) {
      // A scheduled run cannot name the number it expects, so it gets the other
      // half of the same promise: a normal hour moves a handful of cards, and a
      // run that suddenly wants to rewrite thousands is not a busy afternoon at
      // the card office. Refuse and say so; a person can still do it by hand.
      var cap = cfg.BADGE_WRITE_THROUGH_MAX_PER_RUN || 500;
      if (plan.changes.length > cap) {
        var over = 'BLOCKED: an unattended write-through wanted to change ' +
          plan.changes.length + ' row(s), over the ' + cap + ' allowed per ' +
          'scheduled run. Nothing was written. This is the size of a backfill or ' +
          'of something upstream changing shape, not of an ordinary hour — read ' +
          'runBadgeWriteThrough() first, then apply it by hand with ' +
          '{ apply: true, expect: ' + plan.changes.length + ' } if it is right.';
        // Thrown, not mailed. Alerting from here would put MailApp in a file
        // the student project copies, and its consent screen must never grow a
        // mail scope. runPipeline() alerts on any failed step.
        throw new Error(over);
      }
    } else if (Number(opts.expect) !== plan.changes.length) {
      throw new Error(
        'BLOCKED: expected ' + opts.expect + ' change(s) but the plan holds ' +
        plan.changes.length + '. The master or the feed moved since you read the ' +
        'preview. Re-run runBadgeWriteThrough() and confirm the new number rather ' +
        'than writing one nobody looked at.'
      );
    }

    if (!plan.changes.length) {
      var none = 'Badge write-through: nothing to do — every master badge already ' +
        'matches the card office.';
      console.log(none);
      return { applied: true, planned: 0, adds: 0, replacements: 0,
               rejected: plan.rejected, summary: none };
    }

    // THE INTERLOCK. Everything above this line is a read.
    assertWritable_(cfg.MASTER_SHEET_NAME);

    // One batched write. Five thousand setValue() calls would not finish inside
    // the six-minute execution limit, and a run that dies half way would leave
    // the master in a state no log describes.
    var badgeCol = col_(read.map, cfg.COL_BADGE_ID);
    var range = master.getRange(2, badgeCol, master.getLastRow() - 1, 1);
    var values = range.getValues();
    plan.changes.forEach(function (c) { values[c.row - 2][0] = c.next; });
    range.setValues(values);
    SpreadsheetApp.flush();

    var now = new Date();
    var who = String(Session.getEffectiveUser().getEmail() || 'unknown');
    appendRows_(BADGE_WRITEBACK_TAB, BADGE_WRITEBACK_HEADERS,
      plan.changes.map(function (c) {
        return { Timestamp: now, StudentID: c.studentId, Row: c.row,
                 PreviousBadge: c.previous, NewBadge: c.next,
                 Action: c.action, By: who };
      }));

    var summary = 'Badge write-through APPLIED to ' + cfg.MASTER_SHEET_NAME +
      ' — ' + shape + '.\n  Every change is recorded in ' + BADGE_WRITEBACK_TAB +
      ' with its previous value, so this is reversible by hand.' +
      '\n  Run runActivation() next: the master now holds what the overlay was ' +
      'supplying, and the two must be re-reconciled.';
    console.log(summary);
    return { applied: true, planned: plan.changes.length, adds: plan.adds,
             replacements: plan.replacements, rejected: plan.rejected,
             summary: summary };
  });
}

/**
 * Counter-recorded badge assignments — our own tab, written by the staff app.
 *
 * Separate from BadgeFeed deliberately: BadgeFeed is the card office's record
 * and must stay a faithful copy of what they sent, so it can be diffed against
 * their file. What a staff member typed at the desk is a different claim from
 * a different source, and merging them into one tab would make neither
 * reviewable.
 */
var BADGE_ASSIGNMENTS = 'BadgeAssignments';
var BADGE_ASSIGNMENT_HEADERS =
  ['AssignedAt', 'StudentID', 'BadgeID', 'PreviousBadgeID', 'Replacement', 'User'];

/**
 * Resolve the two badge sources into one card per student. Pure.
 *
 * The card office feed and the counter both say what card a student holds, and
 * they disagree exactly when it matters most: a student loses a card, staff
 * issue a replacement at the desk, and the card office's file still carries
 * yesterday's number. Before this the feed won unconditionally, so a
 * replacement assigned at the counter was silently reverted at the next
 * activation run and the student was refused at the farebox holding a card the
 * staff member had watched them receive.
 *
 * MOST RECENT WINS. Not "the feed is authoritative" — it is authoritative
 * about cards it has heard of, and a card issued an hour ago is not one of
 * them. Not "the counter is authoritative" either, or the card office could
 * never correct a mis-keyed number.
 *
 * A tie goes to the counter, because a tie means the same second and a person
 * physically had the card in their hand for one of those two records.
 * Undated records lose to dated ones — see toTime_.
 */
function mergeBadgeSources_(feedEntries, assignments, cfg) {
  var conf = cfg || CONFIG_();
  var counts = { feed: 0, counter: 0, superseded: 0, implausible: 0 };

  function usable(badgeId) {
    var b = String(badgeId == null ? '' : badgeId).trim();
    if (!b) return '';
    // A badge the export would reject must not win here either. Letting one
    // outrank a real card would displace a working credential with one that
    // cannot be sent, and the student would go inactive as BADGE_NOT_PLAUSIBLE
    // holding a card that had been fine.
    if (!isPlausibleBadgeId_(b, conf.MIN_BADGE_DIGITS, conf.MAX_BADGE_DIGITS)) {
      counts.implausible++;
      return '';
    }
    return b;
  }

  // What the card office currently says.
  var feed = {};
  (feedEntries || []).forEach(function (e) {
    var id = normalizeStudentId_(e.studentId);
    var b = usable(e.badgeId);
    if (id && b) feed[id] = b;
  });

  // The counter's latest word per student, and what the record said when they
  // said it. Latest by timestamp, and the counter is applied second so it also
  // takes a tie.
  var counter = {};
  (assignments || []).forEach(function (a) {
    var id = normalizeStudentId_(a.studentId);
    var b = usable(a.badgeId);
    if (!id || !b) return;
    var t = toTime_(a.assignedAt);
    var held = counter[id];
    if (held && t < held.at) return;
    counter[id] = { badgeId: b, at: t, was: String(a.previousBadgeId || '').trim() };
  });

  var byId = {};
  Object.keys(feed).forEach(function (id) { byId[id] = feed[id]; counts.feed++; });

  Object.keys(counter).forEach(function (id) {
    var c = counter[id];
    var f = feed[id];

    // NOT A DATE COMPARISON, deliberately. ReceivedAt records when a FILE
    // arrived, and every entry in a file carries the same timestamp whether or
    // not that student's card moved -- so the feed always looked newer than any
    // assignment and every card corrected at the counter was overwritten by the
    // next morning's run.
    //
    // The question that actually matters has nothing to do with time: has the
    // card office CHANGED ITS MIND since a person looked at the physical card?
    // PreviousBadgeID is what the record said at that moment, so:
    //
    //   feed still says what it said then  -> it has learned nothing; counter wins
    //   feed says something else           -> a reissue; the feed wins
    //
    // A first issue (nothing on file when the counter looked) also goes to the
    // counter: they had the card in their hand.
    // An assignment with no usable date is not a record of anything -- most
    // likely a row typed straight into the tab -- and must not outrank the
    // card office.
    if (!c.at) return;

    var feedHasMovedOn = f && c.was && f !== c.was && f !== c.badgeId;
    if (feedHasMovedOn) return;

    if (byId[id] !== c.badgeId) {
      if (byId[id]) { counts.superseded++; counts.feed--; }
      counts.counter++;
    }
    byId[id] = c.badgeId;
  });

  return { byId: byId, counts: counts };
}

/** Counter assignments as stored. Returns [] before the first one. */
function readBadgeAssignmentRows_() {
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName(BADGE_ASSIGNMENTS);
  if (!sheet || sheet.getLastRow() < 2) return [];
  return readObjects_(sheet, BADGE_ASSIGNMENT_HEADERS).rows.map(function (r) {
    return {
      assignedAt: field_(r, 'AssignedAt'),
      studentId: String(field_(r, 'StudentID') == null ? '' : field_(r, 'StudentID')).trim(),
      badgeId:   String(field_(r, 'BadgeID')   == null ? '' : field_(r, 'BadgeID')).trim(),
      previousBadgeId: String(field_(r, 'PreviousBadgeID') == null ? '' : field_(r, 'PreviousBadgeID')).trim(),
      // A checkbox cell comes back boolean, a typed one comes back as text.
      replacement: String(field_(r, 'Replacement')).toLowerCase() === 'true',
      user: String(field_(r, 'User') == null ? '' : field_(r, 'User')).trim()
    };
  });
}

var BADGE_FEED_HEADERS = ['StudentID', 'BadgeID', 'ReceivedAt', 'MessageId'];

/**
 * The badge-feed shadow as stored. Returns [] before the first ingest.
 *
 * Lives here rather than in Inbox.gs, where it was written. Inbox.gs is the
 * Gmail half of the feed; this function only reads our own BadgeFeed tab, and
 * every READ path needs it -- including the student page, which must be
 * deployable with no mail scope on its consent screen. Left next to the writer
 * it dragged Gmail into any project that only wanted to answer "is my pass on".
 */
function readBadgeFeedEntries_() {
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName('BadgeFeed');
  if (!sheet || sheet.getLastRow() < 2) return [];
  return readObjects_(sheet, BADGE_FEED_HEADERS).rows.map(function (r) {
    return {
      studentId: String(field_(r, 'StudentID') == null ? '' : field_(r, 'StudentID')).trim(),
      badgeId:   String(field_(r, 'BadgeID')   == null ? '' : field_(r, 'BadgeID')).trim(),
      receivedAt: field_(r, 'ReceivedAt'),
      messageId:  field_(r, 'MessageId')
    };
  });
}

/**
 * The card each student actually holds, per everything we know.
 *
 * This is what every read path overlays on the master. It replaces the older
 * feed-only lookup, which saw half the truth the moment staff could assign.
 */
function readEffectiveBadges_() {
  return mergeBadgeSources_(readBadgeFeedEntries_(), readBadgeAssignmentRows_(),
                            CONFIG_()).byId;
}

/**
 * How many consecutive ingests each student has been missing from the
 * registrar's current file.
 *
 * A STREAK, never a single observation. One truncated or partially uploaded
 * weekly file would otherwise condemn an entire roster in one run, and the
 * consequence of being wrong here is taking a paid-up student off the bus.
 */
var ABSENCE_STREAK = 'AbsenceStreak';
var ABSENCE_STREAK_HEADERS =
  ['StudentID', 'ConsecutiveIngests', 'FirstAbsentAt', 'LastAbsentAt', 'JudgedAgainst'];

/**
 * Refuse to age out a roster while the absent set is still ambiguous. Pure.
 *
 * The measured case: a FALL 2026 AUG 24 tab — dated before term starts — is
 * missing 914 of the 2137 currently-riding students. About 3,000 people
 * graduated in 2026 across all campuses, so a real share of that 914 HAS left
 * and should be aged out. The rest are continuing students who have not
 * registered for the term yet.
 *
 * From one tab those two groups are indistinguishable, and they need opposite
 * treatment. What separates them is time: a continuing student reappears in a
 * later weekly file and their streak clears; a graduate never does. So the
 * streak is the instrument that tells them apart — and this guard exists to
 * stop it running during the weeks when it cannot, rather than to claim that
 * nobody graduated.
 *
 * Expect it to block through registration and pass on its own once the intake
 * settles, at which point the remaining absentees are the ones worth acting
 * on. It will block again at every annual rollover, which is when it matters
 * most: a genuine roster change and a truncated upload look identical from the
 * data, and the difference is a judgement a person makes.
 */
function assertAbsenceRateAcceptable_(absent, exportable, cfg) {
  var min = cfg.MIN_ABSENCE_SAMPLE || 50;
  if (exportable < min) return { checked: false, pct: 0 };

  var pct = (absent / exportable) * 100;
  var limit = cfg.ABSENCE_ALERT_PCT || 15;
  if (pct <= limit) return { checked: true, pct: pct };

  throw new Error(
    'BLOCKED: ' + absent + ' of ' + exportable + ' currently-riding students (' +
    pct.toFixed(1) + '%) are missing from the registrar file, over the ' + limit +
    '% limit. Refusing to advance absence streaks.\n' +
    'Some of them have genuinely left and some have simply not registered for ' +
    'the term yet, and one file cannot tell those apart — but the two need ' +
    'opposite treatment, and acting now would take every one of them off the ' +
    'bus after ' + (cfg.STALE_ROW_INGESTS || 3) + ' runs.\n' +
    'The ingest itself completed; only the ageing-out was skipped. Keep running ' +
    'the weekly ingest: continuing students reappear and drop out of this count, ' +
    'and once it settles the remainder are the ones worth acting on. If it has ' +
    'settled and is still over the limit, that is a real figure — raise ' +
    'ABSENCE_ALERT_PCT deliberately.'
  );
}

/**
 * Advance the absence streaks. Pure.
 *
 * A student the source DID send has their streak cleared outright rather than
 * decremented: they are demonstrably current, and a decaying counter would let
 * somebody who missed a couple of files months apart accumulate their way to
 * being marked as gone.
 *
 * Only students who WOULD CURRENTLY EXPORT are tracked. Tracking every absent
 * row instead put 5585 people in this tab against 914 who were actually
 * riding — six times the noise, and none of the extra rows could cost anybody
 * a seat, because a student with no fee or no card is already inactive.
 *
 * @param previous   rows already in AbsenceStreak
 * @param absentIds  canonical IDs that would export but the source did not send
 */
function advanceAbsenceStreaks_(previous, absentIds, now, judgedAgainst) {
  var prevById = {};
  (previous || []).forEach(function (r) {
    var id = normalizeStudentId_(field_(r, 'StudentID'));
    if (id) prevById[id] = r;
  });

  var rows = [];
  (absentIds || []).forEach(function (rawId) {
    var id = normalizeStudentId_(rawId);
    if (!id) return;

    var was = prevById[id];

    // The streak counts FILES, not runs. INGEST_MAX_TABS_PER_RUN stops a large
    // backlog part-way and tells the operator to run again, so three runs in
    // one morning are normal and expected -- and each one judged absence
    // against the same newest tab, advancing 1 -> 2 -> 3 and marking every
    // student who has simply not registered yet as NOT_CURRENT_STUDENT from a
    // single file in a single sitting. JudgedAgainst is recorded precisely so
    // this can be told apart; it was written but never read.
    //
    // Fails toward NOT advancing: an unidentifiable file leaves the streak
    // where it is. Failing the other way costs somebody their bus pass.
    var sameFile = was &&
      String(field_(was, 'JudgedAgainst') || '') === String(judgedAgainst || '');
    var prevN = was ? (parseMoney_(field_(was, 'ConsecutiveIngests')) || 0) : 0;
    var n = was ? (sameFile ? prevN : prevN + 1) : 1;
    rows.push({
      StudentID: id,
      ConsecutiveIngests: n,
      FirstAbsentAt: was ? field_(was, 'FirstAbsentAt') : now,
      LastAbsentAt: now,
      JudgedAgainst: judgedAgainst
    });
  });
  return rows;
}

/**
 * Students added at the counter recently enough to be excused from absence
 * ageing. Pure.
 *
 * A hand-added student is absent from the registrar file by definition — that
 * is why somebody had to add them — so without this they accrue a streak from
 * their first ingest and are marked NOT_CURRENT_STUDENT after
 * STALE_ROW_INGESTS runs. The student who just paid at the desk would be the
 * first one taken off the bus, and the feature would quietly eat its own
 * output.
 *
 * A row with no usable date is NOT excused: a ledger entry nobody can date
 * cannot vouch for how recent it is.
 */
function recentlyAddedIds_(additions, now, graceDays) {
  var cutoff = toTime_(now) - (graceDays || 45) * 24 * 60 * 60 * 1000;
  var out = {};
  (additions || []).forEach(function (a) {
    if (!a.studentId) return;
    var t = toTime_(a.addedAt);
    if (t && t >= cutoff) out[a.studentId] = true;
  });
  return out;
}

/** Students whose absence streak has reached the threshold. */
function notCurrentIdsFrom_(streakRows, threshold) {
  var out = {};
  var min = Math.max(1, threshold || 3);
  (streakRows || []).forEach(function (r) {
    var id = normalizeStudentId_(field_(r, 'StudentID'));
    if (id && parseMoney_(field_(r, 'ConsecutiveIngests')) >= min) out[id] = true;
  });
  return out;
}

/** Read the streak tab. Returns [] before the first ingest. */
function readAbsenceStreaks_() {
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName(ABSENCE_STREAK);
  if (!sheet || sheet.getLastRow() < 2) return [];
  return readObjects_(sheet, ABSENCE_STREAK_HEADERS).rows;
}

/** The set of students currently judged no longer enrolled. */
function readNotCurrentIds_() {
  return notCurrentIdsFrom_(readAbsenceStreaks_(), CONFIG_().STALE_ROW_INGESTS);
}

/**
 * Mark rows whose student the registrar has stopped sending.
 *
 * A separate overlay from the badge feed's, and applied the same way: our own
 * tabs hold the judgement, the master is not written, and activationDecision_
 * stays pure by reading a flag rather than a history.
 */
function applyNotCurrentOverlay_(masterRows, notCurrentIds, cfg) {
  var idKey = normalize_(cfg.COL_STUDENT_ID);
  var ids = notCurrentIds || {};
  var marked = 0;

  var rows = (masterRows || []).map(function (r) {
    var id = normalizeStudentId_(r[idKey]);
    if (!id || !ids[id]) return r;
    marked++;
    var copy = {};
    Object.keys(r).forEach(function (k) { copy[k] = r[k]; });
    copy._notCurrent = true;
    return copy;
  });

  return { rows: rows, marked: marked };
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
      // Carried, not dropped. runLegacyDiff joins on this to explain WHY a
      // student the legacy file carries is absent from ours, and that
      // explanation is the whole Phase 5 gate. Projected away, every
      // difference falls through classifyLegacyDiff_'s fallback and reports
      // as NOT_IN_OUR_MASTER -- which reads as a broken join across 100% of
      // deactivations rather than as the reason breakdown it is meant to be.
      reasons:   String(field_(r, 'Reasons') == null ? '' : field_(r, 'Reasons')).trim(),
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
    // COL_ENROL_TYPE belongs here as much as any fee column: activationDecision_
    // reads it for OPTED_OUT and ENROL_FEE_EXEMPT, and impliedCampus_ reads it
    // to rescue rows with a blank campus. Left out, getColumnMap_ never checks
    // it, readObjects_ keys rows off whatever headers happen to exist, and a
    // renamed header fails SILENTLY and in both directions -- every approved
    // opt-out returns to the allowlist while every fee-exempt student drops off
    // it. This column has been renamed once already (Config.gs:259).
    var required = [cfg.COL_STUDENT_ID, cfg.COL_CAMPUS, cfg.COL_BADGE_ID,
                    cfg.COL_ENROL_TYPE]
      .concat(cfg.QUALIFYING_FEE_COLUMNS);
    var read = readObjects_(master, required);

    // The card office's badges live in our own BadgeFeed tab until cutover, so
    // overlay them before deciding anything — otherwise a student whose card
    // exists only in the feed reads as NO_BADGE and never reaches the export.
    var overlay = applyBadgeFeedOverlay_(read.rows, readEffectiveBadges_(), cfg);

    // A student the registrar stopped sending several files ago is not
    // eligible however much last term's fee is still sitting in their row.
    // computeIngestPlan_ iterates the SOURCE, so nothing else in the system
    // ever visits that row to zero it -- this overlay is what ages it out.
    var stale = applyNotCurrentOverlay_(overlay.rows, readNotCurrentIds_(), cfg);

    var result = computeActivation_(stale.rows, cfg);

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
      '  no longer current: ' + stale.marked + ' student(s) the registrar has ' +
      'stopped sending\n' +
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
      notCurrent: stale.marked,
      active: result.counts.active,
      summary: summary
    };
  });
}
