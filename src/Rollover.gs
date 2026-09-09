/**
 * Annual rollover — the opt-in reset.
 *
 * Every student gets a grace period at the start of an academic year: last
 * year's opt-in keeps working while the new year's fees are being assessed, so
 * nobody is turned away at a farebox in the first weeks of September for a
 * charge the registrar has not applied yet. On 15 September the grace ends —
 * `Optin Fee` goes to zero and the opt-in marker comes off — and from then on
 * only a fee applied for THIS year keeps somebody riding.
 *
 * The grace period needs no code: the old value is simply still in the cell.
 * The date guard IS the grace period. What needs code is ending it.
 *
 * This is the most destructive thing in the system. It writes to the master,
 * it clears the ONLY record that a student paid at the LUSU counter — a
 * registrar file has never heard of `Optin Fee` and no ingest can put it back —
 * and it will take several hundred people off the bus at once. So:
 *
 *   - It is never automatic. checkOptInReset() alarms when it is due; a person
 *     runs it.
 *   - It previews by default and requires the exact row count to be typed
 *     back, the same shape as approveBlockedExport(). A number that no longer
 *     matches means the sheet moved under you and the run is refused.
 *   - Every cleared cell is written to OptInResetLog BEFORE the master is
 *     touched, with the old value. That log is the only way to answer "I paid
 *     in August, why am I off the bus" — so if it cannot be written, nothing
 *     is cleared.
 *   - It runs once per academic year, enforced from that same log.
 *
 * SLBUS is never touched. That is the registrar's levy, stamped from the
 * weekly file on every ingest, and zeroing it here would just be overwritten.
 */

var OPTIN_RESET_LOG = 'OptInResetLog';
var OPTIN_RESET_LOG_HEADERS =
  ['Timestamp', 'AcademicYear', 'StudentID', 'Row', 'FeeCleared', 'MarkerFrom', 'MarkerTo', 'User'];

/**
 * Is the reset due, and for which academic year? Pure.
 *
 * "Due" means we are on or past the cutoff within the current academic year.
 * Late is still due — if nobody runs it until October the grace has simply
 * over-run, and skipping the year would leave every lapsed opt-in riding until
 * the following September.
 */
function optInResetDue_(today, cfg) {
  var d = (today instanceof Date) ? today : new Date(today);
  var year = academicYearOf_(d, cfg.ACADEMIC_YEAR_START_MONTH);
  var month = cfg.OPTIN_RESET_MONTH || 9;
  var day = cfg.OPTIN_RESET_DAY || 15;

  // The cutoff always falls in the calendar year the academic year starts in,
  // for a September cutoff and an August start. Derived rather than assumed so
  // moving either date in config does not silently produce a cutoff in the
  // wrong calendar year.
  var startMonth = cfg.ACADEMIC_YEAR_START_MONTH || 8;
  var cutoff = new Date(month >= startMonth ? year : year + 1, month - 1, day);

  return { due: d.getTime() >= cutoff.getTime(), academicYear: year, cutoff: cutoff };
}

/**
 * What an expired opt-in becomes. Pure.
 *
 * NEVER BLANK, and that is the whole subtlety. When the cell was a list this
 * cut the marker out and left 'Auto Enrolled' behind, so the row still said
 * something. With one value per student, cutting the marker out leaves nothing
 * — and an empty EnrolType is exactly what deriveEnrolType_ overwrites, so the
 * next ingest would stamp 'Auto Enrolled' back onto every student whose grace
 * period had just expired and put them straight back on the bus. The reset
 * would have undone itself by Monday, silently.
 *
 * So it falls to what the levy says: 'Auto Enrolled' for a student the
 * registrar charges, 'Not Enrolled' for one they do not. Which is the truth
 * about them once their opt-in has expired, and is stable under the next
 * ingest because it is what that ingest would compute anyway.
 *
 * A cell that is not an opt-in at all is returned untouched — an approved
 * opt-out is not the reset's business.
 */
function expiredOptInBecomes_(text, slbus, cfg) {
  var s = String(text == null ? '' : text).trim();
  if (!hasOptInMarker_(s, cfg.OPTIN_MARKER_PATTERN)) return s;
  return deriveEnrolType_('', slbus, cfg) || cfg.ENROL_NOT_ENROLLED_TEXT;
}

/**
 * What the reset would clear. Pure: no reads, no writes.
 *
 * Only rows with a NON-ZERO opt-in fee are touched. A row already at zero
 * needs no write, and rewriting ten thousand cells that already say what we
 * want would cost the whole execution budget to change nothing.
 *
 * `paidThisYear` is the set of students whose latest counter action THIS
 * academic year was an opt-in, and they are skipped. Without it the reset
 * wipes exactly the people it should protect: the grace period runs to 15
 * September, so a student who pays at the desk on 1 September has a brand-new
 * opt-in sitting in the same cell as everybody's leftover, and nothing in the
 * cell itself distinguishes them. They would be charged and then taken off the
 * bus a fortnight later — the single worst outcome this job can produce.
 *
 * A dated ledger is the only thing that can tell those apart, which is why
 * opt-ins are recorded through the staff app rather than typed into the sheet.
 */
function planOptInReset_(rows, cfg, paidThisYear) {
  var out = [];
  var protectedIds = paidThisYear || {};
  (rows || []).forEach(function (r) {
    if (protectedIds[normalizeStudentId_(field_(r, cfg.COL_STUDENT_ID))]) return;
    var fee = field_(r, cfg.COL_OPTIN_FEE);
    var raw = String(fee == null ? '' : fee).trim();
    var marker = String(field_(r, cfg.COL_ENROL_TYPE) == null ? '' : field_(r, cfg.COL_ENROL_TYPE)).trim();
    var cleaned = expiredOptInBecomes_(marker, field_(r, cfg.COL_SLBUS), cfg);

    if (!isNonZeroFee_(fee) && cleaned === marker) return;

    out.push({
      _row: r._row,
      studentId: normalizeStudentId_(field_(r, cfg.COL_STUDENT_ID)),
      feeFrom: raw,
      markerFrom: marker,
      markerTo: cleaned
    });
  });
  return out;
}

/**
 * End the grace period for the current academic year.
 *
 * Call with no argument to see what it would do. Call again with the exact row
 * count it reported to actually do it — the same shape as
 * approveBlockedExport(), and for the same reason: this is the one moment in
 * the year when the stakes peak, so a person types the number they are
 * approving rather than clicking through a confirmation they have stopped
 * reading.
 */
function runOptInReset(confirmCount) {
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);
  var now = new Date();
  var due = optInResetDue_(now, cfg);

  return withLock_(function () {
    var already = optInResetAlreadyRun_(due.academicYear);
    if (already) {
      throw new Error('The opt-in reset for ' + due.academicYear + '-' +
        String(due.academicYear + 1).slice(2) + ' has already run (' + already +
        ' row(s) in ' + OPTIN_RESET_LOG + '). Running it twice would clear ' +
        'opt-ins taken since, which nothing can restore.');
    }

    var master = getMasterSheet_();
    // SLBUS is required, not incidental: expiredOptInBecomes_ reads it to decide
    // what an expired opt-in falls back to, so a renamed header here would
    // silently write 'Not Enrolled' over students the registrar does charge.
    var read = readObjects_(master, [cfg.COL_STUDENT_ID, cfg.COL_OPTIN_FEE,
                                     cfg.COL_ENROL_TYPE, cfg.COL_SLBUS]);
    var paidThisYear = currentYearOptInIds_(readOptInPayments_(), due.academicYear);
    var plan = planOptInReset_(read.rows, cfg, paidThisYear);
    var spared = Object.keys(paidThisYear).length;

    var head = 'Opt-in reset for ' + due.academicYear + '-' +
      String(due.academicYear + 1).slice(2) + ': ' + plan.length + ' row(s) would be cleared' +
      (spared ? ', ' + spared + ' spared (opted in during the grace period this year)' : '') + '.';

    if (!due.due) {
      var msg = head + '\n  NOT DUE until ' + due.cutoff.toDateString() +
        '. Until then last year\'s opt-in is the grace period and must keep working.';
      console.log(msg);
      return { due: false, count: plan.length, applied: 0, summary: msg };
    }

    if (confirmCount == null) {
      var preview = head +
        '\n  DRY RUN — nothing written. Re-run as runOptInReset(' + plan.length + ') to apply.' +
        '\n  This clears the ONLY record that these students paid at the counter. ' +
        'Every old value is written to ' + OPTIN_RESET_LOG + ' first.' +
        '\n  Expect the export circuit breaker to block the next build. That is correct.' +
        '\n  First 5: ' + plan.slice(0, 5).map(function (p) {
          return p.studentId + ' (row ' + p._row + ', ' + p.feeFrom + ')';
        }).join('; ');
      console.log(preview);
      return { due: true, count: plan.length, applied: 0, plan: plan, summary: preview };
    }

    if (Number(confirmCount) !== plan.length) {
      throw new Error('Refusing: you approved ' + confirmCount + ' row(s) but ' +
        plan.length + ' now qualify. The sheet changed since you looked. Re-run ' +
        'runOptInReset() with no argument and check the new number.');
    }

    if (!plan.length) {
      return { due: true, count: 0, applied: 0, summary: head + ' Nothing to do.' };
    }

    // THE INTERLOCK. Everything above this line is a read.
    assertWritable_(cfg.MASTER_SHEET_NAME);

    var user = String(Session.getEffectiveUser().getEmail() || 'unknown');

    // The log goes down FIRST and is flushed. If this throws, the master is
    // untouched and nobody has lost a record. The reverse order would leave
    // several hundred students with no evidence they ever paid.
    appendRows_(OPTIN_RESET_LOG, OPTIN_RESET_LOG_HEADERS, plan.map(function (p) {
      return {
        Timestamp: now, AcademicYear: due.academicYear, StudentID: p.studentId,
        Row: p._row, FeeCleared: p.feeFrom,
        MarkerFrom: p.markerFrom, MarkerTo: p.markerTo, User: user
      };
    }));
    SpreadsheetApp.flush();

    var feeCol = col_(read.map, cfg.COL_OPTIN_FEE);
    var enrolCol = col_(read.map, cfg.COL_ENROL_TYPE);
    var reset = cfg.OPTIN_RESET_VALUE;

    writeColumn_(master, feeCol, plan.map(function (p) {
      return { row: p._row, value: reset };
    }));
    writeColumn_(master, enrolCol, plan.filter(function (p) {
      return p.markerTo !== p.markerFrom;
    }).map(function (p) {
      return { row: p._row, value: p.markerTo };
    }));

    appendRows_('AuditLog', ['Timestamp', 'User', 'Action', 'StudentID', 'Detail'], [{
      Timestamp: now, User: user, Action: 'OPTIN_RESET', StudentID: '',
      Detail: due.academicYear + '-' + String(due.academicYear + 1).slice(2) + ': ' +
        plan.length + ' opt-in(s) cleared to "' + reset + '". Old values in ' + OPTIN_RESET_LOG + '.'
    }]);

    var summary = head + '\n  APPLIED. ' + plan.length + ' opt-in(s) cleared to "' +
      reset + '"; old values recorded in ' + OPTIN_RESET_LOG + '.' +
      '\n  Run runActivation() next, and expect the export breaker to block until ' +
      'somebody approves the new count.';
    console.log(summary);
    sendAlert_('Opt-in reset applied for ' + due.academicYear, summary, cfg);
    return { due: true, count: plan.length, applied: plan.length, summary: summary };
  });
}

/** How many rows the reset cleared for an academic year, or 0. */
function optInResetAlreadyRun_(academicYear) {
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName(OPTIN_RESET_LOG);
  if (!sheet || sheet.getLastRow() < 2) return 0;
  return readObjects_(sheet, OPTIN_RESET_LOG_HEADERS).rows.filter(function (r) {
    return parseMoney_(field_(r, 'AcademicYear')) === academicYear;
  }).length;
}

/**
 * Daily: alarm when the reset is due and has not been run.
 *
 * On its own trigger rather than folded into runPipeline, and it alarms rather
 * than acting. The failure mode without it is silence: the grace period simply
 * never ends, every lapsed opt-in from last year keeps riding, and nothing
 * anywhere reports a problem — the system looks perfectly healthy right up
 * until an auditor asks why last year's opt-ins are still active.
 */
function checkOptInReset() {
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);
  var now = new Date();
  var due = optInResetDue_(now, cfg);
  var label = due.academicYear + '-' + String(due.academicYear + 1).slice(2);

  if (!due.due) {
    var wait = 'Opt-in reset for ' + label + ' is not due until ' +
      due.cutoff.toDateString() + '. Last year\'s opt-ins are the grace period.';
    console.log(wait);
    return { due: false, done: false, summary: wait };
  }

  var done = optInResetAlreadyRun_(due.academicYear);
  if (done) {
    var ok = 'Opt-in reset for ' + label + ' ran already (' + done + ' row(s)).';
    console.log(ok);
    return { due: true, done: true, summary: ok };
  }

  var msg = 'The opt-in grace period for ' + label + ' ended on ' +
    due.cutoff.toDateString() + ' and the reset has NOT been run.\n\n' +
    'Until it is, every opt-in from last year is still treated as paid and those ' +
    'students are still being sent to Transit.\n\n' +
    'Run runOptInReset() from the Apps Script editor to see the count, then ' +
    'runOptInReset(<that count>) to apply it.';
  console.warn(msg);
  sendAlert_('Opt-in reset is overdue (' + label + ')', msg, cfg);
  return { due: true, done: false, summary: msg };
}

// --- One-off: collapse EnrolType to a single value --------------------------
//
// The column used to carry a comma-joined list -- 'Auto Enrolled, Opt-Out Fee
// Refunded' -- because the opt-in and opt-out paths appended to whatever was
// already there. A student holds ONE enrolment type, so those paths now
// replace the cell, and the rows written under the old model have to be
// brought into line.
//
// Run ONCE, after the code is pushed. Every write path already writes a single
// value, so a row touched at the counter migrates itself; this is for the rest.

var ENROL_MIGRATION_TAB = 'EnrolTypeMigration';
var ENROL_MIGRATION_HEADERS =
  ['Timestamp', 'StudentID', 'Row', 'Field', 'From', 'To', 'Why', 'By'];

/**
 * What one row becomes. Pure.
 *
 * ORDER IS THE WHOLE THING. Opt-out is tested first and wins outright: it is
 * the only token that can take a tuition-charged student off the bus, their
 * SLBUS is non-zero because the refund happens in tuition, and collapsing
 * 'Auto Enrolled, Opt-Out Fee Refunded' the other way would hand the row back
 * to the ingest and erase the refund on the next Monday.
 *
 * Then the counter's opt-in, then an entitlement somebody granted, and only
 * then the levy. Every one of those beats the levy because the levy is the one
 * fact we can always recompute.
 *
 * Campus is rescued BEFORE the collapse, not after: HUM101 and IAP exist only
 * at Thunder Bay, so the token has been standing in for a campus, and once the
 * cell holds one value an opted-out HUM101 student would fall to CAMPUS_BLANK.
 * Only a BLANK campus is filled -- a row saying HUM101 and ORIL is a
 * contradiction that ENROL_CAMPUS_CONFLICT reports for a human, and this must
 * not quietly resolve it.
 */
function planEnrolTypeMigration_(rows, cfg) {
  var changes = [];

  (rows || []).forEach(function (r) {
    var id = normalizeStudentId_(field_(r, cfg.COL_STUDENT_ID));
    var from = String(field_(r, cfg.COL_ENROL_TYPE) == null
      ? '' : field_(r, cfg.COL_ENROL_TYPE)).trim();
    if (!from) return;

    var campus = String(field_(r, cfg.COL_CAMPUS) == null
      ? '' : field_(r, cfg.COL_CAMPUS)).trim();
    var implied = campus ? '' : impliedCampus_(from, cfg);
    if (implied) {
      changes.push({ row: r._row, studentId: id, field: cfg.COL_CAMPUS,
                     from: campus, to: implied,
                     why: 'implied by "' + from + '", which exists only there' });
    }

    var to;
    var why;
    if (enrolMatches_(from, cfg.ENROL_OPTED_OUT)) {
      to = cfg.ENROL_OPTED_OUT_TEXT;
      why = 'approved opt-out beats everything';
    } else if (hasOptInMarker_(from, cfg.OPTIN_MARKER_PATTERN)) {
      to = cfg.OPTIN_MARKER_TEXT;
      why = 'paid at the counter';
    } else {
      var ent = (cfg.ENROL_MANUAL_VALUES || []).filter(function (v) {
        return enrolMatches_(from, [v]);
      })[0];
      if (ent) {
        to = ent;
        why = 'entitlement granted by a person';
      } else {
        to = deriveEnrolType_('', field_(r, cfg.COL_SLBUS), cfg) ||
             cfg.ENROL_NOT_ENROLLED_TEXT;
        why = 'nothing a person decided; follows the levy';
      }
    }

    if (normalize_(to) !== normalize_(from)) {
      changes.push({ row: r._row, studentId: id, field: cfg.COL_ENROL_TYPE,
                     from: from, to: to, why: why });
    }
  });

  return changes;
}

/**
 * Collapse every EnrolType cell to one value, and rescue the implied campuses.
 *
 * Preview by default. Apply with the exact count, the same contract as
 * runOptInReset() and runBadgeWriteThrough() -- a plan that moved since you
 * read it refuses rather than writing a number nobody saw.
 *
 * @param options {{ apply?: boolean, expect?: number }}
 */
function runEnrolTypeMigration(options) {
  var opts = options || {};
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);

  return withLock_(function () {
    var master = getMasterSheet_();
    var read = readObjects_(master, [cfg.COL_STUDENT_ID, cfg.COL_ENROL_TYPE,
                                     cfg.COL_CAMPUS, cfg.COL_SLBUS]);
    var changes = planEnrolTypeMigration_(read.rows, cfg);

    var enrol = changes.filter(function (c) { return c.field === cfg.COL_ENROL_TYPE; });
    var camp = changes.filter(function (c) { return c.field === cfg.COL_CAMPUS; });
    var shape = changes.length + ' change(s): ' + enrol.length + ' enrolment type(s), ' +
      camp.length + ' campus(es) rescued from a HUM101/IAP row that had none';

    if (!opts.apply) {
      var preview = 'EnrolType migration PREVIEW (master untouched) — ' + shape + '.\n' +
        (enrol.length
          ? '  First 5: ' + enrol.slice(0, 5).map(function (c) {
              return c.studentId + ' "' + c.from + '" -> "' + c.to + '" (' + c.why + ')';
            }).join('; ') + '\n'
          : '') +
        '  Apply with runEnrolTypeMigration({ apply: true, expect: ' +
        changes.length + ' }).';
      console.log(preview);
      return { applied: false, planned: changes.length, enrol: enrol.length,
               campus: camp.length, summary: preview };
    }

    if (Number(opts.expect) !== changes.length) {
      throw new Error('Refusing: you approved ' + opts.expect + ' change(s) but ' +
        changes.length + ' now qualify. The sheet moved since you read the preview. ' +
        'Re-run runEnrolTypeMigration() and check the new number.');
    }
    if (!changes.length) {
      return { applied: true, planned: 0, enrol: 0, campus: 0,
               summary: 'EnrolType migration: nothing to do.' };
    }

    // THE INTERLOCK. Everything above this line is a read.
    assertWritable_(cfg.MASTER_SHEET_NAME);

    // One batched write per column. Cell-by-cell over a 14,000-row master does
    // not finish inside the six-minute limit, and a run that dies half way
    // leaves the column in a state no log describes.
    [cfg.COL_ENROL_TYPE, cfg.COL_CAMPUS].forEach(function (name) {
      var mine = changes.filter(function (c) { return c.field === name; });
      if (!mine.length) return;
      var colIdx = col_(read.map, name);
      var range = master.getRange(2, colIdx, master.getLastRow() - 1, 1);
      var values = range.getValues();
      mine.forEach(function (c) { values[c.row - 2][0] = c.to; });
      range.setValues(values);
    });
    SpreadsheetApp.flush();

    var now = new Date();
    var who = String(Session.getEffectiveUser().getEmail() || 'unknown');
    appendRows_(ENROL_MIGRATION_TAB, ENROL_MIGRATION_HEADERS,
      changes.map(function (c) {
        return { Timestamp: now, StudentID: c.studentId, Row: c.row,
                 Field: c.field, From: c.from, To: c.to, Why: c.why, By: who };
      }));

    var summary = 'EnrolType migration APPLIED — ' + shape + '.\n' +
      '  Every change is in ' + ENROL_MIGRATION_TAB + ' with its previous value.\n' +
      '  Run runActivation() next: the active count must NOT move. If it does, ' +
      'this changed somebody\'s eligibility and should be reversed from that tab.';
    console.log(summary);
    return { applied: true, planned: changes.length, enrol: enrol.length,
             campus: camp.length, summary: summary };
  });
}

// --- Clearing opt-out markers nobody can account for ------------------------
//
// The master carries opt-out markers that no approval in this system produced.
// An approved opt-out is a REFUND somebody actually received, and the counter
// records it in OptInPayments with an amount, a reason and a date -- exactly
// the way a payment is recorded. So the ledger is the evidence: a marker with a
// dated OPT_OUT row behind it stands, and one with nothing behind it is a
// leftover, most likely last year's.
//
// This matters more than it looks. EnrolType now holds one value and an
// opt-out beats everything, so runEnrolTypeMigration() collapses those rows
// TOWARD the marker and makes it permanent -- and staffSetEnrolType refuses to
// touch an opted-out row, so staff cannot undo it from the app either. Run
// this BEFORE the migration or the leftovers become the answer.

var OPTOUT_CLEAR_TAB = 'OptOutClearLog';
var OPTOUT_CLEAR_HEADERS =
  ['Timestamp', 'AcademicYear', 'StudentID', 'Row', 'From', 'To', 'By'];

/**
 * Opt-out markers with no dated approval behind them. Pure.
 *
 * Cleared to what the levy says rather than to blank, for the same reason
 * expiredOptInBecomes_ does: an empty EnrolType is what the next ingest
 * overwrites, so blanking would just become 'Auto Enrolled' on Monday by a
 * route nobody chose.
 */
function planOptOutClear_(rows, cfg, grantedThisYear) {
  var granted = grantedThisYear || {};
  var out = [];

  (rows || []).forEach(function (r) {
    var from = String(field_(r, cfg.COL_ENROL_TYPE) == null
      ? '' : field_(r, cfg.COL_ENROL_TYPE)).trim();
    if (!enrolMatches_(from, cfg.ENROL_OPTED_OUT)) return;

    var id = normalizeStudentId_(field_(r, cfg.COL_STUDENT_ID));
    if (granted[id]) return;   // a refund this system recorded; leave it alone

    var to = deriveEnrolType_('', field_(r, cfg.COL_SLBUS), cfg) ||
             cfg.ENROL_NOT_ENROLLED_TEXT;
    if (normalize_(to) === normalize_(from)) return;

    out.push({ row: r._row, studentId: id, from: from, to: to });
  });

  return out;
}

/**
 * Clear opt-out markers the ledger cannot account for.
 *
 * Preview by default; apply with the exact count, the same contract as
 * runOptInReset() and runEnrolTypeMigration().
 *
 * READ THE PREVIEW. Every row it lists is a student who goes back on the bus,
 * and if any of them genuinely took a refund outside this system then clearing
 * their marker gives them a pass they were paid out of. The ledger cannot know
 * about an approval that never reached it -- that is precisely why this reports
 * before it writes.
 *
 * @param options {{ apply?: boolean, expect?: number }}
 */
function runClearStaleOptOuts(options) {
  var opts = options || {};
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);
  var year = academicYearOf_(new Date(), cfg.ACADEMIC_YEAR_START_MONTH);

  return withLock_(function () {
    var master = getMasterSheet_();
    var read = readObjects_(master, [cfg.COL_STUDENT_ID, cfg.COL_ENROL_TYPE,
                                     cfg.COL_SLBUS]);
    var granted = currentYearOptOutIds_(readOptInPayments_(), year);
    var plan = planOptOutClear_(read.rows, cfg, granted);

    var shape = plan.length + ' marker(s) with no ' + year + '-' +
      String(year + 1).slice(2) + ' approval behind them, ' +
      Object.keys(granted).length + ' kept (the ledger records the refund)';

    if (!opts.apply) {
      var preview = 'Stale opt-out clear PREVIEW (master untouched) — ' + shape + '.\n' +
        '  EVERY ONE OF THESE GOES BACK ON THE BUS. If any of them really took a ' +
        'refund outside this system, clearing it hands them a pass they were paid ' +
        'out of — the ledger cannot know about an approval that never reached it.\n' +
        (plan.length
          ? '  First 5: ' + plan.slice(0, 5).map(function (p) {
              return p.studentId + ' "' + p.from + '" -> "' + p.to + '"';
            }).join('; ') + '\n'
          : '') +
        '  Apply with runClearStaleOptOuts({ apply: true, expect: ' + plan.length + ' }).';
      console.log(preview);
      return { applied: false, planned: plan.length,
               kept: Object.keys(granted).length, summary: preview };
    }

    if (Number(opts.expect) !== plan.length) {
      throw new Error('Refusing: you approved ' + opts.expect + ' row(s) but ' +
        plan.length + ' now qualify. Re-run runClearStaleOptOuts() and check the ' +
        'new number.');
    }
    if (!plan.length) {
      return { applied: true, planned: 0, kept: Object.keys(granted).length,
               summary: 'Stale opt-out clear: nothing to do.' };
    }

    // THE INTERLOCK. Everything above this line is a read.
    assertWritable_(cfg.MASTER_SHEET_NAME);

    var now = new Date();
    var who = String(Session.getEffectiveUser().getEmail() || 'unknown');

    // The log lands FIRST, like the reset's. It is the only record of what the
    // marker used to say, so if it cannot be written nothing is cleared.
    appendRows_(OPTOUT_CLEAR_TAB, OPTOUT_CLEAR_HEADERS, plan.map(function (p) {
      return { Timestamp: now, AcademicYear: year, StudentID: p.studentId,
               Row: p.row, From: p.from, To: p.to, By: who };
    }));
    SpreadsheetApp.flush();

    var colIdx = col_(read.map, cfg.COL_ENROL_TYPE);
    var range = master.getRange(2, colIdx, master.getLastRow() - 1, 1);
    var values = range.getValues();
    plan.forEach(function (p) { values[p.row - 2][0] = p.to; });
    range.setValues(values);
    SpreadsheetApp.flush();

    var summary = 'Stale opt-out clear APPLIED — ' + shape + '.\n' +
      '  Previous values are in ' + OPTOUT_CLEAR_TAB + '.\n' +
      '  Run runActivation() next: the active count SHOULD rise by roughly this ' +
      'many, less anyone still missing a card, a fee or a Thunder Bay campus.';
    console.log(summary);
    return { applied: true, planned: plan.length,
             kept: Object.keys(granted).length, summary: summary };
  });
}
