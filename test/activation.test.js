/**
 * Tests for badge matching and the activation engine.
 *
 * The engine decides who is on the bus, so the cases here are written around
 * the ways that decision can go wrong in a way nobody notices:
 *   - a fee stored as padded text reading as unpaid
 *   - an Orillia student reaching Thunder Bay Transit
 *   - a blank campus being indistinguishable from a real exclusion
 *   - a zero-padded feed matching nothing and quietly orphaning every badge
 *   - a deactivation with no recorded reason
 */

const test = require('node:test');
const assert = require('node:assert');
const { loadScope, fakeSheet, MASTER_HEADERS, defaultStubs } = require('./_harness');

const FILES = ['src/Util.gs', 'src/Config.gs', 'src/Sheets.gs', 'src/Activation.gs'];
const EXPOSE = [
  'activationDecision_', 'computeActivation_', 'diffActivations_', 'summariseTransitions_',
  'matchBadges_', 'orphanRate_', 'assertOrphanRateAcceptable_',
  'INACTIVE_REASONS', 'TRANSITIONS', 'BADGES_HEADERS', 'ACTIVATION_LOG_HEADERS',
  'readObjects_', 'CONFIG_', 'field_'
];
const load = () => loadScope(FILES, EXPOSE);

/** The badge feed's header row, per COL_FEED_* in Config.gs. */
const FEED_HEADERS = ['Student ID', 'Card Number'];  // the real card-office header

function rowsFrom(S, headers, rows) {
  return S.readObjects_(fakeSheet('t', [headers, ...rows]), []).rows;
}

/** Master rows in the real production column order. */
const master = (S, rows) => rowsFrom(S, MASTER_HEADERS, rows);

/** [id, first, last, slbus, slbuo, status, campus, level, enrol, optin, repl, badge] */
function row(over) {
  const base = ['500', 'A', 'B', 'CA$0.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', ''];
  const idx = { id: 0, slbus: 3, slbuo: 4, status: 5, campus: 6, enrol: 8, optin: 9, badge: 11 };
  Object.keys(over).forEach((k) => { base[idx[k]] = over[k]; });
  return base;
}

const decide = (S, over) => S.activationDecision_(master(S, [row(over)])[0], S.CONFIG_());

// --- the rule itself ------------------------------------------------------

test('a paid Thunder Bay student with a badge is active, with no reasons', () => {
  const S = load();
  const d = decide(S, { slbus: 'CA$282.00', badge: '39070' });
  assert.strictEqual(d.active, true);
  assert.deepStrictEqual(d.reasons, []);
  assert.strictEqual(d.badgeId, '39070');
  assert.strictEqual(d.studentId, '500');
});

test('a padded text opt-in fee activates — the currency-as-text bug', () => {
  const S = load();
  // ' CA$ 282.00 ' > 0 is false in raw JS, which would read this student as
  // unpaid and revoke a pass they have paid for.
  const d = decide(S, { optin: ' CA$ 282.00 ', badge: '39070' });
  assert.strictEqual(d.active, true, 'padded text must parse as paid');
});

test('activation survives a fee rate change without a code edit', () => {
  const S = load();
  for (const rate of ['CA$282.00', 'CA$316.00', 'CA$210.00', '1', 282]) {
    assert.strictEqual(decide(S, { slbus: rate, badge: '39070' }).active, true, `rate ${rate}`);
  }
  assert.strictEqual(decide(S, { slbus: 'CA$0.00', badge: '39070' }).active, false);
});

test('the Orillia levy never activates anyone', () => {
  const S = load();
  // SLBUO paid, badge held. Blocked twice over: the fee does not qualify AND
  // the campus is not exported. The redundancy is deliberate.
  const d = decide(S, { slbuo: 'CA$160.00', campus: 'ORIL', badge: '44444' });
  assert.strictEqual(d.active, false);
  assert.ok(d.reasons.includes(S.INACTIVE_REASONS.NO_QUALIFYING_FEE));
  assert.ok(d.reasons.includes(S.INACTIVE_REASONS.CAMPUS_NOT_EXPORTED));
});

test('a blank campus is its own reason, distinct from a real exclusion', () => {
  const S = load();
  // 173 of 371 staging rows are blank here. "We do not know where this student
  // is" is a data gap to chase; "this student is in Orillia" is correct
  // behaviour. Collapsing them into one code loses that.
  const blank = decide(S, { campus: '', slbus: 'CA$282.00', badge: '39070' });
  const oril  = decide(S, { campus: 'ORIL', slbus: 'CA$282.00', badge: '39070' });
  assert.ok(blank.reasons.includes(S.INACTIVE_REASONS.CAMPUS_BLANK));
  assert.ok(oril.reasons.includes(S.INACTIVE_REASONS.CAMPUS_NOT_EXPORTED));
  assert.ok(!blank.reasons.includes(S.INACTIVE_REASONS.CAMPUS_NOT_EXPORTED));
});

test('a mis-keyed badge is rejected rather than shipped as a credential', () => {
  const S = load();
  // The legacy export accepted anything truthy and would send '2922Opt-in'.
  const d = decide(S, { slbus: 'CA$282.00', badge: 'Opt-in' });
  assert.strictEqual(d.active, false);
  assert.ok(d.reasons.includes(S.INACTIVE_REASONS.BADGE_NOT_PLAUSIBLE));
  assert.ok(!d.reasons.includes(S.INACTIVE_REASONS.NO_BADGE), 'present but wrong != absent');
});

test('every failing reason is reported, not just the first', () => {
  const S = load();
  // A person fixing this record needs the whole list: sending a student away to
  // pay, only to refuse them again for the missing card, is the failure mode.
  const d = decide(S, { slbus: 'CA$0.00', campus: '', badge: '' });
  assert.deepStrictEqual(d.reasons.sort(), [
    S.INACTIVE_REASONS.CAMPUS_BLANK,
    S.INACTIVE_REASONS.NO_BADGE,
    S.INACTIVE_REASONS.NO_QUALIFYING_FEE
  ].sort());
});

test('paid with no badge is inactive for exactly that reason', () => {
  const S = load();
  // The 33 students this project exists to find.
  const d = decide(S, { slbus: 'CA$282.00', badge: '' });
  assert.strictEqual(d.active, false);
  assert.deepStrictEqual(d.reasons, [S.INACTIVE_REASONS.NO_BADGE]);
});

// --- collisions between rows ---------------------------------------------

test('one badge on two rows keeps the first active and flags the second', () => {
  const S = load();
  // Deliberate: PIM keys on the credential, and someone is physically carrying
  // that card. Deactivating both would take a real rider off the bus over a
  // clerical error, so the duplicate is flagged instead.
  const r = S.computeActivation_(master(S, [
    row({ id: '115', slbus: 'CA$282.00', badge: '35519' }),
    row({ id: '116', slbus: 'CA$282.00', badge: '35519' })
  ]), S.CONFIG_());

  assert.strictEqual(r.counts.active, 1);
  assert.strictEqual(r.decisions[0].active, true);
  assert.strictEqual(r.decisions[1].active, false);
  assert.ok(r.decisions[1].reasons.includes(S.INACTIVE_REASONS.DUPLICATE_BADGE));
});

test('a student on two rows gets one decision, not one per row', () => {
  const S = load();
  // '0002348' and '2348' are one person; without this the outcome would depend
  // on which row happens to be last in the sheet.
  const r = S.computeActivation_(master(S, [
    row({ id: '0002348', slbus: 'CA$282.00', badge: '39070' }),
    row({ id: '2348', slbus: 'CA$0.00', badge: '' })
  ]), S.CONFIG_());

  assert.strictEqual(r.counts.active, 1);
  assert.strictEqual(r.decisions[0].active, true);
  assert.ok(r.decisions[1].reasons.includes(S.INACTIVE_REASONS.DUPLICATE_STUDENT_ROW));
});

test('computeActivation_ counts every reason for the summary', () => {
  const S = load();
  const r = S.computeActivation_(master(S, [
    row({ id: '1', campus: '', slbus: 'CA$282.00', badge: '39070' }),
    row({ id: '2', campus: '', slbus: 'CA$282.00', badge: '29071' }),
    row({ id: '3', slbus: 'CA$282.00', badge: '29072' })
  ]), S.CONFIG_());
  assert.strictEqual(r.counts.rows, 3);
  assert.strictEqual(r.counts.active, 1);
  assert.strictEqual(r.counts.byReason[S.INACTIVE_REASONS.CAMPUS_BLANK], 2);
});

test('computing activation mutates nothing', () => {
  const S = load();
  const rows = master(S, [row({ slbus: 'CA$282.00', badge: '39070' })]);
  const before = JSON.stringify(rows);
  S.computeActivation_(rows, S.CONFIG_());
  assert.strictEqual(JSON.stringify(rows), before);
});

// --- transitions ----------------------------------------------------------

const decisionsFor = (S, rows) => S.computeActivation_(master(S, rows), S.CONFIG_()).decisions;

test('first run activates everyone eligible', () => {
  const S = load();
  const t = S.diffActivations_([], decisionsFor(S, [row({ slbus: 'CA$282.00', badge: '39070' })]));
  assert.strictEqual(t.length, 1);
  assert.strictEqual(t[0].transition, S.TRANSITIONS.ACTIVATE);
  assert.strictEqual(t[0].badgeId, '39070');
});

test('an unchanged student produces no churn in the log', () => {
  const S = load();
  const t = S.diffActivations_(
    [{ studentId: '500', badgeId: '39070' }],
    decisionsFor(S, [row({ slbus: 'CA$282.00', badge: '39070' })])
  );
  assert.deepStrictEqual(t.map((x) => x.transition), [S.TRANSITIONS.UNCHANGED]);
});

test('a deactivation always carries the reason that caused it', () => {
  const S = load();
  // The legacy script computed activation inside the export loop, so a student
  // who dropped out of the file left no record of why. At the farebox there was
  // nothing to look at.
  const t = S.diffActivations_(
    [{ studentId: '500', badgeId: '39070' }],
    decisionsFor(S, [row({ slbus: 'CA$0.00', badge: '39070' })])
  );
  assert.strictEqual(t[0].transition, S.TRANSITIONS.DEACTIVATE);
  assert.match(t[0].reason, /NO_QUALIFYING_FEE/);
  assert.strictEqual(t[0].previousBadgeId, '39070', 'the credential that stops working');
});

test('a replacement card is logged as REPLACE, not as a silent swap', () => {
  const S = load();
  // The old token simply stops being sent and Transit deactivates it within
  // hours — but the student may still be carrying that card.
  const t = S.diffActivations_(
    [{ studentId: '500', badgeId: '39070' }],
    decisionsFor(S, [row({ slbus: 'CA$282.00', badge: '41998' })])
  );
  assert.strictEqual(t[0].transition, S.TRANSITIONS.REPLACE);
  assert.strictEqual(t[0].previousBadgeId, '39070');
  assert.strictEqual(t[0].badgeId, '41998');
});

test('a previously active student whose row vanished gets its own reason', () => {
  const S = load();
  // This is the signature of an ingest having deleted rows, not of students
  // leaving, and it must not be skimmed past among ordinary deactivations.
  const t = S.diffActivations_([{ studentId: '500', badgeId: '39070' }], []);
  assert.strictEqual(t.length, 1);
  assert.strictEqual(t[0].transition, S.TRANSITIONS.DEACTIVATE);
  assert.strictEqual(t[0].reason, S.INACTIVE_REASONS.STUDENT_ROW_MISSING);
});

test('previous state is matched on normalised IDs', () => {
  const S = load();
  // Shadow state written before a padding change must still line up, or every
  // student reads as newly activated and every old row as a deactivation.
  const t = S.diffActivations_(
    [{ studentId: '0000500', badgeId: '39070' }],
    decisionsFor(S, [row({ id: '500', slbus: 'CA$282.00', badge: '39070' })])
  );
  assert.deepStrictEqual(t.map((x) => x.transition), [S.TRANSITIONS.UNCHANGED]);
});

test('a duplicate row does not fabricate a deactivation for an active student', () => {
  const S = load();
  const t = S.diffActivations_(
    [{ studentId: '500', badgeId: '39070' }],
    decisionsFor(S, [
      row({ id: '500', slbus: 'CA$282.00', badge: '39070' }),
      row({ id: '500', slbus: 'CA$0.00', badge: '' })
    ])
  );
  assert.deepStrictEqual(t.map((x) => x.transition), [S.TRANSITIONS.UNCHANGED]);
});

test('an inactive student who was never active is not logged', () => {
  const S = load();
  const t = S.diffActivations_([], decisionsFor(S, [row({ slbus: 'CA$0.00', badge: '' })]));
  assert.deepStrictEqual(t, []);
});

test('summariseTransitions_ counts by type', () => {
  const S = load();
  const counts = S.summariseTransitions_([
    { transition: 'ACTIVATE' }, { transition: 'ACTIVATE' }, { transition: 'DEACTIVATE' }
  ]);
  assert.deepStrictEqual(counts, { ACTIVATE: 2, DEACTIVATE: 1 });
});

// --- badge matching -------------------------------------------------------

test('a zero-padded feed ID matches the unpadded master row', () => {
  const S = load();
  const r = S.matchBadges_(
    rowsFrom(S, FEED_HEADERS, [['0002348', '39070']]),
    master(S, [row({ id: '2348', badge: '' })]),
    S.CONFIG_()
  );
  assert.strictEqual(r.orphans.length, 0, 'padding must not orphan a real student');
  assert.strictEqual(r.toSet.length, 1);
  assert.strictEqual(r.toSet[0].badgeId, '39070');
  assert.strictEqual(r.toSet[0]._row, 2, 'must carry the master row to write back to');
});

test('a feed row for an unknown student is an orphan', () => {
  const S = load();
  const r = S.matchBadges_(
    rowsFrom(S, FEED_HEADERS, [['999999', '39070']]),
    master(S, [row({ id: '2348' })]),
    S.CONFIG_()
  );
  assert.strictEqual(r.orphans.length, 1);
  assert.strictEqual(r.toSet.length, 0);
});

test('an already-correct badge is unchanged, and a different one is a replacement', () => {
  const S = load();
  const r = S.matchBadges_(
    rowsFrom(S, FEED_HEADERS, [['100', '39070'], ['200', '41998']]),
    master(S, [row({ id: '100', badge: '39070' }), row({ id: '200', badge: '35519' })]),
    S.CONFIG_()
  );
  assert.strictEqual(r.unchanged, 1);
  assert.strictEqual(r.replacements.length, 1);
  assert.strictEqual(r.replacements[0].previousBadgeId, '35519');
  assert.strictEqual(r.replacements[0].badgeId, '41998');
});

test('junk in the feed badge column is rejected, never written through', () => {
  const S = load();
  const r = S.matchBadges_(
    rowsFrom(S, FEED_HEADERS, [['100', 'Opt-in'], ['200', '']]),
    master(S, [row({ id: '100' }), row({ id: '200' })]),
    S.CONFIG_()
  );
  assert.strictEqual(r.invalid.length, 2);
  assert.strictEqual(r.toSet.length, 0);
});

test('feed rows with no student ID are counted, not silently dropped', () => {
  const S = load();
  const r = S.matchBadges_(
    rowsFrom(S, FEED_HEADERS, [['', '39070']]),
    master(S, [row({ id: '100' })]),
    S.CONFIG_()
  );
  assert.strictEqual(r.blank, 1);
  assert.strictEqual(r.matchable, 0);
});

test('a feed that matches almost nothing is blocked as an ID-format mismatch', () => {
  const S = load();
  // The failure this guards: match on raw IDs, every row orphans, the run
  // reports success, no badge is written, and the next export drops everyone.
  const feed = rowsFrom(S, FEED_HEADERS, Array.from({ length: 30 }, (_, i) => [`9${i}`, '39070']));
  const r = S.matchBadges_(feed, master(S, [row({ id: '90' })]), S.CONFIG_());
  assert.throws(
    () => S.assertOrphanRateAcceptable_(r, S.CONFIG_()),
    (e) => /BLOCKED/.test(e.message) && /ID-format mismatch/.test(e.message),
    'must name the likely cause, not just the number'
  );
});

test('a small feed is exempt from the orphan check', () => {
  const S = load();
  // One genuine orphan in a five-row test file is 20% and would block for nothing.
  const r = S.matchBadges_(
    rowsFrom(S, FEED_HEADERS, [['100', '39070'], ['999', '41998']]),
    master(S, [row({ id: '100' })]),
    S.CONFIG_()
  );
  assert.strictEqual(S.orphanRate_(r), 50);
  assert.doesNotThrow(() => S.assertOrphanRateAcceptable_(r, S.CONFIG_()));
});

test('a normal orphan rate on a real-sized feed passes', () => {
  const S = load();
  const ids = Array.from({ length: 30 }, (_, i) => String(100 + i));
  const feed = rowsFrom(S, FEED_HEADERS, ids.map((id) => [id, '39070']));
  // 2 of 30 unknown — under the 10% limit.
  const rows = master(S, ids.slice(2).map((id) => row({ id })));
  const r = S.matchBadges_(feed, rows, S.CONFIG_());
  assert.strictEqual(r.orphans.length, 2);
  assert.doesNotThrow(() => S.assertOrphanRateAcceptable_(r, S.CONFIG_()));
});

test('matching mutates neither side', () => {
  const S = load();
  const feed = rowsFrom(S, FEED_HEADERS, [['100', '39070']]);
  const rows = master(S, [row({ id: '100' })]);
  const before = JSON.stringify({ feed, rows });
  S.matchBadges_(feed, rows, S.CONFIG_());
  assert.strictEqual(JSON.stringify({ feed, rows }), before);
});

test('the shadow-state and log tabs are ours, never the master', () => {
  const S = load();
  // runActivation writes only these two; both must pass the interlock.
  const { assertWritable_ } = loadScope(FILES, ['assertWritable_']);
  assert.doesNotThrow(() => assertWritable_('Badges'));
  assert.doesNotThrow(() => assertWritable_('ActivationLog'));
  assert.ok(S.BADGES_HEADERS.includes('Reasons'), 'state must record why');
  assert.ok(S.ACTIVATION_LOG_HEADERS.includes('Reason'), 'history must record why');
});

test('the Badges Reasons column survives readBadgeState_', () => {
  // Dropped from the projection, runLegacyDiff has nothing to join on and
  // labels every single difference NOT_IN_OUR_MASTER -- which is the entire
  // evidence the Phase 5 cutover decision is read from.
  const rows = [
    ['StudentID', 'BadgeID', 'Active', 'Reasons', 'FirstSeen', 'LastChanged'],
    ['2348', '35519', 'false', 'OPTED_OUT', '', ''],
    ['2349', '32620', 'true', '', '', '']
  ];
  const S = loadScope(
    ['src/Util.gs', 'src/Config.gs', 'src/Sheets.gs', 'src/Activation.gs'],
    ['readBadgeState_'],
    Object.assign(defaultStubs(), {
      PropertiesService: { getScriptProperties: () => ({
        getProperties: () => ({ MASTER_SPREADSHEET_ID: 'badges-test' })
      }) },
      SpreadsheetApp: {
        openById: () => ({ getSheetByName: () => fakeSheet('Badges', rows) })
      }
    }));

  const state = S.readBadgeState_();
  assert.strictEqual(state[0].reasons, 'OPTED_OUT');
  assert.strictEqual(state[1].reasons, '');
});

test('EnrolType is a required activation column, so a rename fails loudly', () => {
  // Every other activation input is bound by name and throws when missing.
  // EnrolType was not, so a renamed header returned undefined and the allowlist
  // flipped in BOTH directions in silence: every approved opt-out returned to
  // the file, and every fee-exempt student dropped off it. This column has
  // already been renamed once.
  const headers = MASTER_HEADERS.map((h) => (h === 'EnrolType' ? 'Column 9' : h));
  const rows = [headers,
    ['2348', 'A', 'B', 'CA$282.00', 'CA$0.00', 'F', 'TBAY', 'UG',
     'Auto Enrolled, Opt-Out Fee Refunded', 'CA$0.00', '', '35519']];

  const S = loadScope(
    ['src/Util.gs', 'src/Config.gs', 'src/Sheets.gs', 'src/Activation.gs'],
    ['runActivation'],
    Object.assign(defaultStubs(), {
      PropertiesService: { getScriptProperties: () => ({
        getProperties: () => ({ MASTER_SPREADSHEET_ID: 'enroltype-required' })
      }) },
      SpreadsheetApp: {
        openById: () => ({ getSheetByName: () => fakeSheet('UPass_Master_list', rows) })
      }
    }));

  assert.throws(() => S.runActivation(), /EnrolType/);
});

// --- writing the card office's badges through to the master ----------------

const wtRows = (S, rows) =>
  S.readObjects_(fakeSheet('m', [MASTER_HEADERS].concat(rows)), []).rows;

test('write-through never blanks a badge the feed did not mention', () => {
  const S = loadScope(FILES, EXPOSE.concat(['planBadgeWriteThrough_']));
  // A partial file is indistinguishable from a student whose card did not
  // change. Clearing on absence would take somebody off the bus over a file
  // that simply did not mention them.
  const rows = wtRows(S, [
    ['500', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '35519'],
    ['501', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '']
  ]);
  const plan = S.planBadgeWriteThrough_(rows, {}, S.CONFIG_());
  assert.strictEqual(plan.changes.length, 0);
});

test('write-through separates an add from a replacement, and carries the row', () => {
  const S = loadScope(FILES, EXPOSE.concat(['planBadgeWriteThrough_']));
  const rows = wtRows(S, [
    ['500', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', ''],
    ['501', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '11111'],
    ['502', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '33333']
  ]);
  // 500 gains one, 501's is superseded by the card office, 502 already agrees.
  const plan = S.planBadgeWriteThrough_(
    rows, { 500: '35519', 501: '22222', 502: '33333' }, S.CONFIG_());

  assert.strictEqual(plan.adds, 1);
  assert.strictEqual(plan.replacements, 1);
  assert.strictEqual(plan.changes.length, 2, 'an already-matching badge is not a change');
  // _row is what the batched write indexes by; losing it writes the wrong student.
  assert.deepStrictEqual(
    plan.changes.map((c) => [c.studentId, c.row, c.previous, c.next, c.action]),
    [['500', 2, '', '35519', 'ADD'], ['501', 3, '11111', '22222', 'REPLACE']]);
});

test('an implausible badge is refused, not written into the master', () => {
  const S = loadScope(FILES, EXPOSE.concat(['planBadgeWriteThrough_']));
  // The shadow can hold junk harmlessly — buildExportTokens_ filters it at the
  // door. The master is read by the legacy script, by staff at the counter and
  // by every report, and junk written there outlives whatever produced it.
  const rows = wtRows(S, [
    ['500', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '']
  ]);
  const plan = S.planBadgeWriteThrough_(rows, { 500: 'Opt-in' }, S.CONFIG_());
  assert.strictEqual(plan.changes.length, 0);
  assert.deepStrictEqual(plan.rejected, [{ studentId: '500', badgeId: 'Opt-in' }]);
});

test('write-through refuses while the legacy sender may still be running', () => {
  const S = loadScope(FILES, EXPOSE.concat(['runBadgeWriteThrough']),
    Object.assign(defaultStubs(), {
      PropertiesService: { getScriptProperties: () => ({
        getProperties: () => ({ MASTER_SPREADSHEET_ID: 'm' })
      }) }
    }));
  // Ships off. The legacy export has no eligibility rule, so filling column L
  // while its trigger runs sends our additions with none of our removals.
  assert.strictEqual(S.CONFIG_().BADGE_WRITE_THROUGH_ENABLED, false);
  assert.throws(() => S.runBadgeWriteThrough(), /BLOCKED/);
  assert.throws(() => S.runBadgeWriteThrough({ apply: true }), /legacy sender is off/);
});

test('the write-through preview NAMES the badges it refused', () => {
  // "4 implausible badge(s) refused" is a number nobody can act on, and these
  // come from the card office FEED — so they are not the rows DataQuality
  // reports as IMPLAUSIBLE_BADGE, which reads the master's own column. Without
  // the values printed there is nowhere at all to see them.
  const master = [MASTER_HEADERS,
    ['500', 'A', 'B', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', ''],
    ['501', 'C', 'D', 'CA$316.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', '']];
  const feed = [['StudentID', 'BadgeID', 'ReceivedAt', 'MessageId'],
    ['500', 'N/A', '', 'm1'],
    ['501', '35519', '', 'm2']];

  const sheets = {
    'UPass_Master_list': fakeSheet('UPass_Master_list', master),
    'BadgeFeed': fakeSheet('BadgeFeed', feed)
  };
  const S = loadScope(
    ['src/Util.gs', 'src/Config.gs', 'src/Sheets.gs', 'src/Activation.gs'],
    ['runBadgeWriteThrough'],
    Object.assign(defaultStubs(), {
      PropertiesService: { getScriptProperties: () => ({
        getProperties: () => ({
          MASTER_SPREADSHEET_ID: 'wt-preview',
          BADGE_WRITE_THROUGH_ENABLED: 'true'
        })
      }) },
      SpreadsheetApp: { openById: () => ({ getSheetByName: (n) => sheets[n] || null }) }
    }));

  const r = S.runBadgeWriteThrough();          // preview: writes nothing
  assert.strictEqual(r.applied, false);
  assert.strictEqual(r.planned, 1, 'only the well-formed badge is written');

  // Nothing is REFUSED here any more, and that is the improvement: an
  // unusable badge is now dropped by mergeBadgeSources_ before it can reach
  // the master at all, so it never becomes this function's problem.
  // planBadgeWriteThrough_'s own guard stays as the second line and is tested
  // directly above.
  assert.strictEqual(r.rejected.length, 0);
});

test('a badge the export would reject never wins the merge', () => {
  const S = loadScope(FILES, EXPOSE.concat(['mergeBadgeSources_']));
  const cfg = S.CONFIG_();
  // A counter assignment of '0' exists in the live data. Letting it outrank a
  // real card would displace a working credential with one that cannot be
  // sent, and the student would go inactive holding a card that had been fine.
  const merged = S.mergeBadgeSources_(
    [{ studentId: '500', badgeId: '49093', receivedAt: new Date('2026-01-01') }],
    [{ studentId: '500', badgeId: '0', assignedAt: new Date('2026-09-08') }],
    cfg);

  assert.strictEqual(merged.byId['500'], '49093', 'the valid card stands');
  assert.strictEqual(merged.counts.implausible, 1);
});

test('a valid counter card still beats an older feed entry', () => {
  const S = loadScope(FILES, EXPOSE.concat(['mergeBadgeSources_']));
  const merged = S.mergeBadgeSources_(
    [{ studentId: '500', badgeId: '25220', receivedAt: new Date('2026-01-01') }],
    [{ studentId: '500', badgeId: '43593', assignedAt: new Date('2026-09-08') }],
    S.CONFIG_());
  assert.strictEqual(merged.byId['500'], '43593');
});
