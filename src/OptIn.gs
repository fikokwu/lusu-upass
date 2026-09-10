/**
 * Opt-in and opt-out, recorded at the counter.
 *
 * WHY THIS IS NOT A SPREADSHEET EDIT
 *
 * Editing `Optin Fee` by hand needs edit access to the master, which is the
 * same access as `SLBUS`, `Campus` and `UPASSID`. That is how a number gets
 * typed into SLBUS to make somebody active — the exact thing the registrar
 * price stamp exists to overwrite. It is also where the currency mess came
 * from: the live sheet holds 'CA$282.00', ' CA$ 282.00 ' and one bare '282',
 * and in raw JavaScript ' CA$ 282.00 ' > 0 is false, which read every opt-in
 * student as unpaid.
 *
 * Going through here instead gives four things a cell edit cannot:
 *
 *   - ONE format. parseMoney_ validates the input and the cell is written in
 *     the master's own currency format every time.
 *   - AN AUTHOR AND A DATE. Who took the money, when, how, and against what
 *     reference. A cell records none of that, so "I paid at the desk in
 *     September" has nothing to check it against.
 *   - AN ACADEMIC YEAR. The 15 September reset clears last year's opt-ins.
 *     Without a dated record it cannot tell a payment made for THIS year from
 *     a leftover, and would wipe a student who paid three days ago.
 *   - NO ACTIVE FLAG. There is deliberately no activate/deactivate switch.
 *     Activation is computed from the rule and always carries a reason;
 *     a boolean somebody flipped carries none, and the next runActivation()
 *     would either revert it or silently outrank the rule.
 *
 * Both paths write the master and are therefore gated by assertWritable_.
 */

var OPTIN_PAYMENTS = 'OptInPayments';
var OPTIN_PAYMENT_HEADERS = [
  'Timestamp', 'AcademicYear', 'StudentID', 'Action', 'Amount', 'Method',
  'Reference', 'FeeFrom', 'FeeTo', 'User', 'Note'
];

var OPTIN_ACTIONS = { OPT_IN: 'OPT_IN', OPT_OUT: 'OPT_OUT' };

/**
 * Check an opt-in before anything is written. Pure.
 *
 * The amount ceiling is an INPUT guard, not an activation rule. Eligibility is
 * still "not zero, whatever it was worth" — rates change yearly and anything
 * keyed to a magnitude breaks silently when they do. This only catches a
 * fat-fingered 28200 before it reaches a cell that nobody reads again.
 */
function validateOptIn_(studentId, amount, method, rows, cfg) {
  var id = normalizeStudentId_(studentId);
  if (!id) throw new Error('No student ID given.');

  var value = parseMoney_(amount);
  if (value === 0) {
    throw new Error('"' + amount + '" is not an amount. To reverse an opt-in, ' +
      'record an opt-out instead — that keeps the refund on the record.');
  }
  if (value < 0) {
    throw new Error('A negative amount is a refund, not an opt-in. Record an ' +
      'opt-out so the reason is captured with it.');
  }
  var ceiling = cfg.OPTIN_MAX_AMOUNT || 1000;
  if (value > ceiling) {
    throw new Error('$' + value + ' is above the $' + ceiling + ' sanity ceiling. ' +
      'If that is genuinely right, raise OPTIN_MAX_AMOUNT — it is a typo guard, ' +
      'not the eligibility rule.');
  }
  if (!String(method == null ? '' : method).trim()) {
    throw new Error('Record how it was paid. "I paid at the desk" is unanswerable ' +
      'without it.');
  }

  var target = null;
  rows.forEach(function (r) {
    if (!target && normalizeStudentId_(field_(r, cfg.COL_STUDENT_ID)) === id) target = r;
  });
  if (!target) throw new Error('Student ' + id + ' is not in the master list.');

  // Paid onto the student's TUITION rather than into our till: that is the
  // registrar's levy arriving by another route, so it goes in SLBUS and the
  // enrolment type is the derived 'Auto Enrolled'. Recording it as an Optin Fee
  // would double-count the same money in two columns once the weekly file
  // returns the charge.
  var onTuition = (cfg.OPTIN_TUITION_METHODS || []).some(function (m) {
    return normalize_(m) === normalize_(method);
  });

  var feeColumn = onTuition ? cfg.COL_SLBUS : cfg.COL_OPTIN_FEE;
  var feeFrom = String(field_(target, feeColumn) == null
    ? '' : field_(target, feeColumn)).trim();
  var markerFrom = String(field_(target, cfg.COL_ENROL_TYPE) == null
    ? '' : field_(target, cfg.COL_ENROL_TYPE)).trim();

  // Paying at the office is the way BACK from an approved opt-out, and with one
  // value per student the payment simply becomes the enrolment type. No strip,
  // no append: leaving the old marker beside it would let a student's own
  // history refuse the payment they just made, and the row would read as
  // opted-out and paid at the same time.
  //
  // The 'Auto Enrolled' token this used to preserve is not lost. That fact is
  // the REGISTRAR'S — it means SLBUS is non-zero — and it is read straight off
  // SLBUS wherever it is needed, which is more reliable than a token in a cell
  // a human can edit.
  var markerTo = onTuition ? cfg.ENROL_AUTO_TEXT : cfg.OPTIN_MARKER_TEXT;

  return {
    row: target._row, studentId: id, value: value,
    feeFrom: feeFrom,
    // The NUMBER, not a formatted string. The column is currency-typed, so
    // writing 'CA$316.00' into it lands a text cell that Sheets marks invalid.
    // Formatting is the column's job; ours is the amount.
    onTuition: onTuition,
    // Which COLUMN the amount lands in. Optin Fee is ours; SLBUS is the
    // registrar's and only a tuition charge belongs there.
    feeColumn: feeColumn,
    feeTo: value,
    markerFrom: markerFrom,
    markerTo: markerTo,
    wasOptedOut: enrolMatches_(markerFrom, cfg.ENROL_OPTED_OUT),
    alreadyPaid: isNonZeroFee_(feeFrom)
  };
}

/**
 * Remove named EnrolType values from a cell, leaving the rest. Pure.
 *
 * The column carries several tokens at once — 'Auto Enrol, Opt-Out Fee
 * Refunded' — and only the named one comes out. Blanking the cell would
 * destroy the record that the student is tuition-charged in the first place.
 */
function stripEnrolValues_(text, values) {
  var out = String(text == null ? '' : text);
  (values || []).forEach(function (v) {
    var needle = String(v).trim();
    if (!needle) return;
    var escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    out = out.replace(new RegExp(escaped, 'gi'), '');
  });
  return out
    .replace(/\s*[,;/|]\s*[,;/|]\s*/g, ', ')
    .replace(/^[\s,;/|-]+|[\s,;/|-]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** Check an opt-out. Pure. */
function validateOptOut_(studentId, reason, rows, cfg) {
  var id = normalizeStudentId_(studentId);
  if (!id) throw new Error('No student ID given.');
  if (!String(reason == null ? '' : reason).trim()) {
    throw new Error('Give a reason. This removes a student from the bus, and the ' +
      'reason is the only thing that explains it afterwards.');
  }

  var target = null;
  rows.forEach(function (r) {
    if (!target && normalizeStudentId_(field_(r, cfg.COL_STUDENT_ID)) === id) target = r;
  });
  if (!target) throw new Error('Student ' + id + ' is not in the master list.');

  // An opt-out only ever clears the fee WE own. SLBUS belongs to the
  // registrar and is never written from the counter.
  var feeColumn = cfg.COL_OPTIN_FEE;
  var feeFrom = String(field_(target, feeColumn) == null
    ? '' : field_(target, feeColumn)).trim();
  var markerFrom = String(field_(target, cfg.COL_ENROL_TYPE) == null
    ? '' : field_(target, cfg.COL_ENROL_TYPE)).trim();
  var onLevy = isNonZeroFee_(field_(target, cfg.COL_SLBUS));

  if (enrolMatches_(markerFrom, cfg.ENROL_OPTED_OUT)) {
    throw new Error('Student ' + id + ' is already opted out ("' + markerFrom + '").');
  }
  if (!isNonZeroFee_(feeFrom) && !onLevy) {
    throw new Error('Student ' + id + ' has no U-Pass fee to opt out of — neither ' +
      'a tuition levy nor an opt-in payment. They are not on the bus already.');
  }

  // TWO DIFFERENT ACTIONS WEARING ONE NAME.
  //
  // A student charged through TUITION cannot have SLBUS cleared here: the
  // registrar owns that column and stamps it back from the weekly file on
  // every ingest, so a write would be reverted within the week. The approved
  // opt-out is recorded in EnrolType instead, and activationDecision_ reads it
  // — that marker is the only thing that actually takes them off the bus.
  //
  // A student who paid at the COUNTER has an Optin Fee that we do own, so that
  // is zeroed.
  //
  // A student with both gets both, and both are still recorded — the fee going
  // to zero is one, the enrolment type is the other. What is no longer done is
  // carrying two enrolment types at once: a student holds one, and after an
  // approved opt-out it is the opt-out.
  //
  // Off the levy the cell falls back to what the levy says rather than to
  // blank, because a blank is re-stamped by the next ingest anyway.
  var markerTo = onLevy
    ? cfg.ENROL_OPTED_OUT_TEXT
    : (deriveEnrolType_('', field_(target, cfg.COL_SLBUS), cfg) ||
       cfg.ENROL_NOT_ENROLLED_TEXT);

  return {
    row: target._row, studentId: id, feeFrom: feeFrom,
    feeTo: isNonZeroFee_(feeFrom) ? cfg.OPTIN_RESET_VALUE : feeFrom,
    clearsFee: isNonZeroFee_(feeFrom),
    onLevy: onLevy,
    markerFrom: markerFrom,
    markerTo: markerTo
  };
}

/**
 * Does this EnrolType cell record an opt-in taken at the counter? Pure.
 *
 * Replaces addOptInMarker_, which appended the marker to whatever was already
 * in the cell. Nothing appends any more: a student holds one enrolment type, so
 * recording an opt-in writes OPTIN_MARKER_TEXT and that is the whole cell.
 *
 * Still pattern-based rather than an equality test, because the pattern also
 * has to recognise what is ALREADY in the sheet — 'Opt in', 'opt-in fee' and
 * the rest of the spellings that accumulated before this app existed.
 */
function hasOptInMarker_(text, pattern) {
  var s = String(text == null ? '' : text).trim();
  if (!s) return false;
  try {
    return new RegExp(pattern, 'i').test(s);
  } catch (e) {
    // A bad pattern is the reset's problem to report, not this one's.
    return false;
  }
}

/** Money in the master's own format, so the column stays uniform. */
function formatMoney_(value, prefix) {
  return String(prefix == null ? 'CA$' : prefix) + Number(value).toFixed(2);
}

// --- Server endpoints called by the page ----------------------------------

/**
 * Record an opt-in payment taken at the counter.
 *
 * This is how a student is activated. There is no separate "activate" action:
 * the fee goes non-zero, the rule sees it, and the reason a student is active
 * is the true one rather than one somebody asserted.
 */
function staffRecordOptIn(studentId, amount, method, reference, note) {
  var email = currentStaff_();
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);

  return withLock_(function () {
    var master = getMasterSheet_();
    // One student's row, located through the cached index and read fresh —
    // reading all fourteen thousand to write one cell cost three seconds at
    // the counter. findMasterRows_ binds every column, so SLBUS and the rest
    // are still bound by name and a rename still fails loudly.
    var found = findMasterRows_(master, String(studentId), cfg);
    var read = { map: found.map };
    var plan = validateOptIn_(studentId, amount, method, found.rows, cfg);

    // THE INTERLOCK. Everything above this line is a read.
    assertWritable_(cfg.MASTER_SHEET_NAME);

    var now = new Date();
    var year = academicYearOf_(now, cfg.ACADEMIC_YEAR_START_MONTH);
    var markerTo = plan.markerTo;

    // The ledger lands FIRST and is flushed. It is what the September reset
    // reads to tell a payment made for THIS year from last year's leftover, and
    // what answers "I paid at the desk" months later. A master cell written
    // without it is a payment with no record.
    appendRows_(OPTIN_PAYMENTS, OPTIN_PAYMENT_HEADERS, [{
      Timestamp: now, AcademicYear: year, StudentID: plan.studentId,
      Action: OPTIN_ACTIONS.OPT_IN, Amount: plan.value,
      Method: String(method).trim(), Reference: String(reference == null ? '' : reference).trim(),
      FeeFrom: plan.feeFrom, FeeTo: plan.feeTo, User: email,
      Note: String(note == null ? '' : note).trim()
    }]);
    SpreadsheetApp.flush();

    master.getRange(plan.row, col_(read.map, plan.feeColumn)).setValue(plan.feeTo);
    if (markerTo !== plan.markerFrom) {
      master.getRange(plan.row, col_(read.map, cfg.COL_ENROL_TYPE)).setValue(markerTo);
    }

    appendRows_('AuditLog', ['Timestamp', 'User', 'Action', 'StudentID', 'Detail'], [{
      Timestamp: now, User: email, Action: 'OPT_IN', StudentID: plan.studentId,
      Detail: 'row ' + plan.row + ': ' + plan.feeColumn + ' "' + plan.feeFrom + '" -> "' +
        formatMoney_(plan.feeTo, cfg.OPTIN_CURRENCY_PREFIX) +
        '" by ' + String(method).trim() + ' (' + year + '-' + String(year + 1).slice(2) + ')' +
        (plan.wasOptedOut ? '. Opt-out lifted: "' + plan.markerFrom + '" -> "' +
          plan.markerTo + '"' : '')
    }]);

    return {
      studentId: plan.studentId, row: plan.row, feeTo: plan.feeTo,
      academicYear: year, wasAlreadyPaid: plan.alreadyPaid,
      wasOptedOut: plan.wasOptedOut
    };
  });
}

/**
 * Reverse an opt-in — the student is refunded and comes off the bus.
 *
 * A reason is mandatory. This is the one counter action whose whole effect is
 * to remove somebody's transport, and a bare deactivation with nothing beside
 * it is unanswerable the moment anyone asks why.
 */
function staffRecordOptOut(studentId, reason, amount, note) {
  var email = currentStaff_();
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);

  return withLock_(function () {
    var master = getMasterSheet_();
    var found = findMasterRows_(master, String(studentId), cfg);
    var read = { map: found.map };
    var plan = validateOptOut_(studentId, reason, found.rows, cfg);

    // THE INTERLOCK. Everything above this line is a read.
    assertWritable_(cfg.MASTER_SHEET_NAME);

    var now = new Date();
    var year = academicYearOf_(now, cfg.ACADEMIC_YEAR_START_MONTH);

    appendRows_(OPTIN_PAYMENTS, OPTIN_PAYMENT_HEADERS, [{
      Timestamp: now, AcademicYear: year, StudentID: plan.studentId,
      Action: OPTIN_ACTIONS.OPT_OUT,
      // Negative: a refund is money leaving, and a ledger that records it as a
      // positive would total up as though the student had paid twice.
      Amount: amount == null || amount === '' ? -parseMoney_(plan.feeFrom) : -Math.abs(parseMoney_(amount)),
      Method: 'refund', Reference: '', FeeFrom: plan.feeFrom, FeeTo: plan.feeTo,
      User: email, Note: String(reason).trim() + (note ? ' — ' + String(note).trim() : '')
    }]);
    SpreadsheetApp.flush();

    // SLBUS is never written. The registrar owns it and stamps it back every
    // ingest; the marker above is what actually removes the entitlement.
    if (plan.clearsFee) {
      master.getRange(plan.row, col_(read.map, plan.feeColumn)).setValue(plan.feeTo);
    }
    if (plan.markerTo !== plan.markerFrom) {
      master.getRange(plan.row, col_(read.map, cfg.COL_ENROL_TYPE)).setValue(plan.markerTo);
    }

    appendRows_('AuditLog', ['Timestamp', 'User', 'Action', 'StudentID', 'Detail'], [{
      Timestamp: now, User: email, Action: 'OPT_OUT', StudentID: plan.studentId,
      Detail: 'row ' + plan.row + ': ' +
        (plan.clearsFee ? 'fee "' + plan.feeFrom + '" -> "' +
          formatMoney_(plan.feeTo, cfg.OPTIN_CURRENCY_PREFIX) + '"; ' : '') +
        (plan.onLevy ? 'tuition levy left alone (registrar owns SLBUS); ' : '') +
        'EnrolType "' + plan.markerFrom + '" -> "' + plan.markerTo + '". ' +
        'Reason: ' + String(reason).trim()
    }]);

    return { studentId: plan.studentId, row: plan.row, feeTo: plan.feeTo,
             onLevy: plan.onLevy, markerTo: plan.markerTo, academicYear: year };
  });
}

/** The counter's opt-in ledger as stored. Returns [] before the first payment. */
function readOptInPayments_() {
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName(OPTIN_PAYMENTS);
  if (!sheet || sheet.getLastRow() < 2) return [];
  return readObjects_(sheet, OPTIN_PAYMENT_HEADERS).rows.map(function (r) {
    return {
      timestamp: field_(r, 'Timestamp'),
      academicYear: parseMoney_(field_(r, 'AcademicYear')),
      studentId: normalizeStudentId_(field_(r, 'StudentID')),
      action: String(field_(r, 'Action') == null ? '' : field_(r, 'Action')).trim(),
      amount: parseMoney_(field_(r, 'Amount')),
      method: String(field_(r, 'Method') == null ? '' : field_(r, 'Method')).trim(),
      reference: String(field_(r, 'Reference') == null ? '' : field_(r, 'Reference')).trim(),
      user: String(field_(r, 'User') == null ? '' : field_(r, 'User')).trim(),
      note: String(field_(r, 'Note') == null ? '' : field_(r, 'Note')).trim()
    };
  });
}

/**
 * Students whose LATEST opt-in action this academic year was an opt-in. Pure.
 *
 * Latest, not any: somebody who opted in and then took a refund in the same
 * year must not be protected from the reset by their own reversed payment.
 */
function currentYearActionIds_(payments, academicYear, action) {
  var latest = {};
  (payments || []).forEach(function (p) {
    if (!p.studentId || p.academicYear !== academicYear) return;
    var t = toTime_(p.timestamp);
    var held = latest[p.studentId];
    if (!held || t >= held.t) latest[p.studentId] = { t: t, action: p.action };
  });

  var out = {};
  Object.keys(latest).forEach(function (id) {
    if (latest[id].action === action) out[id] = true;
  });
  return out;
}

function currentYearOptInIds_(payments, academicYear) {
  return currentYearActionIds_(payments, academicYear, OPTIN_ACTIONS.OPT_IN);
}

/**
 * Students the ledger says were actually GRANTED an opt-out this year. Pure.
 *
 * The counterpart of the above, and the evidence that tells a real approved
 * opt-out from a marker nobody can account for. An opt-out is a refund somebody
 * received, so it has a dated row the same way a payment does.
 */
function currentYearOptOutIds_(payments, academicYear) {
  return currentYearActionIds_(payments, academicYear, OPTIN_ACTIONS.OPT_OUT);
}

/** One student's opt-in ledger, most recent first. */
function staffOptInHistory(studentId) {
  currentStaff_();
  requireConfig_(['MASTER_SPREADSHEET_ID']);
  var id = normalizeStudentId_(studentId);
  if (!id) return { studentId: '', payments: [] };

  var mine = readOptInPayments_().filter(function (p) { return p.studentId === id; });
  mine.sort(function (a, b) { return toTime_(b.timestamp) - toTime_(a.timestamp); });

  return {
    studentId: id,
    payments: mine.map(function (p) {
      return {
        timestamp: String(p.timestamp), academicYear: p.academicYear,
        action: p.action, amount: p.amount, method: p.method,
        reference: p.reference, user: p.user, note: p.note
      };
    })
  };
}

/**
 * Grant or clear an entitlement — Staff, HUM101, IAP.
 *
 * These are the EnrolType values a person assigns rather than the system
 * deriving: somebody is a staff member, or on the HUM101 or IAP programme, and
 * rides with no fee in either column. There is no amount involved, so there is
 * nothing for the payment path to record.
 *
 * The money-bearing values are deliberately NOT settable here. 'Opt-in' and
 * 'Opt-Out Fee Refunded' both move a student on or off the bus, and setting
 * either from a dropdown would do it with no amount, no method, no receipt and
 * no dated ledger row. A hand-set 'Opt-in' would then be wiped by the 15
 * September reset -- which reads that ledger to tell this year's payment from
 * last year's leftover -- with nothing anywhere to show the student had paid.
 *
 * @param value one of ENROL_MANUAL_VALUES, or '' to clear and let the levy decide
 */
function staffSetEnrolType(studentId, value, note) {
  var email = currentStaff_();
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);
  var wanted = String(value == null ? '' : value).trim();

  var allowed = cfg.ENROL_MANUAL_VALUES || [];
  if (wanted && !allowed.some(function (v) { return normalize_(v) === normalize_(wanted); })) {
    if (enrolMatches_(wanted, (cfg.ENROL_OPTED_OUT || []).concat([cfg.OPTIN_MARKER_TEXT]))) {
      throw new Error('"' + wanted + '" carries money and cannot be set from here. ' +
        'Use the opt-in or opt-out controls so the amount, the method and the date ' +
        'are recorded — a hand-set value would be cleared in September with nothing ' +
        'to show the student ever paid.');
    }
    throw new Error('"' + wanted + '" is not one a staff member sets. ' +
      allowed.join(', ') + ' can be granted here; the rest follow the registrar levy ' +
      'or a payment.');
  }

  return withLock_(function () {
    var master = getMasterSheet_();
    var found = findMasterRows_(master, String(studentId), cfg);
    var read = { map: found.map };

    var id = normalizeStudentId_(studentId);
    var target = null;
    found.rows.forEach(function (r) {
      if (!target && normalizeStudentId_(field_(r, cfg.COL_STUDENT_ID)) === id) target = r;
    });
    if (!target) throw new Error('Student ' + id + ' is not in the master list.');

    var from = String(field_(target, cfg.COL_ENROL_TYPE) == null
      ? '' : field_(target, cfg.COL_ENROL_TYPE)).trim();

    var to = planSetEnrolType_(from, wanted, field_(target, cfg.COL_SLBUS), cfg);

    if (normalize_(to) === normalize_(from)) {
      return { studentId: id, row: target._row, from: from, to: from, changed: false };
    }

    // THE INTERLOCK. Everything above this line is a read.
    assertWritable_(cfg.MASTER_SHEET_NAME);

    var now = new Date();
    master.getRange(target._row, col_(read.map, cfg.COL_ENROL_TYPE)).setValue(to);

    appendRows_('AuditLog', ['Timestamp', 'User', 'Action', 'StudentID', 'Detail'], [{
      Timestamp: now, User: email,
      Action: wanted ? 'GRANT_ENTITLEMENT' : 'CLEAR_ENTITLEMENT',
      StudentID: id,
      Detail: 'row ' + target._row + ': EnrolType "' + from + '" -> "' + to + '"' +
        (note ? '. ' + String(note).trim() : '')
    }]);

    return { studentId: id, row: target._row, from: from, to: to, changed: true };
  });
}

/**
 * What EnrolType becomes when a staff member grants or clears an entitlement.
 * Pure, so the refusal below is testable without a spreadsheet.
 *
 * ONE VALUE. A student has one enrolment type; the cell is not a list.
 *
 * REFUSES on an approved opt-out. The old cell carried both tokens, so
 * granting Staff could sit beside 'Opt-Out Fee Refunded' and leave the refund
 * on the record. With one value it would overwrite it — and because Staff is
 * in ENROL_FEE_EXEMPT, the student would be back on a bus with nothing but a
 * GRANT_ENTITLEMENT line in the AuditLog to say why. Blocking keeps the
 * promise the two-token version made, and the way back is a real opt-in, which
 * takes the money and writes the dated ledger row September reads.
 *
 * Clearing an entitlement falls back to the levy rather than to blank: an
 * empty cell is re-stamped by the next ingest anyway, and 'Not Enrolled' says
 * what is true rather than saying nothing.
 */
function planSetEnrolType_(from, wanted, slbus, cfg) {
  if (enrolMatches_(from, cfg.ENROL_OPTED_OUT)) {
    throw new Error(
      'This student has an approved opt-out (' + String(from).trim() + '), and a ' +
      'student holds one enrolment type — setting "' + (wanted || '(none)') + '" ' +
      'would replace it and put them back on the bus with only an audit line to ' +
      'show for it. Record an opt-in first if they have paid to rejoin: that takes ' +
      'the amount, the method and the date, and leaves the ledger row the ' +
      'September reset reads.'
    );
  }
  return wanted || deriveEnrolType_('', slbus, cfg) || cfg.ENROL_NOT_ENROLLED_TEXT;
}

// --- Backfilling the ledger ------------------------------------------------
//
// The September reset spares a student only if OptInPayments holds a dated
// opt-in for them THIS academic year. That ledger is written by the staff app,
// so an opt-in taken any other way -- typed straight into the Optin Fee cell,
// taken before this system was live, recorded on paper -- protects nobody. On
// 15 September those students are cleared and lose a pass they paid for.
//
// Nothing can infer them from the sheet. A brand-new opt-in and last year's
// leftover are the same number in the same cell; that indistinguishability is
// the entire reason the ledger exists. So the backfill cannot be automatic --
// it lists who is exposed and a person says which of them actually paid.

var OPTIN_BACKFILL_TAB = 'OptInBackfill';
var OPTIN_BACKFILL_HEADERS = [
  'StudentID', 'Name', 'CurrentFee', 'CurrentEnrolType',
  'PaidAmount', 'Method', 'Reference', 'PaidOn', 'Note'
];

/**
 * List every student the reset would clear, for a human to triage.
 *
 * Writes the worksheet and nothing else — no ledger row, no master cell. The
 * three right-hand columns come back blank because only a person can fill
 * them: this is the list of people AT RISK, not the list of people who paid.
 *
 * Delete the rows for students who did not pay this year. Fill in the rest.
 */
function prepareOptInBackfill() {
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);
  var now = new Date();
  var year = academicYearOf_(now, cfg.ACADEMIC_YEAR_START_MONTH);

  return withLock_(function () {
    var read = readObjects_(getMasterSheet_(),
      [cfg.COL_STUDENT_ID, cfg.COL_OPTIN_FEE, cfg.COL_ENROL_TYPE]);
    var paid = currentYearOptInIds_(readOptInPayments_(), year);
    var plan = planOptInReset_(read.rows, cfg, paid);

    var byId = {};
    read.rows.forEach(function (r) {
      var id = normalizeStudentId_(field_(r, cfg.COL_STUDENT_ID));
      if (id) byId[id] = r;
    });

    replaceRows_(OPTIN_BACKFILL_TAB, OPTIN_BACKFILL_HEADERS,
      plan.map(function (p) {
        var r = byId[p.studentId] || {};
        return {
          StudentID: p.studentId,
          Name: String(field_(r, cfg.COL_FIRST_NAME) || '') + ' ' +
                String(field_(r, cfg.COL_LAST_NAME) || ''),
          CurrentFee: p.feeFrom,
          CurrentEnrolType: p.markerFrom,
          PaidAmount: '', Method: '', Reference: '', PaidOn: '', Note: ''
        };
      }));

    var summary = 'Opt-in backfill worksheet: ' + plan.length + ' student(s) the ' +
      year + '-' + String(year + 1).slice(2) + ' reset would clear, ' +
      Object.keys(paid).length + ' already protected by the ledger.\n' +
      '  Written to "' + OPTIN_BACKFILL_TAB + '". DELETE the rows for anyone who ' +
      'did not pay this year, fill PaidAmount / Method / PaidOn for those who ' +
      'did, then run runOptInBackfill().\n' +
      '  Nothing here is a payment record yet. Rows left with a blank ' +
      'PaidAmount are ignored.';
    console.log(summary);
    return { atRisk: plan.length, protected: Object.keys(paid).length, summary: summary };
  });
}

/**
 * Check the worksheet. Pure, so the refusals are testable.
 *
 * PaidOn is required rather than defaulted to today. currentYearOptInIds_ takes
 * each student's LATEST action, so a backfilled row stamped now would outrank a
 * refund taken last week and protect somebody who is no longer opted in. The
 * date is a fact the receipt already carries; guessing it rewrites history in
 * the one direction that costs money.
 */
function planOptInBackfill_(rows, alreadyPaid, year, cfg) {
  var entries = [];
  var errors = [];
  var skipped = 0;
  var seen = {};

  (rows || []).forEach(function (r) {
    var id = normalizeStudentId_(field_(r, 'StudentID'));
    var rawAmount = field_(r, 'PaidAmount');
    if (!id) return;
    if (String(rawAmount == null ? '' : rawAmount).trim() === '') { skipped++; return; }

    var where = 'student ' + id;
    if (seen[id]) { errors.push(where + ': listed twice in the worksheet.'); return; }
    seen[id] = true;

    if (alreadyPaid[id]) {
      skipped++;
      return;   // the ledger already protects them; a second row proves nothing
    }

    var value = parseMoney_(rawAmount);
    var ceiling = cfg.OPTIN_MAX_AMOUNT || 1000;
    if (value <= 0) {
      errors.push(where + ': "' + rawAmount + '" is not an amount.');
      return;
    }
    if (value > ceiling) {
      errors.push(where + ': $' + value + ' is above the $' + ceiling + ' typo guard.');
      return;
    }
    if (!String(field_(r, 'Method') == null ? '' : field_(r, 'Method')).trim()) {
      errors.push(where + ': Method is blank — "I paid at the desk" is ' +
        'unanswerable without it.');
      return;
    }

    var paidOn = field_(r, 'PaidOn');
    var when = (paidOn instanceof Date) ? paidOn : new Date(paidOn);
    if (!paidOn || isNaN(when.getTime())) {
      errors.push(where + ': PaidOn is blank or unreadable. It decides which ' +
        'academic year this counts for and whether it outranks a later refund.');
      return;
    }
    var paidYear = academicYearOf_(when, cfg.ACADEMIC_YEAR_START_MONTH);
    if (paidYear !== year) {
      errors.push(where + ': PaidOn falls in ' + paidYear + '-' +
        String(paidYear + 1).slice(2) + ', not ' + year + '-' +
        String(year + 1).slice(2) + '. A row filed to another year protects nobody.');
      return;
    }

    entries.push({
      studentId: id, amount: value, when: when,
      method: String(field_(r, 'Method')).trim(),
      reference: String(field_(r, 'Reference') == null ? '' : field_(r, 'Reference')).trim(),
      note: String(field_(r, 'Note') == null ? '' : field_(r, 'Note')).trim()
    });
  });

  return { entries: entries, errors: errors, skipped: skipped };
}

/**
 * Write the missing ledger rows.
 *
 * Touches OptInPayments and NOTHING else. These students already have the fee
 * in their master cell — that is why the reset was going to clear them — so
 * there is nothing to write there, and this stays off the master entirely.
 *
 * Preview by default. Apply with the exact count, the same contract as
 * runOptInReset() and approveBlockedExport().
 */
function runOptInBackfill(options) {
  var opts = options || {};
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);
  var year = academicYearOf_(new Date(), cfg.ACADEMIC_YEAR_START_MONTH);

  return withLock_(function () {
    var ss = getSpreadsheet_();
    var sheet = ss.getSheetByName(OPTIN_BACKFILL_TAB);
    if (!sheet || sheet.getLastRow() < 2) {
      throw new Error('Nothing in "' + OPTIN_BACKFILL_TAB + '". Run ' +
        'prepareOptInBackfill() first — it lists the students the reset would clear.');
    }

    var rows = readObjects_(sheet, OPTIN_BACKFILL_HEADERS).rows;
    var alreadyPaid = currentYearOptInIds_(readOptInPayments_(), year);
    var plan = planOptInBackfill_(rows, alreadyPaid, year, cfg);

    var shape = plan.entries.length + ' ledger row(s) to write' +
      (plan.skipped ? ', ' + plan.skipped + ' row(s) ignored (blank amount, or ' +
        'already protected)' : '') +
      (plan.errors.length ? ', ' + plan.errors.length + ' row(s) REFUSED' : '');

    if (plan.errors.length) {
      var refused = 'Opt-in backfill REFUSED — fix these and re-run:\n  ' +
        plan.errors.join('\n  ') + '\n\n' + shape +
        '\n  Nothing was written. One bad row does not get to write the others, ' +
        'because a half-applied backfill is impossible to tell from a complete one.';
      console.log(refused);
      throw new Error(refused);
    }

    if (!opts.apply) {
      var preview = 'Opt-in backfill PREVIEW (nothing written) — ' + shape + '.\n' +
        '  These students paid but hold no ' + year + ' ledger entry, so the reset ' +
        'would clear them on ' + cfg.OPTIN_RESET_DAY + ' September.\n' +
        '  Apply with runOptInBackfill({ apply: true, expect: ' +
        plan.entries.length + ' }).';
      console.log(preview);
      return { applied: false, planned: plan.entries.length,
               skipped: plan.skipped, summary: preview };
    }

    if (Number(opts.expect) !== plan.entries.length) {
      throw new Error('Refusing: you approved ' + opts.expect + ' row(s) but ' +
        plan.entries.length + ' now qualify. The worksheet changed since you read ' +
        'it. Re-run runOptInBackfill() and check the new number.');
    }
    if (!plan.entries.length) {
      return { applied: true, planned: 0, skipped: plan.skipped,
               summary: 'Opt-in backfill: nothing to write.' };
    }

    var user = String(Session.getEffectiveUser().getEmail() || 'unknown');
    appendRows_(OPTIN_PAYMENTS, OPTIN_PAYMENT_HEADERS,
      plan.entries.map(function (e) {
        return {
          // The payment's own date, not now: this row has to sort against the
          // student's other actions the way the receipt would.
          Timestamp: e.when, AcademicYear: year, StudentID: e.studentId,
          Action: OPTIN_ACTIONS.OPT_IN, Amount: e.amount,
          Method: e.method, Reference: e.reference,
          // Never dressed up as a transaction this system watched happen.
          FeeFrom: '', FeeTo: '', User: user,
          Note: ('BACKFILL — recorded ' + new Date().toISOString().slice(0, 10) +
            ' from the counter record, not observed by this system' +
            (e.note ? '; ' + e.note : ''))
        };
      }));
    SpreadsheetApp.flush();

    var summary = 'Opt-in backfill APPLIED: ' + plan.entries.length +
      ' ledger row(s) written to ' + OPTIN_PAYMENTS + '. The master was not ' +
      'touched — these students already hold the fee.\n' +
      '  Re-run runOptInReset() and confirm the cleared count dropped by ' +
      plan.entries.length + '.';
    console.log(summary);
    return { applied: true, planned: plan.entries.length,
             skipped: plan.skipped, summary: summary };
  });
}
