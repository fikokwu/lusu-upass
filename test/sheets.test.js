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
const fs = require('node:fs');
const path = require('node:path');

/** Load several .gs files into one shared scope, in the current realm. */
function loadScope(files, stubs) {
  const src = files
    .map((f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8'))
    .join('\n;\n');
  const tail = `
    ;return {
      normalize_, parseMoney_, normalizeStudentId_,
      CONFIG_, resetConfigCache_, requireConfig_,
      assertWritable_, getColumnMap_, col_, readObjects_, field_,
      setMasterWrite: function (v) { MASTER_WRITE_ENABLED = v; },
      getMasterWrite: function () { return MASTER_WRITE_ENABLED; }
    };`;
  const names = Object.keys(stubs);
  const fn = new Function(...names, 'module', 'exports', 'console', src + tail);
  return fn(...names.map((n) => stubs[n]), { exports: {} }, {}, console);
}

/** Minimal fake Sheet supporting the calls getColumnMap_/readObjects_ make. */
function fakeSheet(name, rows) {
  const width = Math.max(...rows.map((r) => r.length));
  return {
    getName: () => name,
    getLastColumn: () => width,
    getLastRow: () => rows.length,
    getRange: (row, colStart, numRows, numCols) => ({
      getValues: () =>
        rows.slice(row - 1, row - 1 + numRows).map((r) => {
          const padded = r.concat(new Array(width).fill('')).slice(0, width);
          return padded.slice(colStart - 1, colStart - 1 + numCols);
        })
    })
  };
}

const stubs = {
  PropertiesService: { getScriptProperties: () => ({ getProperties: () => ({}) }) },
  SpreadsheetApp: { openById: () => { throw new Error('not used in these tests'); } },
  LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) }
};

const FILES = ['src/Util.gs', 'src/Config.gs', 'src/Sheets.gs'];

// The real production header row, verified against the live spreadsheet.
const MASTER_HEADERS = [
  'Student ID', 'First Name', 'Last Name', 'SLBUS', 'SLBUO', 'Status',
  'Campus', 'Level', 'EnrolType', 'Optin Fee', 'Replacements', 'UPASSID'
];

test('MASTER_WRITE_ENABLED ships as false', () => {
  const S = loadScope(FILES, stubs);
  assert.strictEqual(S.getMasterWrite(), false,
    'the interlock must be off in committed source; flipping it is a reviewed code change');
});

test('assertWritable_ blocks writes to the master before cutover', () => {
  const S = loadScope(FILES, stubs);
  assert.throws(() => S.assertWritable_('UPass_Master_list'), /BLOCKED/);
});

test('assertWritable_ blocks the master under any header spelling', () => {
  const S = loadScope(FILES, stubs);
  // Normalised comparison — a rename or casing change must not defeat the guard.
  for (const name of ['UPass_Master_list', 'upass master list', 'UPASS_MASTER_LIST', 'UPassMasterList']) {
    assert.throws(() => S.assertWritable_(name), /BLOCKED/, `${name} should be blocked`);
  }
});

test('assertWritable_ allows our own tabs', () => {
  const S = loadScope(FILES, stubs);
  for (const name of ['Badges', 'ActivationLog', 'ExportHistory', 'InboxFiles', 'DataQuality', 'AuditLog']) {
    assert.doesNotThrow(() => S.assertWritable_(name), `${name} should be writable`);
  }
});

test('assertWritable_ permits the master once the interlock is flipped', () => {
  const S = loadScope(FILES, stubs);
  S.setMasterWrite(true);
  assert.doesNotThrow(() => S.assertWritable_('UPass_Master_list'));
});

test('getColumnMap_ binds the real production headers', () => {
  const S = loadScope(FILES, stubs);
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
  const S = loadScope(FILES, stubs);
  // Someone adds a column for the new year, shifting UPASSID from 12 to 13.
  const shifted = MASTER_HEADERS.slice(0, 8).concat(['Lift Pass'], MASTER_HEADERS.slice(8));
  const sheet = fakeSheet('UPass_Master_list', [shifted]);
  const map = S.getColumnMap_(sheet, ['UPASSID']);
  assert.strictEqual(S.col_(map, 'UPASSID'), 13,
    'must follow the header, not a hardcoded index');
});

test('getColumnMap_ throws by name when a required header is missing', () => {
  const S = loadScope(FILES, stubs);
  const renamed = MASTER_HEADERS.map((h) => (h === 'UPASSID' ? 'Badge Number' : h));
  const sheet = fakeSheet('UPass_Master_list', [renamed]);
  assert.throws(
    () => S.getColumnMap_(sheet, ['UPASSID']),
    (err) => /missing required column/i.test(err.message) && /UPASSID/.test(err.message),
    'error must name the missing column and list what was found'
  );
});

test('getColumnMap_ rejects duplicate headers as ambiguous', () => {
  const S = loadScope(FILES, stubs);
  const sheet = fakeSheet('X', [['Student ID', 'SLBUS', 'Student ID']]);
  assert.throws(() => S.getColumnMap_(sheet, []), /duplicate column/i);
});

test('getColumnMap_ tolerates header spelling drift', () => {
  const S = loadScope(FILES, stubs);
  // The live sheet says 'Student ID'; the legacy config says 'StudentID'.
  const sheet = fakeSheet('X', [['StudentID', 'Opt-in  Fee']]);
  const map = S.getColumnMap_(sheet, ['Student ID', 'Optin Fee']);
  assert.strictEqual(S.col_(map, 'Student ID'), 1);
  assert.strictEqual(S.col_(map, 'Optin Fee'), 2);
});

test('readObjects_ returns rows addressable by header with their sheet row', () => {
  const S = loadScope(FILES, stubs);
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
  const S = loadScope(FILES, stubs);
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
    cfg.QUALIFYING_FEE_COLUMNS.some((c) => S.parseMoney_(S.field_(r, c)) > 0) &&
    String(S.field_(r, 'UPASSID')).trim() !== '' &&
    cfg.EXPORT_CAMPUSES.indexOf(String(S.field_(r, 'Campus')).trim()) !== -1;

  assert.strictEqual(qualifies(rows[0]), false, 'SLBUO must never qualify a student');
  assert.strictEqual(qualifies(rows[1]), true, 'padded text opt-in fee must qualify');
});
