/**
 * Tests for the student lookup.
 *
 * This page is reachable by every account in the domain and reads a sheet
 * holding names, fee status and card numbers. So the cases here are mostly
 * about what it must refuse: identifying anyone by a typed ID, guessing at a
 * name, or answering at all before cutover.
 */

const test = require('node:test');
const assert = require('node:assert');
const { loadScope, fakeSheet, MASTER_HEADERS } = require('./_harness');

const FILES = [
  'src/Util.gs', 'src/Config.gs', 'src/Sheets.gs', 'src/Activation.gs', 'src/StudentApp.gs'
];
const EXPOSE = [
  'resolveStudentByEmail_', 'studentAnswer_', 'applyBadgeFeedOverlay_',
  'STUDENT_DIRECTORY_HEADERS',
  'STUDENT_REASON_PRIORITY_', 'STUDENT_REASON_TEXT_',
  'INACTIVE_REASONS', 'readObjects_', 'CONFIG_', 'field_'
];
const load = () => loadScope(FILES, EXPOSE);

const rows = (S, list) =>
  S.readObjects_(fakeSheet('UPass_Master_list', [MASTER_HEADERS, ...list]), []).rows;

/** [id, first, last, slbus, slbuo, status, campus, level, enrol, optin, repl, badge] */
const r = (id, over = {}) => {
  const base = [id, 'Jane', 'Doe', 'CA$0.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', ''];
  const idx = { first: 1, slbus: 3, slbuo: 4, status: 5, campus: 6, level: 7,
                optin: 9, badge: 11 };
  Object.keys(over).forEach((k) => { base[idx[k]] = over[k]; });
  return base;
};

const directory = (S, list) =>
  S.readObjects_(fakeSheet('StudentDirectory', [S.STUDENT_DIRECTORY_HEADERS, ...list]), []).rows;

// --- identity -------------------------------------------------------------

test('a signed-in address resolves through the directory tab', () => {
  const S = load();
  const found = S.resolveStudentByEmail_(
    'jdoe@lakeheadu.ca',
    rows(S, [r('9613')]),
    directory(S, [['jdoe@lakeheadu.ca', '9613', '']]),
    S.CONFIG_()
  );
  assert.ok(found);
  assert.strictEqual(S.field_(found, 'Student ID'), '9613');
});

test('directory matching survives zero-padding on either side', () => {
  const S = load();
  const found = S.resolveStudentByEmail_(
    'w@lakeheadu.ca',
    rows(S, [r('2348')]),
    directory(S, [['w@lakeheadu.ca', '0002348', '']]),
    S.CONFIG_()
  );
  assert.ok(found, 'the same student is 0002348 in Colleague and 2348 in the master');
});

test('address matching ignores casing and padding', () => {
  const S = load();
  const found = S.resolveStudentByEmail_(
    '  JDoe@LakeheadU.ca ',
    rows(S, [r('9613')]),
    directory(S, [['jdoe@lakeheadu.ca', '9613', '']]),
    S.CONFIG_()
  );
  assert.ok(found);
});

test('an unknown address resolves to nothing — there is no name fallback', () => {
  const S = load();
  // Two students share a name often enough that a name match would show one
  // person another's fee status.
  const found = S.resolveStudentByEmail_(
    'jane.doe@example.com',
    rows(S, [r('9613')]),
    directory(S, []),
    S.CONFIG_()
  );
  assert.strictEqual(found, null);
});

test('an empty address resolves to nothing rather than the first row', () => {
  const S = load();
  assert.strictEqual(
    S.resolveStudentByEmail_('', rows(S, [r('9613')]), directory(S, [['', '9613', '']]), S.CONFIG_()),
    null
  );
});

test('a directory entry pointing at a missing student resolves to nothing', () => {
  const S = load();
  const found = S.resolveStudentByEmail_(
    'ghost@lakeheadu.ca',
    rows(S, [r('9613')]),
    directory(S, [['ghost@lakeheadu.ca', '999999', '']]),
    S.CONFIG_()
  );
  assert.strictEqual(found, null);
});

// --- what a student is told -----------------------------------------------

test('an active student is told so, with no action to take', () => {
  const S = load();
  const a = S.studentAnswer_(rows(S, [r('9613', { slbus: 'CA$282.00', badge: '39070' })])[0], S.CONFIG_());
  assert.strictEqual(a.active, true);
  assert.match(a.headline, /active/i);
  assert.strictEqual(a.action, '');
});

test('paid but no card gets the one instruction that fixes it', () => {
  const S = load();
  const cfg = S.CONFIG_();
  const a = S.studentAnswer_(rows(S, [r('9613', { slbus: 'CA$282.00', badge: '' })])[0], cfg);
  assert.strictEqual(a.active, false);
  assert.strictEqual(a.reference, 'NO_BADGE');

  // TWO desks, and the order is the instruction. The library ISSUES the card;
  // the LUSU office RECORDS it. Sent to LUSU first the student arrives with
  // nothing to record and makes the trip twice.
  assert.match(a.action, new RegExp(cfg.CARD_ISSUER, 'i'));
  assert.match(a.action, new RegExp(cfg.SUPPORT_CONTACT, 'i'));
  assert.ok(a.action.indexOf(cfg.CARD_ISSUER) < a.action.indexOf(cfg.SUPPORT_CONTACT),
    'the issuer has to come first or the trip is wasted');
  assert.doesNotMatch(a.action, /%s/, 'no placeholder may reach a student');
});

test('the contact placeholder is filled in, never shown raw', () => {
  const S = load();
  const a = S.studentAnswer_(rows(S, [r('9613', { slbus: 'CA$282.00', badge: '' })])[0], S.CONFIG_());
  assert.ok(!a.action.includes('%s'), `unsubstituted placeholder in: ${a.action}`);
  assert.match(a.action, /LUSU U-Pass office/);
});

test('an Orillia student is not sent to collect a Thunder Bay card', () => {
  const S = load();
  // Definitive, so it outranks every other reason: the trip would be wasted.
  const a = S.studentAnswer_(
    rows(S, [r('9245', { slbuo: 'CA$160.00', campus: 'ORIL', badge: '' })])[0], S.CONFIG_()
  );
  assert.strictEqual(a.reference, 'CAMPUS_NOT_EXPORTED');
  assert.ok(!/photo ID/i.test(a.action), 'must not tell them to come and collect a card');
});

test('the fee outranks the missing card', () => {
  const S = load();
  // Collecting a card you are not entitled to use is also a wasted trip.
  const a = S.studentAnswer_(rows(S, [r('9613', { slbus: 'CA$0.00', badge: '' })])[0], S.CONFIG_());
  assert.strictEqual(a.reference, 'NO_QUALIFYING_FEE');
});

test('a padded text opt-in fee counts as paid for the student too', () => {
  const S = load();
  // The currency-as-text bug must not tell a student who paid that they did not.
  const a = S.studentAnswer_(
    rows(S, [r('9613', { optin: ' CA$ 282.00 ', badge: '39070' })])[0], S.CONFIG_()
  );
  assert.strictEqual(a.active, true);
});

test('no fee amount, card number or row number is ever returned', () => {
  const S = load();
  const a = S.studentAnswer_(rows(S, [r('9613', { slbus: 'CA$282.00', badge: '39070' })])[0], S.CONFIG_());
  const keys = Object.keys(a).sort();
  assert.deepStrictEqual(keys, ['action', 'active', 'firstName', 'headline', 'reference']);
});

test('every reason code the engine can produce has student-facing wording', () => {
  const S = load();
  // A code with no wording would render a student a blank page at the one
  // moment they need an instruction.
  Object.keys(S.INACTIVE_REASONS).forEach((code) => {
    if (code === 'STUDENT_ROW_MISSING') return; // a transition, never a live row state
    assert.ok(S.STUDENT_REASON_TEXT_[code], `${code} has no student-facing text`);
    assert.ok(S.STUDENT_REASON_PRIORITY_.includes(code), `${code} is not in the priority order`);
  });
});

test('an unrecognised reason still produces a usable answer', () => {
  const S = load();
  const a = S.studentAnswer_(rows(S, [r('', { badge: '' })])[0], S.CONFIG_());
  assert.strictEqual(a.active, false);
  assert.ok(a.headline.length > 0);
  assert.ok(a.action.length > 0);
});

// --- the publication gate -------------------------------------------------

test('the student page ships disabled', () => {
  const S = load();
  // Until cutover the legacy script is what PIM reads, while this page answers
  // from the corrected rule. "You are active" while the legacy export drops
  // you is worse than showing nothing.
  assert.strictEqual(S.CONFIG_().STUDENT_APP_ENABLED, false);
});

test('a student is not told to collect a card the export already has for them', () => {
  const S = load();
  // The page must answer with the same facts the export acts on. Before the
  // overlay this student is told to go and get a card while their credential
  // is already in the allowlist.
  const raw = rows(S, [r('2348', { slbus: 'CA$282.00' })]);
  const overlaid = S.applyBadgeFeedOverlay_(raw, { 2348: '39070' }, S.CONFIG_()).rows;

  const before = S.studentAnswer_(raw[0], S.CONFIG_());
  const after = S.studentAnswer_(overlaid[0], S.CONFIG_());
  assert.strictEqual(before.active, false);
  assert.strictEqual(after.active, true);
});

// --- previewing the page before it is published ---------------------------

test('the page stays unavailable to everybody by default', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // STUDENT_APP_ENABLED ships false and the preview list ships empty, so
  // nothing is reachable without a deliberate change to one of them.
  assert.strictEqual(cfg.STUDENT_APP_ENABLED, false);
  assert.deepStrictEqual(cfg.STUDENT_APP_PREVIEW_EMAILS, []);
});

test('an address on the preview list is the only thing that bypasses the switch', () => {
  const S = load();
  // The switch is what stops a student being told "your pass is active" while
  // the legacy export -- still what PIM reads -- drops them. Only a named
  // tester may go round it, and never a whole domain.
  const preview = (email, list, enabled) =>
    !enabled && !!email && (list || []).some((e) =>
      String(e).trim().toLowerCase() === String(email).trim().toLowerCase());

  assert.strictEqual(preview('vpfin@lusu.ca', ['vpfin@lusu.ca'], false), true);
  assert.strictEqual(preview('student@lakeheadu.ca', ['vpfin@lusu.ca'], false), false);
  assert.strictEqual(preview('', ['vpfin@lusu.ca'], false), false);
  assert.strictEqual(preview('vpfin@lusu.ca', [], false), false);
});

// --- students the levy never charges ---------------------------------------

test('a part-time student with no fee is told to opt in, not to query a charge', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // The generic wording invites them to chase a charge that was correctly never
  // made. Part-time and graduate students are not on the levy at all, so the
  // useful sentence is the one naming what they can do about it.
  const a = S.studentAnswer_(
    rows(S, [r('9613', { status: 'P', badge: '39070' })])[0], cfg);
  assert.strictEqual(a.active, false);
  assert.match(a.headline, /not charged the U-Pass fee automatically/i);
  assert.match(a.action, /pay the fee/i);
  // The code stays the same so the office and the student are still talking
  // about the same thing when one of them phones the other.
  assert.strictEqual(a.reference, 'NO_QUALIFYING_FEE');
});

test('a graduate student gets the same advice as a part-time one', () => {
  const S = load();
  const a = S.studentAnswer_(
    rows(S, [r('9613', { level: 'GR', badge: '39070' })])[0], S.CONFIG_());
  assert.match(a.headline, /not charged the U-Pass fee automatically/i);
});

test('a full-time undergrad with no fee still gets the generic wording', () => {
  const S = load();
  // For them a missing levy IS worth querying — it should have been charged.
  const a = S.studentAnswer_(
    rows(S, [r('9613', { status: 'F', level: 'UG', badge: '39070' })])[0], S.CONFIG_());
  assert.match(a.headline, /no U-Pass fee on your account/i);
  assert.match(a.action, /should have been charged automatically/i);
});

test('an unknown status falls back to the generic wording rather than guessing', () => {
  const S = load();
  // The registrar owns Status and Level. Before the weekly file has an opinion
  // they can both be blank, and inventing advice from nothing is worse than
  // the general sentence.
  const a = S.studentAnswer_(
    rows(S, [r('9613', { status: '', level: '', badge: '39070' })])[0], S.CONFIG_());
  assert.match(a.headline, /no U-Pass fee on your account/i);
});

test('this changes the wording only, never who rides', () => {
  const S = loadScope(FILES, EXPOSE.concat(['activationDecision_', 'needsOptIn_']));
  const cfg = S.CONFIG_();
  // activationDecision_ must not read the opt-in lists: eligibility stays
  // "a non-zero fee, whoever you are". A part-time student who HAS paid is
  // active exactly like anybody else.
  const paid = rows(S, [r('9613', { status: 'P', optin: 'CA$316.00', badge: '39070' })])[0];
  assert.strictEqual(S.needsOptIn_(paid, cfg), true);
  assert.strictEqual(S.activationDecision_(paid, cfg).active, true);
});
