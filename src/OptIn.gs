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

  var feeFrom = String(field_(target, cfg.COL_OPTIN_FEE) == null
    ? '' : field_(target, cfg.COL_OPTIN_FEE)).trim();
  var markerFrom = String(field_(target, cfg.COL_ENROL_TYPE) == null
    ? '' : field_(target, cfg.COL_ENROL_TYPE)).trim();

  // Paying at the office is the way BACK from an approved opt-out, so the
  // opt-out marker has to come off with the same action. Leaving it would let
  // a student's own history refuse the payment they just made, and the row
  // would read as opted-out and paid at the same time.
  var markerTo = addOptInMarker_(
    stripEnrolValues_(markerFrom, cfg.ENROL_OPTED_OUT),
    cfg.OPTIN_MARKER_TEXT, cfg.OPTIN_MARKER_PATTERN);

  return {
    row: target._row, studentId: id, value: value,
    feeFrom: feeFrom,
    feeTo: formatMoney_(value, cfg.OPTIN_CURRENCY_PREFIX),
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

  var feeFrom = String(field_(target, cfg.COL_OPTIN_FEE) == null
    ? '' : field_(target, cfg.COL_OPTIN_FEE)).trim();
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
  // is zeroed and the opt-in marker removed.
  //
  // A student with both gets both.
  var markerTo = clearOptInMarker_(markerFrom, cfg.OPTIN_MARKER_PATTERN);
  if (onLevy) {
    markerTo = addOptInMarker_(markerTo, cfg.ENROL_OPTED_OUT_TEXT, '$a^');
  }

  return {
    row: target._row, studentId: id, feeFrom: feeFrom,
    feeTo: isNonZeroFee_(feeFrom) ? cfg.OPTIN_RESET_VALUE : feeFrom,
    clearsFee: isNonZeroFee_(feeFrom),
    onLevy: onLevy,
    markerFrom: markerFrom,
    markerTo: markerTo
  };
}

/** Add the opt-in marker to an EnrolType cell without disturbing what is there. */
function addOptInMarker_(text, marker, pattern) {
  var s = String(text == null ? '' : text).trim();
  var m = String(marker || 'Opt-in').trim();
  if (!s) return m;
  // Already marked: adding a second one would make the cell read 'Opt-in, Opt-in'
  // and the reset's pattern would have to strip both.
  try {
    if (new RegExp(pattern, 'i').test(s)) return s;
  } catch (e) { /* a bad pattern is the reset's problem to report, not this one's */ }
  return s + ', ' + m;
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
    var read = readObjects_(master,
      [cfg.COL_STUDENT_ID, cfg.COL_OPTIN_FEE, cfg.COL_ENROL_TYPE]);
    var plan = validateOptIn_(studentId, amount, method, read.rows, cfg);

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

    master.getRange(plan.row, col_(read.map, cfg.COL_OPTIN_FEE)).setValue(plan.feeTo);
    if (markerTo !== plan.markerFrom) {
      master.getRange(plan.row, col_(read.map, cfg.COL_ENROL_TYPE)).setValue(markerTo);
    }

    appendRows_('AuditLog', ['Timestamp', 'User', 'Action', 'StudentID', 'Detail'], [{
      Timestamp: now, User: email, Action: 'OPT_IN', StudentID: plan.studentId,
      Detail: 'row ' + plan.row + ': fee "' + plan.feeFrom + '" -> "' + plan.feeTo +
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
    var read = readObjects_(master,
      [cfg.COL_STUDENT_ID, cfg.COL_OPTIN_FEE, cfg.COL_ENROL_TYPE]);
    var plan = validateOptOut_(studentId, reason, read.rows, cfg);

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
      master.getRange(plan.row, col_(read.map, cfg.COL_OPTIN_FEE)).setValue(plan.feeTo);
    }
    if (plan.markerTo !== plan.markerFrom) {
      master.getRange(plan.row, col_(read.map, cfg.COL_ENROL_TYPE)).setValue(plan.markerTo);
    }

    appendRows_('AuditLog', ['Timestamp', 'User', 'Action', 'StudentID', 'Detail'], [{
      Timestamp: now, User: email, Action: 'OPT_OUT', StudentID: plan.studentId,
      Detail: 'row ' + plan.row + ': ' +
        (plan.clearsFee ? 'fee "' + plan.feeFrom + '" -> "' + plan.feeTo + '"; ' : '') +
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
function currentYearOptInIds_(payments, academicYear) {
  var latest = {};
  (payments || []).forEach(function (p) {
    if (!p.studentId || p.academicYear !== academicYear) return;
    var t = toTime_(p.timestamp);
    var held = latest[p.studentId];
    if (!held || t >= held.t) latest[p.studentId] = { t: t, action: p.action };
  });

  var out = {};
  Object.keys(latest).forEach(function (id) {
    if (latest[id].action === OPTIN_ACTIONS.OPT_IN) out[id] = true;
  });
  return out;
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
    var read = readObjects_(master, [cfg.COL_STUDENT_ID, cfg.COL_ENROL_TYPE]);

    var id = normalizeStudentId_(studentId);
    var target = null;
    read.rows.forEach(function (r) {
      if (!target && normalizeStudentId_(field_(r, cfg.COL_STUDENT_ID)) === id) target = r;
    });
    if (!target) throw new Error('Student ' + id + ' is not in the master list.');

    var from = String(field_(target, cfg.COL_ENROL_TYPE) == null
      ? '' : field_(target, cfg.COL_ENROL_TYPE)).trim();

    // Drop the derived values and any entitlement already there, then add the
    // new one. An OPT-OUT MARKER IS NEVER REMOVED HERE: granting somebody a
    // staff entitlement must not quietly undo an approved opt-out, and the two
    // are independent — activationDecision_ still refuses an opted-out row.
    var kept = stripEnrolValues_(from,
      (cfg.ENROL_DERIVED_VALUES || []).concat(allowed));
    var to = wanted
      ? (kept ? kept + ', ' + wanted : wanted)
      : kept;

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
