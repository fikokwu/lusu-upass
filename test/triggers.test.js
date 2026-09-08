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
const EXPOSE = ['MANAGED_HANDLERS', 'WEEKLY_INGEST', 'SEND_EVERY_HOURS',
                'DAILY_JOBS', 'PIPELINE_HOUR', 'installTriggers'];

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

test('sendExport is scheduled, and is removable', () => {
  const { S, created } = withScriptApp();
  S.installTriggers();
  // The one trigger that reaches Transit. If this ever stops being removable,
  // a stale copy keeps sending after the project has moved on.
  assert.ok(created.includes('sendExport'));
  assert.ok(S.MANAGED_HANDLERS.includes('sendExport'));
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
