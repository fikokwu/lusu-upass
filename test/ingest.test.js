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
  'assertSourceIsNotMaster_', 'findAbsentFromSource_',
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

// --- the registrar owns the price -----------------------------------------

test('the price is stamped back from the registrar on every run', () => {
  const S = load();
  // The master's fee cells are a mirror of Colleague, not something anyone
  // authors by hand. A figure left over from last year, or one typed at the
  // counter to make a student active, is overwritten rather than preserved.
  const master = rowsFrom(S, MASTER_HEADERS, [
    ['777010', 'A', 'B', 'CA$282.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '']
  ]);
  const source = rowsFrom(S, SOURCE_HEADERS, [
    ['777010', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG']
  ]);
  const plan = S.computeIngestPlan_(source, master, S.CONFIG_());

  assert.strictEqual(plan.priceStamps.length, 1);
  assert.strictEqual(plan.priceStamps[0]._row, 2, 'must carry the master row to write to');
  assert.strictEqual(plan.priceStamps[0].values['SLBUS'], 'CA$316.00');
});

test('a formatting-only price difference is still stamped', () => {
  const S = load();
  // 'CA$282.00' and '282' are the same amount, so this is NOT a reported change
  // -- but the cell is still rewritten, because the point is for the master to
  // match the source exactly.
  const master = rowsFrom(S, MASTER_HEADERS, [
    ['777011', 'A', 'B', '282', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '']
  ]);
  const source = rowsFrom(S, SOURCE_HEADERS, [
    ['777011', 'A', 'B', 'CA$282.00', 'CA$0.00', 'F', 'TBAY', 'UG']
  ]);
  const plan = S.computeIngestPlan_(source, master, S.CONFIG_());

  assert.strictEqual(plan.unchanged, 1, 'the amount did not change');
  assert.strictEqual(plan.toUpdate.length, 0);
  assert.strictEqual(plan.priceStamps.length, 1, 'the cell is still refreshed');
  assert.strictEqual(plan.priceStamps[0].values['SLBUS'], 'CA$282.00');
});

test('an identical price cell is not rewritten', () => {
  const S = load();
  // Writing a value that is already there burns quota and changes nothing.
  const master = rowsFrom(S, MASTER_HEADERS, [
    ['777012', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '']
  ]);
  const source = rowsFrom(S, SOURCE_HEADERS, [
    ['777012', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG']
  ]);
  const plan = S.computeIngestPlan_(source, master, S.CONFIG_());
  assert.deepStrictEqual(plan.priceStamps, []);
});

test('a price zeroed by the registrar is stamped through', () => {
  const S = load();
  // A student who opted out. Without the stamp the old fee would sit in the
  // master and keep them active for the rest of the year.
  const master = rowsFrom(S, MASTER_HEADERS, [
    ['777013', 'A', 'B', 'CA$282.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '']
  ]);
  const source = rowsFrom(S, SOURCE_HEADERS, [
    ['777013', 'A', 'B', 'CA$0.00', 'CA$0.00', 'F', 'TBAY', 'UG']
  ]);
  const plan = S.computeIngestPlan_(source, master, S.CONFIG_());
  assert.strictEqual(plan.priceStamps[0].values['SLBUS'], 'CA$0.00');
});

test('the counter-maintained Optin Fee is never stamped by the registrar', () => {
  const S = load();
  // 'Optin Fee' exists only in the master and records a payment taken in
  // person. A registrar file has never heard of it; stamping it would wipe the
  // counter's record and take a student who paid off the bus.
  const cfg = S.CONFIG_();
  assert.ok(!cfg.REGISTRAR_PRICE_COLUMNS.includes(cfg.COL_OPTIN_FEE));

  const master = rowsFrom(S, MASTER_HEADERS, [
    ['777014', 'A', 'B', 'CA$0.00', 'CA$0.00', 'P', 'TBAY', 'UG', 'Opt-in', ' CA$ 282.00 ', '', '39070']
  ]);
  const source = rowsFrom(S, SOURCE_HEADERS, [
    ['777014', 'A', 'B', 'CA$0.00', 'CA$0.00', 'P', 'TBAY', 'UG']
  ]);
  const plan = S.computeIngestPlan_(source, master, cfg);
  assert.deepStrictEqual(plan.priceStamps, [], 'the opt-in fee must survive the ingest untouched');
});

test('a new student needs no stamp — the price arrives with the row', () => {
  const S = load();
  const source = rowsFrom(S, SOURCE_HEADERS, [
    ['777015', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG']
  ]);
  const plan = S.computeIngestPlan_(source, [], S.CONFIG_());
  assert.strictEqual(plan.toAdd.length, 1);
  assert.deepStrictEqual(plan.priceStamps, []);
});

test('applying a plan to the master is blocked before cutover', () => {
  const S = loadScope(FILES, EXPOSE.concat(['applyIngestPlan_']));
  const cfg = S.CONFIG_();
  // The write path exists so the cutover is a reviewed switch flip rather than
  // a scramble, but the interlock makes it unreachable until Phase 5.
  assert.throws(
    () => S.applyIngestPlan_(
      { toAdd: [], toUpdate: [], priceStamps: [{ _row: 2, values: { SLBUS: 'CA$316.00' } }] },
      cfg,
      fakeSheet(cfg.MASTER_SHEET_NAME, [MASTER_HEADERS])
    ),
    /BLOCKED/
  );
});

test('describeIngestPlan_ summarises counts', () => {
  const S = load();
  const text = S.describeIngestPlan_({
    toAdd: [1, 2], toUpdate: [3], priceStamps: [5, 6, 7], unchanged: 4, blank: 1, errors: []
  });
  assert.match(text, /add 2/);
  assert.match(text, /update 1/);
  assert.match(text, /price stamps 3/);
  assert.match(text, /unchanged 4/);
});

// --- students the registrar has stopped sending ---------------------------
//
// The planner iterates the SOURCE, so a master row absent from the weekly tab
// is never visited and its price is never stamped. A graduated student keeps
// last term's fee, keeps their badge, and stays active indefinitely.

/** [id, first, last, slbus, slbuo, load, campus, level] */
function sourceRow(over) {
  const base = ['2348', 'A', 'B', 'CA$282.00', 'CA$0.00', 'F', 'TBAY', 'UG'];
  const idx = { id: 0, slbus: 3, campus: 6 };
  Object.keys(over).forEach((k) => { base[idx[k]] = over[k]; });
  return base;
}
/** [id, first, last, slbus, slbuo, status, campus, level, enrol, optin, repl, badge] */
function masterRow(over) {
  const base = ['2348', 'A', 'B', 'CA$282.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '39070'];
  const idx = { id: 0, slbus: 3, campus: 6, optin: 9, badge: 11 };
  Object.keys(over).forEach((k) => { base[idx[k]] = over[k]; });
  return base;
}
const plan = (S, src, mst) => S.computeIngestPlan_(
  rowsFrom(S, SOURCE_HEADERS, src), rowsFrom(S, MASTER_HEADERS, mst), S.CONFIG_());

test('a paid, badged student absent from the source is reported, not silently kept', () => {
  const S = load();
  const p = plan(S, [sourceRow({ id: '2349' })], [masterRow({ id: '2348' }), masterRow({ id: '2349' })]);
  assert.strictEqual(p.absentFromSource.length, 1);
  assert.strictEqual(p.absentFromSource[0].studentId, '2348');
  assert.match(p.absentFromSource[0].fees, /SLBUS=CA\$282\.00/);
});

test('a student still in the source is not reported as absent', () => {
  const S = load();
  const p = plan(S, [sourceRow({ id: '2348' })], [masterRow({ id: '2348' })]);
  assert.deepStrictEqual(p.absentFromSource, []);
});

test('zero-padding does not make a present student look absent', () => {
  const S = load();
  // Colleague pads, the master does not. Comparing raw would report every
  // student as having left.
  const p = plan(S, [sourceRow({ id: '0002348' })], [masterRow({ id: '2348' })]);
  assert.deepStrictEqual(p.absentFromSource, []);
});

test('an absent student who would not export anyway is not reported', () => {
  const S = load();
  // Only rows that currently cost somebody a seat are interesting; an absent
  // student with no badge or no fee is already inactive.
  const p = plan(S, [], [
    masterRow({ id: '1', badge: '' }),                 // no badge
    masterRow({ id: '2', slbus: 'CA$0.00' }),          // no qualifying fee
    masterRow({ id: '3', campus: 'ORIL' })             // not exported anyway
  ]);
  assert.deepStrictEqual(p.absentFromSource, []);
});

test('an absent opt-in student is reported — Optin Fee is never stamped', () => {
  const S = load();
  // Optin Fee is deliberately excluded from REGISTRAR_PRICE_COLUMNS, so it can
  // never be cleared by an ingest. Nothing else ages it out either.
  const p = plan(S, [], [masterRow({ id: '2348', slbus: 'CA$0.00', optin: ' CA$ 282.00 ' })]);
  assert.strictEqual(p.absentFromSource.length, 1);
});

test('describeIngestPlan_ surfaces the absent count', () => {
  const S = load();
  const p = plan(S, [], [masterRow({ id: '2348' })]);
  assert.match(S.describeIngestPlan_(p), /active but absent from source 1/);
});
