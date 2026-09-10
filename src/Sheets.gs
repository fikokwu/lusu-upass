/**
 * Spreadsheet access layer.
 *
 * Two jobs:
 *   1. Bind columns by HEADER NAME, never by index. The legacy export read
 *      column 12 by a hardcoded literal with no verification; inserting one
 *      column made it ship '2922Opt-in' for every student, return HTTP 200 and
 *      email "success" while de-provisioning the student body.
 *   2. Enforce the master-write interlock, so a bug in this system cannot take
 *      a student off the bus before cutover.
 */

var SS_CACHE_ = {};

/** Memoised spreadsheet handle. Standalone script: openById, never getActive(). */
function getSpreadsheet_(id) {
  var ssId = id || requireConfig_(['MASTER_SPREADSHEET_ID']).MASTER_SPREADSHEET_ID;
  if (!SS_CACHE_[ssId]) SS_CACHE_[ssId] = SpreadsheetApp.openById(ssId);
  return SS_CACHE_[ssId];
}

/** Fetch a sheet by name, or throw with the names that DO exist. */
function getSheet_(name, ssId) {
  var ss = getSpreadsheet_(ssId);
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    var have = ss.getSheets().map(function (s) { return s.getName(); }).join(' | ');
    throw new Error('Sheet "' + name + '" not found in "' + ss.getName() + '". Tabs present: ' + have);
  }
  return sheet;
}

function getMasterSheet_() {
  return getSheet_(CONFIG_().MASTER_SHEET_NAME);
}

/**
 * THE SAFETY INTERLOCK.
 *
 * Every write path in this codebase calls this first. While MASTER_WRITE_ENABLED
 * is false, writes to UPass_Master_list throw. Writes to our own tabs are always
 * allowed — the frozen legacy script does not know those tabs exist, so they
 * cannot affect what PIM receives.
 */
function assertWritable_(sheetName) {
  var cfg = CONFIG_();
  if (normalize_(sheetName) !== normalize_(cfg.MASTER_SHEET_NAME)) return;  // our own tabs

  if (!MASTER_WRITE_ENABLED) {
    throw new Error(
      'BLOCKED: refusing to write to "' + sheetName + '" before cutover. ' +
      'The legacy script is still live and this sheet decides who can board a bus. ' +
      'Set MASTER_WRITE_ENABLED = true in Config.gs only when Phase 5 is approved.'
    );
  }

  // Writes are enabled, but only for the spreadsheet source says so. Repointing
  // MASTER_SPREADSHEET_ID at production must not silently inherit permission
  // granted for a copy.
  if (!WRITE_TARGET_SPREADSHEET_ID) {
    throw new Error(
      'BLOCKED: MASTER_WRITE_ENABLED is true but WRITE_TARGET_SPREADSHEET_ID is empty, ' +
      'so no spreadsheet is authorised for writes. The currently configured ' +
      'MASTER_SPREADSHEET_ID is "' + cfg.MASTER_SPREADSHEET_ID + '" — paste that into ' +
      'WRITE_TARGET_SPREADSHEET_ID in Config.gs and push, but ONLY if it is the copy ' +
      'rather than the live U-Pass List.'
    );
  }

  if (cfg.MASTER_SPREADSHEET_ID !== WRITE_TARGET_SPREADSHEET_ID) {
    throw new Error(
      'BLOCKED: writes are authorised for spreadsheet "' + WRITE_TARGET_SPREADSHEET_ID +
      '" but MASTER_SPREADSHEET_ID is currently "' + cfg.MASTER_SPREADSHEET_ID + '". ' +
      'The target was changed without the write authorisation being moved with it. ' +
      'If this is deliberate, change WRITE_TARGET_SPREADSHEET_ID in Config.gs — a ' +
      'reviewed source change — rather than relying on a Script Property.'
    );
  }
}

/**
 * Resolve header names to 1-based column indices at run time.
 *
 * Throws loudly and by name when a required header is missing, so a renamed or
 * reordered column produces a readable error instead of a silently wrong export.
 */
function getColumnMap_(sheet, required) {
  var lastCol = sheet.getLastColumn();
  if (lastCol < 1) throw new Error('Sheet "' + sheet.getName() + '" appears to be empty.');
  return columnMapFrom_(sheet.getRange(1, 1, 1, lastCol).getValues()[0],
                        sheet.getName(), required);
}

/**
 * The same binding, from a header row already in hand. Pure.
 *
 * Split out because every Sheets call is a round trip and they dominate: a
 * counter search spent 2.5 of its 5 seconds on getLastRow / getLastColumn /
 * header reads rather than on data. readObjects_ now takes the whole sheet in
 * ONE getDataRange() and binds from row zero of what came back.
 */
function columnMapFrom_(header, sheetName, required) {

  var map = {};
  var dupes = [];
  header.forEach(function (h, i) {
    if (h === '' || h == null) return;
    var key = normalize_(h);
    if (key === '') return;
    if (map[key]) dupes.push(String(h));
    else map[key] = i + 1;
  });

  if (dupes.length) {
    throw new Error('Sheet "' + sheetName + '" has duplicate column header(s): ' +
      dupes.join(', ') + '. Column binding would be ambiguous.');
  }

  var missing = (required || []).filter(function (h) { return !map[normalize_(h)]; });
  if (missing.length) {
    throw new Error(
      'Sheet "' + sheetName + '" is missing required column(s): ' + missing.join(', ') +
      '. Found: ' + header.filter(String).join(' | ')
    );
  }
  return map;
}

/** Look up one column index from a map built by getColumnMap_. */
function col_(map, name) {
  var idx = map[normalize_(name)];
  if (!idx) throw new Error('Column "' + name + '" was not bound. Include it in the required list.');
  return idx;
}

/**
 * Read a sheet as row objects keyed by normalised header, each carrying its
 * 1-based `_row` so callers can write back to the right place.
 */
function readObjects_(sheet, required) {
  // ONE round trip. Every Sheets call crosses a network boundary, and the old
  // shape made five per sheet -- getLastColumn, a header getValues, getLastRow,
  // getLastColumn again, then the data. Measured on the live master that was
  // 3,496ms for a read whose data fetch was 2,283ms: two thirds of a second
  // spent asking the sheet about itself, three times over per search.
  var values = sheet.getDataRange().getValues();
  if (!values.length) {
    throw new Error('Sheet "' + sheet.getName() + '" appears to be empty.');
  }

  var map = columnMapFrom_(values[0], sheet.getName(), required);
  if (values.length < 2) return { rows: [], map: map };

  var keys = Object.keys(map);
  var rows = [];
  for (var i = 1; i < values.length; i++) {
    var obj = { _row: i + 1 };
    for (var k = 0; k < keys.length; k++) obj[keys[k]] = values[i][map[keys[k]] - 1];
    rows.push(obj);
  }
  return { rows: rows, map: map };
}

/** Field accessor by human-readable column name. */
function field_(obj, name) {
  return obj[normalize_(name)];
}

/**
 * Create a tab with the given headers if absent; verify headers if present.
 * Used for our own tabs only — never for the master.
 */
function ensureSheet_(name, headers, ssId) {
  assertWritable_(name);
  var ss = getSpreadsheet_(ssId);
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.setFrozenRows(1);
    return sheet;
  }
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.setFrozenRows(1);
    return sheet;
  }

  // A tab written before a header was added is missing that column, and every
  // append then throws "missing required column(s)" -- at the counter, on a
  // path that was working yesterday, for a column nobody has typed into yet.
  // Adding a header to one of OUR tabs is a routine change and must not become
  // a manual spreadsheet edit before the app works again.
  //
  // Appended, never reordered or renamed: existing rows keep their data where
  // it is, and the new column is simply blank behind them.
  var have = {};
  sheet.getRange(1, 1, 1, Math.max(1, sheet.getLastColumn())).getValues()[0]
    .forEach(function (h) { if (String(h).trim()) have[normalize_(h)] = true; });

  var missing = (headers || []).filter(function (h) { return !have[normalize_(h)]; });
  if (missing.length) {
    sheet.getRange(1, sheet.getLastColumn() + 1, 1, missing.length)
      .setValues([missing]);
  }
  return sheet;
}

/** Append rows to one of our own tabs, binding values by header name. */
function appendRows_(sheetName, headers, objects, ssId) {
  if (!objects || !objects.length) return 0;
  assertWritable_(sheetName);
  var sheet = ensureSheet_(sheetName, headers, ssId);
  var map = getColumnMap_(sheet, headers);
  var width = sheet.getLastColumn();
  var matrix = objects.map(function (o) {
    var row = new Array(width).fill('');
    headers.forEach(function (h) {
      var v = o[h];
      if (v !== undefined) row[col_(map, h) - 1] = v;
    });
    return row;
  });
  sheet.getRange(sheet.getLastRow() + 1, 1, matrix.length, width).setValues(matrix);
  return matrix.length;
}

/**
 * Replace a tab's data rows wholesale: clear everything below the header, then
 * write. For tabs that report CURRENT state (Badges, DataQuality, IngestPreview)
 * rather than history, so a finding that has been fixed disappears instead of
 * accumulating alongside its own correction.
 *
 * The flush matters. Apps Script batches pending writes, and appendRows_ picks
 * its start row from getLastRow(); without forcing the clear to land first, the
 * new rows can be written below the range just emptied, leaving a block of
 * blank rows above them and a stale row count.
 */
function replaceRows_(sheetName, headers, objects, ssId) {
  assertWritable_(sheetName);
  var sheet = ensureSheet_(sheetName, headers, ssId);
  var last = sheet.getLastRow();
  if (last > 1) {
    sheet.getRange(2, 1, last - 1, sheet.getLastColumn()).clearContent();
    SpreadsheetApp.flush();
  }
  return appendRows_(sheetName, headers, objects, ssId);
}

/**
 * Run fn while holding the document lock.
 *
 * The legacy system had no locking at all: six scheduled exports a day raced
 * against staff live-editing badge numbers at the counter, so an export could
 * capture a half-written state.
 */
function withLock_(fn, timeoutMs) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(timeoutMs || 30000)) {
    throw new Error('Could not acquire lock — another U-Pass job is still running.');
  }
  try { return fn(); } finally { lock.releaseLock(); }
}
