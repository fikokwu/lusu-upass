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

/**
 * How often the whole chain runs.
 *
 * EVERY 30 MINUTES, because the chain is the only path from the master into the
 * file Transit reads. buildExport() reads the Badges tab rather than recomputing,
 * so nothing a person does — a payment at the counter, a card issued, an
 * opt-in — reaches a bus until runActivation() has run again. On a daily
 * pipeline a fee taken at 10am was invisible until the following morning while
 * twelve sends went out carrying a file computed before it happened.
 *
 * Sending is part of the chain rather than its own timer for the same reason:
 * a send that does not follow an activation can only ever repeat what the last
 * one said. EXPORT_SKIP_UNCHANGED keeps the hours where nothing moved from
 * filling ExportHistory with identical rows.
 *
 * The badge feed is NOT in here. It arrives once a day and has nothing to do
 * with why this runs often -- see BADGE_FEED_HOURS.
 *
 * MINUTES rather than hours, because Apps Script's everyMinutes() takes only
 * 1, 5, 10, 15 or 30 and everyHours() cannot express a half hour at all. Any
 * other value is rejected at install time rather than silently rounded.
 */
var PIPELINE_EVERY_MINUTES = 30;

/** What ScriptApp.everyMinutes() will actually accept. */
var VALID_MINUTE_INTERVALS_ = [1, 5, 10, 15, 30];

/**
 * When to look for the card office's file. TSC sends it daily at 08:30.
 *
 * Twice, not once. A single attempt has no retry: one transient Gmail failure
 * would cost a whole day of new cards, and checkBadgeFeedFreshness would not
 * notice — at BADGE_FEED_MAX_AGE_HOURS of 36 a one-day miss is still inside
 * the window. The afternoon run also picks up a corrected resend the same day.
 *
 * Twice rather than hourly because the search is pointless 22 hours out of 24,
 * and because a message that keeps failing its checks is retried on every run:
 * hourly, one bad file writes 24 identical complaints a day into InboxFiles.
 */
var BADGE_FEED_HOURS = [9, 14];

/** Read-only jobs, in working hours so a person is there to read them. */
var DAILY_JOBS = [
  // After the 09:00 feed, so it alarms the same morning the file fails to
  // arrive rather than scanning yesterday's state.
  { handler: 'checkBadgeFeedFreshness', hour: 10 },
  // After the feed AND after an hourly activation, so PAID_NO_BADGE counts
  // students who really have no card rather than students whose card landed
  // an hour ago. At 07:00 it was measuring the night before.
  { handler: 'runDataQualityScan',      hour: 11 },
  // Alarms when the opt-in grace period has ended and the reset has not been
  // run. It never acts -- runOptInReset() is typed by a person with the row
  // count in their hand. Without this the failure is pure silence: the grace
  // simply never ends, last year's opt-ins keep riding, and nothing reports a
  // problem.
  // An hour clear of the scan, so two unrelated alerts do not arrive as one
  // blob that gets skimmed as a single thing.
  { handler: 'checkOptInReset',         hour: 12 }
];

/**
 * The registrar ingest, on the registrar's own rhythm.
 *
 * The file lands on Mondays, usually in the afternoon and sometimes not until
 * the evening, so three passes catch it whenever it actually arrives and the
 * Tuesday pass catches one that slipped Monday entirely. A pass that finds no
 * new tab is a no-op: IngestedTabs records what has been applied by sheet ID,
 * so re-running never re-applies a tab.
 *
 * MULTIPLE RUNS PER FILE ARE THE DESIGN, and the absence machinery has to know
 * it. advanceAbsenceStreaks_ counts FILES, not runs, by comparing JudgedAgainst
 * -- without that, these four passes would advance every absent student's
 * streak to 4 against a single Monday tab and mark them NOT_CURRENT_STUDENT
 * (STALE_ROW_INGESTS is 3) inside one week. The legacy script could run three
 * times a Monday safely because it had no ageing-out at all; this one cannot.
 */
var WEEKLY_INGEST = [
  { day: 'MONDAY',  hour: 8  },
  { day: 'MONDAY',  hour: 13 },
  { day: 'MONDAY',  hour: 17 },
  { day: 'TUESDAY', hour: 15 }
];

/**
 * Every handler this file OWNS. Anything else found is left alone.
 *
 * sendExport stays listed although installTriggers no longer schedules it on
 * its own: it used to, and a handler dropped from this list stops being
 * removable. An orphaned two-hourly sendExport would go on transmitting beside
 * the pipeline forever, with nothing in this project able to stop it.
 */
var MANAGED_HANDLERS = ['runPipeline', 'runScheduledIngest', 'sendExport',
                        'runBadgeFeedIngest']
  .concat(DAILY_JOBS.map(function (j) { return j.handler; }));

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
    step('badge write-through', pipelineWriteThrough_, false);
    step('activation', runActivation, true);
    step('export', pipelineExport_, false);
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
 * The scheduled registrar ingest.
 *
 * A wrapper rather than pointing the trigger straight at runIngest(), for two
 * reasons. A time-based trigger passes an EVENT OBJECT as the first argument,
 * and runIngest's first parameter is its options bag ({only, force, maxTabs})
 * -- harmless today because the event carries none of those keys, but one
 * added key away from a scheduled run silently forcing or capping itself.
 *
 * And the ingest moves the master, which the Badges tab is derived from. Left
 * to the 06:00 pipeline alone, a file applied at 17:00 Monday would not reach
 * the export until Tuesday morning -- so activation follows a real ingest here
 * rather than waiting. Nothing is sent either way: that is sendExport's job.
 */
function runScheduledIngest() {
  requireConfig_(['MASTER_SPREADSHEET_ID']);
  var r = runIngest();

  if (!r || !r.tabs || !r.tabs.length) {
    console.log('Scheduled ingest: no new registrar tab. Nothing applied, ' +
      'activation left to the daily pipeline.');
    return r;
  }

  // The master moved, so the state the export reads from is now stale.
  var act = runActivation();
  console.log('Scheduled ingest applied ' + r.tabs.length +
    ' tab(s); activation re-run.\n' + (act && act.summary ? act.summary : ''));
  return r;
}


/**
 * The write-through step, or a no-op while it is switched off.
 *
 * Skipping rather than failing when BADGE_WRITE_THROUGH_ENABLED is false: off
 * is the correct state until the legacy sender is gone, and a pipeline that
 * reported a failed step every hour for a deliberate setting would train
 * everybody to ignore its alerts.
 *
 * Nothing about the export depends on this. applyBadgeFeedOverlay_ already
 * supplies the card office's badges in memory, so the file is the same either
 * way -- this is what stops BadgeFeed being the only place the master's own
 * UPASSID column is missing.
 */
function pipelineWriteThrough_() {
  var cfg = CONFIG_();
  if (!cfg.BADGE_WRITE_THROUGH_ENABLED) {
    return { summary: 'skipped — BADGE_WRITE_THROUGH_ENABLED is false' };
  }
  return runBadgeWriteThrough({ apply: true, unattended: true });
}

/**
 * Build, and send when sending is switched on.
 *
 * sendExport() calls buildExport() itself, so running both would read the
 * Badges tab twice and write two ExportHistory rows an hour for one run. While
 * DRY_RUN is true sendExport refuses outright, and building is what keeps
 * ExportHistory current and gives runLegacyDiff something to compare.
 */
function pipelineExport_() {
  return CONFIG_().DRY_RUN ? buildExport() : sendExport();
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

  if (VALID_MINUTE_INTERVALS_.indexOf(PIPELINE_EVERY_MINUTES) === -1) {
    throw new Error('PIPELINE_EVERY_MINUTES is ' + PIPELINE_EVERY_MINUTES +
      '. Apps Script accepts only ' + VALID_MINUTE_INTERVALS_.join(', ') +
      ' — anything else is refused here rather than installed as something else.');
  }
  ScriptApp.newTrigger('runPipeline').timeBased()
    .everyMinutes(PIPELINE_EVERY_MINUTES).create();
  DAILY_JOBS.forEach(function (j) {
    ScriptApp.newTrigger(j.handler).timeBased().atHour(j.hour).everyDays(1).create();
  });
  BADGE_FEED_HOURS.forEach(function (h) {
    ScriptApp.newTrigger('runBadgeFeedIngest').timeBased().atHour(h).everyDays(1).create();
  });
  WEEKLY_INGEST.forEach(function (w) {
    ScriptApp.newTrigger('runScheduledIngest').timeBased()
      .onWeekDay(ScriptApp.WeekDay[w.day]).atHour(w.hour).create();
  });

  var who = String(Session.getEffectiveUser().getEmail() || 'unknown');
  var lines = ['Triggers installed as ' + who + ' (they run as this account).',
               '  runPipeline every ' + PIPELINE_EVERY_MINUTES + ' minute(s) ' +
               '(write-through -> activation -> build/send)'];
  lines.push('  runBadgeFeedIngest at ' + BADGE_FEED_HOURS.join(' and '));
  DAILY_JOBS.forEach(function (j) { lines.push('  ' + j.handler + ' at ' + j.hour); });
  WEEKLY_INGEST.forEach(function (w) {
    lines.push('  runScheduledIngest ' + w.day + ' at ' + w.hour);
  });
  if (removed) lines.push('  (' + removed + ' previous trigger(s) replaced)');

  // The one trigger that reaches Transit. Say so plainly at install time,
  // because "triggers installed" otherwise reads as purely internal.
  var cfgNow = CONFIG_();
  lines.push('', cfgNow.DRY_RUN
    ? 'DRY_RUN is TRUE, so the pipeline stops after building: ExportHistory stays ' +
      'current and nothing is transmitted. Set DRY_RUN false in Script Properties ' +
      'when Phase 5 is approved.'
    : 'WARNING: DRY_RUN is FALSE, so the pipeline transmits at the end of every ' +
      'run — every ' + PIPELINE_EVERY_MINUTES + ' minute(s). Confirm the LEGACY ' +
      'send trigger is switched off — two systems writing the same filename to ' +
      'the same drop is worse than either sending alone.');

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
