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
  'src/Util.gs', 'src/Config.gs', 'src/Sheets.gs', 'src/Activation.gs', 'src/Rollover.gs'
];
const EXPOSE = [
  'optInResetDue_', 'clearOptInMarker_', 'planOptInReset_',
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

// --- what survives a clear ------------------------------------------------

test('the opt-in marker is removed and the rest of the cell survives', () => {
  const S = load();
  const p = S.CONFIG_().OPTIN_MARKER_PATTERN;
  assert.strictEqual(S.clearOptInMarker_('Opt-in', p), '');
  assert.strictEqual(S.clearOptInMarker_('Optin Fee', p), '');
  assert.strictEqual(S.clearOptInMarker_('Opt-in, Bursary', p), 'Bursary');
  assert.strictEqual(S.clearOptInMarker_('Bursary, Opt-in', p), 'Bursary');
  assert.strictEqual(S.clearOptInMarker_('Bursary; Opt in; Athletics', p), 'Bursary, Athletics');
});

test('a refund record is never cleared', () => {
  const S = load();
  // 'Opt-Out Fee Refunded' lives in the same column and records a refund the
  // student actually received. Erasing it would destroy the evidence for it.
  const p = S.CONFIG_().OPTIN_MARKER_PATTERN;
  assert.strictEqual(S.clearOptInMarker_('Opt-Out Fee Refunded', p), 'Opt-Out Fee Refunded');
});

test('a blank or unrelated cell is left alone', () => {
  const S = load();
  const p = S.CONFIG_().OPTIN_MARKER_PATTERN;
  assert.strictEqual(S.clearOptInMarker_('', p), '');
  assert.strictEqual(S.clearOptInMarker_('Athletics', p), 'Athletics');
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
  assert.strictEqual(plan[0].markerTo, '');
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
