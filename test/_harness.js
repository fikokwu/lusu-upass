/**
 * Shared test harness.
 *
 * Apps Script has no test runner, so .gs files (plain JavaScript) are loaded
 * into the CURRENT realm via `new Function`. Using node's `vm` module instead
 * would give the loaded code different prototypes, and deepStrictEqual rejects
 * structurally identical cross-realm values.
 */

const fs = require('node:fs');
const path = require('node:path');

/** Default Apps Script stubs. Override per-test as needed. */
const defaultStubs = () => ({
  PropertiesService: { getScriptProperties: () => ({ getProperties: () => ({}) }) },
  SpreadsheetApp: { openById: () => { throw new Error('SpreadsheetApp not stubbed for this test'); } },
  LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
  // An in-memory stand-in. Real CacheService is best-effort and may return
  // nothing at any time, which the code has to cope with anyway.
  CacheService: (() => {
    const store = new Map();
    const c = {
      get: (k) => (store.has(k) ? store.get(k) : null),
      put: (k, v) => { store.set(k, v); },
      putAll: (obj) => { Object.keys(obj).forEach((k) => store.set(k, obj[k])); },
      getAll: (keys) => {
        const out = {};
        keys.forEach((k) => { if (store.has(k)) out[k] = store.get(k); });
        return out;
      },
      remove: (k) => { store.delete(k); },
      removeAll: (keys) => { keys.forEach((k) => store.delete(k)); }
    };
    return { getScriptCache: () => c, getUserCache: () => c };
  })()
});

/**
 * Load .gs files into one shared scope and return the named exports.
 * `expose` lists the top-level identifiers to hand back.
 */
function loadScope(files, expose, stubs = defaultStubs()) {
  const src = files
    .map((f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8'))
    .join('\n;\n');
  const tail = `\n;return { ${expose.join(', ')} };`;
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
    // One round trip, the way readObjects_ now reads: header row included,
    // every row padded to the sheet's width.
    getDataRange: () => ({
      getValues: () => rows.map((r) =>
        r.concat(new Array(width).fill('')).slice(0, width))
    }),
    getRange: (row, colStart, numRows, numCols) => ({
      getValues: () =>
        rows.slice(row - 1, row - 1 + numRows).map((r) => {
          const padded = r.concat(new Array(width).fill('')).slice(0, width);
          return padded.slice(colStart - 1, colStart - 1 + numCols);
        })
    })
  };
}

/** The real production header row, verified against the live spreadsheet. */
const MASTER_HEADERS = [
  'Student ID', 'First Name', 'Last Name', 'SLBUS', 'SLBUO', 'Status',
  'Campus', 'Level', 'EnrolType', 'Optin Fee', 'Replacements', 'UPASSID'
];

const SRC_FILES = ['src/Util.gs', 'src/Config.gs', 'src/Sheets.gs'];

module.exports = { loadScope, fakeSheet, MASTER_HEADERS, SRC_FILES, defaultStubs };
