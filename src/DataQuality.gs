/**
 * Data-quality scanning.
 *
 * The master list has real, measurable drift. In the staging copy: Campus is
 * blank on 173 of 371 rows, one row has 'F' in Campus, another has 'TBAY' in
 * Status, and a badge number (41998) sits in the EnrolType column. There is a
 * fourth campus value ('KENO') nobody documented.
 *
 * This matters because the export filters on Campus === 'TBAY'. Applied
 * naively, a blank campus is silently excluded -- so a student who has paid and
 * holds a card simply never reaches Transit, and nothing anywhere says why.
 *
 * The rule this file enforces: anything ambiguous is REPORTED, never silently
 * dropped. Scanning is read-only; results go to our own DataQuality tab.
 */

var DQ_HEADERS = ['Timestamp', 'StudentID', 'Issue', 'Severity', 'Detail', 'Resolved'];

var DQ_ISSUES = {
  BLANK_STUDENT_ID:    'BLANK_STUDENT_ID',
  DUPLICATE_STUDENT_ID:'DUPLICATE_STUDENT_ID',
  BLANK_CAMPUS:        'BLANK_CAMPUS',
  UNKNOWN_CAMPUS:      'UNKNOWN_CAMPUS',
  STATUS_HOLDS_CAMPUS: 'STATUS_HOLDS_CAMPUS',
  BADGE_IN_ENROLTYPE:  'BADGE_IN_ENROLTYPE',
  IMPLAUSIBLE_BADGE:   'IMPLAUSIBLE_BADGE',
  SHORT_BADGE:         'SHORT_BADGE',
  DUPLICATE_BADGE:     'DUPLICATE_BADGE',
  PAID_NO_BADGE:       'PAID_NO_BADGE',
  SLBUS_ON_NON_TBAY:   'SLBUS_ON_NON_TBAY',
  SLBUO_ON_TBAY:       'SLBUO_ON_TBAY',
  NEGATIVE_FEE:        'NEGATIVE_FEE',
  UNKNOWN_ENROL_TYPE:  'UNKNOWN_ENROL_TYPE',
  ENROL_CAMPUS_CONFLICT: 'ENROL_CAMPUS_CONFLICT'
};

/**
 * Pure scan over rows from readObjects_. Returns issue objects; writes nothing.
 * Kept free of Apps Script APIs so it can be unit-tested.
 */
function scanRows_(rows, cfg) {
  var issues = [];
  var seenStudent = {};
  var seenBadge = {};

  function add(studentId, issue, severity, detail) {
    issues.push({ StudentID: studentId, Issue: issue, Severity: severity, Detail: detail });
  }

  rows.forEach(function (r) {
    var rawId  = field_(r, cfg.COL_STUDENT_ID);
    var id     = normalizeStudentId_(rawId);
    var campus = String(field_(r, cfg.COL_CAMPUS) == null ? '' : field_(r, cfg.COL_CAMPUS)).trim();
    var status = String(field_(r, cfg.COL_STATUS) == null ? '' : field_(r, cfg.COL_STATUS)).trim();
    var enrol  = String(field_(r, cfg.COL_ENROL_TYPE) == null ? '' : field_(r, cfg.COL_ENROL_TYPE)).trim();
    var badge  = String(field_(r, cfg.COL_BADGE_ID) == null ? '' : field_(r, cfg.COL_BADGE_ID)).trim();
    var slbus  = parseMoney_(field_(r, cfg.COL_SLBUS));
    var slbuo  = parseMoney_(field_(r, cfg.COL_SLBUO));
    var where  = 'row ' + r._row;

    if (!id) {
      add('', DQ_ISSUES.BLANK_STUDENT_ID, 'block', where + ': no usable student ID (raw: "' + rawId + '")');
      return; // nothing else is meaningful without an ID
    }

    // Zero-padding means '0002348' and '2348' are the same student. The legacy
    // ingest compared raw strings and would happily create both.
    if (seenStudent[id]) {
      add(id, DQ_ISSUES.DUPLICATE_STUDENT_ID, 'block',
        where + ': student ID already seen at row ' + seenStudent[id] +
        ' (raw forms may differ by zero-padding)');
    } else {
      seenStudent[id] = r._row;
    }

    // --- Campus: the export filter depends on this ---
    if (!campus) {
      add(id, DQ_ISSUES.BLANK_CAMPUS, 'block',
        where + ': Campus is blank, so eligibility for Thunder Bay Transit cannot be determined');
    } else if (cfg.KNOWN_CAMPUSES.indexOf(campus) === -1) {
      add(id, DQ_ISSUES.UNKNOWN_CAMPUS, 'block',
        where + ': Campus "' + campus + '" is not one of ' + cfg.KNOWN_CAMPUSES.join('/'));
    }

    // Column drift: a campus token sitting in Status means the row is shifted.
    if (status && cfg.KNOWN_CAMPUSES.indexOf(status) !== -1) {
      add(id, DQ_ISSUES.STATUS_HOLDS_CAMPUS, 'block',
        where + ': Status holds "' + status + '", which is a campus -- this row looks shifted');
    }

    // A badge number filed into EnrolType (observed: 41998).
    if (enrol && isPlausibleBadgeId_(enrol, cfg.MIN_BADGE_DIGITS, cfg.MAX_BADGE_DIGITS)) {
      add(id, DQ_ISSUES.BADGE_IN_ENROLTYPE, 'block',
        where + ': EnrolType holds "' + enrol + '", which looks like a badge number');
    }

    // An EnrolType value nothing recognises.
    //
    // The column decides who rides — the entitlements ride with no fee at all,
    // and the opt-out markers take a fee-paying student off the bus — so a
    // value the rule does not recognise is silently inert. The student then
    // sits in whatever state their fee columns imply, which for an opted-out
    // student means still riding.
    //
    // Bulk edits are how this happens. A find-and-replace without "match
    // entire cell contents" turns an already-correct 'Auto Enrolled' into
    // 'Auto Enrolleded', and nothing else in the system would ever mention it.
    if (enrol) {
      // Old spellings count as known: ENROL_ALIASES migrates them on the next
      // ingest, so flagging them would be noise that resolves itself.
      var known = (cfg.ENROL_TYPES || [])
        .concat((cfg.ENROL_ALIASES || []).map(function (a) { return a.from; }))
        .map(normalize_);
      var unknown = enrolTokens_(enrol).filter(function (t) {
        return known.indexOf(normalize_(t)) === -1;
      });
      // A badge number in here is already reported above, with a better message.
      if (unknown.length && !isPlausibleBadgeId_(enrol, cfg.MIN_BADGE_DIGITS, cfg.MAX_BADGE_DIGITS)) {
        add(id, DQ_ISSUES.UNKNOWN_ENROL_TYPE, 'review',
          where + ': EnrolType holds ' + unknown.map(function (u) {
            return '"' + u + '"';
          }).join(', ') + ', which is not one of ' + (cfg.ENROL_TYPES || []).join(' | ') +
          '. The activation rule cannot act on it, so this row is decided by its ' +
          'fee columns alone.');
      }
    }

    // An entitlement that only exists at one campus, on a row recorded at a
    // different one. One of the two is wrong, and the activation rule will not
    // guess: it fills a blank campus from the entitlement but never overrules
    // a recorded one, because resolving this towards Thunder Bay would put an
    // Orillia student on a Thunder Bay bus on the strength of a typo.
    if (enrol && campus) {
      var implied = impliedCampus_(enrol, cfg);
      if (implied && normalize_(implied) !== normalize_(campus)) {
        add(id, DQ_ISSUES.ENROL_CAMPUS_CONFLICT, 'block',
          where + ': EnrolType "' + enrol + '" only exists at ' + implied +
          ', but Campus says "' + campus + '". One of the two is wrong. The ' +
          'recorded campus stands until somebody fixes it, so this student is ' +
          'being treated as ' + campus + '.');
      }
    }

    // --- Badge sanity ---
    if (badge) {
      if (!isPlausibleBadgeId_(badge, cfg.MIN_BADGE_DIGITS, cfg.MAX_BADGE_DIGITS)) {
        add(id, DQ_ISSUES.IMPLAUSIBLE_BADGE, 'block',
          where + ': badge "' + badge + '" is not ' + cfg.MIN_BADGE_DIGITS + '-' +
          cfg.MAX_BADGE_DIGITS + ' digits and would be rejected by the export');
      } else if (String(badge).length < (cfg.SHORT_BADGE_DIGITS || 5)) {
        // Not refused — MIN_BADGE_DIGITS accepts these because the card office
        // really does issue them. Reported because a 2-digit value sitting
        // among five-digit ones is also what a stripped leading zero looks
        // like, and the two are indistinguishable from the value alone.
        add(id, DQ_ISSUES.SHORT_BADGE, 'warn',
          where + ': badge "' + badge + '" is only ' + String(badge).length +
          ' digits. Accepted, but confirm with the card office that it is not ' +
          'a longer number with its leading zeros stripped.');
      } else if (seenBadge[badge]) {
        add(id, DQ_ISSUES.DUPLICATE_BADGE, 'block',
          where + ': badge ' + badge + ' is also on row ' + seenBadge[badge] +
          ' -- two students cannot share one card');
      } else {
        seenBadge[badge] = r._row;
      }
    }

    // --- Fee vs campus coherence ---
    // SLBUS is the Thunder Bay levy, SLBUO the Orillia one. They should agree
    // with Campus; disagreement points at a bad registrar mapping.
    if (slbus !== 0 && campus && cfg.EXPORT_CAMPUSES.indexOf(campus) === -1) {
      add(id, DQ_ISSUES.SLBUS_ON_NON_TBAY, 'warn',
        where + ': Thunder Bay levy (SLBUS ' + slbus + ') charged to a ' + campus + ' student');
    }
    if (slbuo !== 0 && cfg.EXPORT_CAMPUSES.indexOf(campus) !== -1) {
      add(id, DQ_ISSUES.SLBUO_ON_TBAY, 'warn',
        where + ': Orillia levy (SLBUO ' + slbuo + ') charged to a ' + campus + ' student');
    }

    // A negative fee is a refund. Activation treats any non-zero fee as
    // applied, so without this flag a refunded student would silently stay on
    // the bus. Surface it for a human rather than guessing the intent.
    cfg.QUALIFYING_FEE_COLUMNS.forEach(function (c) {
      var amt = parseMoney_(field_(r, c));
      if (amt < 0) {
        add(id, DQ_ISSUES.NEGATIVE_FEE, 'action',
          where + ': ' + c + ' is negative (' + amt + '), which looks like a refund. ' +
          'It still counts as a non-zero fee and will keep this student active -- ' +
          'zero the cell or deactivate manually if that is wrong.');
      }
    });

    // --- The business case for this whole project ---
    // Paid, eligible, but no card: cannot ride. Currently 33 students.
    var paid = cfg.QUALIFYING_FEE_COLUMNS.some(function (c) {
      return isNonZeroFee_(field_(r, c));
    });
    if (paid && !badge && cfg.EXPORT_CAMPUSES.indexOf(campus) !== -1) {
      add(id, DQ_ISSUES.PAID_NO_BADGE, 'action',
        where + ': qualifying fee paid but no badge on file -- this student cannot board a bus');
    }
  });

  return issues;
}

/** Group issues by type, for a readable summary. */
function summariseIssues_(issues) {
  var counts = {};
  issues.forEach(function (i) { counts[i.Issue] = (counts[i.Issue] || 0) + 1; });
  return counts;
}

/**
 * Read the master (READ-ONLY) and write findings to the DataQuality tab.
 * Never touches the master itself.
 */
function runDataQualityScan() {
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);
  var master = getMasterSheet_();

  var required = [
    cfg.COL_STUDENT_ID, cfg.COL_SLBUS, cfg.COL_SLBUO,
    cfg.COL_STATUS, cfg.COL_CAMPUS, cfg.COL_BADGE_ID
  ];
  var read = readObjects_(master, required);
  var issues = scanRows_(read.rows, cfg);
  var counts = summariseIssues_(issues);

  var now = new Date();
  var records = issues.map(function (i) {
    return {
      Timestamp: now, StudentID: i.StudentID, Issue: i.Issue,
      Severity: i.Severity, Detail: i.Detail, Resolved: ''
    };
  });

  // Rewrite rather than append, so the tab always reflects current reality:
  // an issue somebody has fixed disappears instead of sitting next to its own
  // correction, and the row count is the number of open problems.
  replaceRows_('DataQuality', DQ_HEADERS, records);

  var summary = 'Data-quality scan: ' + read.rows.length + ' rows, ' +
    issues.length + ' issue(s).\n' +
    Object.keys(counts).sort().map(function (k) { return '  ' + k + ': ' + counts[k]; }).join('\n');
  console.log(summary);
  return { scanned: read.rows.length, issues: issues.length, counts: counts, summary: summary };
}

/**
 * Why the master and the card feed disagree. Read-only; writes nothing.
 *
 * matchBadges_ reports seven thousand "replacements" against four unchanged on
 * every ingest, which is not seven thousand reissues overnight -- the two are
 * not comparing equal. This says exactly how they differ, on the live data,
 * without waiting for tomorrow's file.
 *
 * Types and JSON forms because '39070', 39070 and ' 39070' are the same three
 * characters in a log line and three different values in a comparison.
 */
function diagnoseBadgeMismatch() {
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);
  var master = readObjects_(getMasterSheet_(), [cfg.COL_STUDENT_ID, cfg.COL_BADGE_ID]);

  var byId = {};
  master.rows.forEach(function (m) {
    var id = normalizeStudentId_(field_(m, cfg.COL_STUDENT_ID));
    if (id && !byId[id]) byId[id] = m;
  });

  var feed = readBadgeFeedEntries_();
  // Whether a divergence came through the staff app matters: a counter
  // assignment has a dated BadgeAssignments row and wins on recency, while a
  // cell edited straight into the sheet has no standing in the merge at all
  // and gets overwritten by the feed's older value.
  var assigned = {};
  readBadgeAssignmentRows_().forEach(function (a) {
    var id = normalizeStudentId_(a.studentId);
    if (id) assigned[id] = a;
  });
  var same = 0, differ = 0, masterBlank = 0, noRow = 0;
  var samples = [];
  var typeCounts = {};

  feed.forEach(function (f) {
    var id = normalizeStudentId_(f.studentId);
    var m = byId[id];
    if (!m) { noRow++; return; }

    var raw = field_(m, cfg.COL_BADGE_ID);
    var cur = String(raw == null ? '' : raw).trim();
    var fed = String(f.badgeId == null ? '' : f.badgeId).trim();

    var key = typeof raw + ' vs ' + typeof f.badgeId;
    typeCounts[key] = (typeCounts[key] || 0) + 1;

    if (!cur) { masterBlank++; return; }
    if (cur === fed) { same++; return; }
    differ++;
    if (samples.length < 8) {
      var a = assigned[id];
      samples.push(id + ': master=' + cur + ' feed=' + fed +
        (a ? ' — COUNTER assigned ' + a.badgeId + ' at ' + a.assignedAt
           : ' — no BadgeAssignments row (edited in the sheet?)'));
    }
  });

  // THE ONES ALREADY LOST, which the comparison above cannot show. Once the
  // feed outranks a counter assignment, the write-through copies the feed's
  // value into the master -- so master and feed agree again and the assignment
  // that was overwritten leaves no trace in a master-vs-feed diff. Counting
  // BadgeAssignments the master no longer reflects is the only way to see them.
  var byFeed = {}, feedAt = {};
  feed.forEach(function (f) {
    var id = normalizeStudentId_(f.studentId);
    if (id) {
      byFeed[id] = String(f.badgeId == null ? '' : f.badgeId).trim();
      feedAt[id] = f.receivedAt;
    }
  });

  var lost = [], honoured = 0, gone = 0;
  Object.keys(assigned).forEach(function (id) {
    var a = assigned[id];
    var want = String(a.badgeId == null ? '' : a.badgeId).trim();
    var m = byId[id];
    if (!m) { gone++; return; }
    var cur = String(field_(m, cfg.COL_BADGE_ID) == null ? '' : field_(m, cfg.COL_BADGE_ID)).trim();
    if (cur === want) { honoured++; return; }
    var fe = feedAt[id];
    lost.push(id + ': counter ' + want + ' @ ' + a.assignedAt +
      ' (' + toTime_(a.assignedAt) + ')' +
      ' | feed ' + (byFeed[id] || '-') + ' @ ' + (fe === undefined ? 'NO FEED ROW' : fe) +
      ' (' + toTime_(fe) + ')' +
      ' | master ' + cur +
      ' -> ' + (toTime_(fe) >= toTime_(a.assignedAt) ? 'FEED wins' : 'COUNTER should win'));
  });

  var tz = '(unknown)';
  try {
    tz = 'script ' + Session.getScriptTimeZone() +
         ', spreadsheet ' + getSpreadsheet_().getSpreadsheetTimeZone();
  } catch (e) { tz = 'could not read: ' + e.message; }

  var text = 'Timezones: ' + tz + '\n' +
    'Counter assignments: ' + Object.keys(assigned).length + ' total, ' +
    honoured + ' still honoured by the master, ' + lost.length +
    ' OVERWRITTEN, ' + gone + ' whose master row is missing\n' +
    (lost.length ? '  overwritten:\n    ' + lost.slice(0, 15).join('\n    ') +
      (lost.length > 15 ? '\n    ...and ' + (lost.length - 15) + ' more' : '') + '\n' : '') +
    'Badge comparison against ' + feed.length + ' feed entries:\n' +
    '  identical: ' + same + '\n' +
    '  DIFFERENT: ' + differ + '\n' +
    '  master blank: ' + masterBlank + '\n' +
    '  no master row: ' + noRow + '\n' +
    '  value types seen: ' + JSON.stringify(typeCounts) +
    ' (they trim to the same characters, so this is not the problem)\n' +
    (samples.length ? '  samples:\n    ' + samples.join('\n    ') : '  no differences to sample');
  console.log(text);
  return text;
}
