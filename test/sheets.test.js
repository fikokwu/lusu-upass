/**
 * Tests for the safety interlock (assertWritable_) and header binding
 * (getColumnMap_).
 *
 * These two mechanisms carry the entire "current operations do not change"
 * guarantee, so they are tested against the real failure modes:
 *   - the interlock must block master writes while the legacy script is live
 *   - column binding must throw by NAME when a header moves, rather than
 *     silently exporting the wrong column (the legacy `getRange(2,12,...)` bug)
 */

const test = require('node:test');
const assert = require('node:assert');
const harness = require('./_harness');

const { fakeSheet, MASTER_HEADERS, SRC_FILES: FILES } = harness;

const EXPOSE = [
  'normalize_', 'parseMoney_', 'isNonZeroFee_', 'normalizeStudentId_',
  'CONFIG_', 'resetConfigCache_', 'requireConfig_',
  'assertWritable_', 'getColumnMap_', 'col_', 'readObjects_', 'field_', 'describeSetup_',
  'setMasterWrite: function (v) { MASTER_WRITE_ENABLED = v; }',
  'getMasterWrite: function () { return MASTER_WRITE_ENABLED; }',
  'setWriteTarget: function (v) { WRITE_TARGET_SPREADSHEET_ID = v; }',
  'getWriteTarget: function () { return WRITE_TARGET_SPREADSHEET_ID; }'
];

const loadScope = (files) => harness.loadScope(files, EXPOSE);

/** Load with a given MASTER_SPREADSHEET_ID in Script Properties. */
const loadWithMasterId = (id) => harness.loadScope(FILES, EXPOSE,
  Object.assign(harness.defaultStubs(), {
    PropertiesService: {
      getScriptProperties: () => ({ getProperties: () => ({ MASTER_SPREADSHEET_ID: id }) })
    }
  }));

test('committed source cannot write to the master', () => {
  const S = loadScope(FILES);
  // The guarantee, tested as behaviour rather than as a constant's value:
  // whatever MASTER_WRITE_ENABLED says, the committed source must not be able
  // to write to a master spreadsheet it has not explicitly named.
  assert.throws(() => S.assertWritable_('UPass_Master_list'), /BLOCKED/);
});

test('the write flag and its target must be set together', () => {
  const S = loadScope(FILES);
  // Enabling writes without naming a spreadsheet is the dangerous half-state:
  // it would inherit permission from whatever MASTER_SPREADSHEET_ID happened
  // to point at, which is a Script Property anyone can repoint.
  if (S.getMasterWrite()) {
    assert.throws(() => S.assertWritable_('UPass_Master_list'), /BLOCKED/,
      'writes are enabled, so WRITE_TARGET_SPREADSHEET_ID must name the authorised sheet');
  }
});

test('assertWritable_ blocks writes to the master when the interlock is off', () => {
  const S = loadScope(FILES);
  S.setMasterWrite(false);
  assert.throws(() => S.assertWritable_('UPass_Master_list'), /before cutover/);
});

test('assertWritable_ blocks the master under any header spelling', () => {
  const S = loadScope(FILES);
  // Normalised comparison — a rename or casing change must not defeat the guard.
  for (const name of ['UPass_Master_list', 'upass master list', 'UPASS_MASTER_LIST', 'UPassMasterList']) {
    assert.throws(() => S.assertWritable_(name), /BLOCKED/, `${name} should be blocked`);
  }
});

test('assertWritable_ allows our own tabs', () => {
  const S = loadScope(FILES);
  for (const name of ['Badges', 'ActivationLog', 'ExportHistory', 'InboxFiles', 'DataQuality', 'AuditLog']) {
    assert.doesNotThrow(() => S.assertWritable_(name), `${name} should be writable`);
  }
});

test('enabling writes without naming a target is refused, and says what to paste', () => {
  const S = loadWithMasterId('COPY_SHEET_ID');
  S.setMasterWrite(true);
  S.setWriteTarget('');
  assert.throws(() => S.assertWritable_('UPass_Master_list'),
    /WRITE_TARGET_SPREADSHEET_ID is empty[\s\S]*COPY_SHEET_ID/);
});

test('repointing at another spreadsheet does not inherit write permission', () => {
  // THE case this guard exists for. Writes were authorised for a copy; someone
  // later edits the MASTER_SPREADSHEET_ID Script Property to the live sheet.
  // Without this the interlock would already be open on production.
  const S = loadWithMasterId('LIVE_UPASS_LIST');
  S.setMasterWrite(true);
  S.setWriteTarget('COPY_SHEET_ID');
  assert.throws(() => S.assertWritable_('UPass_Master_list'),
    /authorised for spreadsheet "COPY_SHEET_ID"[\s\S]*currently "LIVE_UPASS_LIST"/);
});

test('assertWritable_ permits the master when the target matches', () => {
  const S = loadWithMasterId('COPY_SHEET_ID');
  S.setMasterWrite(true);
  S.setWriteTarget('COPY_SHEET_ID');
  assert.doesNotThrow(() => S.assertWritable_('UPass_Master_list'));
});

test('our own tabs stay writable regardless of the target lock', () => {
  const S = loadWithMasterId('LIVE_UPASS_LIST');
  S.setMasterWrite(true);
  S.setWriteTarget('COPY_SHEET_ID');   // mismatched on purpose
  for (const name of ['Badges', 'BadgeFeed', 'InboxFiles', 'ActivationLog']) {
    assert.doesNotThrow(() => S.assertWritable_(name), `${name} should stay writable`);
  }
});

test('getColumnMap_ binds the real production headers', () => {
  const S = loadScope(FILES);
  const sheet = fakeSheet('UPass_Master_list', [MASTER_HEADERS]);
  const map = S.getColumnMap_(sheet, ['Student ID', 'SLBUS', 'Optin Fee', 'UPASSID']);
  assert.strictEqual(S.col_(map, 'Student ID'), 1);
  assert.strictEqual(S.col_(map, 'SLBUS'), 4);
  assert.strictEqual(S.col_(map, 'SLBUO'), 5);
  assert.strictEqual(S.col_(map, 'Campus'), 7);
  assert.strictEqual(S.col_(map, 'Optin Fee'), 10);
  assert.strictEqual(S.col_(map, 'UPASSID'), 12); // the legacy hardcoded index
});

test('getColumnMap_ survives an inserted column — the legacy killer bug', () => {
  const S = loadScope(FILES);
  // Someone adds a column for the new year, shifting UPASSID from 12 to 13.
  const shifted = MASTER_HEADERS.slice(0, 8).concat(['Lift Pass'], MASTER_HEADERS.slice(8));
  const sheet = fakeSheet('UPass_Master_list', [shifted]);
  const map = S.getColumnMap_(sheet, ['UPASSID']);
  assert.strictEqual(S.col_(map, 'UPASSID'), 13,
    'must follow the header, not a hardcoded index');
});

test('getColumnMap_ throws by name when a required header is missing', () => {
  const S = loadScope(FILES);
  const renamed = MASTER_HEADERS.map((h) => (h === 'UPASSID' ? 'Badge Number' : h));
  const sheet = fakeSheet('UPass_Master_list', [renamed]);
  assert.throws(
    () => S.getColumnMap_(sheet, ['UPASSID']),
    (err) => /missing required column/i.test(err.message) && /UPASSID/.test(err.message),
    'error must name the missing column and list what was found'
  );
});

test('getColumnMap_ rejects duplicate headers as ambiguous', () => {
  const S = loadScope(FILES);
  const sheet = fakeSheet('X', [['Student ID', 'SLBUS', 'Student ID']]);
  assert.throws(() => S.getColumnMap_(sheet, []), /duplicate column/i);
});

test('getColumnMap_ tolerates header spelling drift', () => {
  const S = loadScope(FILES);
  // The live sheet says 'Student ID'; the legacy config says 'StudentID'.
  const sheet = fakeSheet('X', [['StudentID', 'Opt-in  Fee']]);
  const map = S.getColumnMap_(sheet, ['Student ID', 'Optin Fee']);
  assert.strictEqual(S.col_(map, 'Student ID'), 1);
  assert.strictEqual(S.col_(map, 'Optin Fee'), 2);
});

test('readObjects_ returns rows addressable by header with their sheet row', () => {
  const S = loadScope(FILES);
  const sheet = fakeSheet('UPass_Master_list', [
    MASTER_HEADERS,
    ['9613', 'Jane', 'Doe', 'CA$0.00', 'CA$0.00', 'P', 'TBAY', 'UG', 'Opt-in', ' CA$ 282.00 ', '', '39070'],
    ['9245', 'Rebecca', 'Toman', 'CA$0.00', 'CA$160.00', 'F', 'ORIL', 'GR', '', '', '', '']
  ]);
  const { rows } = S.readObjects_(sheet, ['Student ID', 'UPASSID']);
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[0]._row, 2, 'first data row is sheet row 2');
  assert.strictEqual(S.field_(rows[0], 'Student ID'), '9613');
  assert.strictEqual(S.field_(rows[0], 'UPASSID'), '39070');
  assert.strictEqual(S.field_(rows[1], 'Campus'), 'ORIL');
});

test('the activation rule ignores SLBUO end-to-end', () => {
  const S = loadScope(FILES);
  const sheet = fakeSheet('UPass_Master_list', [
    MASTER_HEADERS,
    // Orillia student: SLBUO paid, SLBUS zero, has a badge. Must NOT qualify.
    ['9245', 'Rebecca', 'Toman', 'CA$0.00', 'CA$160.00', 'F', 'ORIL', 'GR', '', '', '', '44444'],
    // Thunder Bay opt-in: fee stored as padded TEXT. Must qualify.
    ['9613', 'Jane', 'Doe', 'CA$0.00', 'CA$0.00', 'P', 'TBAY', 'UG', 'Opt-in', ' CA$ 282.00 ', '', '39070']
  ]);
  const { rows } = S.readObjects_(sheet, ['Student ID']);
  const cfg = S.CONFIG_();

  const qualifies = (r) =>
    cfg.QUALIFYING_FEE_COLUMNS.some((c) => S.isNonZeroFee_(S.field_(r, c))) &&
    String(S.field_(r, 'UPASSID')).trim() !== '' &&
    cfg.EXPORT_CAMPUSES.indexOf(String(S.field_(r, 'Campus')).trim()) !== -1;

  assert.strictEqual(qualifies(rows[0]), false, 'SLBUO must never qualify a student');
  assert.strictEqual(qualifies(rows[1]), true, 'padded text opt-in fee must qualify');
});

test('activation survives a fee rate change without a code edit', () => {
  const S = loadScope(FILES);
  const cfg = S.CONFIG_();
  const qualifies = (r) =>
    cfg.QUALIFYING_FEE_COLUMNS.some((c) => S.isNonZeroFee_(S.field_(r, c))) &&
    String(S.field_(r, 'UPASSID')).trim() !== '' &&
    cfg.EXPORT_CAMPUSES.indexOf(String(S.field_(r, 'Campus')).trim()) !== -1;

  // Same student billed at each historical/future rate. All must qualify,
  // because the rule tests non-zero rather than a specific amount.
  for (const rate of ['CA$282.00', 'CA$316.00', 'CA$210.00', 'CA$999.99', '1']) {
    const sheet = fakeSheet('UPass_Master_list', [
      MASTER_HEADERS,
      ['9613', 'Jane', 'Doe', rate, 'CA$0.00', 'F', 'TBAY', 'UG', 'Auto Enrol', '', '', '39070']
    ]);
    const { rows } = S.readObjects_(sheet, ['Student ID']);
    assert.strictEqual(qualifies(rows[0]), true, `rate ${rate} should qualify`);
  }

  // And zero still does not.
  const zero = fakeSheet('UPass_Master_list', [
    MASTER_HEADERS,
    ['9613', 'Jane', 'Doe', 'CA$0.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '39070']
  ]);
  assert.strictEqual(qualifies(S.readObjects_(zero, ['Student ID']).rows[0]), false);
});

test('describeSetup_ warns that an empty staff list locks you out', () => {
  const S = loadScope(FILES);
  // The single most likely deployment mistake: deploy, open the app, and find
  // the fail-closed allowlist has locked out the person who deployed it.
  const r = S.describeSetup_({ MASTER_SPREADSHEET_ID: 'x', STAFF_EMAILS: [] }, false);
  assert.ok(r.warnings.some((w) => /lock yourself out/.test(w)));
});

test('describeSetup_ reports a missing master ID as not ready', () => {
  const S = loadScope(FILES);
  const r = S.describeSetup_({ MASTER_SPREADSHEET_ID: '' }, false);
  assert.strictEqual(r.ready, false);
  assert.ok(r.missing.some((m) => /MASTER_SPREADSHEET_ID/.test(m)));
});

test('describeSetup_ explains the disabled student page rather than flagging it as broken', () => {
  const S = loadScope(FILES);
  const r = S.describeSetup_(
    { MASTER_SPREADSHEET_ID: 'x', STAFF_EMAILS: ['a@x.ca'], STUDENT_APP_ENABLED: false }, false
  );
  assert.strictEqual(r.ready, true, 'a disabled student page is correct, not an error');
  assert.ok(r.notes.some((n) => /\?page=staff/.test(n)));
});

test('a header added since the tab was created is appended, not fatal', () => {
  // ManualAdditions existed before Status and Level were added to its headers.
  // Every append then threw "missing required column(s)" at the counter, on a
  // path that worked yesterday, for columns nobody had typed into yet.
  const written = [];
  const existing = {
    getName: () => 'ManualAdditions',
    getLastRow: () => 3,
    getLastColumn: () => 5,
    setFrozenRows: () => {},
    getRange: (row, col, nRows, nCols) => ({
      getValues: () => [['AddedAt', 'StudentID', 'FirstName', 'LastName', 'Campus']],
      setValues: (v) => { written.push({ col: col, values: v[0] }); }
    })
  };

  const S = harness.loadScope(FILES, EXPOSE.concat(['ensureSheet_']),
    Object.assign(harness.defaultStubs(), {
      PropertiesService: { getScriptProperties: () => ({
        getProperties: () => ({ MASTER_SPREADSHEET_ID: 'ensure-test' })
      }) },
      SpreadsheetApp: { openById: () => ({ getSheetByName: () => existing }) }
    }));

  S.ensureSheet_('ManualAdditions',
    ['AddedAt', 'StudentID', 'FirstName', 'LastName', 'Campus', 'Status', 'Level']);

  assert.strictEqual(written.length, 1);
  assert.strictEqual(written[0].col, 6, 'appended after the last column');
  assert.deepStrictEqual(written[0].values, ['Status', 'Level'],
    'only what was missing, in order, and nothing renamed or moved');
});
