/**
 * Scheduling.
 *
 * The outbound leg to Transit is unchanged — the existing Azure job still
 * sends LakeheadTransitCards.txt to the PIM SFTP server, and this project does
 * not touch it. So nothing here is time-critical against PIM's pull schedule:
 * these jobs read the master, apply the badge feed and keep our own tabs
 * current. One run a day is enough.
 *
 * Everything runs through withLock_(), because staff edit badge numbers at the
 * counter while jobs are running.
 */

/** One run a day, early, after the card office's overnight send. */
var PIPELINE_HOUR = 6;

/** Read-only jobs, in working hours so a person is there to read them. */
var DAILY_JOBS = [
  { handler: 'runDataQualityScan',      hour: 7 },
  { handler: 'checkBadgeFeedFreshness', hour: 10 },
  // Alarms when the opt-in grace period has ended and the reset has not been
  // run. It never acts -- runOptInReset() is typed by a person with the row
  // count in their hand. Without this the failure is pure silence: the grace
  // simply never ends, last year's opt-ins keep riding, and nothing reports a
  // problem.
  { handler: 'checkOptInReset',         hour: 11 }
];

/** Every handler this file installs. Anything else found is left alone. */
var MANAGED_HANDLERS = ['runPipeline'].concat(DAILY_JOBS.map(function (j) { return j.handler; }));

/**
 * Badge feed → activation → export build, in that order.
 *
 * The feed may fail without stopping anything: a missing or rejected file means
 * we run on the badges we already hold, and yesterday's cards are still real
 * cards. Activation is fatal — it writes the Badges tab the export reads from,
 * so building afterwards would describe a state nothing produced.
 *
 * buildExport() transmits nothing. It is here to keep ExportHistory current and
 * to give compareWithLegacyExport_() something to diff against the legacy file
 * at Phase 5.
 */
function runPipeline() {
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);
  var steps = [];

  function step(name, fn, fatal) {
    try {
      var r = fn();
      steps.push({ step: name, ok: true, detail: (r && r.summary) || 'done' });
    } catch (e) {
      steps.push({ step: name, ok: false, detail: e.message });
      console.error('Pipeline step "' + name + '" failed: ' + e.message);
      if (fatal) throw e;
    }
  }

  var failed = false;
  try {
    step('badge feed', runBadgeFeedIngest, false);
    step('activation', runActivation, true);
    step('export build', buildExport, false);
  } catch (e) {
    failed = true;
  }

  var bad = steps.filter(function (s) { return !s.ok; });
  var summary = 'Pipeline ' + (failed ? 'FAILED' : (bad.length ? 'completed with problems' : 'OK')) +
    ':\n' + steps.map(function (s) {
      return '  [' + (s.ok ? ' ok ' : 'FAIL') + '] ' + s.step + ': ' + s.detail;
    }).join('\n');

  console.log(summary);
  if (bad.length) sendAlert_('Pipeline ' + (failed ? 'failed' : 'had problems'), summary, cfg);

  return { ok: !bad.length, steps: steps, summary: summary };
}

/**
 * Install (or reinstall) this project's triggers. Idempotent.
 *
 * Removes only handlers in MANAGED_HANDLERS, so a trigger added by hand for
 * something else survives.
 *
 * A trigger runs as whoever installs it, and runBadgeFeedIngest() then reads
 * THAT account's mail. Install this signed in as BADGE_FEED_MAILBOX.
 */
function installTriggers() {
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);
  var removed = removeTriggers();

  ScriptApp.newTrigger('runPipeline').timeBased().atHour(PIPELINE_HOUR).everyDays(1).create();
  DAILY_JOBS.forEach(function (j) {
    ScriptApp.newTrigger(j.handler).timeBased().atHour(j.hour).everyDays(1).create();
  });

  var who = String(Session.getEffectiveUser().getEmail() || 'unknown');
  var lines = ['Triggers installed as ' + who + ' (they run as this account).',
               '  runPipeline at ' + PIPELINE_HOUR];
  DAILY_JOBS.forEach(function (j) { lines.push('  ' + j.handler + ' at ' + j.hour); });
  if (removed) lines.push('  (' + removed + ' previous trigger(s) replaced)');

  var expected = String(cfg.BADGE_FEED_MAILBOX || '').trim().toLowerCase();
  if (expected && who.trim().toLowerCase() !== expected) {
    lines.push('', 'WARNING: the badge feed arrives at ' + expected + ' but these triggers run ' +
      'as ' + who + '. runBadgeFeedIngest() will refuse to run. Reinstall while signed in as ' +
      expected + '.');
  }

  var text = lines.join('\n');
  console.log(text);
  return text;
}

/** Remove every trigger this project owns. Returns how many went. */
function removeTriggers() {
  var n = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (MANAGED_HANDLERS.indexOf(t.getHandlerFunction()) === -1) return;
    ScriptApp.deleteTrigger(t);
    n++;
  });
  return n;
}

/** What is actually installed, and as whom. */
function listTriggers() {
  var rows = ScriptApp.getProjectTriggers().map(function (t) {
    return '  ' + t.getHandlerFunction() + ' (' + t.getEventType() + ')';
  });
  var text = rows.length
    ? 'Triggers running as ' + Session.getEffectiveUser().getEmail() + ':\n' + rows.join('\n')
    : 'No triggers installed. Run installTriggers() as ' +
      (CONFIG_().BADGE_FEED_MAILBOX || 'the feed mailbox') + '.';
  console.log(text);
  return text;
}
