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
  'validateOptIn_', 'validateOptOut_', 'addOptInMarker_', 'formatMoney_',
  'currentYearOptInIds_', 'clearOptInMarker_', 'activationDecision_',
  'enrolMatches_', 'stripEnrolValues_', 'deriveEnrolType_', 'enrolTokens_', 'normaliseEnrolSpelling_',
  'readObjects_', 'CONFIG_', 'field_'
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

test('the amount is written in one format, whatever was typed', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // The live sheet holds 'CA$282.00', ' CA$ 282.00 ' and one bare '282', all
  // from hand-editing -- and ' CA$ 282.00 ' > 0 is false in raw JavaScript.
  ['316', '$316', 'CA$316.00', ' CA$ 316.00 ', 316].forEach((typed) => {
    const p = S.validateOptIn_('500', typed, 'cash', rows(S, [row('500')]), cfg);
    assert.strictEqual(p.feeTo, 'CA$316.00', `typed as ${JSON.stringify(typed)}`);
  });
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

test('opting out zeroes the fee and removes the marker', () => {
  const S = load();
  const cfg = S.CONFIG_();
  const p = S.validateOptOut_('500', 'withdrew from studies',
    rows(S, [row('500', 'Opt-in, Bursary', ' CA$ 316.00 ')]), cfg);
  assert.strictEqual(p.feeTo, cfg.OPTIN_RESET_VALUE);
  assert.strictEqual(p.markerTo, 'Bursary', 'the rest of the cell survives');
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
  assert.match(p.markerTo, /Opt-Out Fee Refunded/);
  assert.match(p.markerTo, /Auto Enrol/,
    'the record that they are tuition-charged must survive');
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
  assert.doesNotMatch(p.markerTo, /Opt-Out/);
  assert.match(p.markerTo, /Opt-in/);
  assert.match(p.markerTo, /Auto Enrol/, 'the tuition-charge record survives');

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

test('the marker this app writes is one the reset can strip', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // If these two disagree the September reset zeroes the fee and leaves the
  // marker, which reads as "opted in but never paid" -- worse than either.
  const marked = S.addOptInMarker_('', cfg.OPTIN_MARKER_TEXT, cfg.OPTIN_MARKER_PATTERN);
  assert.strictEqual(marked, 'Opt-in');
  assert.strictEqual(S.clearOptInMarker_(marked, cfg.OPTIN_MARKER_PATTERN), '');
});

test('marking twice does not double up', () => {
  const S = load();
  const cfg = S.CONFIG_();
  const once = S.addOptInMarker_('Bursary', cfg.OPTIN_MARKER_TEXT, cfg.OPTIN_MARKER_PATTERN);
  assert.strictEqual(once, 'Bursary, Opt-in');
  assert.strictEqual(
    S.addOptInMarker_(once, cfg.OPTIN_MARKER_TEXT, cfg.OPTIN_MARKER_PATTERN), once);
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
