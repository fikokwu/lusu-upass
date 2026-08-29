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
 * Strip the opt-in marker from an EnrolType cell, leaving anything else. Pure.
 *
 * The cell is not ours alone — it carries other tokens, and 'Opt-Out Fee
 * Refunded' lives there too and must survive untouched, since it records a
 * refund rather than an entitlement. So the marker is removed rather than the
 * cell being blanked, and the leftover separators are tidied so a cell does
 * not end up reading ', , Something'.
 */
function clearOptInMarker_(text, pattern) {
  var s = String(text == null ? '' : text);
  if (!s.trim() || !pattern) return s.trim();

  var re;
  try {
    re = new RegExp(pattern, 'gi');
  } catch (e) {
    throw new Error('OPTIN_MARKER_PATTERN is not a valid regular expression: "' +
      pattern + '" (' + e.message + ').');
  }

  return s.replace(re, '')
    .replace(/\s*[,;/|]\s*[,;/|]\s*/g, ', ')   // collapse separators left adjacent
    .replace(/^[\s,;/|-]+|[\s,;/|-]+$/g, '')   // and any left dangling at the ends
    .replace(/\s{2,}/g, ' ')
    .trim();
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
    var cleaned = clearOptInMarker_(marker, cfg.OPTIN_MARKER_PATTERN);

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
    var read = readObjects_(master, [cfg.COL_STUDENT_ID, cfg.COL_OPTIN_FEE, cfg.COL_ENROL_TYPE]);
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
