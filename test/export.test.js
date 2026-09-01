/**
 * Tests for the export builder and the circuit breaker.
 *
 * The uploaded file IS the allowlist: any badge missing from it is deactivated
 * within about three hours. So the cases here are about what must never leave
 * the building — an empty file, a wrong-shaped credential, a collapse in the
 * count that nobody looked at.
 */

const test = require('node:test');
const assert = require('node:assert');
const { loadScope } = require('./_harness');

const FILES = ['src/Util.gs', 'src/Config.gs', 'src/Sheets.gs', 'src/Export.gs'];
const EXPOSE = [
  'buildExportTokens_', 'renderExportFile_', 'compareWithLegacyExport_',
  'assertExportSane_', 'EXPORT_HISTORY_HEADERS', 'CONFIG_', 'pimToken_'
];
const load = () => loadScope(FILES, EXPOSE);

const active = (...pairs) => pairs.map(([studentId, badgeId]) => ({ studentId, badgeId, active: true }));

// --- tokens ---------------------------------------------------------------

test('every badge is emitted once per facility code', () => {
  const S = load();
  // Intended and permanent: we cannot tell which physical card batch a
  // credential belongs to, so it is registered under both. Output is 2x.
  const { tokens } = S.buildExportTokens_(active(['500', '35519']), S.CONFIG_());
  assert.deepStrictEqual(tokens.sort(), ['194335519', '292235519'].sort());
});

test('the token format matches real pimid values', () => {
  const S = load();
  const { tokens } = S.buildExportTokens_(active(['500', '35519']), S.CONFIG_());
  assert.ok(tokens.includes('292235519'), 'bare concatenation, no delimiter or padding');
});

test('a mis-keyed badge is rejected and reported, not shipped as a credential', () => {
  const S = load();
  // The legacy export accepted anything truthy and would send '2922Opt-in'.
  const { tokens, rejected } = S.buildExportTokens_(
    active(['500', 'Opt-in'], ['501', '35519']), S.CONFIG_()
  );
  assert.strictEqual(rejected.length, 1);
  assert.strictEqual(rejected[0].studentId, '500');
  assert.ok(!tokens.some((t) => /Opt-in/.test(t)));
});

test('one bad badge does not fail the whole export', () => {
  const S = load();
  // Throwing here would take everyone else off the bus to punish one typo.
  const { tokens } = S.buildExportTokens_(
    active(['500', 'Opt-in'], ['501', '35519'], ['502', '39070']), S.CONFIG_()
  );
  assert.strictEqual(tokens.length, 4, 'the two good badges still ship, 2x facility codes');
});

// --- the shape of the real legacy file ------------------------------------
//
// Measured against a real LakeheadTransitCards.txt: 5,014 lines, 50,139 bytes,
// 2,507 students, LF, no trailing newline, unsorted, facility-major, with
// three duplicated badges left in. Three of the four things asserted below
// were guessed wrong before that file existed, and each one would have made
// every line of our output differ from the legacy file.

test('tokens are facility-major, not student-major', () => {
  const S = load();
  // The legacy file is all 2922 tokens in student order, then all 1943 tokens
  // in the SAME student order. Looping students on the outside gives
  // 2922A, 1943A, 2922B -- which differs from line two onward even when the
  // students are identical.
  const { tokens } = S.buildExportTokens_(
    active(['1', '11111'], ['2', '22222']), S.CONFIG_());
  assert.deepStrictEqual(tokens,
    ['292211111', '292222222', '194311111', '194322222']);
});

test('a badge held by two rows is emitted twice, as the legacy file does', () => {
  const S = load();
  // The real file carries three such duplicates. Deduplicating is tidier and
  // is what this builder used to do -- but it silently absorbs the shared card
  // that DUPLICATE_BADGE exists to surface, and it would leave our file six
  // lines shorter than the one it has to match.
  const { tokens } = S.buildExportTokens_(
    active(['500', '35519'], ['501', '35519']), S.CONFIG_());
  assert.strictEqual(tokens.length, 4);
  assert.deepStrictEqual(tokens,
    ['292235519', '292235519', '194335519', '194335519']);
});

test('output is NOT sorted — the legacy file is in sheet order', () => {
  const S = load();
  // Sorting "to make diffs readable" would have made every line differ.
  const { tokens } = S.buildExportTokens_(
    active(['1', '99999'], ['2', '11111']), S.CONFIG_());
  assert.strictEqual(tokens[0], '292299999');
  assert.notDeepStrictEqual(tokens, [...tokens].sort());
});

test('the rendered file ends on a digit, not a newline', () => {
  const S = load();
  const cfg = S.CONFIG_();
  const { tokens } = S.buildExportTokens_(active(['1', '11111']), cfg);
  const body = S.renderExportFile_(tokens, cfg);
  assert.doesNotMatch(body, /\n$/);
  assert.strictEqual(body, '292211111\n194311111');
  // 9 digits a line, one newline between: the byte count the real file has.
  assert.strictEqual(body.length, tokens.length * 9 + (tokens.length - 1));
});

test('a rejected badge is rejected under BOTH facility codes', () => {
  const S = load();
  // Validated once in student order rather than inside the facility loop, so
  // a bad cell cannot slip through on the second pass.
  const { tokens, rejected } = S.buildExportTokens_(
    active(['1', 'Opt-in'], ['2', '11111']), S.CONFIG_());
  assert.strictEqual(rejected.length, 1);
  assert.deepStrictEqual(tokens, ['292211111', '194311111']);
});

// --- rendering ------------------------------------------------------------

test('renderExportFile_ honours the configured line ending', () => {
  const S = load();
  const lf = S.renderExportFile_(['a', 'b'], { EXPORT_LINE_ENDING: 'lf', EXPORT_TRAILING_NEWLINE: false });
  const crlf = S.renderExportFile_(['a', 'b'], { EXPORT_LINE_ENDING: 'crlf', EXPORT_TRAILING_NEWLINE: false });
  assert.strictEqual(lf, 'a\nb');
  assert.strictEqual(crlf, 'a\r\nb');
});

test('an empty token list renders to an empty file, not a stray newline', () => {
  const S = load();
  assert.strictEqual(
    S.renderExportFile_([], { EXPORT_LINE_ENDING: 'lf', EXPORT_TRAILING_NEWLINE: true }),
    ''
  );
});

// --- the Phase 5 gate -----------------------------------------------------

test('compareWithLegacyExport_ separates a content difference from an ordering one', () => {
  const S = load();
  // "Same students, different order" must be distinguishable from "we are
  // about to deactivate someone".
  const reordered = S.compareWithLegacyExport_('b\na\n', 'a\nb\n');
  assert.strictEqual(reordered.sameSet, true);
  assert.strictEqual(reordered.orderDiffers, true);
  assert.strictEqual(reordered.identical, false);

  const missing = S.compareWithLegacyExport_('a\n', 'a\nb\n');
  assert.strictEqual(missing.sameSet, false);
  assert.deepStrictEqual(missing.onlyInLegacy, ['b'], 'b would be deactivated');
});

test('compareWithLegacyExport_ reports a line-ending mismatch', () => {
  const S = load();
  const r = S.compareWithLegacyExport_('a\nb\n', 'a\r\nb\r\n');
  assert.strictEqual(r.sameSet, true, 'same credentials');
  assert.strictEqual(r.identical, false, 'but not byte-identical');
  assert.strictEqual(r.ourLineEnding, 'lf');
  assert.strictEqual(r.legacyLineEnding, 'crlf');
});

test('a byte-identical file reports identical', () => {
  const S = load();
  const r = S.compareWithLegacyExport_('292235519\n194335519\n', '292235519\n194335519\n');
  assert.strictEqual(r.identical, true);
  assert.strictEqual(r.sameSet, true);
  assert.strictEqual(r.orderDiffers, false);
});

// --- the circuit breaker --------------------------------------------------

test('growth of any size is always allowed to send', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // The roster climbs from a few hundred to ~10,000 through September. A
  // breaker that fired on growth would block every day of the busiest month.
  assert.strictEqual(S.assertExportSane_(9000, 300, cfg).ok, true);
  assert.strictEqual(S.assertExportSane_(300, 300, cfg).ok, true);
});

test('a small drop is within tolerance', () => {
  const S = load();
  const cfg = S.CONFIG_();
  assert.strictEqual(S.assertExportSane_(9700, 10000, cfg).ok, true, '3% is normal churn');
});

test('a large drop is blocked, naming the number of students at stake', () => {
  const S = load();
  const cfg = S.CONFIG_();
  assert.throws(
    () => S.assertExportSane_(5000, 10000, cfg),
    (e) => /BLOCKED/.test(e.message) &&
           /deactivate 5000 students/.test(e.message) &&
           /approveBlockedExport\(5000\)/.test(e.message),
    'the error must say what it would cost and how to proceed'
  );
});

test('an empty export is refused and cannot be approved', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // An empty file is a valid allowlist containing nobody. Unlike a large drop,
  // which at rollover is genuine, there is no legitimate reason to send one.
  assert.throws(() => S.assertExportSane_(0, 10000, cfg), /empty export/);
  assert.throws(() => S.assertExportSane_(0, 10000, cfg, 0), /no approval for this/,
    'an approval must not unlock it');
  assert.throws(() => S.assertExportSane_(0, null, cfg), /empty export/,
    'not even on the very first run');
});

test('the first ever export has nothing to compare against', () => {
  const S = load();
  assert.strictEqual(S.assertExportSane_(400, null, S.CONFIG_()).ok, true);
});

test('a human approval for the exact count unblocks the rollover', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // September rollover: last year's 10,000 collapses to this year's 400. That
  // is real, and one human approval a year is the whole point of the breaker.
  const r = S.assertExportSane_(400, 10000, cfg, 400);
  assert.strictEqual(r.ok, true);
  assert.match(r.reason, /human-approved/);
});

test('an approval for a different count does not unblock', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // Approving "the next export" would also wave through a different, worse
  // drop that happened to land in the same window.
  assert.throws(() => S.assertExportSane_(50, 10000, cfg, 400), /BLOCKED/);
});

test('the breaker reports the drop percentage it acted on', () => {
  const S = load();
  const r = S.assertExportSane_(9500, 10000, S.CONFIG_());
  assert.strictEqual(Math.round(r.dropPct), 5);
});

test('ExportHistory records what was sent and why', () => {
  const S = load();
  for (const h of ['ActiveStudents', 'Tokens', 'Status', 'DropPct', 'Notes']) {
    assert.ok(S.EXPORT_HISTORY_HEADERS.includes(h), `${h} must be recorded`);
  }
});
