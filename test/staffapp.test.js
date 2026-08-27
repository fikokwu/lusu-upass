/**
 * Tests for the staff web app's server logic.
 *
 * The app is reachable by every account in the domain once deployed, and its
 * one write path touches the sheet that decides who boards a bus. So the cases
 * here are about authorisation failing closed, a counter never being told
 * something untrue, and the assignment guard that the export cannot catch.
 */

const test = require('node:test');
const assert = require('node:assert');
const { loadScope, fakeSheet, MASTER_HEADERS } = require('./_harness');

const FILES = [
  'src/Util.gs', 'src/Config.gs', 'src/Sheets.gs', 'src/Activation.gs', 'src/StaffApp.gs'
];
const EXPOSE = [
  'assertStaff_', 'staffSearchRows_', 'describeStudent_', 'validateBadgeAssignment_',
  'applyBadgeFeedOverlay_', 'INACTIVE_REASONS', 'readObjects_', 'CONFIG_', 'field_'
];
const load = () => loadScope(FILES, EXPOSE);

function rows(S, list) {
  return S.readObjects_(fakeSheet('UPass_Master_list', [MASTER_HEADERS, ...list]), []).rows;
}

/** [id, first, last, slbus, slbuo, status, campus, level, enrol, optin, repl, badge] */
const r = (id, over = {}) => {
  const base = [id, 'Ada', 'Lovelace', 'CA$0.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', ''];
  const idx = { first: 1, last: 2, slbus: 3, slbuo: 4, campus: 6, optin: 9, badge: 11 };
  Object.keys(over).forEach((k) => { base[idx[k]] = over[k]; });
  return base;
};

// --- authorisation --------------------------------------------------------

test('an empty staff list authorises nobody, not everybody', () => {
  const S = load();
  // The app is reachable by every account in the domain, students included, so
  // a misconfiguration must lock staff out rather than let students in.
  assert.throws(
    () => S.assertStaff_('someone@lakeheadu.ca', { STAFF_EMAILS: [] }),
    /BLOCKED.*nobody is authorised/s
  );
});

test('an allowlisted address is accepted regardless of casing or padding', () => {
  const S = load();
  const cfg = { STAFF_EMAILS: ['Desk@lakeheadu.ca'] };
  assert.strictEqual(S.assertStaff_(' DESK@lakeheadu.ca ', cfg), 'desk@lakeheadu.ca');
});

test('an address not on the list is refused by name', () => {
  const S = load();
  assert.throws(
    () => S.assertStaff_('student@lakeheadu.ca', { STAFF_EMAILS: ['desk@lakeheadu.ca'] }),
    /student@lakeheadu\.ca is not on the U-Pass staff list/
  );
});

test('an unidentifiable caller is refused', () => {
  const S = load();
  // Session.getActiveUser() returns '' under some deployment settings; that
  // must not read as "allowed".
  assert.throws(() => S.assertStaff_('', { STAFF_EMAILS: ['desk@lakeheadu.ca'] }), /Could not identify you/);
});

// --- lookup ---------------------------------------------------------------

test('a zero-padded ID finds the unpadded master row', () => {
  const S = load();
  const found = S.staffSearchRows_(rows(S, [r('2348')]), '0002348', S.CONFIG_());
  assert.strictEqual(found.matches.length, 1);
});

test('searching by name is case-insensitive and matches either part', () => {
  const S = load();
  const list = rows(S, [r('1', { first: 'Jane', last: 'Doe' })]);
  assert.strictEqual(S.staffSearchRows_(list, 'doe', S.CONFIG_()).matches.length, 1);
  assert.strictEqual(S.staffSearchRows_(list, 'JANE', S.CONFIG_()).matches.length, 1);
});

test('an empty query returns nothing rather than the whole roster', () => {
  const S = load();
  const found = S.staffSearchRows_(rows(S, [r('1'), r('2')]), '   ', S.CONFIG_());
  assert.deepStrictEqual(found.matches, []);
});

test('a truncated result set says so', () => {
  const S = load();
  // Being silently cut off at a counter means someone is told they are not in
  // the system.
  const many = rows(S, Array.from({ length: 60 }, (_, i) => r(String(i + 1), { last: 'Smith' })));
  const found = S.staffSearchRows_(many, 'smith', S.CONFIG_());
  assert.strictEqual(found.truncated, true);
  assert.strictEqual(found.total, 60);
  assert.strictEqual(found.matches.length, 50);
});

// --- what the counter is told ---------------------------------------------

test('an active student is described as active with no reasons', () => {
  const S = load();
  const d = S.describeStudent_(rows(S, [r('500', { slbus: 'CA$282.00', badge: '39070' })])[0], S.CONFIG_());
  assert.strictEqual(d.active, true);
  assert.deepStrictEqual(d.reasons, []);
});

test('the reasons shown match what the export will actually do', () => {
  const S = load();
  // Derived from activationDecision_ rather than re-implemented here, so a
  // student is never told one thing while the file does another.
  const d = S.describeStudent_(rows(S, [r('500', { campus: '', badge: '' })])[0], S.CONFIG_());
  assert.strictEqual(d.active, false);
  assert.ok(d.reasons.includes(S.INACTIVE_REASONS.NO_QUALIFYING_FEE));
  assert.ok(d.reasons.includes(S.INACTIVE_REASONS.NO_BADGE));
  assert.ok(d.reasons.includes(S.INACTIVE_REASONS.CAMPUS_BLANK));
});

test('a padded text opt-in fee reads as paid at the counter', () => {
  const S = load();
  const d = S.describeStudent_(rows(S, [r('500', { optin: ' CA$ 282.00 ' })])[0], S.CONFIG_());
  assert.strictEqual(d.paid, true, 'the currency-as-text bug must not tell staff a payer is unpaid');
  assert.strictEqual(d.fees['Optin Fee'].value, 282);
});

// --- assignment guard -----------------------------------------------------

test('a badge already held by another student is refused', () => {
  const S = load();
  // The export deduplicates tokens, so this would never surface as an error --
  // it would just hand one student's access to the other.
  const list = rows(S, [r('500'), r('501', { badge: '35519' })]);
  assert.throws(
    () => S.validateBadgeAssignment_('500', '35519', list, S.CONFIG_()),
    /already recorded against student 501/
  );
});

test('re-recording a student’s own badge is not a conflict', () => {
  const S = load();
  const list = rows(S, [r('500', { badge: '35519' })]);
  const plan = S.validateBadgeAssignment_('500', '35519', list, S.CONFIG_());
  assert.strictEqual(plan.previousBadgeId, '35519');
});

test('a mis-keyed badge is refused before anything is written', () => {
  const S = load();
  assert.throws(
    () => S.validateBadgeAssignment_('500', 'Opt-in', rows(S, [r('500')]), S.CONFIG_()),
    /is not 4-10 digits/
  );
});

test('assigning to a student who is not in the master is refused', () => {
  const S = load();
  assert.throws(
    () => S.validateBadgeAssignment_('999', '35519', rows(S, [r('500')]), S.CONFIG_()),
    /not in the master list/
  );
});

test('a valid assignment carries the row and the badge it replaces', () => {
  const S = load();
  const plan = S.validateBadgeAssignment_('500', '41998', rows(S, [r('500', { badge: '39070' })]), S.CONFIG_());
  assert.strictEqual(plan.row, 2);
  assert.strictEqual(plan.badgeId, '41998');
  assert.strictEqual(plan.previousBadgeId, '39070', 'the card that stops working');
});

test('a zero-padded query assigns to the one existing student', () => {
  const S = load();
  const plan = S.validateBadgeAssignment_('0000500', '41998', rows(S, [r('500')]), S.CONFIG_());
  assert.strictEqual(plan.studentId, '500');
});

test('the assignment write path is blocked before cutover', () => {
  const S = loadScope(FILES, ['assertWritable_', 'CONFIG_']);
  // staffAssignBadge validates first and only then calls assertWritable_, so
  // the counter sees a real BLOCKED message rather than a silent no-op.
  assert.throws(() => S.assertWritable_(S.CONFIG_().MASTER_SHEET_NAME), /BLOCKED/);
});

// --- the badge feed overlay ----------------------------------------------
//
// The card office's badges live in our BadgeFeed tab until cutover, so the
// master's UPASSID column is not the whole truth. The worklist, the lookup and
// the assignment guard all read master ⊕ feed for that reason.

test('a student whose card arrived by email is not on the "needs a card" list', () => {
  const S = load();
  // Read raw, this student is NO_BADGE and staff would send them away to
  // collect a card they are already carrying, while the export has them active.
  const raw = rows(S, [r('2348', { slbus: 'CA$282.00' })]);
  assert.ok(S.describeStudent_(raw[0], S.CONFIG_()).reasons
    .includes(S.INACTIVE_REASONS.NO_BADGE));

  const overlaid = S.applyBadgeFeedOverlay_(raw, { 2348: '39070' }, S.CONFIG_()).rows;
  const d = S.describeStudent_(overlaid[0], S.CONFIG_());
  assert.strictEqual(d.active, true);
  assert.deepStrictEqual(d.reasons, []);
  assert.strictEqual(d.badgeId, '39070');
});

test('the assignment guard sees a card already issued through the feed', () => {
  const S = load();
  // PIM keys on the credential, not the person. Without the overlay this
  // assignment would pass and hand one student's access to the other.
  const raw = rows(S, [r('2348', { slbus: 'CA$282.00' }), r('2349', { slbus: 'CA$282.00' })]);
  const overlaid = S.applyBadgeFeedOverlay_(raw, { 2348: '39070' }, S.CONFIG_()).rows;

  assert.throws(
    () => S.validateBadgeAssignment_('2349', '39070', overlaid, S.CONFIG_()),
    /already recorded against student 2348/
  );
});

test('the overlay still points the assignment at the master row', () => {
  const S = load();
  // The write targets plan.row, so the overlay must preserve _row or the
  // badge would be written against the wrong student.
  const raw = rows(S, [r('1000'), r('2348', { slbus: 'CA$282.00' })]);
  const overlaid = S.applyBadgeFeedOverlay_(raw, { 2348: '39070' }, S.CONFIG_()).rows;
  const plan = S.validateBadgeAssignment_('2348', '31500', overlaid, S.CONFIG_());
  assert.strictEqual(plan.row, 3);
  assert.strictEqual(plan.previousBadgeId, '39070');
});
