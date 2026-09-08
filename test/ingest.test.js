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
const { loadScope, fakeSheet, MASTER_HEADERS, defaultStubs } = require('./_harness');

// Activation.gs comes along because the ingest now derives EnrolType from the
// levy, and deriveEnrolType_ lives beside the rule that reads it.
const FILES = ['src/Util.gs', 'src/Config.gs', 'src/Sheets.gs',
               'src/Activation.gs', 'src/Ingest.gs'];
const EXPOSE = [
  'isIngestableTab_', 'tabEligibility_', 'looksLikeCsvColumn_', 'computeIngestPlan_', 'describeIngestPlan_',
  'assertSourceIsNotMaster_', 'findAbsentFromSource_', 'deriveEnrolType_',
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
  const cfg = Object.assign({}, S.CONFIG_(), { EXCLUDE_SHEET_IDS: [12345], INGEST_ACADEMIC_YEAR: '' });
  assert.strictEqual(S.isIngestableTab_('Anything At All', 12345, cfg), false);
  assert.strictEqual(S.isIngestableTab_('Week 1', 999, cfg), true);
});

test('a normal weekly tab of the current academic year is ingestable', () => {
  const S = load();
  const today = new Date('2026-08-29T12:00:00Z');
  assert.strictEqual(S.isIngestableTab_('Week of Sept 8 2026', 42, S.CONFIG_(), false, today), true);
});

test('a tab with no year in its name is excluded, not waved through', () => {
  const S = load();
  // The window is judged from the NAME, so a name that does not carry a year
  // cannot be placed in one. Including it "to be safe" is backwards: an
  // undateable tab is exactly the one most likely to predate any convention.
  // This is loud rather than quiet -- listSourceTabs_ throws when nothing is
  // eligible, and listIngestTabs() prints the reason per tab.
  const e = S.tabEligibility_('Week 12', 42, S.CONFIG_(), false, new Date('2026-08-29'));
  assert.strictEqual(e.ingest, false);
  assert.match(e.reason, /no academic year in the name/);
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

// --- The source overrides the master --------------------------------------
//
// The legacy ingest was add-only: a returning student was counted as a
// duplicate and skipped, so every change after the first sighting was lost.
// These cases pin the corrected behaviour, and the one place it is refused.

test('a status change from F to P is applied, and so is P back to F', () => {
  const S = load();
  const cfg = S.CONFIG_();

  const fullToPart = S.computeIngestPlan_(
    rowsFrom(S, SOURCE_HEADERS, [['2348', 'A', 'B', 'CA$282.00', 'CA$0.00', 'P', 'TBAY', 'UG']]),
    rowsFrom(S, MASTER_HEADERS, [
      ['2348', 'A', 'B', 'CA$282.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '35519']
    ]),
    cfg
  );
  assert.deepStrictEqual(fullToPart.toUpdate[0].changes,
    [{ column: 'Status', from: 'F', to: 'P' }]);

  const partToFull = S.computeIngestPlan_(
    rowsFrom(S, SOURCE_HEADERS, [['2348', 'A', 'B', 'CA$282.00', 'CA$0.00', 'F', 'TBAY', 'UG']]),
    rowsFrom(S, MASTER_HEADERS, [
      ['2348', 'A', 'B', 'CA$282.00', 'CA$0.00', 'P', 'TBAY', 'UG', '', '', '', '35519']
    ]),
    cfg
  );
  assert.deepStrictEqual(partToFull.toUpdate[0].changes,
    [{ column: 'Status', from: 'P', to: 'F' }]);
});

test('a changed charge is both an update and a price stamp', () => {
  const S = load();
  // $282 (2025-26) -> $316 (2026-27 full year). The rule is "not zero", so the
  // activation outcome does not move -- but the master must still show what
  // Colleague actually charged, or the counter is quoting a stale figure.
  const plan = S.computeIngestPlan_(
    rowsFrom(S, SOURCE_HEADERS, [['2348', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG']]),
    rowsFrom(S, MASTER_HEADERS, [
      ['2348', 'A', 'B', 'CA$282.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '35519']
    ]),
    S.CONFIG_()
  );
  assert.deepStrictEqual(plan.toUpdate[0].changes,
    [{ column: 'SLBUS', from: 'CA$282.00', to: 'CA$316.00' }]);
  assert.deepStrictEqual(plan.priceStamps[0].values, { SLBUS: 'CA$316.00' });
});

test('a charge dropping to zero is applied — the source owns the fee', () => {
  const S = load();
  const plan = S.computeIngestPlan_(
    rowsFrom(S, SOURCE_HEADERS, [['2348', 'A', 'B', 'CA$0.00', 'CA$0.00', 'F', 'TBAY', 'UG']]),
    rowsFrom(S, MASTER_HEADERS, [
      ['2348', 'A', 'B', 'CA$282.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '35519']
    ]),
    S.CONFIG_()
  );
  assert.deepStrictEqual(plan.priceStamps[0].values, { SLBUS: 'CA$0.00' });
  assert.strictEqual(plan.keptOverBlank.length, 0, 'a real zero is a value, not a blank');
});

test('a blank source cell never clears a populated master cell', () => {
  const S = load();
  // Campus is the one that costs a seat: blanked, the student becomes
  // CAMPUS_BLANK and drops out of the export at the next PIM pull. A blank cell
  // in one weekly file must not be able to do that.
  const plan = S.computeIngestPlan_(
    rowsFrom(S, SOURCE_HEADERS, [['2348', 'A', 'B', '', '', '', '', '']]),
    rowsFrom(S, MASTER_HEADERS, [
      ['2348', 'A', 'B', 'CA$282.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '35519']
    ]),
    S.CONFIG_()
  );

  assert.deepStrictEqual(plan.toUpdate, [], 'nothing may be written from blanks');
  assert.deepStrictEqual(plan.priceStamps, [], 'a blank fee cell must not zero a paid student');

  const kept = plan.keptOverBlank[0].fields.map((f) => f.column).sort();
  assert.deepStrictEqual(kept, ['Campus', 'Level', 'SLBUO', 'SLBUS', 'Status']);
  assert.strictEqual(plan.unchanged, 1, 'kept blanks are not counted as churn');
});

test('a blank master cell is still filled in from the source', () => {
  const S = load();
  // The guard is one-directional. Filling a gap is exactly what the ingest is
  // for; only clearing a value is refused.
  const plan = S.computeIngestPlan_(
    rowsFrom(S, SOURCE_HEADERS, [['2348', 'A', 'B', 'CA$282.00', 'CA$0.00', 'F', 'TBAY', 'UG']]),
    rowsFrom(S, MASTER_HEADERS, [
      ['2348', 'A', 'B', 'CA$282.00', 'CA$0.00', 'F', '', 'UG', '', '', '', '35519']
    ]),
    S.CONFIG_()
  );
  assert.deepStrictEqual(plan.toUpdate[0].changes,
    [{ column: 'Campus', from: '', to: 'TBAY' }]);
  assert.deepStrictEqual(plan.keptOverBlank, []);
});

test('the join key is never rewritten, even when the source pads it', () => {
  const S = load();
  const plan = S.computeIngestPlan_(
    rowsFrom(S, SOURCE_HEADERS, [['0002348', 'A', 'B', 'CA$282.00', 'CA$0.00', 'F', 'TBAY', 'UG']]),
    rowsFrom(S, MASTER_HEADERS, [
      ['2348', 'A', 'B', 'CA$282.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '35519']
    ]),
    S.CONFIG_()
  );
  assert.strictEqual(plan.unchanged, 1);
  assert.deepStrictEqual(plan.toUpdate, []);
});

test('runIngest refuses at the interlock, before it reads the workbook', () => {
  const S = loadScope(FILES,
    EXPOSE.concat(['runIngest', 'setMasterWrite: function (v) { MASTER_WRITE_ENABLED = v; }']),
    Object.assign(defaultStubs(), {
      PropertiesService: {
        getScriptProperties: () => ({
          getProperties: () => ({ MASTER_SPREADSHEET_ID: 'm', SOURCE_SPREADSHEET_ID: 's' })
        })
      }
    }));
  S.setMasterWrite(false);
  // SpreadsheetApp.openById throws in the harness, so reaching a spreadsheet at
  // all would produce a DIFFERENT error. Getting BLOCKED proves the interlock
  // is checked before anything is read -- a blocked run must say so straight
  // away rather than after chewing through a year of weekly tabs.
  assert.throws(() => S.runIngest(), /BLOCKED/);
});

test('runIngest is still blocked when the write target is a different sheet', () => {
  const S = loadScope(FILES,
    EXPOSE.concat(['runIngest',
      'setMasterWrite: function (v) { MASTER_WRITE_ENABLED = v; }',
      'setWriteTarget: function (v) { WRITE_TARGET_SPREADSHEET_ID = v; }']),
    Object.assign(defaultStubs(), {
      PropertiesService: {
        getScriptProperties: () => ({
          getProperties: () => ({ MASTER_SPREADSHEET_ID: 'production', SOURCE_SPREADSHEET_ID: 's' })
        })
      }
    }));
  S.setMasterWrite(true);
  S.setWriteTarget('the-copy');
  // Repointing MASTER_SPREADSHEET_ID at production must not inherit the
  // authorisation granted for the copy. This is the write path that would
  // rewrite ~10,000 master rows, so it is the one that most needs the check.
  assert.throws(() => S.runIngest(), /BLOCKED/);
});

// --- which tabs are even eligible -----------------------------------------
//
// The workbook accumulates a tab per week and never loses one, so "every tab
// that parses" eventually means "every student ever enrolled, at whatever fee
// they were charged at the time". These are the two rules that stop that.

test('a hidden tab is an archive and is not ingested', () => {
  const S = load();
  const cfg = Object.assign({}, S.CONFIG_(), { INGEST_ACADEMIC_YEAR: '' });
  // Hiding a tab is the only signal a spreadsheet gives for "this is done with".
  assert.strictEqual(S.isIngestableTab_('Week 3 2025', 11, cfg, true), false);
  assert.strictEqual(S.isIngestableTab_('Week 3 2025', 11, cfg, false), true);
  assert.match(S.tabEligibility_('Week 3 2025', 11, cfg, true).reason, /hidden/);
});

test('INGEST_INCLUDE_HIDDEN turns the archive back on, wholesale', () => {
  const S = load();
  const cfg = Object.assign({}, S.CONFIG_(), { INGEST_INCLUDE_HIDDEN: true, INGEST_ACADEMIC_YEAR: '' });
  assert.strictEqual(S.isIngestableTab_('Week 3 2025', 11, cfg, true), true);
});

test('INGEST_TAB_PATTERN pins the academic year', () => {
  const S = load();
  const cfg = Object.assign({}, S.CONFIG_(), { INGEST_TAB_PATTERN: '2026', INGEST_ACADEMIC_YEAR: '' });
  assert.strictEqual(S.isIngestableTab_('Winter 2026 W3', 11, cfg, false), true);
  assert.strictEqual(S.isIngestableTab_('Winter 2025 W3', 12, cfg, false), false);
  assert.match(S.tabEligibility_('Winter 2025 W3', 12, cfg, false).reason,
    /does not match INGEST_TAB_PATTERN/);
});

test('an empty pattern filters nothing', () => {
  const S = load();
  // The default has to be inert, or setting up the project changes behaviour
  // before anybody has looked at the tab names.
  const cfg = Object.assign({}, S.CONFIG_(), { INGEST_ACADEMIC_YEAR: '' });
  assert.strictEqual(S.isIngestableTab_('anything at all', 11, cfg, false), true);
});

test('a malformed pattern throws rather than matching everything', () => {
  const S = load();
  // Degrading to "match everything" would let a year of archived tabs back in
  // on the strength of a typo.
  const cfg = Object.assign({}, S.CONFIG_(), { INGEST_TAB_PATTERN: '2026(', INGEST_ACADEMIC_YEAR: '' });
  assert.throws(() => S.isIngestableTab_('Winter 2026 W3', 11, cfg, false),
    /not a valid regular expression/);
});

test('the exclusion rules still win over a matching pattern', () => {
  const S = load();
  const cfg = Object.assign({}, S.CONFIG_(), { INGEST_TAB_PATTERN: '.', INGEST_ACADEMIC_YEAR: '' });
  // A pattern loose enough to match everything must not re-admit the master.
  assert.strictEqual(S.isIngestableTab_(cfg.MASTER_SHEET_NAME, 11, cfg, false), false);
  assert.strictEqual(S.isIngestableTab_('BadgeFeed', 12, cfg, false), false);
});

// --- EnrolType follows the levy, without erasing anybody's decision -------

test('the ingest stamps EnrolType from SLBUS', () => {
  const S = load();
  const cfg = S.CONFIG_();
  const plan = S.computeIngestPlan_(
    rowsFrom(S, SOURCE_HEADERS, [['2348', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG']]),
    rowsFrom(S, MASTER_HEADERS, [
      ['2348', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '35519']
    ]),
    cfg
  );
  assert.deepStrictEqual(plan.enrolStamps.map((e) => [e.from, e.to]), [['', 'Auto Enrolled']]);
});

test('a student the registrar charges nothing becomes Not Enrolled', () => {
  const S = load();
  const plan = S.computeIngestPlan_(
    rowsFrom(S, SOURCE_HEADERS, [['2348', 'A', 'B', 'CA$0.00', 'CA$0.00', 'F', 'TBAY', 'UG']]),
    rowsFrom(S, MASTER_HEADERS, [
      ['2348', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG', 'Auto Enrolled', '', '', '35519']
    ]),
    S.CONFIG_()
  );
  assert.deepStrictEqual(plan.enrolStamps.map((e) => e.to), ['Not Enrolled']);
});

test('the ingest never revives an approved opt-out', () => {
  const S = load();
  // The refund happens in tuition, so SLBUS is still CA$316 and is stamped back
  // every single run. Without the guard in deriveEnrolType_ this row would be
  // rewritten to the auto-enrolled value and the student put back on the bus,
  // silently, the run after they opted out.
  const plan = S.computeIngestPlan_(
    rowsFrom(S, SOURCE_HEADERS, [['2348', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG']]),
    rowsFrom(S, MASTER_HEADERS, [
      ['2348', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG',
       'Auto Enrolled, Opt-Out Fee Refunded', '', '', '35519']
    ]),
    S.CONFIG_()
  );
  assert.deepStrictEqual(plan.enrolStamps, []);
});

test('the rename reaches an opt-out row without disturbing the marker', () => {
  const S = load();
  const plan = S.computeIngestPlan_(
    rowsFrom(S, SOURCE_HEADERS, [['2348', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG']]),
    rowsFrom(S, MASTER_HEADERS, [
      ['2348', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG',
       'Auto Enrol, Opt-Out Fee Refunded', '', '', '35519']
    ]),
    S.CONFIG_()
  );
  assert.deepStrictEqual(plan.enrolStamps.map((e) => e.to),
    ['Auto Enrolled, Opt-Out Fee Refunded']);
});

test('a counter opt-in survives an ingest that charges them nothing', () => {
  const S = load();
  // The student paid at the desk precisely BECAUSE the registrar charges them
  // nothing, so the levy is zero on every run. Stamping 'Not Enrolled' over it
  // would erase the record of the payment.
  const plan = S.computeIngestPlan_(
    rowsFrom(S, SOURCE_HEADERS, [['2348', 'A', 'B', 'CA$0.00', 'CA$0.00', 'F', 'TBAY', 'UG']]),
    rowsFrom(S, MASTER_HEADERS, [
      ['2348', 'A', 'B', 'CA$0.00', 'CA$0.00', 'F', 'TBAY', 'UG', 'Opt-in', 'CA$316.00', '', '35519']
    ]),
    S.CONFIG_()
  );
  assert.deepStrictEqual(plan.enrolStamps, []);
});

test('a new student arrives with their enrolment type already set', () => {
  const S = load();
  const cfg = S.CONFIG_();
  const charged = S.computeIngestPlan_(
    rowsFrom(S, SOURCE_HEADERS, [['9001', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG']]),
    [], cfg);
  assert.strictEqual(charged.toAdd[0]['EnrolType'], 'Auto Enrolled');

  const uncharged = S.computeIngestPlan_(
    rowsFrom(S, SOURCE_HEADERS, [['9002', 'A', 'B', 'CA$0.00', 'CA$0.00', 'F', 'TBAY', 'UG']]),
    [], cfg);
  assert.strictEqual(uncharged.toAdd[0]['EnrolType'], 'Not Enrolled');
});

// --- ageing out must not fire on a partial file ---------------------------

test('too many missing at once blocks the ageing-out', () => {
  const S = loadScope(FILES, EXPOSE.concat(['assertAbsenceRateAcceptable_']));
  const cfg = S.CONFIG_();
  // The measured case: a FALL 2026 AUG 24 tab, dated before term starts, is
  // missing 914 of 2137 currently-riding students. About 3,000 people graduated
  // in 2026 across all campuses, so some of that 914 really have left -- and
  // the rest have simply not registered yet. One file cannot tell them apart,
  // they need opposite treatment, and acting now takes all 914 off the bus
  // after three runs.
  assert.throws(() => S.assertAbsenceRateAcceptable_(914, 2137, cfg), /BLOCKED/);
  assert.throws(() => S.assertAbsenceRateAcceptable_(914, 2137, cfg),
    /not registered for the term yet/);
});

test('an ordinary trickle of departures is allowed through', () => {
  const S = loadScope(FILES, EXPOSE.concat(['assertAbsenceRateAcceptable_']));
  const cfg = S.CONFIG_();
  const r = S.assertAbsenceRateAcceptable_(40, 2137, cfg);
  assert.strictEqual(r.checked, true);
  assert.ok(r.pct < cfg.ABSENCE_ALERT_PCT);
});

test('a small roster is exempt, as one absence would be a large percentage', () => {
  const S = loadScope(FILES, EXPOSE.concat(['assertAbsenceRateAcceptable_']));
  const cfg = S.CONFIG_();
  assert.doesNotThrow(() => S.assertAbsenceRateAcceptable_(9, 10, cfg));
  assert.strictEqual(S.assertAbsenceRateAcceptable_(9, 10, cfg).checked, false);
});

test('streaks track only students who would currently export', () => {
  const S = loadScope(FILES, EXPOSE.concat(['advanceAbsenceStreaks_', 'wouldExport_']));
  const cfg = S.CONFIG_();
  // A row with no fee or no card is already inactive, so ageing it out costs
  // nobody a seat. Tracking every absent row instead put 5585 students in the
  // tab against the 914 that could actually lose a pass.
  const rider = S.readObjects_(fakeSheet('m', [MASTER_HEADERS,
    ['500', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '35519']]), []).rows[0];
  const noCard = S.readObjects_(fakeSheet('m', [MASTER_HEADERS,
    ['501', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '']]), []).rows[0];

  assert.strictEqual(S.wouldExport_(rider, cfg), true);
  assert.strictEqual(S.wouldExport_(noCard, cfg), false);
});

test('a returning student has their streak cleared, not decremented', () => {
  const S = loadScope(FILES, EXPOSE.concat(['advanceAbsenceStreaks_']));
  const now = new Date('2026-09-01T00:00:00Z');
  const previous = S.readObjects_(fakeSheet('s', [
    ['StudentID', 'ConsecutiveIngests', 'FirstAbsentAt', 'LastAbsentAt', 'JudgedAgainst'],
    ['500', '2', now, now, 'W1'],
    ['501', '1', now, now, 'W1']
  ]), []).rows;

  // 500 is absent again; 501 came back and must vanish from the tab entirely
  // rather than sit there beside its own correction.
  const rows = S.advanceAbsenceStreaks_(previous, ['500'], now, 'W2');
  assert.deepStrictEqual(rows.map((r) => [r.StudentID, r.ConsecutiveIngests]), [['500', 3]]);
});

test('a re-run against the SAME file does not advance the streak', () => {
  const S = loadScope(FILES, EXPOSE.concat(['advanceAbsenceStreaks_']));
  const now = new Date('2026-09-01T00:00:00Z');
  const previous = S.readObjects_(fakeSheet('s', [
    ['StudentID', 'ConsecutiveIngests', 'FirstAbsentAt', 'LastAbsentAt', 'JudgedAgainst'],
    ['500', '2', now, now, 'FALL 2026 SEP 21']
  ]), []).rows;

  // INGEST_MAX_TABS_PER_RUN stops a backlog part-way and tells the operator to
  // run again, so several runs in one morning are the documented workflow. Each
  // judged absence against the same newest tab and advanced the streak, marking
  // students NOT_CURRENT_STUDENT from one file in one sitting.
  const same = S.advanceAbsenceStreaks_(previous, ['500'], now, 'FALL 2026 SEP 21');
  assert.deepStrictEqual(same.map((r) => [r.StudentID, r.ConsecutiveIngests]),
    [['500', 2]], 'same file: streak holds');

  const next = S.advanceAbsenceStreaks_(previous, ['500'], now, 'FALL 2026 SEP 28');
  assert.deepStrictEqual(next.map((r) => [r.StudentID, r.ConsecutiveIngests]),
    [['500', 3]], 'a genuinely new file still advances');
});

test('a student sent twice in one tab is added once, and reported', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // A UG and a GR row for one person, or a padded and an unpadded ID. Neither
  // is in the master yet, so both miss byId and both were appended -- and from
  // the next ingest byId keeps only the last, leaving the first permanently
  // un-updated and invisible to absence ageing.
  const source = rowsFrom(S, SOURCE_HEADERS, [
    ['777001',  'Ada', 'Lovelace', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG'],
    ['0777001', 'Ada', 'Lovelace', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'GR']
  ]);
  const plan = S.computeIngestPlan_(source, [], cfg);

  assert.strictEqual(plan.toAdd.length, 1, 'one student, one row');
  assert.strictEqual(plan.errors.length, 1, 'and the conflict is surfaced, not swallowed');
});
