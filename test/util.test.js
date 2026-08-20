/**
 * Unit tests for the pure helpers in src/Util.gs.
 *
 * Apps Script has no test runner, so we load the .gs file (which is plain
 * JavaScript) into a node vm context and assert against it. Run with:
 *   npm test
 *
 * The cases here are not decoration — parseMoney_ and normalizeStudentId_ each
 * guard a failure mode that would silently take students off the bus while the
 * pipeline reported success.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

/**
 * Load a .gs file as a CommonJS-ish module.
 *
 * Evaluated in the CURRENT realm (not a vm context) so that values it returns
 * share this realm's prototypes — otherwise deepStrictEqual rejects arrays
 * that are structurally identical but cross-realm.
 */
function loadGs(relPath) {
  const src = fs.readFileSync(path.join(__dirname, '..', relPath), 'utf8');
  const mod = { exports: {} };
  const fn = new Function('module', 'exports', 'console', src);
  fn(mod, mod.exports, console);
  return mod.exports;
}

const U = loadGs('src/Util.gs');

test('normalize_ makes header matching space/punctuation-insensitive', () => {
  assert.strictEqual(U.normalize_('Student ID'), 'studentid');
  assert.strictEqual(U.normalize_('StudentID'), 'studentid');
  assert.strictEqual(U.normalize_('student_id'), 'studentid');
  assert.strictEqual(U.normalize_('  Opt-in Fee '), 'optinfee');
  assert.strictEqual(U.normalize_('UPASSID'), 'upassid');
  assert.strictEqual(U.normalize_(null), '');
  assert.strictEqual(U.normalize_(undefined), '');
});

test('parseMoney_ handles every currency form observed in the live sheet', () => {
  // The exact strings found in the production master list.
  assert.strictEqual(U.parseMoney_('CA$282.00'), 282);       // SLBUS, typical
  assert.strictEqual(U.parseMoney_(' CA$ 282.00 '), 282);    // Optin Fee, padded + inner space
  assert.strictEqual(U.parseMoney_('282'), 282);             // SLBUS, one bare row
  assert.strictEqual(U.parseMoney_(282), 282);               // a real number
  assert.strictEqual(U.parseMoney_('CA$160.00'), 160);       // SLBUO, Orillia levy
  assert.strictEqual(U.parseMoney_('CA$0.00'), 0);
  assert.strictEqual(U.parseMoney_('CA$1,282.00'), 1282);    // thousands separator
});

test('parseMoney_ returns 0 for blanks and junk rather than NaN', () => {
  for (const v of ['', '   ', null, undefined, 'Opt-in', 'CA$', '-', '.', NaN, Infinity]) {
    assert.strictEqual(U.parseMoney_(v), 0, `expected 0 for ${JSON.stringify(v)}`);
  }
});

test('parseMoney_ > 0 is TRUE for a padded opt-in fee (the revocation bug)', () => {
  // Guards the actual defect: ' CA$ 282.00 ' > 0 is false in raw JS, so a
  // naive comparison marks every opt-in student unpaid and revokes them.
  const raw = ' CA$ 282.00 ';
  assert.strictEqual(raw > 0, false, 'precondition: raw comparison is falsy');
  assert.strictEqual(U.parseMoney_(raw) > 0, true, 'parsed comparison must be truthy');
});

test('normalizeStudentId_ collapses Colleague zero-padding', () => {
  // '0002348' (Colleague export) and '2348' (master sheet) are the same student.
  assert.strictEqual(U.normalizeStudentId_('0002348'), '2348');
  assert.strictEqual(U.normalizeStudentId_('2348'), '2348');
  assert.strictEqual(U.normalizeStudentId_(2348), '2348');
  assert.strictEqual(U.normalizeStudentId_(' 2348 '), '2348');
  assert.strictEqual(U.normalizeStudentId_('0001191025'), '1191025');
});

test('normalizeStudentId_ returns empty for blanks', () => {
  for (const v of ['', '  ', null, undefined, '0000', 'abc']) {
    assert.strictEqual(U.normalizeStudentId_(v), '', `expected '' for ${JSON.stringify(v)}`);
  }
});

test('normalizeStudentId_ makes padded and unpadded IDs match', () => {
  // The whole badge-matching pipeline rests on this equality.
  assert.strictEqual(
    U.normalizeStudentId_('0002348'),
    U.normalizeStudentId_('2348'),
    'padded and unpadded forms must be equal after normalisation'
  );
});

test('isPlausibleBadgeId_ accepts real badges and rejects mis-keyed cells', () => {
  // Real badge IDs observed in the sheet.
  for (const ok of ['39070', '43004', '36436', '32084', '31777', '35113']) {
    assert.strictEqual(U.isPlausibleBadgeId_(ok), true, `${ok} should be valid`);
  }
  // Values that have actually appeared in the wrong column, plus junk.
  for (const bad of ['Opt-in', 'Auto Enrol', 'CA$282.00', 'TBAY', '', null, undefined, '12', 'abc123']) {
    assert.strictEqual(U.isPlausibleBadgeId_(bad), false, `${JSON.stringify(bad)} should be rejected`);
  }
});

test('pimToken_ reproduces the observed pimid format', () => {
  // Verified against real pimid values in the spreadsheet.
  assert.strictEqual(U.pimToken_('2922', '35519'), '292235519');
  assert.strictEqual(U.pimToken_('2922', '41080'), '292241080');
  assert.strictEqual(U.pimToken_('2922', '29314'), '292229314');
  assert.strictEqual(U.pimToken_('1943', '39070'), '194339070');
});

test('chunk_ splits evenly and handles remainders', () => {
  assert.deepStrictEqual(U.chunk_([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepStrictEqual(U.chunk_([], 3), []);
  assert.deepStrictEqual(U.chunk_([1, 2], 5), [[1, 2]]);
});
