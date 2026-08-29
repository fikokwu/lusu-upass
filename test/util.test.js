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

test('isNonZeroFee_ is amount-independent, so rate changes cannot break it', () => {
  // Any non-zero fee means a levy or payment was applied, whatever the rate.
  for (const paid of [
    'CA$282.00',      // 2025-26 full year
    ' CA$ 282.00 ',   // opt-in, stored as padded text
    'CA$316.00',      // 2026-27 full year
    'CA$210.00',      // 2026-27 partial year
    'CA$160.00',      // Orillia levy amount
    '282', 282, 0.01, 'CA$1,316.00'
  ]) {
    assert.strictEqual(U.isNonZeroFee_(paid), true, `${JSON.stringify(paid)} should count as a fee`);
  }
});

test('isNonZeroFee_ treats zero, blank and junk as unpaid', () => {
  // Junk parsing to 0 is the safe default: an uninterpretable cell must never
  // put someone on a bus.
  for (const unpaid of ['CA$0.00', '0', 0, '', '   ', null, undefined, 'Opt-in', 'TBAY', 'CA$']) {
    assert.strictEqual(U.isNonZeroFee_(unpaid), false, `${JSON.stringify(unpaid)} should not count as a fee`);
  }
});

test('isNonZeroFee_ counts a negative fee as applied (refunds are flagged, not hidden)', () => {
  // Documented consequence of the "not zero" rule: a refund still reads as a
  // fee, so DataQuality raises NEGATIVE_FEE for a human to resolve.
  assert.strictEqual(U.isNonZeroFee_('-CA$282.00'), true);
  assert.strictEqual(U.parseMoney_('-CA$282.00') < 0, true, 'and it is detectably negative');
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

test('isPlausibleBadgeId_ honours the configured digit bounds', () => {
  // MIN_BADGE_DIGITS/MAX_BADGE_DIGITS exist so a new card batch can be admitted
  // without a code change. A knob that silently governs nothing is worse than
  // no knob: it would be accepted, appear to work, and the batch would still be
  // rejected at the farebox.
  assert.strictEqual(U.isPlausibleBadgeId_('123', 3, 10), true);
  assert.strictEqual(U.isPlausibleBadgeId_('123'), false, 'default minimum is still 4');
  assert.strictEqual(U.isPlausibleBadgeId_('123456789012', 4, 12), true);
  assert.strictEqual(U.isPlausibleBadgeId_('123456789012'), false, 'default maximum is still 10');
  // Bounds must not weaken the shape check.
  assert.strictEqual(U.isPlausibleBadgeId_('Opt-in', 1, 20), false);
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

// --- the academic year ----------------------------------------------------
//
// August starts the year, so Aug 2026 through Jul 2027 — fall, winter, spring
// and summer — is one year, named 2026. The rule is rolling on purpose: a
// hardcoded 2026 keeps working until next August and then silently ingests
// last year's tabs forever, reporting success the whole time.

const AY = require('../src/Util.gs');

test('August rolls the academic year over', () => {
  assert.strictEqual(AY.academicYearOf_(new Date('2026-07-31T12:00:00Z')), 2025);
  assert.strictEqual(AY.academicYearOf_(new Date('2026-08-01T12:00:00Z')), 2026);
  assert.strictEqual(AY.academicYearOf_(new Date('2027-07-31T12:00:00Z')), 2026,
    'summer 2027 is still the 2026-27 year');
  assert.strictEqual(AY.academicYearOf_(new Date('2027-08-01T12:00:00Z')), 2027);
});

test('a season in the tab name places it exactly', () => {
  const y = (n) => AY.academicYearOfTabName_(n);
  assert.deepStrictEqual(y('Fall 2026'), { year: 2026, ambiguous: false });
  assert.deepStrictEqual(y('Winter 2027'), { year: 2026, ambiguous: false });
  assert.deepStrictEqual(y('Spring 2027 W4'), { year: 2026, ambiguous: false });
  assert.deepStrictEqual(y('Summer 2027'), { year: 2026, ambiguous: false });
  assert.deepStrictEqual(y('Fall 2027'), { year: 2027, ambiguous: false },
    'the next year must not be swept in with this one');
});

test('a month name or an explicit date places it too', () => {
  assert.deepStrictEqual(AY.academicYearOfTabName_('Aug 2026 W2'), { year: 2026, ambiguous: false });
  assert.deepStrictEqual(AY.academicYearOfTabName_('Feb 2027'), { year: 2026, ambiguous: false });
  assert.deepStrictEqual(AY.academicYearOfTabName_('2026-09-14'), { year: 2026, ambiguous: false });
  assert.deepStrictEqual(AY.academicYearOfTabName_('2027-01-05'), { year: 2026, ambiguous: false });
});

test('a bare year is ambiguous and matches either adjoining year', () => {
  // A workbook for 2026-27 legitimately names tabs both '2026' (autumn) and
  // '2027' (winter onward). Neither says which academic year it means.
  assert.deepStrictEqual(AY.academicYearOfTabName_('2026 W3'), { year: 2026, ambiguous: true });
  assert.strictEqual(AY.tabNameInAcademicYear_('2026 W3', 2026), true);
  assert.strictEqual(AY.tabNameInAcademicYear_('2027 W20', 2026), true);
  assert.strictEqual(AY.tabNameInAcademicYear_('2025 W8', 2026), false);
  assert.strictEqual(AY.tabNameInAcademicYear_('2028 W1', 2026), false);
});

test('a name with no year at all belongs to no academic year', () => {
  assert.strictEqual(AY.academicYearOfTabName_('Week 12'), null);
  assert.strictEqual(AY.tabNameInAcademicYear_('Week 12', 2026), false);
  assert.strictEqual(AY.tabNameInAcademicYear_('', 2026), false);
});
