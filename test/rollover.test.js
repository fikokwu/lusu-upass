/**
 * Tests for the annual opt-in reset.
 *
 * This is the most destructive path in the system: it writes to the master and
 * clears the ONLY record that a student paid at the LUSU counter — no registrar
 * file has ever heard of Optin Fee, so no ingest can put it back. The cases
 * here are about the date guard (which IS the grace period), what survives a
 * clear, and refusing to run twice.
 */

const test = require('node:test');
const assert = require('node:assert');
const { loadScope, fakeSheet, MASTER_HEADERS } = require('./_harness');

const FILES = [
  // OptIn.gs comes along because the reset reads the opt-in marker through
  // hasOptInMarker_, and already read the payments ledger through
  // currentYearOptInIds_ — the dependency is not new, only now exercised.
  'src/Util.gs', 'src/Config.gs', 'src/Sheets.gs', 'src/Activation.gs',
  'src/OptIn.gs', 'src/Rollover.gs'
];
const EXPOSE = [
  'optInResetDue_', 'expiredOptInBecomes_', 'planOptInReset_',
  'readObjects_', 'CONFIG_', 'field_'
];
const load = () => loadScope(FILES, EXPOSE);

/** [id, first, last, slbus, slbuo, status, campus, level, enrol, optin, repl, badge] */
const row = (id, enrol, optin) =>
  [id, 'Ada', 'Lovelace', 'CA$0.00', 'CA$0.00', 'F', 'TBAY', 'UG', enrol, optin, '', '35519'];

const rows = (S, list) =>
  S.readObjects_(fakeSheet('UPass_Master_list', [MASTER_HEADERS, ...list]), []).rows;

// --- the date guard is the grace period -----------------------------------

test('the reset is not due before 15 September', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // The whole point of the grace period is that last year's opt-in keeps
  // working. Running early takes people off the bus in the exact fortnight
  // the registrar has not finished assessing fees.
  assert.strictEqual(S.optInResetDue_(new Date('2026-08-29T12:00:00'), cfg).due, false);
  assert.strictEqual(S.optInResetDue_(new Date('2026-09-14T23:59:00'), cfg).due, false);
  assert.strictEqual(S.optInResetDue_(new Date('2026-09-15T00:00:00'), cfg).due, true);
});

test('late is still due — a missed year is not skipped', () => {
  const S = load();
  // If nobody runs it until October the grace has over-run. Treating that as
  // "too late, skip the year" would leave every lapsed opt-in riding until the
  // following September.
  const d = S.optInResetDue_(new Date('2026-11-02T12:00:00'), S.CONFIG_());
  assert.strictEqual(d.due, true);
  assert.strictEqual(d.academicYear, 2026);
});

test('the cutoff belongs to the academic year that is running', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // July 2027 is still 2026-27, and its cutoff was September 2026 -- already
  // passed. A naive "this calendar year" would put the cutoff in Sept 2027 and
  // report not-due for the whole spring and summer.
  const d = S.optInResetDue_(new Date('2027-07-31T12:00:00'), cfg);
  assert.strictEqual(d.academicYear, 2026);
  assert.strictEqual(d.due, true);

  const next = S.optInResetDue_(new Date('2027-08-02T12:00:00'), cfg);
  assert.strictEqual(next.academicYear, 2027);
  assert.strictEqual(next.due, false, 'a new year starts with its grace period intact');
});

// --- what an expired opt-in becomes ---------------------------------------

test('an expired opt-in falls to the levy, NEVER to blank', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // The subtle one. When the cell was a list, cutting the marker out left
  // 'Auto Enrolled' behind and the row still said something. With one value it
  // would leave nothing — and an empty EnrolType is exactly what
  // deriveEnrolType_ overwrites, so the NEXT INGEST would stamp 'Auto Enrolled'
  // back and put every student whose grace just expired straight back on the
  // bus. The reset would have undone itself by Monday, silently.
  assert.strictEqual(S.expiredOptInBecomes_('Opt-in', 'CA$316.00', cfg), 'Auto Enrolled');
  assert.strictEqual(S.expiredOptInBecomes_('Opt-in', 'CA$0.00', cfg), 'Not Enrolled');
  assert.strictEqual(S.expiredOptInBecomes_('Optin Fee', 'CA$0.00', cfg), 'Not Enrolled');
});

test('a refund record is never cleared', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // 'Opt-Out Fee Refunded' records a refund the student actually received, and
  // an approved opt-out is not the reset's business. Untouched even though the
  // registrar is still charging them.
  assert.strictEqual(
    S.expiredOptInBecomes_('Opt-Out Fee Refunded', 'CA$316.00', cfg),
    'Opt-Out Fee Refunded');
});

test('a blank or unrelated cell is left alone', () => {
  const S = load();
  const cfg = S.CONFIG_();
  assert.strictEqual(S.expiredOptInBecomes_('', 'CA$0.00', cfg), '');
  assert.strictEqual(S.expiredOptInBecomes_('Staff', 'CA$0.00', cfg), 'Staff',
    'an entitlement is not an opt-in and the reset has no opinion about it');
});

// --- what the plan selects ------------------------------------------------

test('only rows with something to clear are planned', () => {
  const S = load();
  const cfg = S.CONFIG_();
  const plan = S.planOptInReset_(rows(S, [
    row('500', 'Opt-in', ' CA$ 282.00 '),   // the real shape: padded, inner space
    row('501', '', 'CA$0.00'),              // already zero, nothing to clear
    row('502', '', ''),                     // untouched entirely
    row('503', 'Opt-in', 'CA$0.00')         // fee gone but the marker lingers
  ]), cfg);

  assert.deepStrictEqual(plan.map((p) => p.studentId), ['500', '503']);
  assert.strictEqual(plan[0].feeFrom, 'CA$ 282.00',
    'the old value is captured verbatim -- it is the only record left');
  // Not blank. These fixtures carry no SLBUS, so the levy says nothing is
  // charged and the cell lands on 'Not Enrolled' — which is true of them, and
  // is what the next ingest would compute anyway, so it holds.
  assert.strictEqual(plan[0].markerTo, 'Not Enrolled');
});

test('a padded currency string is recognised as non-zero', () => {
  const S = load();
  // ' CA$ 282.00 ' > 0 is false in raw JavaScript, which is how the legacy
  // system read every opt-in student as unpaid. If it read that way here the
  // reset would skip exactly the people it exists to reset.
  const plan = S.planOptInReset_(rows(S, [row('500', '', ' CA$ 282.00 ')]), S.CONFIG_());
  assert.strictEqual(plan.length, 1);
});

test('SLBUS is never in the plan', () => {
  const S = load();
  const cfg = S.CONFIG_();
  const plan = S.planOptInReset_(rows(S, [
    ['600', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', 'CA$0.00', '', '35519']
  ]), cfg);
  // The registrar's levy is stamped from the weekly file on every ingest, so
  // zeroing it here would be overwritten within the week anyway -- and in the
  // meantime it takes a fully paid-up student off the bus.
  assert.deepStrictEqual(plan, []);
});

// --- the grace period must not eat its own payments -----------------------

test('someone who opted in during the grace period is spared', () => {
  const S = loadScope(
    ['src/Util.gs', 'src/Config.gs', 'src/Sheets.gs', 'src/Activation.gs',
     'src/StaffApp.gs', 'src/OptIn.gs', 'src/Rollover.gs'],
    EXPOSE.concat(['currentYearOptInIds_', 'OPTIN_ACTIONS'])
  );
  const cfg = S.CONFIG_();

  // The grace period runs to 15 September, so a student can pay at the desk on
  // 1 September for THIS year. Their brand-new opt-in sits in the same cell as
  // everybody else's leftover and the cell cannot tell them apart. Clearing it
  // would charge them and take them off the bus a fortnight later.
  const paid = S.currentYearOptInIds_([
    { studentId: '500', academicYear: 2026, action: 'OPT_IN',
      timestamp: new Date('2026-09-01T10:00:00Z') }
  ], 2026);
  assert.deepStrictEqual(Object.keys(paid), ['500']);

  const list = rows(S, [row('500', 'Opt-in', 'CA$316.00'), row('501', 'Opt-in', 'CA$282.00')]);
  assert.deepStrictEqual(
    S.planOptInReset_(list, cfg, paid).map((p) => p.studentId), ['501'],
    'only the student with no payment this year is cleared');
});

test('a payment from last year does not spare anybody', () => {
  const S = loadScope(
    ['src/Util.gs', 'src/Config.gs', 'src/Sheets.gs', 'src/Activation.gs',
     'src/StaffApp.gs', 'src/OptIn.gs', 'src/Rollover.gs'],
    EXPOSE.concat(['currentYearOptInIds_'])
  );
  // Last year's opt-in is exactly what the reset exists to clear.
  const paid = S.currentYearOptInIds_([
    { studentId: '500', academicYear: 2025, action: 'OPT_IN',
      timestamp: new Date('2025-09-02T10:00:00Z') }
  ], 2026);
  assert.deepStrictEqual(Object.keys(paid), []);
});

test('an opt-in reversed by a later refund is not spared', () => {
  const S = loadScope(
    ['src/Util.gs', 'src/Config.gs', 'src/Sheets.gs', 'src/Activation.gs',
     'src/StaffApp.gs', 'src/OptIn.gs', 'src/Rollover.gs'],
    EXPOSE.concat(['currentYearOptInIds_'])
  );
  // Latest action wins, not "any opt-in this year" -- otherwise a student who
  // paid and then took a refund is protected by their own reversed payment.
  const paid = S.currentYearOptInIds_([
    { studentId: '500', academicYear: 2026, action: 'OPT_IN',
      timestamp: new Date('2026-09-01T10:00:00Z') },
    { studentId: '500', academicYear: 2026, action: 'OPT_OUT',
      timestamp: new Date('2026-09-08T10:00:00Z') }
  ], 2026);
  assert.deepStrictEqual(Object.keys(paid), []);
});

// --- collapsing EnrolType to one value -------------------------------------

const migLoad = () => loadScope(FILES, EXPOSE.concat(
  ['planEnrolTypeMigration_', 'enrolMatches_', 'deriveEnrolType_']));

/** [id, first, last, slbus, slbuo, status, campus, level, enrol, optin, repl, badge] */
const mrow = (id, enrol, slbus, campus) =>
  [id, 'A', 'B', slbus || 'CA$0.00', 'CA$0.00', 'F', campus === undefined ? 'TBAY' : campus,
   'UG', enrol, '', '', '35519'];

test('an approved opt-out survives the collapse, whatever else is in the cell', () => {
  const S = migLoad();
  const cfg = S.CONFIG_();
  // THE one that matters. Their SLBUS is non-zero because the refund happens in
  // tuition, so collapsing toward 'Auto Enrolled' would hand the row back to
  // the ingest and erase the refund on the next Monday.
  const plan = S.planEnrolTypeMigration_(
    rows(S, [mrow('500', 'Auto Enrolled, Opt-Out Fee Refunded', 'CA$316.00')]), cfg);
  const enrol = plan.filter((c) => c.field === cfg.COL_ENROL_TYPE);
  assert.strictEqual(enrol.length, 1);
  assert.strictEqual(enrol[0].to, 'Opt-Out Fee Refunded');
});

test('a counter payment beats the levy, and an entitlement beats it too', () => {
  const S = migLoad();
  const cfg = S.CONFIG_();
  const to = (enrol, slbus) => {
    const p = S.planEnrolTypeMigration_(rows(S, [mrow('500', enrol, slbus)]), cfg)
      .filter((c) => c.field === cfg.COL_ENROL_TYPE);
    return p.length ? p[0].to : enrol;
  };
  assert.strictEqual(to('Auto Enrolled, Opt-in', 'CA$316.00'), 'Opt-in');
  assert.strictEqual(to('Auto Enrolled, Staff', 'CA$316.00'), 'Staff');
  // Nothing a person decided: follows the levy, which is the one fact we can
  // always recompute.
  assert.strictEqual(to('Auto Enrol', 'CA$316.00'), 'Auto Enrolled');
  assert.strictEqual(to('Auto Enrolled', 'CA$0.00'), 'Not Enrolled');
});

test('a HUM101 row with no campus has TBAY rescued into the campus column', () => {
  const S = migLoad();
  const cfg = S.CONFIG_();
  // The token has been standing in for a campus. Once the cell holds one value
  // an opted-out HUM101 student would fall to CAMPUS_BLANK, so the fact moves
  // to the column that owns it before the collapse.
  const plan = S.planEnrolTypeMigration_(
    rows(S, [mrow('500', 'HUM101, Opt-Out Fee Refunded', 'CA$0.00', '')]), cfg);

  const camp = plan.filter((c) => c.field === cfg.COL_CAMPUS);
  assert.strictEqual(camp.length, 1);
  assert.strictEqual(camp[0].to, 'TBAY');
  // And the enrolment type still collapses to the opt-out.
  assert.strictEqual(
    plan.filter((c) => c.field === cfg.COL_ENROL_TYPE)[0].to, 'Opt-Out Fee Refunded');
});

test('a recorded campus is never overwritten by an implied one', () => {
  const S = migLoad();
  const cfg = S.CONFIG_();
  // HUM101 and ORIL is a contradiction that ENROL_CAMPUS_CONFLICT reports for a
  // human. Quietly resolving it in favour of Thunder Bay would put an Orillia
  // student on a Thunder Bay bus on the strength of a data-entry error.
  const plan = S.planEnrolTypeMigration_(
    rows(S, [mrow('500', 'HUM101', 'CA$0.00', 'ORIL')]), cfg);
  assert.deepStrictEqual(plan.filter((c) => c.field === cfg.COL_CAMPUS), []);
});

test('a cell that is already one value is left alone', () => {
  const S = migLoad();
  const cfg = S.CONFIG_();
  // Rows touched at the counter migrate themselves, so the plan must not churn
  // ten thousand cells that already say what we want.
  assert.deepStrictEqual(
    S.planEnrolTypeMigration_(rows(S, [mrow('500', 'Opt-in', 'CA$0.00')]), cfg), []);
  assert.deepStrictEqual(
    S.planEnrolTypeMigration_(rows(S, [mrow('501', 'Auto Enrolled', 'CA$316.00')]), cfg), []);
});

// --- clearing opt-out markers nobody can account for -----------------------

const clrLoad = () => loadScope(FILES, EXPOSE.concat(
  ['planOptOutClear_', 'currentYearOptOutIds_', 'enrolMatches_', 'deriveEnrolType_',
   'OPTIN_ACTIONS']));

test('an opt-out the ledger records is left alone', () => {
  const S = clrLoad();
  const cfg = S.CONFIG_();
  // An approved opt-out is a refund somebody actually received. The dated row
  // is the evidence, and it stands.
  const granted = S.currentYearOptOutIds_([
    { studentId: '500', academicYear: 2026, action: S.OPTIN_ACTIONS.OPT_OUT,
      timestamp: new Date('2026-09-01') }
  ], 2026);
  const plan = S.planOptOutClear_(
    rows(S, [mrow('500', 'Opt-Out Fee Refunded', 'CA$316.00')]), cfg, granted);
  assert.deepStrictEqual(plan, []);
});

test('an opt-out with nothing behind it is cleared to what the levy says', () => {
  const S = clrLoad();
  const cfg = S.CONFIG_();
  // Not to blank: an empty EnrolType is what the next ingest overwrites, so
  // blanking would just become 'Auto Enrolled' on Monday by a route nobody
  // chose. Saying it outright is the same answer, arrived at deliberately.
  const plan = S.planOptOutClear_(rows(S, [
    mrow('500', 'Opt-Out Fee Refunded', 'CA$316.00'),
    mrow('501', 'Fee Removed', 'CA$0.00')
  ]), cfg, {});

  assert.deepStrictEqual(plan.map((p) => [p.studentId, p.to]),
    [['500', 'Auto Enrolled'], ['501', 'Not Enrolled']]);
});

test('a row that is not opted out is not the clear\'s business', () => {
  const S = clrLoad();
  const cfg = S.CONFIG_();
  assert.deepStrictEqual(S.planOptOutClear_(rows(S, [
    mrow('500', 'Opt-in', 'CA$0.00'),
    mrow('501', 'Staff', 'CA$0.00'),
    mrow('502', 'Auto Enrolled', 'CA$316.00')
  ]), cfg, {}), []);
});

test('a latest action of OPT_IN does not count as a granted opt-out', () => {
  const S = clrLoad();
  // Somebody who opted out and then paid to rejoin is not opted out at all, so
  // their marker has nothing behind it and goes.
  const granted = S.currentYearOptOutIds_([
    { studentId: '500', academicYear: 2026, action: S.OPTIN_ACTIONS.OPT_OUT,
      timestamp: new Date('2026-09-01') },
    { studentId: '500', academicYear: 2026, action: S.OPTIN_ACTIONS.OPT_IN,
      timestamp: new Date('2026-09-05') }
  ], 2026);
  assert.deepStrictEqual(granted, {});
});

test('last year\'s approval does not protect this year\'s marker', () => {
  const S = clrLoad();
  // The refund applied to last year's levy. This year the student is charged
  // again and has not asked for anything.
  const granted = S.currentYearOptOutIds_([
    { studentId: '500', academicYear: 2025, action: S.OPTIN_ACTIONS.OPT_OUT,
      timestamp: new Date('2025-09-01') }
  ], 2026);
  assert.deepStrictEqual(granted, {});
});
