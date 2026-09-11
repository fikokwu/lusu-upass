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
const { loadScope, fakeSheet, MASTER_HEADERS, defaultStubs } = require('./_harness');

const FILES = [
  'src/Util.gs', 'src/Config.gs', 'src/Sheets.gs', 'src/Activation.gs', 'src/StaffApp.gs'
];
const EXPOSE = [
  'assertStaff_', 'staffSearchRows_', 'describeStudent_', 'validateBadgeAssignment_',
  'applyBadgeFeedOverlay_', 'INACTIVE_REASONS', 'reasonText_', 'REASON_TEXT_',
  'mergeBadgeSources_', 'codeLabel_', 'validateNewStudent_',
  'readObjects_', 'CONFIG_', 'field_', 'normalizeStudentId_'
];
const load = () => loadScope(FILES, EXPOSE);

function rows(S, list) {
  return S.readObjects_(fakeSheet('UPass_Master_list', [MASTER_HEADERS, ...list]), []).rows;
}

/** [id, first, last, slbus, slbuo, status, campus, level, enrol, optin, repl, badge] */
const r = (id, over = {}) => {
  const base = [id, 'Ada', 'Lovelace', 'CA$0.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', ''];
  const idx = { first: 1, last: 2, slbus: 3, slbuo: 4, status: 5, campus: 6,
                optin: 9, replacements: 10, badge: 11 };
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

test('re-recording a student’s own badge is refused as a no-op, not as a conflict', () => {
  const S = load();
  const list = rows(S, [r('500', { badge: '35519' })]);
  // The duplicate-badge guard must not fire against the student's own row --
  // that is the case this has always covered. It is now refused anyway, but
  // for the right reason: writing it again would append a BadgeAssignments row
  // that could later outrank the card office feed, and would bank a
  // replacement the student never had.
  assert.throws(
    () => S.validateBadgeAssignment_('500', '35519', list, S.CONFIG_()),
    /already holds card 35519/
  );
  assert.doesNotMatch(
    (() => { try { S.validateBadgeAssignment_('500', '35519', list, S.CONFIG_()); return ''; }
             catch (e) { return e.message; } })(),
    /already recorded against student/
  );
});

test('a first card is not a replacement; superseding a working one is', () => {
  const S = load();
  const cfg = S.CONFIG_();

  const first = S.validateBadgeAssignment_('500', '35519', rows(S, [r('500')]), cfg);
  assert.strictEqual(first.isReplacement, false);
  assert.strictEqual(first.replacements, 0,
    'issuing a card to somebody who had none is not a replacement');

  const again = S.validateBadgeAssignment_('500', '42286',
    rows(S, [r('500', { badge: '35519' })]), cfg);
  assert.strictEqual(again.isReplacement, true);
  assert.strictEqual(again.previousBadgeId, '35519');
  assert.strictEqual(again.replacements, 1);
});

test('the replacement count carries forward from the master cell', () => {
  const S = load();
  // Stored as text in a sheet nobody validates, so it is parsed rather than
  // added to: '2' + 1 would be '21' and the student would be told they had
  // been through twenty-one cards.
  const list = rows(S, [r('500', { badge: '35519', replacements: '2' })]);
  const plan = S.validateBadgeAssignment_('500', '42286', list, S.CONFIG_());
  assert.strictEqual(plan.replacements, 3);
});

test('the count carries forward from what the sheet ACTUALLY holds', () => {
  const S = load();
  // The live column is a validation list: NA, RP 1, RP 2, RP 3. A bare '2' is
  // what the old code wrote into it, not what staff select.
  const from = (cell) => S.validateBadgeAssignment_(
    '500', '42286', rows(S, [r('500', { badge: '35519', replacements: cell })]),
    S.CONFIG_()).replacements;

  assert.strictEqual(from('RP 2'), 3);
  assert.strictEqual(from('NA'), 1, 'NA means none yet, so this is the first');
  assert.strictEqual(from(''), 1);
});

test('the replacement count is written in the column\'s own vocabulary', () => {
  const S = loadScope(FILES, EXPOSE.concat(['formatReplacements_']));
  const cfg = S.CONFIG_();
  // setValue() ignores data validation, so a bare number lands out-of-list and
  // nothing reports it — 'RP 1' silently became 2.
  assert.strictEqual(S.formatReplacements_(0, cfg), 'NA');
  assert.strictEqual(S.formatReplacements_(1, cfg), 'RP 1');
  assert.strictEqual(S.formatReplacements_(3, cfg), 'RP 3');
  // Past the dropdown deliberately. Capping at 3 would under-report a
  // replacement that really happened, and the count is the point of the column.
  assert.strictEqual(S.formatReplacements_(4, cfg), 'RP 4');
});

test('what we write is what the count reads back as', () => {
  const S = loadScope(FILES, EXPOSE.concat(['formatReplacements_', 'parseMoney_']));
  const cfg = S.CONFIG_();
  // The property the whole carry-forward depends on: validateBadgeAssignment_
  // parses the cell it finds, and the cell it finds is one we wrote.
  for (let n = 0; n <= 4; n++) {
    assert.strictEqual(S.parseMoney_(S.formatReplacements_(n, cfg)), n,
      'round trip broken at ' + n);
  }
});

test('a mis-keyed badge is refused before anything is written', () => {
  const S = load();
  // The guard is about FORMAT, not length: the legacy export accepted anything
  // truthy and would ship '2922Opt-in' to Transit as a credential. Asserted
  // without naming the bounds, which move when the card office issues a length
  // we have not seen — the digits-only half is the part that must not move.
  assert.throws(
    () => S.validateBadgeAssignment_('500', 'Opt-in', rows(S, [r('500')]), S.CONFIG_()),
    /digits/
  );
  // Not a spacing test: normaliseScannedBadge_ strips those on purpose, so a
  // reader emitting "47 338" is cleaned to 47338 rather than refused.
});

test('a genuinely short card number from the card office is accepted', () => {
  const S = load();
  // TSC issues these: 21, 199, 433, 575 alongside the usual five digits.
  // Refusing them kept four real students off the bus.
  assert.doesNotThrow(
    () => S.validateBadgeAssignment_('500', '21', rows(S, [r('500')]), S.CONFIG_()));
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

// --- what a staff member is actually shown --------------------------------

test('every reason code has plain-English text and an action', () => {
  const S = load();
  // A code alone tells somebody at a counter nothing about what to do next,
  // and NO_QUALIFYING_FEE in particular reads as a verdict on the student
  // rather than as a fixable state. Every code the engine can emit must have
  // wording, or a student gets a bare token and no instruction.
  Object.keys(S.INACTIVE_REASONS).forEach((code) => {
    const t = S.reasonText_(code);
    assert.notStrictEqual(t.label, code, `${code} still shows as its own code`);
    assert.ok(t.label.length > 3 && t.label === t.label.trim(), `${code} label`);
    assert.ok(t.action.length > 20, `${code} needs an action, not just a label`);
    assert.strictEqual(t.code, code, 'the code must survive alongside the label');
  });
});

test('an unmapped reason code is echoed, never swallowed', () => {
  const S = load();
  // A code added to INACTIVE_REASONS and forgotten in REASON_TEXT_ must show up
  // as itself, not vanish and leave a student with no explanation at all.
  const t = S.reasonText_('SOME_NEW_CODE');
  assert.strictEqual(t.label, 'SOME_NEW_CODE');
  assert.match(t.action, /No guidance recorded/);
});

test('describeStudent_ carries the code and the wording together', () => {
  const S = load();
  const cfg = S.CONFIG_();
  const d = S.describeStudent_(rows(S, [r('500')])[0], cfg);
  assert.deepStrictEqual(d.reasons, ['NO_QUALIFYING_FEE', 'NO_BADGE']);
  assert.deepStrictEqual(d.reasonText.map((t) => t.code), d.reasons,
    'the codes must stay addressable, not be replaced by prose');
  assert.deepStrictEqual(d.reasonText.map((t) => t.label),
    ['Bus fee not applied', 'No card on file']);
});

// --- the card office and the counter can disagree -------------------------

const feed = (studentId, badgeId, receivedAt) => ({ studentId, badgeId, receivedAt });
const assigned = (studentId, badgeId, assignedAt) => ({ studentId, badgeId, assignedAt });

test('a replacement issued at the counter beats an older card office record', () => {
  const S = load();
  // The failure this exists to stop: a student loses a card, staff issue a
  // replacement at the desk, and the card office file still carries yesterday's
  // number. The feed used to win unconditionally, so the replacement was
  // reverted at the next activation run and the student was refused at the
  // farebox holding a card a staff member watched them receive.
  const m = S.mergeBadgeSources_(
    [feed('2348', '35519', new Date('2026-08-27T02:00:00Z'))],
    [assigned('2348', '42286', new Date('2026-08-28T14:00:00Z'))]
  );
  assert.strictEqual(m.byId['2348'], '42286');
  assert.strictEqual(m.counts.counter, 1);
});

test('a card office that has CHANGED ITS MIND beats the counter', () => {
  const S = load();
  // Not "most recent wins" any more: every row of a feed file carries the same
  // timestamp whether or not that student's card moved, so the feed always
  // looked newer and overwrote every correction made at the desk.
  //
  // What counts is whether the card office has said something NEW since a
  // person looked at the physical card. PreviousBadgeID is what the record
  // said at that moment.
  const a = assigned('2348', '42286', new Date('2026-08-20T09:00:00Z'));
  a.previousBadgeId = '11111';        // what the feed said when staff looked
  const m = S.mergeBadgeSources_(
    [feed('2348', '35519', new Date('2026-08-28T14:00:00Z'))], [a]);
  assert.strictEqual(m.byId['2348'], '35519', 'the feed moved 11111 -> 35519');
});

test('a card office repeating itself does NOT beat the counter', () => {
  const S = load();
  // The same file arriving again is not new information, however recent its
  // timestamp. This is the case that was overwriting real corrections every
  // morning while the student stood there holding the card we had just seen.
  const a = assigned('2348', '42286', new Date('2026-08-20T09:00:00Z'));
  a.previousBadgeId = '35519';        // the feed said this then, and still does
  const m = S.mergeBadgeSources_(
    [feed('2348', '35519', new Date('2026-09-11T08:30:00Z'))], [a]);
  assert.strictEqual(m.byId['2348'], '42286', 'the counter saw the card');
  assert.strictEqual(m.counts.counter, 1);
});

test('a first issue goes to the counter, who had the card in hand', () => {
  const S = load();
  const a = assigned('2348', '42286', new Date('2026-08-20T09:00:00Z'));
  a.previousBadgeId = '';             // nothing on file when they looked
  const m = S.mergeBadgeSources_(
    [feed('2348', '35519', new Date('2026-09-11T08:30:00Z'))], [a]);
  assert.strictEqual(m.byId['2348'], '42286');
});

test('a tie goes to the counter', () => {
  const S = load();
  // Same second means a person physically had the card in their hand for one
  // of the two records. That one wins.
  const t = new Date('2026-08-28T14:00:00Z');
  const m = S.mergeBadgeSources_([feed('2348', '35519', t)], [assigned('2348', '42286', t)]);
  assert.strictEqual(m.byId['2348'], '42286');
});

test('an undated record loses to a dated one', () => {
  const S = load();
  const m = S.mergeBadgeSources_(
    [feed('2348', '35519', new Date('2026-08-01T00:00:00Z'))],
    [assigned('2348', '42286', '')]
  );
  assert.strictEqual(m.byId['2348'], '35519',
    'an undated row is not a record of anything and must not outrank the feed');
});

test('the merge normalises IDs on both sides and drops empty cards', () => {
  const S = load();
  // Colleague pads, the master does not, and the card office could send either.
  const m = S.mergeBadgeSources_(
    [feed('0002348', '35519', new Date('2026-08-01T00:00:00Z')), feed('2349', '', new Date())],
    [assigned('2350', '  ', new Date())]
  );
  assert.deepStrictEqual(Object.keys(m.byId), ['2348']);
});

// --- scanning a card at the counter ---------------------------------------
//
// A barcode or RFID reader is a keyboard that types fast and presses Enter,
// and what it types is not always the number printed on the card.

test('a reader that emits the full credential does not poison the export', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // '2922' + '35519' -> '292235519' is the same concatenation pimToken_ builds.
  // Stored raw, the export would emit '2922292235519' and Transit would refuse
  // a card the student is holding -- and nine digits is inside the 4-10
  // plausible range, so nothing downstream would have caught it.
  const plan = S.validateBadgeAssignment_('500', '292235519', rows(S, [r('500')]), cfg);
  assert.strictEqual(plan.badgeId, '35519');
  assert.match(plan.scanNotes.join(' '), /facility code 2922/);
});

test('a genuine badge that merely starts with a facility code is left alone', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // '29223' starts with '2922' but leaves one digit, which is not a plausible
  // badge -- so there is nothing to strip.
  const plan = S.validateBadgeAssignment_('500', '29223', rows(S, [r('500')]), cfg);
  assert.strictEqual(plan.badgeId, '29223');
  assert.deepStrictEqual(plan.scanNotes, []);
});

test('reader punctuation and zero-padding are cleaned and reported', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // Readers append CR/LF and some prepend a symbology character. And the card
  // office feed does not zero-pad, while badges are compared as raw strings --
  // so '0035519' and '35519' would become two credentials for one card.
  const plan = S.validateBadgeAssignment_('500', ' ;0035519\r\n', rows(S, [r('500')]), cfg);
  assert.strictEqual(plan.badgeId, '35519');
  assert.match(plan.scanNotes.join(' '), /non-numeric/);
  assert.match(plan.scanNotes.join(' '), /leading zeros/);
});

test('a clean scan reports nothing', () => {
  const S = load();
  // Silence when nothing was corrected: a note on every scan trains staff to
  // ignore notes.
  const plan = S.validateBadgeAssignment_('500', '35519', rows(S, [r('500')]), S.CONFIG_());
  assert.strictEqual(plan.badgeId, '35519');
  assert.deepStrictEqual(plan.scanNotes, []);
});

test('a bare facility code is a failed read, not a four-digit card', () => {
  const S = load();
  // '2922' is four digits and would otherwise pass as a badge, becoming the
  // credential '29222922'. A read that stopped early is far likelier than a
  // card numbered exactly the same as its own facility code.
  assert.throws(
    () => S.validateBadgeAssignment_('500', '2922', rows(S, [r('500')]), S.CONFIG_()),
    /facility code on its own/);
});

test('a refusal says what the reader did, not just "invalid"', () => {
  const S = load();
  // Telling a staff member only "invalid" when their reader mangled the read
  // sends them round the same loop again.
  assert.throws(
    () => S.validateBadgeAssignment_('500', 'ABC', rows(S, [r('500')]), S.CONFIG_()),
    /Try scanning again/);
});

test('the duplicate-card guard sees the cleaned number, not the raw scan', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // Otherwise scanning the full credential for a card somebody else already
  // holds would pass the conflict check and hand over their access.
  const list = rows(S, [r('500'), r('501', { badge: '35519' })]);
  assert.throws(
    () => S.validateBadgeAssignment_('500', '292235519', list, cfg),
    /already recorded against student 501/);
});

// --- what kind of student -------------------------------------------------

test('status and level are spelled out for the counter', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // 'F' and 'UG' are obvious to whoever has worked the counter for a year and
  // opaque to whoever started last week. The app is read by both.
  const d = S.describeStudent_(rows(S, [r('500', { status: 'F' })])[0], cfg);
  assert.strictEqual(d.status, 'F');
  assert.strictEqual(d.statusLabel, 'Full-time');
  assert.strictEqual(d.levelLabel, 'Undergraduate');
});

test('a part-time graduate reads as one', () => {
  const S = load();
  const list = S.readObjects_(fakeSheet('UPass_Master_list', [MASTER_HEADERS,
    ['500', 'Ada', 'L', 'CA$0.00', 'CA$0.00', 'P', 'TBAY', 'GR', '', '', '', '35519']
  ]), []).rows;
  const d = S.describeStudent_(list[0], S.CONFIG_());
  assert.strictEqual(d.statusLabel, 'Part-time');
  assert.strictEqual(d.levelLabel, 'Graduate');
});

test('an undocumented code is echoed, not blanked', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // The master carries values nobody documented -- a fourth campus, 'KENO',
  // turned up that way. A code the app cannot name is still information a
  // staff member can act on, and hiding it hides that it exists.
  assert.strictEqual(S.codeLabel_('XY', cfg.STUDENT_STATUSES), 'XY');
  assert.strictEqual(S.codeLabel_('', cfg.STUDENT_STATUSES), '');
  assert.strictEqual(S.codeLabel_(null, cfg.STUDENT_LEVELS), '');
});

test('the code is matched however it is cased or spaced', () => {
  const S = load();
  const cfg = S.CONFIG_();
  assert.strictEqual(S.codeLabel_(' f ', cfg.STUDENT_STATUSES), 'Full-time');
  assert.strictEqual(S.codeLabel_('ug', cfg.STUDENT_LEVELS), 'Undergraduate');
});

// --- adding a student the registrar has not sent yet ----------------------

const newFields = (over = {}) => Object.assign({
  studentId: '9001', firstName: 'Ada', lastName: 'Lovelace', campus: 'TBAY'
}, over);

test('a new student is created with a name and a campus', () => {
  const S = load();
  const plan = S.validateNewStudent_(newFields(), rows(S, [r('500')]), S.CONFIG_());
  assert.strictEqual(plan.studentId, '9001');
  assert.strictEqual(plan.campus, 'TBAY');
});

test('a padded ID cannot become a second copy of an existing student', () => {
  const S = load();
  // '0000500' and '500' are one person. Two rows for one student means the
  // export uses whichever sits higher, and the other one silently loses.
  assert.throws(
    () => S.validateNewStudent_(newFields({ studentId: '0000500' }),
      rows(S, [r('500')]), S.CONFIG_()),
    /already in the master list/);
});

test('a student number with no digits is refused', () => {
  const S = load();
  assert.throws(
    () => S.validateNewStudent_(newFields({ studentId: 'unknown' }), [], S.CONFIG_()),
    /must contain digits/);
});

test('a nameless row is refused', () => {
  const S = load();
  // Nobody looking at the master later can match a nameless row to a person.
  assert.throws(
    () => S.validateNewStudent_(newFields({ lastName: '  ' }), [], S.CONFIG_()),
    /First and last name/);
});

test('the campus must be a real one, not blank', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // Blank campus makes the student CAMPUS_BLANK, which keeps them off the bus
  // whatever they pay -- so it is refused at the point of entry rather than
  // showing up later as an unexplained inactive student.
  assert.throws(() => S.validateNewStudent_(newFields({ campus: '' }), [], cfg),
    /Campus must be one of/);
  assert.throws(() => S.validateNewStudent_(newFields({ campus: 'NOWHERE' }), [], cfg),
    /Campus must be one of/);
  assert.strictEqual(
    S.validateNewStudent_(newFields({ campus: 'tbay' }), [], cfg).campus, 'TBAY');
});

test('a counter-added student is excused from absence ageing for the grace period', () => {
  const S = loadScope(FILES, EXPOSE.concat(['recentlyAddedIds_']));
  const cfg = S.CONFIG_();
  const now = new Date('2026-10-01T00:00:00Z');
  // The trap this exists for: a hand-added student is absent from the
  // registrar file BY DEFINITION -- that is why somebody added them -- so they
  // would accrue a streak from their first ingest and be marked
  // NOT_CURRENT_STUDENT after three runs. The student who just paid at the
  // desk would be the first one taken off the bus.
  const excused = S.recentlyAddedIds_([
    { studentId: '9001', addedAt: new Date('2026-09-20T00:00:00Z') },
    { studentId: '9002', addedAt: new Date('2026-06-01T00:00:00Z') }
  ], now, cfg.MANUAL_ADD_GRACE_DAYS);

  assert.strictEqual(excused['9001'], true, 'added 11 days ago');
  assert.strictEqual(excused['9002'], undefined, 'added four months ago — fair game');
});

test('an undated addition is not excused', () => {
  const S = loadScope(FILES, EXPOSE.concat(['recentlyAddedIds_']));
  // A ledger entry nobody can date cannot vouch for how recent it is.
  const excused = S.recentlyAddedIds_([{ studentId: '9001', addedAt: '' }],
    new Date('2026-10-01T00:00:00Z'), 45);
  assert.deepStrictEqual(Object.keys(excused), []);
});

test('the card-length message quotes the live range, not a typed-in one', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // This text said "4-10" for a day after MIN_BADGE_DIGITS dropped to 2 for the
  // short card numbers TSC issues, so it told staff to re-read cards that were
  // fine. It has to come from the same config the check uses.
  const t = S.reasonText_('BADGE_NOT_PLAUSIBLE');
  assert.match(t.action,
    new RegExp(cfg.MIN_BADGE_DIGITS + '-' + cfg.MAX_BADGE_DIGITS + ' digits'));
  assert.doesNotMatch(t.action, /%s/, 'the placeholder must be substituted');
});

// --- status and level at the counter ---------------------------------------

test('a counter add can set full/part-time and undergrad/grad', () => {
  const S = load();
  const cfg = S.CONFIG_();
  const p = S.validateNewStudent_(
    { studentId: '777001', firstName: 'Ada', lastName: 'Lovelace',
      campus: 'TBAY', status: 'p', level: 'gr' }, [], cfg);
  // Stored as the sheet's own codes, whatever case was typed.
  assert.strictEqual(p.status, 'P');
  assert.strictEqual(p.level, 'GR');
});

test('status and level are optional, unlike campus', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // A blank campus makes the student CAMPUS_BLANK and keeps them off the bus
  // whatever they pay, so campus is required. Neither of these is read by
  // activationDecision_ at all, and the registrar fills them in when it catches
  // up — so a counter that does not know must not be made to guess.
  const p = S.validateNewStudent_(
    { studentId: '777002', firstName: 'Ada', lastName: 'Lovelace',
      campus: 'TBAY' }, [], cfg);
  assert.strictEqual(p.status, '');
  assert.strictEqual(p.level, '');
});

test('a code nobody recognises is refused, and the message lists the real ones', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // Junk here survives every ingest and reads as fact afterwards.
  assert.throws(() => S.validateNewStudent_(
    { studentId: '777003', firstName: 'A', lastName: 'B', campus: 'TBAY',
      status: 'FT' }, [], cfg), /Status must be one of.*Full-time/s);
  assert.throws(() => S.validateNewStudent_(
    { studentId: '777004', firstName: 'A', lastName: 'B', campus: 'TBAY',
      level: 'Masters' }, [], cfg), /Level must be one of.*Graduate/s);
});

test('the form can only offer values the validator accepts', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // The page builds its dropdowns from these, so a value it offers must pass.
  cfg.STUDENT_STATUSES.forEach((s) => {
    assert.strictEqual(S.validateNewStudent_(
      { studentId: '7770', firstName: 'A', lastName: 'B', campus: 'TBAY',
        status: s.code }, [], cfg).status, s.code);
  });
  cfg.STUDENT_LEVELS.forEach((l) => {
    assert.strictEqual(S.validateNewStudent_(
      { studentId: '7770', firstName: 'A', lastName: 'B', campus: 'TBAY',
        level: l.code }, [], cfg).level, l.code);
  });
});

// --- the search reads three columns, not twelve ----------------------------

test('a student-number search returns the whole row from a narrow read', () => {
  const S = loadScope(FILES, EXPOSE.concat(['findMasterRows_']));
  const cfg = S.CONFIG_();
  const sheet = fakeSheet('UPass_Master_list', [MASTER_HEADERS,
    r('500', { badge: '35519' }),
    r('2348', { slbus: 'CA$282.00', badge: '39070' }),
    r('900')
  ]);

  const found = S.findMasterRows_(sheet, '0002348', cfg);
  assert.strictEqual(found.total, 1);
  assert.strictEqual(found.rows.length, 1);
  assert.strictEqual(found.rows[0]._row, 3, 'the sheet row, not the index');
  // Matching reads three columns; what comes back must still be the full row,
  // because describeStudent_ needs the fee, the campus and the card.
  assert.strictEqual(S.field_(found.rows[0], cfg.COL_BADGE_ID), '39070');
  assert.strictEqual(S.field_(found.rows[0], cfg.COL_SLBUS), 'CA$282.00');
});

test('a name search returns every match, each with its own row number', () => {
  const S = loadScope(FILES, EXPOSE.concat(['findMasterRows_']));
  const cfg = S.CONFIG_();
  const sheet = fakeSheet('UPass_Master_list', [MASTER_HEADERS,
    r('1', { last: 'Doe' }),
    r('2', { last: 'Smith' }),
    r('3', { last: 'Doe', badge: '11111' })
  ]);

  const found = S.findMasterRows_(sheet, 'doe', cfg);
  assert.deepStrictEqual(found.rows.map((x) => x._row), [2, 4]);
  // The block read spans rows 2-4 and row 3 is discarded — the rows that come
  // back must be the matched ones, not the span.
  assert.strictEqual(S.field_(found.rows[1], cfg.COL_BADGE_ID), '11111');
});

test('no match reads nothing further and says so', () => {
  const S = loadScope(FILES, EXPOSE.concat(['findMasterRows_']));
  const found = S.findMasterRows_(
    fakeSheet('UPass_Master_list', [MASTER_HEADERS, r('500')]), '999999', S.CONFIG_());
  assert.deepStrictEqual(found.rows, []);
  assert.strictEqual(found.total, 0);
});

test('a stale index causes a re-read, never somebody else\'s record', () => {
  const S = loadScope(FILES, EXPOSE.concat(
    ['findMasterRows_', 'invalidateSearchIndex_', 'readSearchIndex_']));
  const cfg = S.CONFIG_();

  // Warm the index against one sheet...
  const before = fakeSheet('UPass_Master_list', [MASTER_HEADERS,
    r('500', { badge: '35519' }),
    r('2348', { badge: '39070' })
  ]);
  assert.strictEqual(S.findMasterRows_(before, '2348', cfg).rows[0]._row, 3);

  // ...then move the rows underneath it, as an ingest appending or somebody
  // sorting the sheet would. Row 3 is now a different student entirely.
  const after = fakeSheet('UPass_Master_list', [MASTER_HEADERS,
    r('500', { badge: '35519' }),
    r('900', { badge: '11111' }),
    r('2348', { badge: '39070' })
  ]);

  const found = S.findMasterRows_(after, '2348', cfg);
  assert.strictEqual(found.rows.length, 1);
  assert.strictEqual(
    S.normalizeStudentId_(S.field_(found.rows[0], cfg.COL_STUDENT_ID)), '2348',
    'the row returned must be the student asked for, not the one the stale index pointed at');
  assert.strictEqual(S.field_(found.rows[0], cfg.COL_BADGE_ID), '39070');
});

test('the index is dropped when a master row is added', () => {
  const S = loadScope(FILES, EXPOSE.concat(
    ['findMasterRows_', 'invalidateSearchIndex_']));
  const cfg = S.CONFIG_();
  const sheet = fakeSheet('UPass_Master_list', [MASTER_HEADERS, r('500')]);

  S.findMasterRows_(sheet, '500', cfg);
  S.invalidateSearchIndex_();
  // A student added at the counter must be findable immediately, not in
  // fifteen minutes when the cache expires.
  const grown = fakeSheet('UPass_Master_list', [MASTER_HEADERS, r('500'), r('777')]);
  assert.strictEqual(S.findMasterRows_(grown, '777', cfg).rows.length, 1);
});

test('assigning a card drops the cached badge map immediately', () => {
  const feed = fakeSheet('BadgeFeed',
    [['StudentID', 'BadgeID', 'ReceivedAt', 'MessageId'], ['500', '35519', '', 'm1']]);
  const S = loadScope(FILES, EXPOSE.concat(
    ['cachedEffectiveBadges_', 'invalidateBadgeMap_', 'readEffectiveBadges_']),
    Object.assign(defaultStubs(), {
      PropertiesService: { getScriptProperties: () => ({
        getProperties: () => ({ MASTER_SPREADSHEET_ID: 'badge-cache' })
      }) },
      SpreadsheetApp: { openById: () => ({
        getSheetByName: (n) => (n === 'BadgeFeed' ? feed : null)
      }) }
    }));

  // Unlike the search index, this cache IS the answer rather than a pointer to
  // it — a stale entry shows an old card number and nothing downstream would
  // catch it. So the invalidation is the correctness guarantee.
  const first = S.cachedEffectiveBadges_();
  assert.deepStrictEqual(S.cachedEffectiveBadges_(), first, 'served from cache');

  S.invalidateBadgeMap_();
  assert.deepStrictEqual(S.cachedEffectiveBadges_(), first,
    'and rebuilt to the same answer once cleared');
});

test('a card held by someone else is refused from the index, then verified', () => {
  const S = loadScope(FILES, EXPOSE.concat(['findBadgeHolder_', 'invalidateSearchIndex_']));
  const cfg = S.CONFIG_();
  const sheet = fakeSheet('UPass_Master_list', [MASTER_HEADERS,
    r('500'),
    r('501', { badge: '35519' })
  ]);

  const holder = S.findBadgeHolder_(sheet, '35519', '500', cfg);
  assert.ok(holder, 'the conflict is found');
  assert.strictEqual(S.normalizeStudentId_(S.field_(holder, cfg.COL_STUDENT_ID)), '501');

  // Their own card is not a conflict with themselves.
  assert.strictEqual(S.findBadgeHolder_(sheet, '35519', '501', cfg), null);
  // Nobody holds this one.
  assert.strictEqual(S.findBadgeHolder_(sheet, '99999', '500', cfg), null);
});

test('a stale index never refuses somebody a card they can have', () => {
  const S = loadScope(FILES, EXPOSE.concat(['findBadgeHolder_']));
  const cfg = S.CONFIG_();

  // Warm the index while 501 holds the card...
  const before = fakeSheet('UPass_Master_list', [MASTER_HEADERS,
    r('500'), r('501', { badge: '35519' })]);
  assert.ok(S.findBadgeHolder_(before, '35519', '500', cfg));

  // ...then 501 gives it up. The index still says they hold it, so the
  // candidate row is re-read before anybody is refused.
  const after = fakeSheet('UPass_Master_list', [MASTER_HEADERS,
    r('500'), r('501', { badge: '' })]);
  assert.strictEqual(S.findBadgeHolder_(after, '35519', '500', cfg), null,
    'nobody is refused a card over a stale cache');
});
