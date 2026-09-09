/**
 * Tests for the data-quality scanner.
 *
 * Every case here is drawn from drift actually present in the production
 * spreadsheet, not invented. The scanner's job is to make sure none of it
 * causes a silent exclusion: a student who has paid and holds a card must
 * never fail to reach Transit without something saying why.
 */

const test = require('node:test');
const assert = require('node:assert');
const { loadScope, fakeSheet, MASTER_HEADERS } = require('./_harness');

// Activation.gs for enrolTokens_ — the EnrolType check splits a cell the same
// way the activation rule does, so both must agree on what a token is.
const FILES = ['src/Util.gs', 'src/Config.gs', 'src/Sheets.gs',
               'src/Activation.gs', 'src/DataQuality.gs'];
const EXPOSE = [
  'scanRows_', 'summariseIssues_', 'DQ_ISSUES', 'DQ_HEADERS',
  'readObjects_', 'CONFIG_', 'field_', 'normalizeStudentId_'
];

function scan(rows) {
  const S = loadScope(FILES, EXPOSE);
  const sheet = fakeSheet('UPass_Master_list', [MASTER_HEADERS, ...rows]);
  const read = S.readObjects_(sheet, ['Student ID']);
  return { issues: S.scanRows_(read.rows, S.CONFIG_()), S };
}

const issuesOfType = (issues, type) => issues.filter((i) => i.Issue === type);

test('a clean Thunder Bay row produces no issues', () => {
  const { issues } = scan([
    ['9613', 'Jane', 'Doe', 'CA$282.00', 'CA$0.00', 'F', 'TBAY', 'UG', 'Auto Enrol', '', '', '39070']
  ]);
  assert.deepStrictEqual(issues, [], `expected none, got ${JSON.stringify(issues)}`);
});

test('blank Campus is reported, never silently dropped', () => {
  // 173 of 371 rows in the staging copy look like this. Because the export
  // filters on Campus === 'TBAY', a blank campus would otherwise vanish.
  const { S, issues } = scan([
    ['126316', 'Jessica', 'Petruk', 'CA$0.00', 'CA$0.00', 'P', '', 'UG', '', '', '', '']
  ]);
  const found = issuesOfType(issues, S.DQ_ISSUES.BLANK_CAMPUS);
  assert.strictEqual(found.length, 1);
  assert.strictEqual(found[0].Severity, 'block');
  assert.match(found[0].Detail, /cannot be determined/);
});

test('an unknown campus such as KENO is reported', () => {
  const { S, issues } = scan([
    ['111', 'A', 'B', 'CA$0.00', 'CA$0.00', 'F', 'WINNIPEG', 'UG', '', '', '', '']
  ]);
  assert.strictEqual(issuesOfType(issues, S.DQ_ISSUES.UNKNOWN_CAMPUS).length, 1);
});

test('KENO is a known campus, so it is not flagged as unknown', () => {
  // It appears in real data; it is simply not exported to Thunder Bay Transit.
  const { S, issues } = scan([
    ['112', 'A', 'B', 'CA$0.00', 'CA$0.00', 'F', 'KENO', 'UG', '', '', '', '']
  ]);
  assert.strictEqual(issuesOfType(issues, S.DQ_ISSUES.UNKNOWN_CAMPUS).length, 0);
});

test('a campus token sitting in Status is caught as a shifted row', () => {
  // Observed: one row has 'TBAY' in the Status column.
  const { S, issues } = scan([
    ['358662', 'Sean', 'Cyr', 'CA$0.00', 'CA$0.00', 'TBAY', 'TBAY', 'UG', '', '', '', '']
  ]);
  assert.strictEqual(issuesOfType(issues, S.DQ_ISSUES.STATUS_HOLDS_CAMPUS).length, 1);
});

test('a badge number filed into EnrolType is caught', () => {
  // Observed: '41998' sitting in the EnrolType column.
  const { S, issues } = scan([
    ['113', 'A', 'B', 'CA$0.00', 'CA$0.00', 'F', 'TBAY', 'UG', '41998', '', '', '']
  ]);
  const found = issuesOfType(issues, S.DQ_ISSUES.BADGE_IN_ENROLTYPE);
  assert.strictEqual(found.length, 1);
  assert.match(found[0].Detail, /41998/);
});

test('a mis-keyed value in the badge column is rejected', () => {
  // The legacy export accepted anything truthy here and would have shipped
  // '2922Opt-in' to Transit as a credential.
  const { S, issues } = scan([
    ['114', 'A', 'B', 'CA$282.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', 'Opt-in']
  ]);
  assert.strictEqual(issuesOfType(issues, S.DQ_ISSUES.IMPLAUSIBLE_BADGE).length, 1);
});

test('two students sharing one badge is caught', () => {
  const { S, issues } = scan([
    ['115', 'A', 'B', 'CA$282.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '35519'],
    ['116', 'C', 'D', 'CA$282.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '35519']
  ]);
  const found = issuesOfType(issues, S.DQ_ISSUES.DUPLICATE_BADGE);
  assert.strictEqual(found.length, 1);
  assert.match(found[0].Detail, /cannot share one card/);
});

test('zero-padded and unpadded forms of one student are caught as duplicates', () => {
  // '0002348' and '2348' are the same person. The legacy ingest compared raw
  // strings and would have created two master rows.
  const { S, issues } = scan([
    ['0002348', 'William', 'Day', 'CA$0.00', 'CA$0.00', 'P', 'TBAY', 'UG', '', '', '', ''],
    ['2348', 'William', 'Day', 'CA$0.00', 'CA$0.00', 'P', 'TBAY', 'UG', '', '', '', '']
  ]);
  assert.strictEqual(issuesOfType(issues, S.DQ_ISSUES.DUPLICATE_STUDENT_ID).length, 1);
});

test('paid but no badge is surfaced as an action — the reason this project exists', () => {
  // 33 students are in this state today: they have paid and cannot ride.
  const { S, issues } = scan([
    ['117', 'A', 'B', 'CA$282.00', 'CA$0.00', 'F', 'TBAY', 'UG', 'Auto Enrol', '', '', '']
  ]);
  const found = issuesOfType(issues, S.DQ_ISSUES.PAID_NO_BADGE);
  assert.strictEqual(found.length, 1);
  assert.strictEqual(found[0].Severity, 'action');
  assert.match(found[0].Detail, /cannot board a bus/);
});

test('a padded text opt-in fee counts as paid for the no-badge check', () => {
  // Guards against the currency-as-text bug hiding a student from this report.
  const { S, issues } = scan([
    ['118', 'A', 'B', 'CA$0.00', 'CA$0.00', 'P', 'TBAY', 'UG', 'Opt-in', ' CA$ 282.00 ', '', '']
  ]);
  assert.strictEqual(issuesOfType(issues, S.DQ_ISSUES.PAID_NO_BADGE).length, 1);
});

test('a Thunder Bay levy on an Orillia student is flagged', () => {
  // Three real rows look like this.
  const { S, issues } = scan([
    ['119', 'A', 'B', 'CA$282.00', 'CA$0.00', 'F', 'ORIL', 'UG', '', '', '', '']
  ]);
  assert.strictEqual(issuesOfType(issues, S.DQ_ISSUES.SLBUS_ON_NON_TBAY).length, 1);
});

test('an Orillia levy on a Thunder Bay student is flagged', () => {
  const { S, issues } = scan([
    ['120', 'A', 'B', 'CA$0.00', 'CA$160.00', 'F', 'TBAY', 'UG', '', '', '', '']
  ]);
  assert.strictEqual(issuesOfType(issues, S.DQ_ISSUES.SLBUO_ON_TBAY).length, 1);
});

test('a negative fee is flagged as a probable refund', () => {
  // Consequence of the non-zero activation rule: a refund still reads as a fee,
  // so it must be visible rather than silently keeping someone active.
  const { S, issues } = scan([
    ['121', 'A', 'B', '-CA$282.00', 'CA$0.00', 'F', 'TBAY', 'UG', 'Opt-Out Fee Refunded', '', '', '29071']
  ]);
  const found = issuesOfType(issues, S.DQ_ISSUES.NEGATIVE_FEE);
  assert.strictEqual(found.length, 1);
  assert.strictEqual(found[0].Severity, 'action');
  assert.match(found[0].Detail, /refund/i);
});

test('a row with no usable student ID is reported and not analysed further', () => {
  const { S, issues } = scan([
    ['', 'A', 'B', 'CA$282.00', 'CA$0.00', 'F', '', 'UG', '', '', '', 'Opt-in']
  ]);
  assert.strictEqual(issuesOfType(issues, S.DQ_ISSUES.BLANK_STUDENT_ID).length, 1);
  // Only the one issue: without an ID, per-student findings are meaningless.
  assert.strictEqual(issues.length, 1);
});

test('summariseIssues_ counts by type', () => {
  const { S, issues } = scan([
    ['201', 'A', 'B', 'CA$0.00', 'CA$0.00', 'F', '', 'UG', '', '', '', ''],
    ['202', 'C', 'D', 'CA$0.00', 'CA$0.00', 'F', '', 'UG', '', '', '', '']
  ]);
  const counts = S.summariseIssues_(issues);
  assert.strictEqual(counts[S.DQ_ISSUES.BLANK_CAMPUS], 2);
});

test('scanning is read-only — it returns findings and mutates nothing', () => {
  const S = loadScope(FILES, EXPOSE);
  const rows = [
    ['301', 'A', 'B', 'CA$282.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '39070']
  ];
  const before = JSON.stringify(rows);
  const sheet = fakeSheet('UPass_Master_list', [MASTER_HEADERS, ...rows]);
  S.scanRows_(S.readObjects_(sheet, ['Student ID']).rows, S.CONFIG_());
  assert.strictEqual(JSON.stringify(rows), before, 'source rows must be untouched');
});

// --- EnrolType values nothing recognises ----------------------------------

const enrolRow = (v) =>
  ['500', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG', v, '', '', '35519'];

test('an unrecognised EnrolType is reported, not ignored', () => {
  // A bulk find-and-replace without "match entire cell contents" turns an
  // already-correct 'Auto Enrolled' into 'Auto Enrolleded'. Nothing else in the
  // system would ever mention it -- the rule simply would not match, and the
  // row would be decided by its fee columns alone, which for an opted-out
  // student means still riding.
  const { issues } = scan([enrolRow('Auto Enrolleded')]);
  const found = issuesOfType(issues, 'UNKNOWN_ENROL_TYPE');
  assert.strictEqual(found.length, 1);
  assert.match(found[0].Detail, /Auto Enrolleded/);
});

test('every value in the sheet dropdown passes the check', () => {
  const { S } = scan([]);
  S.CONFIG_().ENROL_TYPES.forEach((v) => {
    assert.deepStrictEqual(issuesOfType(scan([enrolRow(v)]).issues, 'UNKNOWN_ENROL_TYPE'), [],
      `${v} is in the dropdown and must not be flagged`);
  });
});

test('an old spelling is known, not unknown', () => {
  // ENROL_ALIASES migrates it on the next ingest, so flagging it would be
  // noise that resolves itself.
  assert.deepStrictEqual(
    issuesOfType(scan([enrolRow('Auto Enrol')]).issues, 'UNKNOWN_ENROL_TYPE'), []);
});

test('a multi-value cell is checked token by token', () => {
  assert.deepStrictEqual(
    issuesOfType(scan([enrolRow('Auto Enrolled, Opt-Out Fee Refunded')]).issues,
      'UNKNOWN_ENROL_TYPE'), []);

  const found = issuesOfType(scan([enrolRow('Auto Enrolled, Refunded')]).issues,
    'UNKNOWN_ENROL_TYPE');
  assert.strictEqual(found.length, 1);
  assert.match(found[0].Detail, /"Refunded"/);
  assert.doesNotMatch(found[0].Detail, /"Auto Enrolled"/);
});

test('BAR2 is a known campus but never an exporting one', () => {
  const S = loadScope(FILES, EXPOSE);
  const cfg = S.CONFIG_();
  // A new campus joins the spelling list so the scan stops flagging it. It must
  // NOT join EXPORT_CAMPUSES: Thunder Bay Transit is the only operator this
  // pass works on, and widening that list to quiet a data-quality finding puts
  // students on a bus their campus is nowhere near.
  assert.ok(cfg.KNOWN_CAMPUSES.includes('BAR2'));
  assert.ok(!cfg.EXPORT_CAMPUSES.includes('BAR2'));
  assert.deepStrictEqual(cfg.EXPORT_CAMPUSES, ['TBAY'],
    'Thunder Bay is the only operator this pass is good on');
});

test('every campus that is not Thunder Bay stays off the allowlist', () => {
  const S = loadScope(FILES, EXPOSE);
  const cfg = S.CONFIG_();
  const riding = cfg.KNOWN_CAMPUSES.filter((c) => cfg.EXPORT_CAMPUSES.includes(c));
  assert.deepStrictEqual(riding, ['TBAY']);
});

test('a short card number is accepted but still reported', () => {
  const S = loadScope(FILES, EXPOSE.concat(['isPlausibleBadgeId_']));
  const cfg = S.CONFIG_();
  // TSC issues 21, 199, 433 and 575 alongside the usual five digits, so these
  // are real cards and refusing them kept four students off the bus. But a
  // 2-digit value among five-digit ones is also exactly what a stripped
  // leading zero looks like (00021 -> 21), and nothing in the value itself
  // tells those apart. Accepted, and kept visible.
  assert.ok(S.isPlausibleBadgeId_('21', cfg.MIN_BADGE_DIGITS, cfg.MAX_BADGE_DIGITS),
    'a real short card must not be refused');
  assert.ok(!S.isPlausibleBadgeId_('Opt-in', cfg.MIN_BADGE_DIGITS, cfg.MAX_BADGE_DIGITS),
    'the digits-only half of the guard does not move');

  const issues = S.scanRows_(
    S.readObjects_(fakeSheet('m', [MASTER_HEADERS,
      ['500', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '21']
    ]), []).rows, cfg);

  const short = issues.filter((i) => i.Issue === 'SHORT_BADGE');
  assert.strictEqual(short.length, 1);
  assert.strictEqual(short[0].Severity, 'warn', 'reported, not blocking');
  assert.match(short[0].Detail, /leading zeros/);
});
