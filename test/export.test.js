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
const harness = require('./_harness');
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

// --- diffing against the live legacy export -------------------------------

test('a difference is explained by reason, counted per student', () => {
  const S = loadScope(FILES, EXPOSE.concat(['classifyLegacyDiff_']));
  const cfg = S.CONFIG_();
  // "370 tokens differ" is not a fact anybody can act on. Every legacy token
  // belongs to a student who has an activation decision, so the useful output
  // is which rule excluded them.
  const byBadge = {
    '11111': { studentId: '1', reasons: 'OPTED_OUT' },
    '22222': { studentId: '2', reasons: 'NO_QUALIFYING_FEE' },
    '33333': { studentId: '3', reasons: 'OPTED_OUT' }
  };
  const legacy = ['292211111', '292222222', '292233333',
                  '194311111', '194322222', '194333333'];
  const r = S.classifyLegacyDiff_([], legacy, byBadge, cfg);

  assert.strictEqual(r.legacyOnly.length, 6, 'six tokens');
  // Three students, not six: each appears under both facility codes and
  // counting tokens would double every figure in the report.
  assert.deepStrictEqual(r.byReason, { OPTED_OUT: 2, NO_QUALIFYING_FEE: 1 });
});

test('a legacy token we cannot place is named, not silently dropped', () => {
  const S = loadScope(FILES, EXPOSE.concat(['classifyLegacyDiff_']));
  // A card the legacy file sends that is in no master row at all is the most
  // alarming case, so it gets its own bucket rather than vanishing.
  const r = S.classifyLegacyDiff_([], ['292299999'], {}, S.CONFIG_());
  assert.deepStrictEqual(r.byReason, { NOT_IN_OUR_MASTER: 1 });
  assert.strictEqual(r.legacyOnly[0].badgeId, '99999');
});

test('an unplaceable badge counts once, not once per facility code', () => {
  const S = loadScope(FILES, EXPOSE.concat(['classifyLegacyDiff_']));
  // The per-student dedup has no studentId to group by here -- the badge is in
  // no master row, which is the whole meaning of NOT_IN_OUR_MASTER. Grouping on
  // the token instead counts this student twice, and because this bucket
  // dominates a real diff it doubles the headline number the cutover decision
  // is read from. Both facility tokens, one student.
  const r = S.classifyLegacyDiff_([], ['292299999', '194399999'], {}, S.CONFIG_());
  assert.strictEqual(r.legacyOnly.length, 2, 'both tokens are still listed');
  assert.deepStrictEqual(r.byReason, { NOT_IN_OUR_MASTER: 1 });
});

test('students WE would send that legacy does not are reported separately', () => {
  const S = loadScope(FILES, EXPOSE.concat(['classifyLegacyDiff_']));
  const cfg = S.CONFIG_();
  // This is the direction that puts somebody on a bus who is not on one now,
  // so it is never mixed in with the exclusions.
  const r = S.classifyLegacyDiff_(['292244444', '194344444'], [],
    { '44444': { studentId: '9', reasons: '' } }, cfg);
  assert.strictEqual(r.oursOnly.length, 2);
  assert.strictEqual(r.legacyOnly.length, 0);
  assert.strictEqual(r.oursOnly[0].studentId, '9');
});

test('an identical pair produces no differences at all', () => {
  const S = loadScope(FILES, EXPOSE.concat(['classifyLegacyDiff_']));
  const both = ['292211111', '194311111'];
  const r = S.classifyLegacyDiff_(both, both, {}, S.CONFIG_());
  assert.strictEqual(r.legacyOnly.length, 0);
  assert.strictEqual(r.oursOnly.length, 0);
  assert.deepStrictEqual(r.byReason, {});
});

// --- transmission ---------------------------------------------------------
//
// The one action in this system that reaches ten thousand riders. DRY_RUN is
// its interlock, the outbound counterpart of MASTER_WRITE_ENABLED.

test('sendExport refuses while DRY_RUN is on', () => {
  const S = loadScope(FILES, EXPOSE.concat(['sendExport']),
    Object.assign(harness.defaultStubs(), {
      PropertiesService: { getScriptProperties: () => ({
        getProperties: () => ({ MASTER_SPREADSHEET_ID: 'm', TRANSMIT_URL: 'https://x' })
      }) }
    }));
  // Nothing is stubbed for the network, so reaching it would throw a different
  // error. BLOCKED proves the interlock is checked before anything is built.
  assert.throws(() => S.sendExport(), /BLOCKED/);
  assert.throws(() => S.sendExport(), /DRY_RUN is true/);
});

test('DRY_RUN ships on, so the committed source cannot transmit', () => {
  const S = load();
  // Same guarantee as the master-write interlock, tested as behaviour rather
  // than as a constant: whatever anybody has configured locally, what is in
  // git must not be able to reach Transit.
  assert.strictEqual(S.CONFIG_().DRY_RUN, true);
  assert.strictEqual(S.CONFIG_().TRANSMIT_URL, '');
});

test('a URL is required even once DRY_RUN is off', () => {
  const S = loadScope(FILES, EXPOSE.concat(['sendExport']),
    Object.assign(harness.defaultStubs(), {
      PropertiesService: { getScriptProperties: () => ({
        getProperties: () => ({ MASTER_SPREADSHEET_ID: 'm', DRY_RUN: 'false' })
      }) }
    }));
  // The URL carries the Azure function key, so an unset one must fail by name
  // rather than posting nowhere and reporting success.
  assert.throws(() => S.sendExport(), /TRANSMIT_URL/);
});

test('setup advice names both halves of the outbound interlock', () => {
  const S = loadScope(FILES, EXPOSE.concat(['describeSetup_']));
  const off = S.describeSetup_(
    Object.assign({}, S.CONFIG_(), { MASTER_SPREADSHEET_ID: 'm' }), true);
  assert.ok(off.notes.some((n) => /TRANSMIT_URL is unset/.test(n)));

  const armed = S.describeSetup_(
    Object.assign({}, S.CONFIG_(), { MASTER_SPREADSHEET_ID: 'm', DRY_RUN: false }), true);
  assert.ok(armed.warnings.some((w) => /DRY_RUN is false/.test(w)),
    'an armed send path must warn, not stay quiet');
});

// --- the remote filename --------------------------------------------------
//
// PIM pulls a fixed path off the SFTP drop. A renamed file uploads cleanly and
// returns HTTP 200, so nothing anywhere reports a problem -- Transit simply
// keeps serving the previous allowlist until somebody notices passes going
// stale. Silent, and slow to spot, which is why it is pinned by a test rather
// than by a comment on the constant.

test('the export name is the fixed one, never timestamped', () => {
  const S = load();
  // The legacy script carries a commented-out `${FILE_PREFIX}_${ts}.txt`
  // variant. Enabling that pattern here would break PIM without failing.
  assert.strictEqual(S.CONFIG_().EXPORT_FILENAME, 'LakeheadTransitCards.txt');
});

test('the name on the wire is the configured one, unmangled', () => {
  let posted = null;
  const S = loadScope(FILES, EXPOSE.concat(['transmitExport_']),
    Object.assign(harness.defaultStubs(), {
      UrlFetchApp: {
        fetch: (url, opts) => {
          posted = JSON.parse(opts.payload);
          return { getResponseCode: () => 200, getContentText: () => 'ok' };
        }
      },
      Utilities: {
        base64Encode: (s) => Buffer.from(s, 'utf8').toString('base64'),
        Charset: { UTF_8: 'UTF-8' }
      }
    }));

  const cfg = Object.assign({}, S.CONFIG_(), { TRANSMIT_URL: 'https://x' });
  S.transmitExport_(cfg.EXPORT_FILENAME, '292235519', cfg);

  // The Azure function reads `filename` from the payload and writes it to the
  // drop under that name. This is the whole contract with the far side.
  assert.strictEqual(posted.filename, 'LakeheadTransitCards.txt');
  assert.strictEqual(posted.mimeType, 'text/plain');
});

test('a badge we DO hold is explained, never reported as unknown', () => {
  const S = loadScope(FILES, EXPOSE.concat(['classifyLegacyDiff_']));
  const byBadge = {
    '11111': { studentId: '1', reasons: 'OPTED_OUT' },
    '22222': { studentId: '2', reasons: '' }
  };
  // Three states that must stay distinct. '33333' is in no master row at all;
  // '11111' we excluded on purpose; '22222' we consider ACTIVE yet did not
  // export, which only happens when badge validation rejected it -- a student
  // we believe is eligible and are silently not sending.
  const r = S.classifyLegacyDiff_(
    [],
    ['292211111', '194311111', '292222222', '194322222', '292233333', '194333333'],
    byBadge, S.CONFIG_());
  assert.deepStrictEqual(r.byReason, {
    OPTED_OUT: 1, ACTIVE_BUT_NOT_EXPORTED: 1, NOT_IN_OUR_MASTER: 1
  });
});

test('an empty FILE is blocked even when the student count is intact', () => {
  const S = load();
  const cfg = S.CONFIG_();
  // The guard that exists to stop an empty allowlist measured active students,
  // never the credentials in the file. Ten thousand students whose badges all
  // failed validation, or a FACILITY_CODES property that parses to [], yields
  // zero tokens while `current` still reads 10000 -- so every check passed and
  // a zero-byte file shipped as SENT.
  assert.throws(() => S.assertExportSane_(10000, 10000, cfg, null, 0),
    /ZERO credentials/);
  // Not approvable, exactly like the empty-count case.
  assert.throws(() => S.assertExportSane_(10000, 10000, cfg, 10000, 0),
    /Not approvable/);
  // A healthy run is untouched.
  assert.strictEqual(S.assertExportSane_(10000, 10000, cfg, null, 20000).ok, true);
});
