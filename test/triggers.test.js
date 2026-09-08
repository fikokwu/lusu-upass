/**
 * Tests for scheduling.
 *
 * The hazard here is an ORPHANED trigger: installTriggers() creates a handler
 * that MANAGED_HANDLERS does not list, removeTriggers() cannot see it, and a
 * stale copy keeps firing on the old code forever. For sendExport that means a
 * schedule reaching ten thousand riders that nothing in this project can stop.
 */

const test = require('node:test');
const assert = require('node:assert');
const { loadScope, defaultStubs } = require('./_harness');

const FILES = ['src/Util.gs', 'src/Config.gs', 'src/Triggers.gs'];
const EXPOSE = ['MANAGED_HANDLERS', 'WEEKLY_INGEST', 'PIPELINE_EVERY_HOURS',
                'DAILY_JOBS', 'installTriggers'];

function withScriptApp() {
  const created = [];
  const ScriptApp = {
    WeekDay: { MONDAY: 'MONDAY', TUESDAY: 'TUESDAY' },
    getProjectTriggers: () => [],
    deleteTrigger: () => {},
    newTrigger: (handler) => {
      const t = {
        timeBased: () => t,
        atHour: () => t,
        everyDays: () => t,
        everyHours: () => t,
        onWeekDay: () => t,
        create: () => { created.push(handler); }
      };
      return t;
    }
  };
  const S = loadScope(FILES, EXPOSE, Object.assign(defaultStubs(), {
    ScriptApp,
    Session: { getEffectiveUser: () => ({ getEmail: () => 'vpfin@lusu.ca' }) },
    PropertiesService: { getScriptProperties: () => ({
      getProperties: () => ({ MASTER_SPREADSHEET_ID: 'm' })
    }) }
  }));
  return { S, created };
}

test('every trigger installTriggers creates is one removeTriggers can remove', () => {
  const { S, created } = withScriptApp();
  S.installTriggers();

  assert.ok(created.length > 0, 'something was installed');
  const orphans = created.filter((h) => S.MANAGED_HANDLERS.indexOf(h) === -1);
  assert.deepStrictEqual(orphans, [],
    'a handler outside MANAGED_HANDLERS survives removeTriggers() forever');
});

test('sendExport is no longer its own trigger, but is still removable', () => {
  const { S, created } = withScriptApp();
  S.installTriggers();

  // Sending happens at the end of runPipeline now. A send on its own timer can
  // only ever repeat what the last activation said, which is how a payment
  // taken at the counter sat invisible for a day while twelve sends went out.
  assert.ok(!created.includes('sendExport'),
    'sending belongs after activation, not beside it');

  // But it MUST stay owned. It used to be scheduled, and a handler dropped from
  // MANAGED_HANDLERS stops being removable — an orphaned two-hourly sendExport
  // would transmit beside the pipeline forever with nothing able to stop it.
  assert.ok(S.MANAGED_HANDLERS.includes('sendExport'),
    'a handler we once installed must remain removable');
});

test('the pipeline runs hourly, and is the only path to Transit', () => {
  const { S, created } = withScriptApp();
  assert.strictEqual(S.PIPELINE_EVERY_HOURS, 1);
  S.installTriggers();
  assert.strictEqual(created.filter((h) => h === 'runPipeline').length, 1);
});

test('the registrar ingest runs three times Monday and once Tuesday', () => {
  const { S, created } = withScriptApp();
  // The file lands Monday afternoon, sometimes not until evening; Tuesday
  // catches one that slipped entirely. Multiple passes per file are the
  // design, which is why advanceAbsenceStreaks_ counts files and not runs.
  const monday = S.WEEKLY_INGEST.filter((w) => w.day === 'MONDAY');
  const tuesday = S.WEEKLY_INGEST.filter((w) => w.day === 'TUESDAY');
  assert.strictEqual(monday.length, 3);
  assert.strictEqual(tuesday.length, 1);

  S.installTriggers();
  assert.strictEqual(
    created.filter((h) => h === 'runScheduledIngest').length, 4);
});

test('the ingest trigger never points straight at runIngest', () => {
  const { S, created } = withScriptApp();
  S.installTriggers();
  // A time-based trigger passes an EVENT OBJECT as the first argument, and
  // runIngest's first parameter is its options bag ({only, force, maxTabs}).
  // Harmless today, one added event key away from a scheduled run silently
  // forcing or capping itself.
  assert.ok(!created.includes('runIngest'),
    'schedule runScheduledIngest, which calls runIngest() with no arguments');
});
