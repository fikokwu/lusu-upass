/**
 * Staff web app — server side.
 *
 * What the counter needs, in order of how often they will need it:
 *   1. The worklist. Who has paid and cannot ride (33 students today). This is
 *      the reason the project exists, and it works right now, read-only.
 *   2. Lookup. A student at the desk asks why their card does not work; the
 *      answer is the reason codes the activation engine already records.
 *   3. Assignment. Recording a badge against a student.
 *
 * (3) writes to UPass_Master_list and is therefore BLOCKED until Phase 5 by the
 * same interlock as everything else. That is deliberate and the UI says so
 * plainly rather than hiding the button: an app that appears to assign a badge
 * while the legacy script is still the thing PIM reads would send staff away
 * believing a student was sorted when nothing had changed. There is no parallel
 * write path to reconcile later — at cutover the same button starts working.
 */

var STAFF_SEARCH_LIMIT_ = 50;

/**
 * Authorise the caller. Pure so the fail-closed behaviour is directly testable.
 *
 * A web app deployed with domain access is reachable by every account in the
 * domain — students included — so this allowlist, not the deployment setting,
 * is what makes the app staff-only. An empty list therefore authorises NOBODY:
 * a misconfiguration must lock staff out, never let students in.
 */
function assertStaff_(email, cfg) {
  var allow = (cfg.STAFF_EMAILS || []).map(function (e) {
    return String(e).trim().toLowerCase();
  }).filter(String);

  if (!allow.length) {
    throw new Error(
      'BLOCKED: STAFF_EMAILS is empty, so nobody is authorised. This app is ' +
      'reachable by every account in the domain, so an empty list locks it ' +
      'rather than opening it. Set STAFF_EMAILS in Script Properties.'
    );
  }

  var me = String(email == null ? '' : email).trim().toLowerCase();
  if (!me) {
    throw new Error(
      'Could not identify you. Sign in with your Lakehead account, and check ' +
      'the deployment is set to execute as the accessing user.'
    );
  }
  if (allow.indexOf(me) === -1) {
    throw new Error(me + ' is not on the U-Pass staff list. Ask an administrator to add you.');
  }
  return me;
}

function currentStaff_() {
  return assertStaff_(Session.getActiveUser().getEmail(), CONFIG_());
}

/**
 * Find students by ID or by name. Pure.
 *
 * A query containing digits is treated as a student ID and matched exactly
 * after normalisation, so '0002348' and '2348' both find the one student. Any
 * other query is a case-insensitive name substring.
 *
 * Results are capped, and the cap is REPORTED. A silently truncated list at a
 * service counter means someone gets told "you are not in the system".
 */
function staffSearchRows_(rows, query, cfg) {
  var q = String(query == null ? '' : query).trim();
  if (!q) return { matches: [], truncated: false, total: 0 };

  var hits;
  if (/\d/.test(q)) {
    var wanted = normalizeStudentId_(q);
    hits = rows.filter(function (r) {
      return normalizeStudentId_(field_(r, cfg.COL_STUDENT_ID)) === wanted;
    });
  } else {
    var needle = q.toLowerCase();
    hits = rows.filter(function (r) {
      var name = String(field_(r, cfg.COL_FIRST_NAME) || '') + ' ' +
                 String(field_(r, cfg.COL_LAST_NAME) || '');
      return name.toLowerCase().indexOf(needle) !== -1;
    });
  }

  return {
    matches: hits.slice(0, STAFF_SEARCH_LIMIT_),
    truncated: hits.length > STAFF_SEARCH_LIMIT_,
    total: hits.length
  };
}

/**
 * Everything the counter needs about one student, in one object. Pure.
 *
 * Reasons come from the activation engine rather than being re-derived here, so
 * what a staff member is told matches exactly what the export will do.
 */
function describeStudent_(row, cfg) {
  var d = activationDecision_(row, cfg);
  var fees = {};
  cfg.QUALIFYING_FEE_COLUMNS.forEach(function (c) {
    fees[c] = { raw: String(field_(row, c) == null ? '' : field_(row, c)), value: parseMoney_(field_(row, c)) };
  });

  return {
    studentId: d.studentId,
    rawStudentId: String(field_(row, cfg.COL_STUDENT_ID) == null ? '' : field_(row, cfg.COL_STUDENT_ID)),
    firstName: String(field_(row, cfg.COL_FIRST_NAME) || ''),
    lastName: String(field_(row, cfg.COL_LAST_NAME) || ''),
    campus: d.campus,
    status: String(field_(row, cfg.COL_STATUS) || ''),
    level: String(field_(row, cfg.COL_LEVEL) || ''),
    statusLabel: codeLabel_(field_(row, cfg.COL_STATUS), cfg.STUDENT_STATUSES),
    levelLabel: codeLabel_(field_(row, cfg.COL_LEVEL), cfg.STUDENT_LEVELS),
    badgeId: d.badgeId,
    replacements: parseMoney_(field_(row, cfg.COL_REPLACEMENTS)),
    optInFee: parseMoney_(field_(row, cfg.COL_OPTIN_FEE)),
    enrolType: String(field_(row, cfg.COL_ENROL_TYPE) || ''),
    // The levy is the registrar's and is re-stamped every ingest, so the
    // counter can neither grant nor reverse it. The page uses this to show
    // "on the registrar levy" instead of an opt-out button that would be
    // silently undone within the week.
    onRegistrarLevy: isNonZeroFee_(field_(row, cfg.COL_SLBUS)),
    optedOut: enrolMatches_(field_(row, cfg.COL_ENROL_TYPE), cfg.ENROL_OPTED_OUT),
    entitlement: (cfg.ENROL_MANUAL_VALUES || []).filter(function (v) {
      return enrolMatches_(field_(row, cfg.COL_ENROL_TYPE), [v]);
    })[0] || '',
    manualEnrolTypes: cfg.ENROL_MANUAL_VALUES || [],
    fees: fees,
    paid: d.paid,
    active: d.active,
    reasons: d.reasons,
    // The code stays -- it is how the counter and a student name the same
    // problem -- but it is carried alongside plain English rather than being
    // the only thing shown. 'NO_QUALIFYING_FEE' at a service desk reads as a
    // verdict on the student; "Bus fee not applied" reads as a fixable state.
    reasonText: d.reasons.map(reasonText_),
    row: d._row
  };
}

/**
 * Check an assignment before anything is written. Pure.
 *
 * The important case is the second one: a badge already recorded against
 * someone else. PIM keys on the credential rather than on a person, so
 * assigning one card to two students hands the second student's access to the
 * first — and the export deduplicates, so it would never show up as an error.
 */
function validateBadgeAssignment_(studentId, badgeId, rows, cfg) {
  var id = normalizeStudentId_(studentId);

  // Typed or scanned, the value goes through the same cleanup. A reader that
  // emits the full facility-code-plus-card credential would otherwise store a
  // number the export turns into a credential Transit refuses.
  var scanned = normaliseScannedBadge_(badgeId, cfg.FACILITY_CODES,
    cfg.MIN_BADGE_DIGITS, cfg.MAX_BADGE_DIGITS);
  var badge = scanned.badgeId;

  if (!id) throw new Error('No student ID given.');

  if (!isPlausibleBadgeId_(badge, cfg.MIN_BADGE_DIGITS, cfg.MAX_BADGE_DIGITS)) {
    throw new Error(
      'Card "' + String(badgeId == null ? '' : badgeId).trim() + '" is not ' +
      cfg.MIN_BADGE_DIGITS + '-' + cfg.MAX_BADGE_DIGITS + ' digits' +
      (badge && badge !== String(badgeId).trim() ? ' (read as "' + badge + '")' : '') +
      '. The export would reject it, so it is refused here instead of failing ' +
      'silently later.' +
      (scanned.notes.length ? ' Your reader ' + scanned.notes.join('; ') + '.' : '') +
      ' Try scanning again, or type the number printed on the card.'
    );
  }

  var target = null;
  var conflict = null;
  rows.forEach(function (r) {
    var rid = normalizeStudentId_(field_(r, cfg.COL_STUDENT_ID));
    if (rid === id && !target) target = r;
    var rb = String(field_(r, cfg.COL_BADGE_ID) == null ? '' : field_(r, cfg.COL_BADGE_ID)).trim();
    if (rb === badge && rid !== id && !conflict) conflict = r;
  });

  if (!target) throw new Error('Student ' + id + ' is not in the master list.');

  if (conflict) {
    throw new Error(
      'Badge ' + badge + ' is already recorded against student ' +
      normalizeStudentId_(field_(conflict, cfg.COL_STUDENT_ID)) + ' (row ' + conflict._row +
      '). Two students cannot share one card — the export would give that ' +
      'credential to whichever row comes first.'
    );
  }

  var previous = String(field_(target, cfg.COL_BADGE_ID) == null ? '' : field_(target, cfg.COL_BADGE_ID)).trim();

  if (previous === badge) {
    throw new Error(
      'Student ' + id + ' already holds card ' + badge + '. Nothing to do — and ' +
      'recording it again would count as a replacement they never had.'
    );
  }

  // A REPLACEMENT supersedes a different card that already worked; a first
  // issue does not. Counting both the same would make the replacement figure
  // useless -- it would just be "number of times anyone touched this row".
  var isReplacement = previous !== '';

  return {
    row: target._row, studentId: id, badgeId: badge, previousBadgeId: previous,
    scanNotes: scanned.notes,
    isReplacement: isReplacement,
    replacements: parseMoney_(field_(target, cfg.COL_REPLACEMENTS)) + (isReplacement ? 1 : 0)
  };
}

// --- Server endpoints called by the page ----------------------------------

/** Header state: who am I, is the interlock on, what did the last export do. */
function staffStatus() {
  var email = currentStaff_();
  var cfg = CONFIG_();
  var out = {
    email: email,
    masterWriteEnabled: MASTER_WRITE_ENABLED,
    masterSheet: cfg.MASTER_SHEET_NAME,
    // The page frames its own deployment for the service-area map, so it needs
    // to know where it is. Hardcoding the URL would break on every redeploy
    // that mints a new one.
    webAppUrl: '',
    lastExport: null
  };
  try {
    out.webAppUrl = ScriptApp.getService().getUrl() || '';
  } catch (e) {
    // Only costs the service-area tab, so it must not take the app down with it.
    out.webAppUrl = '';
  }

  var ss = getSpreadsheet_();
  var hist = ss.getSheetByName('ExportHistory');
  if (hist && hist.getLastRow() > 1) {
    var rows = readObjects_(hist, EXPORT_HISTORY_HEADERS).rows;
    var last = rows[rows.length - 1];
    out.lastExport = {
      timestamp: String(field_(last, 'Timestamp')),
      activeStudents: field_(last, 'ActiveStudents'),
      tokens: field_(last, 'Tokens'),
      status: String(field_(last, 'Status')),
      notes: String(field_(last, 'Notes'))
    };
  }
  return out;
}

/**
 * The worklist: students who have paid and cannot ride.
 *
 * Read straight from the master so it is current, rather than from the last
 * data-quality scan — somebody standing at the counter has usually just been
 * dealt with, and a stale list sends them away again.
 */
function staffWorklist() {
  currentStaff_();
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);
  var read = readObjects_(getMasterSheet_(), [cfg.COL_STUDENT_ID, cfg.COL_BADGE_ID, cfg.COL_CAMPUS]);

  // The card office's badges live in our BadgeFeed tab until cutover, so the
  // master's UPASSID column is not the whole truth. Without this overlay a
  // student whose card arrived by email reads as NO_BADGE and appears on the
  // "needs a card" list -- and staff send them away to collect one they are
  // already carrying, while the export has them active.
  var rows = applyNotCurrentOverlay_(
    applyBadgeFeedOverlay_(read.rows, readEffectiveBadges_(), cfg).rows,
    readNotCurrentIds_(), cfg).rows;

  var queues = { paidNoBadge: [], blankCampusPaid: [], optedOut: [], notCurrent: [] };
  var totals = { rows: 0, active: 0 };

  rows.forEach(function (r) {
    var d = describeStudent_(r, cfg);
    if (!d.studentId) return;
    totals.rows++;
    if (d.active) { totals.active++; return; }

    // COMPACT rows, not the full describeStudent_ object. The paid-no-card
    // queue is 2186 students against a 13,975-row master, and shipping the
    // whole description of each would be megabytes over google.script.run for
    // a list that only ever shows a name and a campus. Full detail is one
    // click away through staffLookup.
    var brief = {
      studentId: d.studentId,
      name: (d.firstName + ' ' + d.lastName).trim(),
      campus: d.campus,
      enrolType: d.enrolType,
      // What kind of student, at a glance. A part-time graduate and a
      // full-time undergraduate get handled differently at the counter, and
      // opening each record to find out is what makes a queue slow.
      studentType: [
        codeLabel_(d.status, cfg.STUDENT_STATUSES),
        codeLabel_(d.level, cfg.STUDENT_LEVELS)
      ].filter(String).join(' · '),
      row: d.row
    };

    var isTbay = cfg.EXPORT_CAMPUSES.indexOf(d.campus) !== -1;

    if (d.reasons.indexOf(INACTIVE_REASONS.NOT_CURRENT_STUDENT) !== -1) {
      queues.notCurrent.push(brief);
    } else if (d.reasons.indexOf(INACTIVE_REASONS.OPTED_OUT) !== -1) {
      queues.optedOut.push(brief);
    } else if (d.paid && d.reasons.indexOf(INACTIVE_REASONS.NO_BADGE) !== -1 && isTbay) {
      queues.paidNoBadge.push(brief);
    } else if (d.paid && d.reasons.indexOf(INACTIVE_REASONS.CAMPUS_BLANK) !== -1) {
      // Paid, but nobody knows which campus — so eligibility cannot be decided
      // at all. A different job from "needs a card", hence a separate list.
      queues.blankCampusPaid.push(brief);
    }
  });

  // Sorted by name so the same student is in the same place between visits.
  Object.keys(queues).forEach(function (k) {
    queues[k].sort(function (a, b) { return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0); });
  });

  return {
    queues: queues,
    counts: {
      paidNoBadge: queues.paidNoBadge.length,
      blankCampusPaid: queues.blankCampusPaid.length,
      optedOut: queues.optedOut.length,
      notCurrent: queues.notCurrent.length
    },
    totals: totals
  };
}

/**
 * Badge feed health.
 *
 * The feed is now the pipeline's main input, and before this the only way to
 * tell whether it had arrived was to open a spreadsheet tab or wait for an
 * alert email. Staff at a counter will not do either.
 */
function staffBadgeFeed() {
  currentStaff_();
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);
  var sheet = getSpreadsheet_().getSheetByName('InboxFiles');
  var rows = (sheet && sheet.getLastRow() > 1)
    ? readObjects_(sheet, INBOX_FILES_HEADERS).rows
    : [];
  return summariseInboxHistory_(rows, readBadgeFeedEntries_().length, new Date(), cfg);
}

/** Look a student up by ID or name. */
function staffLookup(query) {
  currentStaff_();
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);
  var read = readObjects_(getMasterSheet_(), [cfg.COL_STUDENT_ID]);
  // Same overlay as the worklist: a counter must never be told a student has
  // no card when the export is already sending one for them.
  var rows = applyNotCurrentOverlay_(
    applyBadgeFeedOverlay_(read.rows, readEffectiveBadges_(), cfg).rows,
    readNotCurrentIds_(), cfg).rows;
  var found = staffSearchRows_(rows, query, cfg);
  return {
    matches: found.matches.map(function (r) { return describeStudent_(r, cfg); }),
    truncated: found.truncated,
    total: found.total
  };
}

/**
 * Record a badge against a student.
 *
 * BLOCKED until Phase 5. assertWritable_ throws while the legacy script is
 * still the thing PIM reads, and the page shows that error rather than
 * pretending the assignment landed.
 */
function staffAssignBadge(studentId, badgeId) {
  var email = currentStaff_();
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);

  return withLock_(function () {
    var master = getMasterSheet_();
    var read = readObjects_(master, [cfg.COL_STUDENT_ID, cfg.COL_BADGE_ID]);
    // Validate against master ⊕ feed so the duplicate guard sees cards issued
    // by the card office too — assigning one that is already in the feed would
    // otherwise pass here and hand one student's access to another. The write
    // below still targets the master row, which the overlay preserves as _row.
    var plan = validateBadgeAssignment_(studentId, badgeId,
      applyBadgeFeedOverlay_(read.rows, readEffectiveBadges_(), cfg).rows, cfg);

    // THE INTERLOCK. Everything above this line is a read.
    assertWritable_(cfg.MASTER_SHEET_NAME);

    var now = new Date();
    master.getRange(plan.row, col_(read.map, cfg.COL_BADGE_ID)).setValue(plan.badgeId);

    // Bind Replacements by name and only if the column exists. It is not in
    // the required list on purpose: a copy of the master made before the
    // column was added must still be able to assign a card, rather than
    // refusing at the counter over a bookkeeping figure.
    var replacementsCol = read.map[normalize_(cfg.COL_REPLACEMENTS)];
    if (plan.isReplacement && replacementsCol) {
      master.getRange(plan.row, replacementsCol).setValue(plan.replacements);
    } else if (plan.isReplacement) {
      plan.replacementsWarning = 'No "' + cfg.COL_REPLACEMENTS + '" column in ' +
        cfg.MASTER_SHEET_NAME + ', so the replacement count was not updated. ' +
        'The BadgeAssignments tab still records it.';
    }

    // Two records, deliberately. AuditLog is "who did what", read when
    // something looks wrong. BadgeAssignments is the counter's badge record,
    // read by mergeBadgeSources_ every activation run to decide whether this
    // assignment or the card office's file is the more recent word on this
    // student's card -- so it needs its own timestamped row per assignment,
    // not a prose Detail string.
    appendRows_(BADGE_ASSIGNMENTS, BADGE_ASSIGNMENT_HEADERS, [{
      AssignedAt: now, StudentID: plan.studentId, BadgeID: plan.badgeId,
      PreviousBadgeID: plan.previousBadgeId,
      Replacement: plan.isReplacement, User: email
    }]);

    appendRows_('AuditLog', ['Timestamp', 'User', 'Action', 'StudentID', 'Detail'], [{
      Timestamp: now, User: email,
      Action: plan.isReplacement ? 'REPLACE_BADGE' : 'ASSIGN_BADGE',
      StudentID: plan.studentId,
      Detail: 'row ' + plan.row + ': badge "' + plan.previousBadgeId + '" -> "' +
        plan.badgeId + '"' +
        (plan.isReplacement ? ' (replacement #' + plan.replacements + ')' : ' (first card)')
    }]);

    return plan;
  });
}

/**
 * One student's card history: every replacement, most recent first.
 *
 * The Replacements column is a running total and answers "how many", which is
 * the question a fee or a limit would turn on. It cannot answer "when", or
 * "who issued it", or "what was the number before" -- and those are what get
 * asked when a student says they have been through three cards this term.
 */
function staffBadgeHistory(studentId) {
  currentStaff_();
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);
  var id = normalizeStudentId_(studentId);
  if (!id) return { studentId: '', assignments: [], replacements: 0 };

  var mine = readBadgeAssignmentRows_().filter(function (a) {
    return normalizeStudentId_(a.studentId) === id;
  });
  mine.sort(function (a, b) { return toTime_(b.assignedAt) - toTime_(a.assignedAt); });

  return {
    studentId: id,
    replacements: mine.filter(function (a) { return a.replacement; }).length,
    assignments: mine.map(function (a) {
      return {
        assignedAt: String(a.assignedAt), badgeId: a.badgeId,
        previousBadgeId: a.previousBadgeId,
        replacement: a.replacement, user: a.user
      };
    })
  };
}
