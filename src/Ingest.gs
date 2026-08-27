/**
 * Registrar ingest — weekly Colleague tabs into the master list.
 *
 * Ported from the legacy WeeklyIngest_Tbay.js with its real defects fixed:
 *
 *   Self-ingest. The legacy self-exclusion guard was gated on
 *   `!CONFIG.SOURCE_SPREADSHEET_ID`, which is truthy, so it never fired; and
 *   EXCLUDE_TABS matching used plain .toLowerCase(), which never matched
 *   'UPass_Master_list' against its 'Master_list' entry. The master was fed to
 *   itself on every run, failing safe only because header validation threw.
 *
 *   Add-only dedupe. The legacy idSet counted a returning student as a
 *   duplicate, so a changed campus, status or level was never reflected. The
 *   master only ever grew, and withdrawals never registered. This upserts.
 *
 *   Raw ID comparison. Colleague zero-pads; the master does not. '0002348' and
 *   '2348' are one student, and the legacy comparison would create both.
 *
 * Before cutover this module can only PLAN. computeIngestPlan_() is pure and
 * writes nothing; applyIngestPlan_() is blocked by assertWritable_ until
 * MASTER_WRITE_ENABLED. The legacy script keeps doing the real ingest
 * meanwhile, so the two never fight over the same rows.
 */

var INGEST_PREVIEW_HEADERS = ['Timestamp', 'Tab', 'Action', 'StudentID', 'Detail'];

/**
 * Should this tab be read as a registrar source?
 * Pure, so the exclusion rules are directly testable.
 */
function isIngestableTab_(sheetName, sheetId, cfg) {
  var excluded = (cfg.EXCLUDE_TABS || []).some(function (n) {
    return normalize_(n) === normalize_(sheetName);
  });
  if (excluded) return false;
  if ((cfg.EXCLUDE_SHEET_IDS || []).map(String).indexOf(String(sheetId)) !== -1) return false;
  // Belt and braces: never ingest the master, whatever it has been renamed to.
  if (normalize_(sheetName) === normalize_(cfg.MASTER_SHEET_NAME)) return false;
  return true;
}

/**
 * Does this look like CSV stuffed into a single column?
 *
 * Tightened from the legacy heuristic, which fired whenever ANY of the first
 * ten rows contained a comma -- so a legitimate single-column sheet holding
 * "Doe, John" got shredded into a bogus grid. Require the HEADER row itself to
 * look like a delimited record.
 */
function looksLikeCsvColumn_(matrix) {
  if (!matrix.length || matrix[0].length !== 1) return false;
  var first = String(matrix[0][0] == null ? '' : matrix[0][0]);
  return (first.match(/,/g) || []).length >= 2;
}

/**
 * Compute what an ingest WOULD do. Pure: no reads, no writes, no side effects.
 *
 * @param sourceRows rows from the registrar tab, keyed by normalised header
 * @param masterRows rows from the master, keyed by normalised header
 * @returns {{toAdd, toUpdate, priceStamps, blank, unchanged, errors}}
 */
function computeIngestPlan_(sourceRows, masterRows, cfg) {
  var pairs = cfg.SOURCE_COLUMN_MAP;
  var plan = { toAdd: [], toUpdate: [], priceStamps: [], absentFromSource: [],
               blank: 0, unchanged: 0, errors: [] };
  var seenFromSource = {};

  // Index the master by canonical student ID.
  var byId = {};
  masterRows.forEach(function (m) {
    var id = normalizeStudentId_(field_(m, cfg.COL_STUDENT_ID));
    if (id) byId[id] = m;
  });

  sourceRows.forEach(function (s) {
    var idPair = pairs.filter(function (p) { return p.master === cfg.COL_STUDENT_ID; })[0];
    var id = normalizeStudentId_(field_(s, idPair.source));
    if (!id) { plan.blank++; return; }

    // Build the master-shaped record from the source row.
    var record = { _studentId: id };
    pairs.forEach(function (p) {
      var v = field_(s, p.source);
      record[p.master] = v == null ? '' : String(v).trim();
    });

    seenFromSource[id] = true;

    var existing = byId[id];
    if (!existing) { plan.toAdd.push(record); return; }

    // Upsert: report only the fields that actually differ, so a review of the
    // plan shows real churn rather than a wall of no-ops.
    var changes = [];
    pairs.forEach(function (p) {
      var next = record[p.master];
      var prev = field_(existing, p.master);
      prev = prev == null ? '' : String(prev).trim();

      var same;
      if (p.master === cfg.COL_STUDENT_ID) {
        // Never rewrite the join key. Colleague sends '0002348' where the master
        // holds '2348'; they are the same student, and overwriting the master's
        // format would churn every row and break any existing VLOOKUP against
        // the current formatting.
        same = true;
      } else if (p.master === cfg.COL_SLBUS || p.master === cfg.COL_SLBUO) {
        // Compare money by value so 'CA$282.00' and '282' are not a false diff.
        same = parseMoney_(prev) === parseMoney_(next);
      } else {
        same = prev === next;
      }
      if (!same) changes.push({ column: p.master, from: prev, to: next });
    });

    if (changes.length) {
      plan.toUpdate.push({ _studentId: id, _row: existing._row, changes: changes, record: record });
    } else {
      plan.unchanged++;
    }

    // The registrar owns the fee columns, so they are stamped back on EVERY
    // run rather than only when the amount changes. The master's price cells
    // are a mirror of Colleague; anything else in them -- a stale figure from
    // last year, a number somebody typed at the counter to make a student
    // active -- is overwritten rather than preserved.
    //
    // Compared as RAW TEXT here, unlike `changes` above, precisely because the
    // point is to make the cell match the source exactly. Cells already
    // byte-identical are skipped: rewriting a value that is already there
    // burns quota and changes nothing.
    var stamp = {};
    (cfg.REGISTRAR_PRICE_COLUMNS || []).forEach(function (c) {
      if (!record.hasOwnProperty(c)) return;   // not mapped from this source
      var prev = field_(existing, c);
      prev = prev == null ? '' : String(prev).trim();
      if (prev !== record[c]) stamp[c] = record[c];
    });
    if (Object.keys(stamp).length) {
      plan.priceStamps.push({ _studentId: id, _row: existing._row, values: stamp });
    }
  });

  // Absence is only meaningful against everything the registrar sent. When the
  // caller has several weekly tabs it must union them first and call
  // findAbsentFromSource_ once -- see runIngestPreview(). Per tab, a student in
  // last week's tab but not this week's would read as a graduate.
  plan.absentFromSource = findAbsentFromSource_(seenFromSource, byId, cfg);

  return plan;
}

/**
 * Master rows that would currently export but that the registrar is no longer
 * sending. Pure.
 *
 * computeIngestPlan_ iterates the SOURCE, so a master row whose student is
 * absent from the weekly tab is never visited: not updated, and -- because the
 * price stamp lives inside that loop -- never zeroed either. A graduated
 * student therefore keeps last term's SLBUS, keeps their UPASSID, keeps
 * Campus = TBAY, and stays active indefinitely. Nothing else in the system
 * ages a row out.
 *
 * Whether that is actually happening depends on a fact nobody has confirmed:
 * if the weekly tab is a full roster carrying former students at $0, the price
 * stamp already handles them and this list will be near-empty. If it holds
 * only currently-enrolled students, this list is the graduates still riding.
 * Reporting it is what tells us which.
 *
 * REPORT ONLY, and deliberately a single observation rather than a verdict:
 * one truncated or partial source file would otherwise condemn the entire
 * roster. Acting on it automatically needs a streak -- see STALE_ROW_INGESTS --
 * and a reason code of its own, distinct from NO_QUALIFYING_FEE, because "you
 * graduated" and "you did not pay" send a student to different places.
 *
 * @param seenIds  set of canonical student IDs the source did send
 * @param byId     master rows indexed by canonical student ID
 */
function findAbsentFromSource_(seenIds, byId, cfg) {
  var absent = [];

  Object.keys(byId).forEach(function (id) {
    if (seenIds[id]) return;

    var m = byId[id];
    var badge = String(field_(m, cfg.COL_BADGE_ID) == null ? '' : field_(m, cfg.COL_BADGE_ID)).trim();
    var campus = String(field_(m, cfg.COL_CAMPUS) == null ? '' : field_(m, cfg.COL_CAMPUS)).trim();
    var paid = (cfg.QUALIFYING_FEE_COLUMNS || []).some(function (c) {
      return isNonZeroFee_(field_(m, c));
    });

    // Only rows that currently cost somebody a seat are interesting. An absent
    // student with no badge or no fee is already inactive.
    if (!paid || !badge || cfg.EXPORT_CAMPUSES.indexOf(campus) === -1) return;

    absent.push({
      studentId: id, _row: m._row, badgeId: badge, campus: campus,
      fees: (cfg.QUALIFYING_FEE_COLUMNS || []).map(function (c) {
        return c + '=' + String(field_(m, c) == null ? '' : field_(m, c)).trim();
      }).join(' ')
    });
  });

  return absent;
}

/** Human-readable one-line summary of a plan. */
function describeIngestPlan_(plan) {
  return 'add ' + plan.toAdd.length +
    ', update ' + plan.toUpdate.length +
    ', price stamps ' + (plan.priceStamps || []).length +
    ', unchanged ' + plan.unchanged +
    ', blank IDs ' + plan.blank +
    ', active but absent from source ' + (plan.absentFromSource || []).length +
    (plan.errors.length ? ', errors ' + plan.errors.length : '');
}

/**
 * The registrar workbook must not be the master workbook.
 *
 * The master workbook holds the master plus four scratch/paste tabs that carry
 * conflicting schemas, zero-padded IDs and test students. If the source is ever
 * pointed at it, those tabs become ingest candidates. Guarding at the WORKBOOK
 * level rather than by tab name kills the entire class of bug the legacy script
 * suffered from -- there is no name to mis-spell and no new tab to forget.
 */
function assertSourceIsNotMaster_(cfg) {
  if (!cfg.MASTER_SPREADSHEET_ID || !cfg.SOURCE_SPREADSHEET_ID) return;
  if (cfg.SOURCE_SPREADSHEET_ID === cfg.MASTER_SPREADSHEET_ID) {
    throw new Error(
      'SOURCE_SPREADSHEET_ID is the same workbook as MASTER_SPREADSHEET_ID. ' +
      'The master workbook contains scratch tabs with conflicting schemas and ' +
      'must never be used as a registrar source. Point SOURCE_SPREADSHEET_ID at ' +
      'the registrar workbook.'
    );
  }
}

/** List registrar tabs from the source workbook. */
function listSourceTabs_() {
  var cfg = requireConfig_(['SOURCE_SPREADSHEET_ID']);
  assertSourceIsNotMaster_(cfg);
  var ss = getSpreadsheet_(cfg.SOURCE_SPREADSHEET_ID);
  return ss.getSheets().filter(function (sh) {
    return isIngestableTab_(sh.getName(), sh.getSheetId(), cfg);
  });
}

/** Read a source tab into row objects, unwrapping CSV-in-a-column if needed. */
function readSourceTab_(sheet, cfg) {
  var matrix = sheet.getDataRange().getValues();
  if (looksLikeCsvColumn_(matrix)) {
    var csv = matrix.map(function (r) { return String(r[0] == null ? '' : r[0]); }).join('\n');
    matrix = Utilities.parseCsv(csv);
  }
  if (matrix.length < 2) return [];

  var header = matrix[0].map(function (h) { return normalize_(h); });
  var required = cfg.SOURCE_COLUMN_MAP.map(function (p) { return p.source; });
  var missing = required.filter(function (h) { return header.indexOf(normalize_(h)) === -1; });
  if (missing.length) {
    throw new Error('Tab "' + sheet.getName() + '" is missing required column(s): ' +
      missing.join(', ') + '. Found: ' + matrix[0].filter(String).join(' | '));
  }

  return matrix.slice(1).map(function (row, i) {
    var obj = { _row: i + 2 };
    header.forEach(function (h, c) { if (h) obj[h] = row[c]; });
    return obj;
  });
}

/**
 * Write one column's worth of scattered edits with a single read and a single
 * write.
 *
 * Apps Script charges per API call, not per cell. A plan touching 10,000 rows
 * applied with setValue() per cell would not finish inside the six-minute
 * execution limit, and a run that dies half-way through leaves the master in a
 * state nobody planned.
 */
function writeColumn_(sheet, colIdx, edits) {
  if (!edits.length) return 0;
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return 0;
  var range = sheet.getRange(2, colIdx, lastRow - 1, 1);
  var values = range.getValues();
  var n = 0;
  edits.forEach(function (e) {
    var i = e.row - 2;
    if (i < 0 || i >= values.length) return;   // row moved since the plan was computed
    values[i][0] = e.value;
    n++;
  });
  range.setValues(values);
  return n;
}

/**
 * Apply a plan to the master.
 *
 * BLOCKED UNTIL PHASE 5. assertWritable_ throws while MASTER_WRITE_ENABLED is
 * false, so this whole function is unreachable in production and the legacy
 * script keeps doing the real ingest. It exists now so the cutover is a
 * reviewed switch flip rather than a scramble to write the write path.
 *
 * Order matters: existing rows are edited before new ones are appended, because
 * every edit addresses a row by number and appending first would shift nothing
 * but would make a partial failure much harder to reason about.
 *
 * NOTE: never yet run against a live sheet — see README.
 */
function applyIngestPlan_(plan, cfg, sheet) {
  assertWritable_(cfg.MASTER_SHEET_NAME);

  var map = getColumnMap_(sheet, [cfg.COL_STUDENT_ID]);
  var written = { added: 0, updated: 0, stamped: 0 };

  // 1. Real field changes, batched one write per column.
  var byColumn = {};
  plan.toUpdate.forEach(function (u) {
    u.changes.forEach(function (ch) {
      (byColumn[ch.column] = byColumn[ch.column] || []).push({ row: u._row, value: ch.to });
    });
  });

  // 2. Price stamps. Merged into the same per-column batch so a column that is
  //    both changed and stamped is still written exactly once.
  plan.priceStamps.forEach(function (st) {
    Object.keys(st.values).forEach(function (c) {
      (byColumn[c] = byColumn[c] || []).push({ row: st._row, value: st.values[c] });
      written.stamped++;
    });
  });

  Object.keys(byColumn).forEach(function (c) {
    written.updated += writeColumn_(sheet, col_(map, c), byColumn[c]);
  });

  // 3. New students, appended in one call.
  if (plan.toAdd.length) {
    var width = sheet.getLastColumn();
    var matrix = plan.toAdd.map(function (rec) {
      var row = new Array(width).fill('');
      Object.keys(rec).forEach(function (k) {
        if (k.charAt(0) === '_') return;
        var idx = map[normalize_(k)];
        if (idx) row[idx - 1] = rec[k];
      });
      return row;
    });
    sheet.getRange(sheet.getLastRow() + 1, 1, matrix.length, width).setValues(matrix);
    written.added = matrix.length;
  }

  return written;
}

/**
 * Dry-run the ingest and write the plan to a preview tab.
 * Reads the master; never writes to it.
 */
function runIngestPreview() {
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID', 'SOURCE_SPREADSHEET_ID']);
  return withLock_(function () {
    var master = getMasterSheet_();
    var masterRows = readObjects_(master, [cfg.COL_STUDENT_ID]).rows;

    var now = new Date();
    var records = [];
    var totals = { add: 0, update: 0, priceStamps: 0, unchanged: 0, blank: 0,
                   absentFromSource: 0, errors: 0 };

    // Student IDs per tab, in workbook order. Absence is judged against the
    // most recent tab(s) only — see INGEST_CURRENT_TABS. A union across every
    // tab cannot identify a graduate at all: a workbook holding a year of
    // weekly tabs contains everyone who was ever enrolled, so anyone who left
    // still appears somewhere and is never flagged.
    var tabsWithIds = [];
    var masterById = {};
    masterRows.forEach(function (m) {
      var id = normalizeStudentId_(field_(m, cfg.COL_STUDENT_ID));
      if (id) masterById[id] = m;
    });

    var sourceTabs = listSourceTabs_();
    sourceTabs.forEach(function (sheet) {
      var tab = sheet.getName();
      try {
        var sourceRows = readSourceTab_(sheet, cfg);
        var plan = computeIngestPlan_(sourceRows, masterRows, cfg);

        var idPair = cfg.SOURCE_COLUMN_MAP.filter(function (p) {
          return p.master === cfg.COL_STUDENT_ID;
        })[0];
        var tabIds = {};
        var idCount = 0;
        sourceRows.forEach(function (sr) {
          var sid = normalizeStudentId_(field_(sr, idPair.source));
          if (sid && !tabIds[sid]) { tabIds[sid] = true; idCount++; }
        });
        // Only tabs that actually yielded students can testify to absence. A
        // tab that parsed but produced no IDs would otherwise make the whole
        // roster look like it had left.
        if (idCount) tabsWithIds.push({ name: tab, ids: tabIds, count: idCount });

        totals.add += plan.toAdd.length;
        totals.update += plan.toUpdate.length;
        totals.priceStamps += plan.priceStamps.length;
        totals.unchanged += plan.unchanged;
        totals.blank += plan.blank;

        plan.toAdd.forEach(function (r) {
          records.push({
            Timestamp: now, Tab: tab, Action: 'ADD', StudentID: r._studentId,
            Detail: cfg.SOURCE_COLUMN_MAP.map(function (p) {
              return p.master + '=' + r[p.master];
            }).join('; ')
          });
        });
        plan.toUpdate.forEach(function (u) {
          records.push({
            Timestamp: now, Tab: tab, Action: 'UPDATE', StudentID: u._studentId,
            Detail: 'row ' + u._row + ': ' + u.changes.map(function (c) {
              return c.column + ' "' + c.from + '" -> "' + c.to + '"';
            }).join('; ')
          });
        });
      } catch (e) {
        totals.errors++;
        records.push({
          Timestamp: now, Tab: tab, Action: 'ERROR', StudentID: '', Detail: e.message
        });
      }
    });

    // The most recent tab(s) that actually carried students. Never judged when
    // none parsed: a workbook that failed to read would otherwise report the
    // entire roster as having graduated.
    var wanted = Math.max(1, cfg.INGEST_CURRENT_TABS || 1);
    var current = tabsWithIds.slice(-wanted);
    var currentNames = current.map(function (t) { return t.name; });

    var currentIds = {};
    current.forEach(function (t) {
      Object.keys(t.ids).forEach(function (id) { currentIds[id] = true; });
    });

    var absent = current.length ? findAbsentFromSource_(currentIds, masterById, cfg) : [];
    totals.absentFromSource = absent.length;
    totals.currentTabs = currentNames;

    absent.forEach(function (a) {
      records.push({
        Timestamp: now, Tab: currentNames.join(' + ') || '(none)', Action: 'ABSENT_FROM_SOURCE',
        StudentID: a.studentId,
        Detail: 'row ' + a._row + ': active (' + a.fees + ', badge ' + a.badgeId +
          ', campus ' + a.campus + ') but absent from the current registrar tab(s) ' +
          currentNames.join(' + ') + '. Likely graduated or withdrawn — no ingest can ' +
          'clear a fee for a row the source does not contain.'
      });
    });

    replaceRows_('IngestPreview', INGEST_PREVIEW_HEADERS, records);

    var summary = 'Ingest preview (DRY RUN — master untouched): ' +
      'add ' + totals.add + ', update ' + totals.update +
      ', price stamps ' + totals.priceStamps +
      ', unchanged ' + totals.unchanged + ', blank IDs ' + totals.blank +
      ', errors ' + totals.errors +
      '\n  current tab(s) for the absence check: ' +
      (currentNames.length ? currentNames.join(', ') : '(none — not judged)') +
      ' of ' + tabsWithIds.length + ' that carried students' +
      '\n  active but absent from those tab(s): ' + totals.absentFromSource;
    console.log(summary);
    return { totals: totals, summary: summary };
  });
}
