/**
 * Tests for opt-in and opt-out recorded at the counter.
 *
 * This is the write path that decides whether somebody can board a bus, and it
 * exists instead of a spreadsheet edit because a cell cannot record who took
 * the money, when, or for which academic year. The cases here are the guards
 * that a hand-edited cell has none of.
 */

const test = require('node:test');
const assert = require('node:assert');
const { loadScope, fakeSheet, MASTER_HEADERS } = require('./_harness');

const FILES = [
  'src/Util.gs', 'src/Config.gs', 'src/Sheets.gs', 'src/Activation.gs',
  'src/StaffApp.gs', 'src/OptIn.gs', 'src/Rollover.gs'
];
const EXPOSE = [
  'validateOptIn_', 'validateOptOut_', 'hasOptInMarker_', 'formatMoney_',
  'currentYearOptInIds_', 'activationDecision_',
  'enrolMatches_', 'stripEnrolValues_', 'deriveEnrolType_', 'enrolTokens_', 'normaliseEnrolSpelling_',
  'readObjects_', 'CONFIG_', 'field_', 'parseMoney_', 'isNonZeroFee_'
];
const load = () => loadScope(FILES, EXPOSE);

const row = (id, enrol, optin, slbus) =>
  [id, 'Ada', 'Lovelace', slbus || 'CA$0.00', 'CA$0.00', 'F', 'TBAY', 'UG',
   enrol || '', optin || '', '', '35519'];

const rows = (S, list) =>
  S.readObjects_(fakeSheet('UPass_Master_list', [MASTER_HEADERS, ...list]), []).rows;

// --- recording a payment IS activating somebody ---------------------------

test('recording an opt-in makes the activation rule say active', () => {
  const S = load();
  const cfg = S.CONFIG_();

  // There is deliberately no activate switch. The point of writing the fee is
  // that the student becomes active for a reason that is true, rather than
  // because somebody asserted it.
  const before = S.activationDecision_(rows(S, [row('500')])[0], cfg);
  assert.strictEqual(before.active, false);
  assert.ok(before.reasons.includes('NO_QUALIFYING_FEE'));

  const plan = S.validateOptIn_('500', '316', 'debit', rows(S, [row('500')]), cfg);
  const after = S.activationDecision_(rows(S, [row('500', 'Opt-in', plan.feeTo)])[0], cfg);
  assert.strictEqual(after.active, true);
  assert.deepStrictEqual(after.reasons, []);
});

test('the amount is written as a number, whatever was typed', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // The live sheet holds 'CA$282.00', ' CA$ 282.00 ' and one bare '282', all
  // from hand-editing -- and ' CA$ 282.00 ' > 0 is false in raw JavaScript.
  // Every one of them still has to land as the same thing in the cell.
  //
  // A NUMBER, because that column is currency-typed: a text cell reading
  // 'CA$316.00' is flagged "does not match the column type currency" and sits
  // there invalid however right it looks. Formatting belongs to the column.
  ['316', '$316', 'CA$316.00', ' CA$ 316.00 ', 316].forEach((typed) => {
    const p = S.validateOptIn_('500', typed, 'cash', rows(S, [row('500')]), cfg);
    assert.strictEqual(p.feeTo, 316, `typed as ${JSON.stringify(typed)}`);
    assert.strictEqual(typeof p.feeTo, 'number');
  });
});

test('a cleared fee is a number too, not the text CA$0.00', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // Same column, same rule. The reset and the opt-out both write it.
  assert.strictEqual(cfg.OPTIN_RESET_VALUE, 0);
  assert.strictEqual(typeof cfg.OPTIN_RESET_VALUE, 'number');
  const p = S.validateOptOut_('500', 'withdrew',
    rows(S, [row('500', 'Opt-in', 'CA$316.00')]), cfg);
  assert.strictEqual(p.feeTo, 0);
});

test('a number in the cell reads back the same as the text it replaces', () => {
  const S = load();
  // The property that makes the switch safe: parseMoney_ takes a number as
  // itself before it does any string work, so no read path has to know which
  // form it is looking at while the column holds both.
  assert.strictEqual(S.parseMoney_(316), S.parseMoney_('CA$316.00'));
  assert.strictEqual(S.parseMoney_(0), S.parseMoney_('CA$0.00'));
  assert.strictEqual(S.isNonZeroFee_(316), true);
  assert.strictEqual(S.isNonZeroFee_(0), false);
});

// --- the guards a cell edit does not have ---------------------------------

test('a zero or unparseable amount is refused, and points at opt-out', () => {
  const S = load();
  const cfg = S.CONFIG_();
  assert.throws(() => S.validateOptIn_('500', '0', 'cash', rows(S, [row('500')]), cfg),
    /not an amount/);
  assert.throws(() => S.validateOptIn_('500', 'paid', 'cash', rows(S, [row('500')]), cfg),
    /not an amount/);
});

test('a negative amount is a refund and must go through opt-out', () => {
  const S = load();
  // Otherwise the reason for the refund is never captured.
  assert.throws(
    () => S.validateOptIn_('500', '-282', 'cash', rows(S, [row('500')]), S.CONFIG_()),
    /negative amount is a refund/);
});

test('a fat-fingered amount is caught before it reaches the cell', () => {
  const S = load();
  // A typo guard, NOT the eligibility rule -- that stays "not zero, whatever it
  // was worth", because rates change every year.
  assert.throws(
    () => S.validateOptIn_('500', '28200', 'cash', rows(S, [row('500')]), S.CONFIG_()),
    /sanity ceiling/);
});

test('how it was paid is mandatory', () => {
  const S = load();
  assert.throws(
    () => S.validateOptIn_('500', '316', '  ', rows(S, [row('500')]), S.CONFIG_()),
    /how it was paid/);
});

test('opting in an unknown student is refused', () => {
  const S = load();
  assert.throws(
    () => S.validateOptIn_('999', '316', 'cash', rows(S, [row('500')]), S.CONFIG_()),
    /not in the master list/);
});

// --- opting out -----------------------------------------------------------

test('an opt-out needs a reason', () => {
  const S = load();
  // This is the one counter action whose whole effect is removing somebody's
  // transport. A bare deactivation is unanswerable the moment anyone asks why.
  assert.throws(
    () => S.validateOptOut_('500', '', rows(S, [row('500', 'Opt-in', 'CA$316.00')]), S.CONFIG_()),
    /Give a reason/);
});

test('opting out zeroes the fee and replaces the enrolment type', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // A student holds ONE enrolment type. Off the levy there is no refund to
  // record, so the cell falls to what the levy says rather than to blank —
  // a blank is what the next ingest overwrites.
  const p = S.validateOptOut_('500', 'withdrew from studies',
    rows(S, [row('500', 'Opt-in', ' CA$ 316.00 ')]), cfg);
  assert.strictEqual(p.feeTo, cfg.OPTIN_RESET_VALUE);
  assert.strictEqual(p.markerTo, 'Not Enrolled');
});

test('a tuition-charged student IS opted out — by the marker, not the levy', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // The case this exists for: charged through tuition, approved to opt out,
  // refunded. SLBUS belongs to the registrar and is stamped back from the
  // weekly file on every ingest, so writing it would be reverted within the
  // week. The EnrolType marker is the only thing that can take them off.
  const p = S.validateOptOut_('500', 'approved under the opt-out policy',
    rows(S, [row('500', 'Auto Enrol', 'CA$0.00', 'CA$316.00')]), cfg);

  assert.strictEqual(p.onLevy, true);
  assert.strictEqual(p.clearsFee, false, 'SLBUS is never written from here');
  assert.strictEqual(p.markerTo, 'Opt-Out Fee Refunded',
    'one enrolment type, and after an approved opt-out it is the opt-out');
  // The tuition-charge fact is not lost with the token. It belongs to the
  // REGISTRAR and is read straight off SLBUS, which the weekly file restamps —
  // more reliable than a word in a cell a human can edit.
  assert.strictEqual(p.onLevy, true);
});

test('the opt-out marker actually deactivates', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // Without this the whole path is decorative: the fee is still in the row, so
  // the rule would keep a refunded student on the bus indefinitely.
  const before = S.activationDecision_(
    rows(S, [row('500', 'Auto Enrol', 'CA$0.00', 'CA$316.00')])[0], cfg);
  assert.strictEqual(before.active, true);

  const after = S.activationDecision_(
    rows(S, [row('500', 'Auto Enrol, Opt-Out Fee Refunded', 'CA$0.00', 'CA$316.00')])[0], cfg);
  assert.strictEqual(after.active, false);
  assert.deepStrictEqual(after.reasons, ['OPTED_OUT']);
});

test('"Fee Removed" deactivates the same way', () => {
  const S = load();
  const d = S.activationDecision_(
    rows(S, [row('500', 'Fee Removed', 'CA$0.00', 'CA$316.00')])[0], S.CONFIG_());
  assert.deepStrictEqual(d.reasons, ['OPTED_OUT']);
});

test('a refunded student with a negative fee is still off the bus', () => {
  const S = load();
  // isNonZeroFee_ treats a NEGATIVE amount as applied, so a refund posted as
  // -316 reads as "paid" on the fee columns alone. The marker is what stops it.
  const d = S.activationDecision_(
    rows(S, [row('500', 'Opt-Out Fee Refunded', '-316', 'CA$0.00')])[0], S.CONFIG_());
  assert.strictEqual(d.active, false);
  assert.ok(d.reasons.includes('OPTED_OUT'));
});

test('paying at the office lifts the opt-out', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // Otherwise a student's own history refuses the payment they just made, and
  // the row reads as opted-out and paid at the same time.
  const p = S.validateOptIn_('500', '316', 'debit',
    rows(S, [row('500', 'Auto Enrol, Opt-Out Fee Refunded', 'CA$0.00', 'CA$316.00')]), cfg);

  assert.strictEqual(p.wasOptedOut, true);
  assert.strictEqual(p.markerTo, 'Opt-in',
    'the payment IS the enrolment type now — no marker left beside it to ' +
    'refuse the money the student just handed over');

  const after = S.activationDecision_(
    rows(S, [row('500', p.markerTo, p.feeTo, 'CA$316.00')])[0], cfg);
  assert.strictEqual(after.active, true);
});

test('opting out twice is refused', () => {
  const S = load();
  assert.throws(
    () => S.validateOptOut_('500', 'again',
      rows(S, [row('500', 'Opt-Out Fee Refunded', 'CA$0.00', 'CA$316.00')]), S.CONFIG_()),
    /already opted out/);
});

test('a student with no fee at all has nothing to opt out of', () => {
  const S = load();
  assert.throws(
    () => S.validateOptOut_('500', 'asked to', rows(S, [row('500', '', 'CA$0.00', 'CA$0.00')]),
      S.CONFIG_()),
    /not on the bus already/);
});

test('SLBUS = 0 plus a counter payment is the normal opt-in path', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // "All students with 0 for SLBUS can use the bus after they pay at the front
  // office" — the whole of that sentence, as a test.
  const before = S.activationDecision_(rows(S, [row('500', '', '', 'CA$0.00')])[0], cfg);
  assert.strictEqual(before.active, false);
  assert.ok(before.reasons.includes('NO_QUALIFYING_FEE'));

  const p = S.validateOptIn_('500', '316', 'cash', rows(S, [row('500', '', '', 'CA$0.00')]), cfg);
  const after = S.activationDecision_(
    rows(S, [row('500', p.markerTo, p.feeTo, 'CA$0.00')])[0], cfg);
  assert.strictEqual(after.active, true);
});

test('Staff, HUM101 and IAP ride with no fee at all', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // Entitled rather than paying. They still need a card and a Thunder Bay
  // campus like everybody else -- only the fee test is skipped.
  ['Staff', 'HUM101', 'IAP'].forEach((t) => {
    const d = S.activationDecision_(rows(S, [row('500', t, 'CA$0.00', 'CA$0.00')])[0], cfg);
    assert.strictEqual(d.active, true, `${t} should ride with no fee`);
    assert.deepStrictEqual(d.reasons, []);
  });
});

test('entitlement does not excuse a missing card or the wrong campus', () => {
  const S = load();
  const cfg = S.CONFIG_();
  const noCard = rows(S, [
    ['500', 'A', 'B', 'CA$0.00', 'CA$0.00', 'F', 'TBAY', 'UG', 'Staff', '', '', '']
  ])[0];
  assert.deepStrictEqual(S.activationDecision_(noCard, cfg).reasons, ['NO_BADGE']);

  const orillia = rows(S, [
    ['500', 'A', 'B', 'CA$0.00', 'CA$0.00', 'F', 'ORIL', 'UG', 'IAP', '', '', '35519']
  ])[0];
  assert.deepStrictEqual(S.activationDecision_(orillia, cfg).reasons, ['CAMPUS_NOT_EXPORTED']);
});

test('an unlisted EnrolType still decides nothing on its own', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // 'Auto Enrol' is not in the exempt list: it means the registrar charged
  // them, and the charge is what qualifies. With no levy there is nothing.
  assert.strictEqual(
    S.activationDecision_(rows(S, [row('500', 'Auto Enrol', 'CA$0.00', 'CA$316.00')])[0], cfg).active,
    true);
  assert.strictEqual(
    S.activationDecision_(rows(S, [row('500', 'Auto Enrol', 'CA$0.00', 'CA$0.00')])[0], cfg).active,
    false);
  assert.strictEqual(
    S.activationDecision_(rows(S, [row('500', 'Not Enrolled', 'CA$0.00', 'CA$0.00')])[0], cfg).active,
    false);
});

// --- the derivation must never revive an opt-out --------------------------

test('EnrolType follows the levy on rows nobody has touched', () => {
  const S = load();
  const cfg = S.CONFIG_();
  assert.strictEqual(S.deriveEnrolType_('', 'CA$316.00', cfg), 'Auto Enrolled');
  assert.strictEqual(S.deriveEnrolType_('', 'CA$0.00', cfg), 'Not Enrolled');
  assert.strictEqual(S.deriveEnrolType_('Not Enrolled', 'CA$316.00', cfg), 'Auto Enrolled');
  assert.strictEqual(S.deriveEnrolType_('Auto Enrolled', 'CA$0.00', cfg), 'Not Enrolled');
});

test('a value already correct is not rewritten', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // Rewriting a cell that already says what we want burns quota and changes
  // nothing, on up to ten thousand rows a week.
  assert.strictEqual(S.deriveEnrolType_('Auto Enrolled', 'CA$316.00', cfg), null);
  assert.strictEqual(S.deriveEnrolType_('Not Enrolled', 'CA$0.00', cfg), null);
});

test('the old spelling migrates on the next ingest', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // The rename happens as a side effect of the ordinary weekly run rather than
  // as a migration script somebody has to remember. 'Auto Enrol' stays in
  // ENROL_DERIVED_VALUES so these rows still read as the ingest's to maintain;
  // drop it and every unrenamed row would look like a human decision and be
  // stranded on the old spelling for good.
  assert.strictEqual(S.deriveEnrolType_('Auto Enrol', 'CA$316.00', cfg), 'Auto Enrolled');
  assert.strictEqual(S.deriveEnrolType_('auto  enrol', 'CA$316.00', cfg), 'Auto Enrolled');
  // And if the levy went away in the meantime, the levy still decides.
  assert.strictEqual(S.deriveEnrolType_('Auto Enrol', 'CA$0.00', cfg), 'Not Enrolled');
});

test('AN APPROVED OPT-OUT IS NEVER REVIVED BY THE INGEST', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // The whole reason deriveEnrolType_ is not just "SLBUS ? auto : not".
  //
  // An approved opt-out is refunded through TUITION, so SLBUS stays non-zero
  // and is stamped back from the weekly file on every single ingest. A naive
  // derivation would write the auto-enrolled value over the marker and put
  // every one of these students back on the bus, silently, the run after they
  // opted out.
  //
  // The spelling fix reaches these cells and NOTHING else does: the token is
  // renamed, the opt-out marker stays exactly where it is.
  assert.strictEqual(
    S.deriveEnrolType_('Auto Enrol, Opt-Out Fee Refunded', 'CA$316.00', cfg),
    'Auto Enrolled, Opt-Out Fee Refunded');
  assert.strictEqual(
    S.deriveEnrolType_('Auto Enrolled, Opt-Out Fee Refunded', 'CA$316.00', cfg), null);
  assert.strictEqual(S.deriveEnrolType_('Opt-Out Fee Refunded', 'CA$316.00', cfg), null);
  assert.strictEqual(S.deriveEnrolType_('Fee Removed', 'CA$316.00', cfg), null);

  // And the row is still inactive afterwards, which is the point of all of it.
  const after = S.activationDecision_(
    rows(S, [row('500', 'Auto Enrolled, Opt-Out Fee Refunded', 'CA$0.00', 'CA$316.00')])[0], cfg);
  assert.deepStrictEqual(after.reasons, ['OPTED_OUT']);
});

test('renaming touches only whole tokens', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // A token that merely CONTAINS an old spelling is not a match. Substring
  // renaming would mangle any future value beginning with the same words.
  assert.strictEqual(S.normaliseEnrolSpelling_('Auto Enrol Pending', cfg), 'Auto Enrol Pending');
  assert.strictEqual(S.normaliseEnrolSpelling_('Staff, Auto Enrol', cfg), 'Staff, Auto Enrolled');
  assert.strictEqual(S.normaliseEnrolSpelling_('', cfg), '');
});

test('a counter payment and an entitlement are equally untouchable', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // None of these are the registrar's to revise. Opt-in especially: the
  // student paid at the desk precisely because the registrar charged nothing,
  // so the levy will be zero and the naive rule would stamp 'Not Enrolled'
  // over the record of their payment.
  assert.strictEqual(S.deriveEnrolType_('Opt-in', 'CA$0.00', cfg), null);
  assert.strictEqual(S.deriveEnrolType_('Staff', 'CA$0.00', cfg), null);
  assert.strictEqual(S.deriveEnrolType_('HUM101', 'CA$0.00', cfg), null);
  assert.strictEqual(S.deriveEnrolType_('IAP', 'CA$0.00', cfg), null);
});

// --- the marker round-trips -----------------------------------------------

test('the marker this app writes is one the reset recognises', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // If these two disagree the September reset zeroes the fee and leaves the
  // enrolment type saying Opt-in, which reads as "opted in but never paid" --
  // worse than either state on its own.
  assert.ok(S.hasOptInMarker_(cfg.OPTIN_MARKER_TEXT, cfg.OPTIN_MARKER_PATTERN));
});

test('the reset recognises the spellings already in the sheet', () => {
  const S = load();
  const p = S.CONFIG_().OPTIN_MARKER_PATTERN;
  // Still a pattern rather than an equality test, because it has to match what
  // accumulated in the column before this app existed.
  ['Opt-in', 'Opt in', 'optin', 'Optin Fee'].forEach((v) => {
    assert.ok(S.hasOptInMarker_(v, p), v + ' must read as an opt-in');
  });
  // And must NOT claim the opt-out, which is a different decision entirely.
  assert.ok(!S.hasOptInMarker_('Opt-Out Fee Refunded', p));
  assert.ok(!S.hasOptInMarker_('', p));
  assert.ok(!S.hasOptInMarker_('Auto Enrolled', p));
});

// --- an entitlement can settle the campus ---------------------------------

test('HUM101 and IAP fill a blank campus with Thunder Bay', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // 954 rows on the real master have no campus at all. A HUM101 or IAP student
  // among them is not an unknown -- the programme only runs at Thunder Bay.
  const blankCampus = S.readObjects_(fakeSheet('UPass_Master_list', [MASTER_HEADERS,
    ['500', 'A', 'B', 'CA$0.00', 'CA$0.00', 'F', '', 'UG', 'HUM101', '', '', '35519']
  ]), []).rows[0];
  const d = S.activationDecision_(blankCampus, cfg);
  assert.strictEqual(d.campus, 'TBAY');
  assert.strictEqual(d.campusImplied, true);
  assert.strictEqual(d.active, true, 'entitled, carded, and now placed at Thunder Bay');
});

test('Staff does not imply a campus', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // Staff work at Orillia too, so the enrolment type says nothing about where
  // somebody is.
  const r0 = S.readObjects_(fakeSheet('UPass_Master_list', [MASTER_HEADERS,
    ['500', 'A', 'B', 'CA$0.00', 'CA$0.00', 'F', '', 'UG', 'Staff', '', '', '35519']
  ]), []).rows[0];
  const d = S.activationDecision_(r0, cfg);
  assert.strictEqual(d.campus, '');
  assert.deepStrictEqual(d.reasons, ['CAMPUS_BLANK']);
});

test('a recorded campus is never overruled by the entitlement', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // 'HUM101 at ORIL' is a contradiction. Resolving it towards Thunder Bay
  // would put an Orillia student on a Thunder Bay bus on the strength of a
  // typo, so the recorded campus stands and DataQuality reports the conflict.
  const r0 = S.readObjects_(fakeSheet('UPass_Master_list', [MASTER_HEADERS,
    ['500', 'A', 'B', 'CA$0.00', 'CA$0.00', 'F', 'ORIL', 'UG', 'HUM101', '', '', '35519']
  ]), []).rows[0];
  const d = S.activationDecision_(r0, cfg);
  assert.strictEqual(d.campus, 'ORIL');
  assert.strictEqual(d.campusImplied, false);
  assert.deepStrictEqual(d.reasons, ['CAMPUS_NOT_EXPORTED']);
});

// --- backfilling the ledger ------------------------------------------------
//
// The reset spares a student only if OptInPayments holds a dated opt-in for
// them this academic year. Anyone who paid another way is cleared on the 15th
// and loses a pass they paid for, so the backfill is what stands between the
// counter's paper record and that outcome.

const BF_HEADERS = ['StudentID', 'Name', 'CurrentFee', 'CurrentEnrolType',
                    'PaidAmount', 'Method', 'Reference', 'PaidOn', 'Note'];

function bfRows(S, rows) {
  return S.readObjects_(fakeSheet('b', [BF_HEADERS].concat(rows)), []).rows;
}

const bfLoad = () => loadScope(FILES, EXPOSE.concat(
  ['planOptInBackfill_', 'readObjects_', 'CONFIG_']));

test('a backfill row must carry the date the money changed hands', () => {
  const S = bfLoad();
  // Stamping it "now" would outrank a refund taken last week and protect a
  // student who is no longer opted in — currentYearOptInIds_ takes the LATEST
  // action, so the date is not decoration.
  const r = S.planOptInBackfill_(
    bfRows(S, [['500', 'A B', 'CA$316.00', 'Opt-in', '316', 'cash', '', '', '']]),
    {}, 2026, S.CONFIG_());
  assert.strictEqual(r.entries.length, 0);
  assert.match(r.errors[0], /PaidOn is blank/);
});

test('a payment dated to another academic year is refused, not filed', () => {
  const S = bfLoad();
  // A row filed to 2025 protects nobody from the 2026 reset, and would look
  // exactly like a completed backfill.
  const r = S.planOptInBackfill_(
    bfRows(S, [['500', 'A B', 'CA$316.00', 'Opt-in', '316', 'cash', '', new Date('2026-03-02'), '']]),
    {}, 2026, S.CONFIG_());
  assert.strictEqual(r.entries.length, 0);
  assert.match(r.errors[0], /protects nobody/);
});

test('a student the ledger already protects is skipped, not duplicated', () => {
  const S = bfLoad();
  const r = S.planOptInBackfill_(
    bfRows(S, [['500', 'A B', 'CA$316.00', 'Opt-in', '316', 'cash', '', new Date('2026-09-01'), '']]),
    { 500: true }, 2026, S.CONFIG_());
  assert.strictEqual(r.entries.length, 0);
  assert.strictEqual(r.skipped, 1);
  assert.deepStrictEqual(r.errors, []);
});

test('a blank amount means "did not pay", not "pay nothing"', () => {
  const S = bfLoad();
  // The worksheet is generated with every at-risk student on it. Rows left
  // untouched are the ones who did not pay, and must be ignored silently
  // rather than written as zero-value opt-ins.
  const r = S.planOptInBackfill_(
    bfRows(S, [['500', 'A B', 'CA$316.00', 'Opt-in', '', '', '', '', '']]),
    {}, 2026, S.CONFIG_());
  assert.strictEqual(r.entries.length, 0);
  assert.strictEqual(r.skipped, 1);
  assert.deepStrictEqual(r.errors, []);
});

test('a good row carries its own date through to the ledger entry', () => {
  const S = bfLoad();
  const when = new Date('2026-09-01T14:00:00Z');
  const r = S.planOptInBackfill_(
    bfRows(S, [['0000500', 'A B', 'CA$316.00', 'Opt-in', 'CA$316.00', 'cash', 'R1', when, 'paper receipt']]),
    {}, 2026, S.CONFIG_());
  assert.deepStrictEqual(r.errors, []);
  assert.strictEqual(r.entries.length, 1);
  assert.strictEqual(r.entries[0].studentId, '500', 'padded IDs are the same student');
  assert.strictEqual(r.entries[0].amount, 316);
  assert.strictEqual(r.entries[0].when.getTime(), when.getTime());
});

test('the same student listed twice is refused', () => {
  const S = bfLoad();
  const when = new Date('2026-09-01');
  const r = S.planOptInBackfill_(
    bfRows(S, [
      ['500', 'A B', 'CA$316.00', 'Opt-in', '316', 'cash', '', when, ''],
      ['500', 'A B', 'CA$316.00', 'Opt-in', '316', 'cash', '', when, '']
    ]), {}, 2026, S.CONFIG_());
  assert.strictEqual(r.entries.length, 1);
  assert.match(r.errors[0], /listed twice/);
});

// --- granting an entitlement ------------------------------------------------
//
// staffSetEnrolType had no test at all, and it is the write site with the most
// explicit contract: it used to promise that granting Staff would never undo an
// approved opt-out. It kept that promise by leaving both tokens in the cell.
// A student holds ONE enrolment type, so it now keeps it by refusing.

const setLoad = () => loadScope(FILES, EXPOSE.concat(
  ['planSetEnrolType_', 'deriveEnrolType_']));

test('granting an entitlement replaces the cell, it does not accumulate', () => {
  const S = setLoad();
  const cfg = S.CONFIG_();
  assert.strictEqual(S.planSetEnrolType_('Auto Enrolled', 'Staff', 'CA$316.00', cfg), 'Staff');
  assert.strictEqual(S.planSetEnrolType_('Not Enrolled', 'HUM101', 'CA$0.00', cfg), 'HUM101');
  // Not 'Staff, HUM101' — one value, whatever was there before.
  assert.strictEqual(S.planSetEnrolType_('Staff', 'HUM101', 'CA$0.00', cfg), 'HUM101');
});

test('granting an entitlement to an opted-out student is REFUSED', () => {
  const S = setLoad();
  const cfg = S.CONFIG_();
  // Staff is in ENROL_FEE_EXEMPT, so overwriting the opt-out would put a
  // refunded student straight back on a bus with only a GRANT_ENTITLEMENT
  // audit line to show for it.
  assert.throws(
    () => S.planSetEnrolType_('Opt-Out Fee Refunded', 'Staff', 'CA$316.00', cfg),
    /approved opt-out/);
  // The message has to name the way back, or staff will edit the cell by hand.
  assert.throws(
    () => S.planSetEnrolType_('Opt-Out Fee Refunded', 'Staff', 'CA$316.00', cfg),
    /Record an opt-in/);
  // 'Fee Removed' is the other opted-out value and must behave identically.
  assert.throws(
    () => S.planSetEnrolType_('Fee Removed', 'HUM101', 'CA$0.00', cfg),
    /approved opt-out/);
});

test('clearing an entitlement falls back to the levy, never to blank', () => {
  const S = setLoad();
  const cfg = S.CONFIG_();
  // A blank cell is re-stamped by the next ingest anyway, so blanking says
  // nothing and then quietly becomes something.
  assert.strictEqual(S.planSetEnrolType_('Staff', '', 'CA$316.00', cfg), 'Auto Enrolled');
  assert.strictEqual(S.planSetEnrolType_('Staff', '', 'CA$0.00', cfg), 'Not Enrolled');
});

// --- paying onto tuition ---------------------------------------------------

test('a student-account payment is the registrar levy, not a counter opt-in', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // It goes on their tuition, so it is SLBUS arriving by another route. Put in
  // Optin Fee it would be double-counted the moment the weekly file returns
  // the same charge.
  const p = S.validateOptIn_('500', '316', 'student account',
    rows(S, [row('500')]), cfg);
  assert.strictEqual(p.onTuition, true);
  assert.strictEqual(p.feeColumn, cfg.COL_SLBUS);
  assert.strictEqual(p.markerTo, cfg.ENROL_AUTO_TEXT);
});

test('every other method is money we took, and stays in our own column', () => {
  const S = load();
  const cfg = S.CONFIG_();
  ['cash', 'debit', 'credit', 'cheque'].forEach((m) => {
    const p = S.validateOptIn_('500', '316', m, rows(S, [row('500')]), cfg);
    assert.strictEqual(p.onTuition, false, m);
    assert.strictEqual(p.feeColumn, cfg.COL_OPTIN_FEE, m);
    assert.strictEqual(p.markerTo, cfg.OPTIN_MARKER_TEXT, m);
  });
});

test('Auto Enrolled is what the levy derives, so the ingest will not churn it', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // The pair has to be self-consistent: with SLBUS non-zero, deriveEnrolType_
  // computes exactly this value, so the next ingest agrees rather than
  // rewriting the row every week.
  const p = S.validateOptIn_('500', '316', 'student account',
    rows(S, [row('500')]), cfg);
  assert.strictEqual(S.deriveEnrolType_(p.markerTo, p.feeTo, cfg), null,
    'null means the ingest sees nothing to change');
});

test('a tuition payment still activates the student', () => {
  const S = load();
  const cfg = S.CONFIG_();
  const p = S.validateOptIn_('500', '316', 'student account',
    rows(S, [row('500')]), cfg);
  const after = S.activationDecision_(
    rows(S, [row('500', p.markerTo, '', p.feeTo)])[0], cfg);
  assert.strictEqual(after.active, true);
  assert.deepStrictEqual(after.reasons, []);
});

test('an opt-out never writes SLBUS, whatever the opt-in did', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // The registrar stamps SLBUS back every ingest, so clearing it here would be
  // reverted within the week — the marker is what removes the entitlement.
  const p = S.validateOptOut_('500', 'approved under the policy',
    rows(S, [row('500', 'Auto Enrolled', 'CA$0.00', 'CA$316.00')]), cfg);
  assert.strictEqual(p.clearsFee, false);
  assert.strictEqual(p.markerTo, cfg.ENROL_OPTED_OUT_TEXT);
});
