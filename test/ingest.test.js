/**
 * Tests for the registrar ingest planner.
 *
 * Each case targets a defect in the legacy ingest that this replaces:
 *   - the master feeding itself every run
 *   - a returning student's changed campus/status/level never being applied
 *   - zero-padded and unpadded IDs treated as different students
 *   - a CSV heuristic that shredded legitimate single-column data
 */

const test = require('node:test');
const assert = require('node:assert');
const { loadScope, fakeSheet, MASTER_HEADERS } = require('./_harness');

const FILES = ['src/Util.gs', 'src/Config.gs', 'src/Sheets.gs', 'src/Ingest.gs'];
const EXPOSE = [
  'isIngestableTab_', 'looksLikeCsvColumn_', 'computeIngestPlan_', 'describeIngestPlan_',
  'assertSourceIsNotMaster_',
  'readObjects_', 'CONFIG_', 'field_', 'normalize_', 'normalizeStudentId_'
];
const load = () => loadScope(FILES, EXPOSE);

/** The Colleague-side header row, per SOURCE_COLUMN_MAP. */
const SOURCE_HEADERS = [
  'StudentID', 'First Name', 'Last Name', 'SLBUS', 'SLBUO',
  'Student Load', 'Active Home Loc', 'Stu Current Acad Levels'
];

function rowsFrom(S, headers, rows) {
  const sheet = fakeSheet('t', [headers, ...rows]);
  return S.readObjects_(sheet, []).rows;
}

test('the master tab is never ingested as a source', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // The legacy guard was gated on a truthy config value so it never fired, and
  // its exclusion list compared raw lowercase, never matching this name.
  assert.strictEqual(S.isIngestableTab_('UPass_Master_list', 1, cfg), false);
  assert.strictEqual(S.isIngestableTab_('upass master list', 2, cfg), false);
});

test('our own tabs are never ingested as sources', () => {
  const S = load();
  const cfg = S.CONFIG_();
  for (const name of ['Badges', 'ActivationLog', 'DataQuality', 'ExportHistory', 'InboxFiles', 'AuditLog', 'Run Log']) {
    assert.strictEqual(S.isIngestableTab_(name, 9, cfg), false, `${name} must be excluded`);
  }
});

test('a tab can be excluded by sheet ID even after being renamed', () => {
  const S = load();
  // The scratch/pimid paste tab holds several conflicting schemas, so it is
  // excluded by ID -- names get renamed, IDs do not.
  const cfg = Object.assign({}, S.CONFIG_(), { EXCLUDE_SHEET_IDS: [12345] });
  assert.strictEqual(S.isIngestableTab_('Anything At All', 12345, cfg), false);
  assert.strictEqual(S.isIngestableTab_('Week 1', 999, cfg), true);
});

test('a normal weekly tab is ingestable', () => {
  const S = load();
  assert.strictEqual(S.isIngestableTab_('Week of Sept 8', 42, S.CONFIG_()), true);
});

test('the registrar source may not be the master workbook', () => {
  const S = load();
  // The master workbook holds the master plus four scratch tabs carrying
  // conflicting schemas, zero-padded IDs and test students. Guarding at the
  // workbook level means there is no tab name to mis-spell and no newly added
  // tab to forget -- the failure mode the legacy script had.
  assert.throws(
    () => S.assertSourceIsNotMaster_({ MASTER_SPREADSHEET_ID: 'abc', SOURCE_SPREADSHEET_ID: 'abc' }),
    /same workbook/i
  );
});

test('distinct source and master workbooks are accepted', () => {
  const S = load();
  assert.doesNotThrow(
    () => S.assertSourceIsNotMaster_({ MASTER_SPREADSHEET_ID: 'abc', SOURCE_SPREADSHEET_ID: 'xyz' })
  );
});

test('looksLikeCsvColumn_ detects a real CSV-in-one-column tab', () => {
  const S = load();
  assert.strictEqual(S.looksLikeCsvColumn_([['StudentID,First Name,Last Name,SLBUS']]), true);
});

test('looksLikeCsvColumn_ leaves legitimate single-column data alone', () => {
  const S = load();
  // The legacy heuristic fired on any comma in the first ten rows, so a column
  // of names like "Doe, John" was shredded into a bogus grid.
  assert.strictEqual(S.looksLikeCsvColumn_([['Full Name'], ['Doe, John'], ['Roe, Jane']]), false);
  assert.strictEqual(S.looksLikeCsvColumn_([['Notes'], ['paid, collected']]), false);
});

test('looksLikeCsvColumn_ ignores multi-column sheets', () => {
  const S = load();
  assert.strictEqual(S.looksLikeCsvColumn_([['A', 'B'], ['1', '2']]), false);
  assert.strictEqual(S.looksLikeCsvColumn_([]), false);
});

test('a new student is planned as an ADD with mapped columns', () => {
  const S = load();
  const cfg = S.CONFIG_();
  const source = rowsFrom(S, SOURCE_HEADERS, [
    ['777001', 'Ada', 'Lovelace', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG']
  ]);
  const plan = S.computeIngestPlan_(source, [], cfg);

  assert.strictEqual(plan.toAdd.length, 1);
  const rec = plan.toAdd[0];
  // Colleague names map to master names explicitly, not by array position.
  assert.strictEqual(rec['Status'], 'F', 'Student Load -> Status');
  assert.strictEqual(rec['Campus'], 'TBAY', 'Active Home Loc -> Campus');
  assert.strictEqual(rec['Level'], 'UG', 'Stu Current Acad Levels -> Level');
  assert.strictEqual(rec['Student ID'], '777001');
});

test('a returning student with changed data is an UPDATE, not a skipped duplicate', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // This is the legacy add-only bug: the master never reflected a student who
  // moved campus, dropped to part-time, or progressed UG -> GR.
  const master = rowsFrom(S, MASTER_HEADERS, [
    ['777002', 'Alan', 'Turing', 'CA$0.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '']
  ]);
  const source = rowsFrom(S, SOURCE_HEADERS, [
    ['777002', 'Alan', 'Turing', 'CA$316.00', 'CA$0.00', 'P', 'ORIL', 'GR']
  ]);
  const plan = S.computeIngestPlan_(source, master, cfg);

  assert.strictEqual(plan.toAdd.length, 0);
  assert.strictEqual(plan.toUpdate.length, 1);
  const cols = plan.toUpdate[0].changes.map((c) => c.column).sort();
  assert.deepStrictEqual(cols, ['Campus', 'Level', 'SLBUS', 'Status']);
  assert.strictEqual(plan.toUpdate[0]._row, 2, 'must carry the master row to write back to');
});

test('an unchanged student produces no churn', () => {
  const S = load();
  const cfg = S.CONFIG_();
  const master = rowsFrom(S, MASTER_HEADERS, [
    ['777003', 'Grace', 'Hopper', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'GR', '', '', '', '']
  ]);
  const source = rowsFrom(S, SOURCE_HEADERS, [
    ['777003', 'Grace', 'Hopper', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'GR']
  ]);
  const plan = S.computeIngestPlan_(source, master, cfg);
  assert.strictEqual(plan.unchanged, 1);
  assert.strictEqual(plan.toUpdate.length, 0);
  assert.strictEqual(plan.toAdd.length, 0);
});

test('money is compared by value, so CA$282.00 and 282 are not a false diff', () => {
  const S = load();
  const cfg = S.CONFIG_();
  const master = rowsFrom(S, MASTER_HEADERS, [
    ['777004', 'A', 'B', '282', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '']
  ]);
  const source = rowsFrom(S, SOURCE_HEADERS, [
    ['777004', 'A', 'B', 'CA$282.00', 'CA$0.00', 'F', 'TBAY', 'UG']
  ]);
  const plan = S.computeIngestPlan_(source, master, cfg);
  assert.strictEqual(plan.unchanged, 1, 'formatting differences must not register as changes');
});

test('a zero-padded Colleague ID matches the unpadded master row', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // Without normalisation this creates a duplicate student instead of updating.
  const master = rowsFrom(S, MASTER_HEADERS, [
    ['2348', 'William', 'Day', 'CA$0.00', 'CA$0.00', 'P', 'TBAY', 'UG', '', '', '', '']
  ]);
  const source = rowsFrom(S, SOURCE_HEADERS, [
    ['0002348', 'William', 'Day', 'CA$316.00', 'CA$0.00', 'P', 'TBAY', 'UG']
  ]);
  const plan = S.computeIngestPlan_(source, master, cfg);

  assert.strictEqual(plan.toAdd.length, 0, 'must NOT create a second row for the same student');
  assert.strictEqual(plan.toUpdate.length, 1);
  assert.deepStrictEqual(
    plan.toUpdate[0].changes.map((c) => c.column),
    ['SLBUS'],
    'only the real change; the padding difference must not rewrite the join key'
  );
});

test('the master keeps its own Student ID formatting', () => {
  const S = load();
  // Rewriting '2348' to '0002348' would churn every row and break any existing
  // VLOOKUP written against the master's current format.
  const master = rowsFrom(S, MASTER_HEADERS, [
    ['2348', 'William', 'Day', 'CA$0.00', 'CA$0.00', 'P', 'TBAY', 'UG', '', '', '', '']
  ]);
  const source = rowsFrom(S, SOURCE_HEADERS, [
    ['0002348', 'William', 'Day', 'CA$0.00', 'CA$0.00', 'P', 'TBAY', 'UG']
  ]);
  const plan = S.computeIngestPlan_(source, master, S.CONFIG_());
  assert.strictEqual(plan.unchanged, 1, 'padding alone is not a change');
  assert.strictEqual(plan.toUpdate.length, 0);
});

test('rows with no usable student ID are counted, not silently dropped', () => {
  const S = load();
  const source = rowsFrom(S, SOURCE_HEADERS, [
    ['', 'No', 'Id', 'CA$0.00', 'CA$0.00', 'F', 'TBAY', 'UG'],
    ['   ', 'Also', 'None', 'CA$0.00', 'CA$0.00', 'F', 'TBAY', 'UG']
  ]);
  const plan = S.computeIngestPlan_(source, [], S.CONFIG_());
  assert.strictEqual(plan.blank, 2);
  assert.strictEqual(plan.toAdd.length, 0);
});

test('planning is pure — it mutates neither source nor master rows', () => {
  const S = load();
  const master = rowsFrom(S, MASTER_HEADERS, [
    ['777005', 'A', 'B', 'CA$0.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '']
  ]);
  const source = rowsFrom(S, SOURCE_HEADERS, [
    ['777005', 'A', 'B', 'CA$316.00', 'CA$0.00', 'P', 'ORIL', 'GR']
  ]);
  const before = JSON.stringify({ master, source });
  S.computeIngestPlan_(source, master, S.CONFIG_());
  assert.strictEqual(JSON.stringify({ master, source }), before);
});

test('describeIngestPlan_ summarises counts', () => {
  const S = load();
  const text = S.describeIngestPlan_({ toAdd: [1, 2], toUpdate: [3], unchanged: 4, blank: 1, errors: [] });
  assert.match(text, /add 2/);
  assert.match(text, /update 1/);
  assert.match(text, /unchanged 4/);
});
