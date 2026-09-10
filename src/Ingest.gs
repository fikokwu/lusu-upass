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
 * Two entry points, deliberately separate:
 *   runIngestPreview()  reads everything, writes the plan to IngestPreview and
 *                       touches the master never. Safe at any time.
 *   runIngest()         applies the plan. Gated by assertWritable_, so before
 *                       cutover it is unreachable against production and the
 *                       legacy script keeps doing the real ingest.
 */

var INGEST_PREVIEW_HEADERS = ['Timestamp', 'Tab', 'Action', 'StudentID', 'Detail'];

/** Applied-ingest history. Appended to, never replaced — this is a record. */
var INGEST_LOG_HEADERS = ['Timestamp', 'Tab', 'Action', 'StudentID', 'Detail'];

/**
 * Which registrar tabs have already been applied.
 *
 * Keyed by sheet ID rather than name: a tab renamed after it was ingested
 * would otherwise be applied a second time, re-adding students and reverting
 * anything a later tab had already corrected.
 */
var INGESTED_TABS = 'IngestedTabs';
var INGESTED_TABS_HEADERS =
  ['Timestamp', 'Tab', 'SheetId', 'Rows', 'Added', 'Updated', 'PriceStamps', 'BlanksKept', 'User'];

/**
 * Why a tab is or is not a registrar source. Pure, so every exclusion rule is
 * directly testable — and it returns the REASON, not just a boolean, because
 * "the ingest did nothing" is the failure this whole module is built around
 * and a person needs to see which rule caught which tab.
 *
 * @returns {{ingest: boolean, reason: string}}
 */
function tabEligibility_(sheetName, sheetId, cfg, isHidden, today) {
  if ((cfg.EXCLUDE_TABS || []).some(function (n) {
    return normalize_(n) === normalize_(sheetName);
  })) return { ingest: false, reason: 'EXCLUDE_TABS' };

  if ((cfg.EXCLUDE_SHEET_IDS || []).map(String).indexOf(String(sheetId)) !== -1) {
    return { ingest: false, reason: 'EXCLUDE_SHEET_IDS' };
  }

  // Belt and braces: never ingest the master, whatever it has been renamed to.
  if (normalize_(sheetName) === normalize_(cfg.MASTER_SHEET_NAME)) {
    return { ingest: false, reason: 'is the master' };
  }

  // Hidden means archived. Checked before the name pattern so a hidden tab
  // that WOULD match the pattern is still reported as hidden — that is the
  // more useful thing to be told.
  if (isHidden && !cfg.INGEST_INCLUDE_HIDDEN) {
    return { ingest: false, reason: 'hidden (archived)' };
  }

  // The academic year window. Judged from the tab's NAME rather than its
  // position, because "most recent by workbook order" is an assumption about
  // how the registrar appends and a reordered or inserted tab breaks it
  // silently.
  var wanted = resolveIngestAcademicYear_(cfg, today);
  if (wanted != null) {
    var got = academicYearOfTabName_(sheetName, cfg.ACADEMIC_YEAR_START_MONTH);
    if (!got) {
      // Not "include it to be safe": a tab nobody can date is exactly the tab
      // most likely to be an archive from before anyone settled on a format.
      return { ingest: false, reason: 'no academic year in the name (wanted ' +
        wanted + '-' + String(wanted + 1).slice(2) + ')' };
    }
    if (!tabNameInAcademicYear_(sheetName, wanted, cfg.ACADEMIC_YEAR_START_MONTH)) {
      return { ingest: false, reason: 'academic year ' + got.year +
        (got.ambiguous ? ' (bare year)' : '') + ', wanted ' + wanted +
        '-' + String(wanted + 1).slice(2) };
    }
  }

  var pattern = String(cfg.INGEST_TAB_PATTERN || '').trim();
  if (pattern) {
    var re;
    try {
      re = new RegExp(pattern);
    } catch (e) {
      // A malformed pattern must not quietly degrade to "match everything" and
      // let a year of archived tabs back in.
      throw new Error('INGEST_TAB_PATTERN is not a valid regular expression: "' +
        pattern + '" (' + e.message + ').');
    }
    if (!re.test(sheetName)) {
      return { ingest: false, reason: 'does not match INGEST_TAB_PATTERN /' + pattern + '/' };
    }
  }

  return { ingest: true, reason: 'eligible' };
}

/**
 * Which academic year this run wants, or null when the window is switched off.
 * Pure, so 'current' is testable without waiting for August.
 */
function resolveIngestAcademicYear_(cfg, today) {
  var setting = String(cfg.INGEST_ACADEMIC_YEAR == null ? '' : cfg.INGEST_ACADEMIC_YEAR).trim();
  if (!setting) return null;
  if (setting.toLowerCase() === 'current') {
    return academicYearOf_(today || new Date(), cfg.ACADEMIC_YEAR_START_MONTH);
  }
  var n = parseInt(setting, 10);
  if (isNaN(n)) {
    throw new Error('INGEST_ACADEMIC_YEAR must be "current", a year like "2026", or ' +
      'empty to switch the window off. Got "' + setting + '".');
  }
  return n;
}

/** Should this tab be read as a registrar source? */
function isIngestableTab_(sheetName, sheetId, cfg, isHidden, today) {
  return tabEligibility_(sheetName, sheetId, cfg, isHidden, today).ingest;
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
               keptOverBlank: [], enrolStamps: [], blank: 0, unchanged: 0, errors: [] };
  var seenFromSource = {};
  // Canonical IDs already queued as ADDS by this same plan. byId only indexes
  // the MASTER, so it cannot see a student this tab is sending twice.
  var plannedAdds = {};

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
    if (!existing) {
      // One student, one row. A registrar tab can carry the same person twice
      // -- a UG and a GR row, or a padded and an unpadded ID -- and both miss
      // byId because neither is in the master yet. Adding both writes two rows
      // for one person, and from the very next ingest byId keeps only the LAST
      // of them: the first is never updated, never price-stamped, and (because
      // findAbsentFromSource_ walks byId) invisible to absence ageing. It rides
      // on last term's fee and campus indefinitely -- precisely the permanent
      // row the absence machinery exists to prevent.
      if (plannedAdds[id]) {
        plan.errors.push('Duplicate student in source tab: "' + id + '" appears ' +
          'more than once. Added once; the later row(s) were NOT applied. ' +
          'Confirm which record is right rather than letting both through.');
        return;
      }
      plannedAdds[id] = true;

      // A new student arrives with their enrolment type already set from the
      // levy, rather than blank until somebody notices.
      var derivedNew = deriveEnrolType_('', record[cfg.COL_SLBUS], cfg);
      if (derivedNew) record[cfg.COL_ENROL_TYPE] = derivedNew;
      plan.toAdd.push(record);
      return;
    }

    // Upsert: the source is the authority on every column it sends, so a
    // student whose Status moves F -> P, or whose campus or level changed, has
    // the master corrected rather than left holding last term's value. Only
    // fields that actually differ are reported, so a review of the plan shows
    // real churn rather than a wall of no-ops.
    var changes = [];
    var kept = {};
    pairs.forEach(function (p) {
      var next = record[p.master];
      var prev = field_(existing, p.master);
      prev = prev == null ? '' : String(prev).trim();

      if (p.master === cfg.COL_STUDENT_ID) {
        // Never rewrite the join key. Colleague sends '0002348' where the master
        // holds '2348'; they are the same student, and overwriting the master's
        // format would churn every row and break any existing VLOOKUP against
        // the current formatting.
        return;
      }

      // A BLANK source cell never clears a populated master cell.
      //
      // Overwriting is the whole point of this loop, but a blank is not a value
      // the registrar asserted -- it is the absence of one, and the two are
      // indistinguishable in a spreadsheet export. Blanking Campus alone moves
      // a student to CAMPUS_BLANK and takes them off the bus at the next PIM
      // pull, on the strength of one empty cell in one weekly file. So blanks
      // are kept and REPORTED; a genuine change to nothing has to be made by a
      // human who can see it. Colleague sends '0'/'$0.00' for a levy that was
      // not applied, so a real zero still comes through as a change.
      if (next === '' && prev !== '') { kept[p.master] = prev; return; }

      var same;
      if (p.master === cfg.COL_SLBUS || p.master === cfg.COL_SLBUO) {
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
      // Same blank guard as above, and it matters most here: an empty fee cell
      // stamped over 'CA$282.00' makes a paid student NO_QUALIFYING_FEE.
      if (record[c] === '' && prev !== '') { kept[c] = prev; return; }
      if (prev !== record[c]) stamp[c] = record[c];
    });
    if (Object.keys(stamp).length) {
      plan.priceStamps.push({ _studentId: id, _row: existing._row, values: stamp });
    }

    // Keep EnrolType in step with the levy, so the column means something on
    // every row rather than only on the rows somebody has touched. Only the
    // two derived values are ever overwritten -- deriveEnrolType_ returns null
    // for everything else, which is what stops an ingest reviving an approved
    // opt-out whose levy is still sitting in the row.
    var derived = deriveEnrolType_(field_(existing, cfg.COL_ENROL_TYPE),
                                   record[cfg.COL_SLBUS], cfg);
    if (derived) {
      plan.enrolStamps.push({
        _studentId: id, _row: existing._row,
        from: String(field_(existing, cfg.COL_ENROL_TYPE) == null
          ? '' : field_(existing, cfg.COL_ENROL_TYPE)).trim(),
        to: derived
      });
    }

    if (Object.keys(kept).length) {
      plan.keptOverBlank.push({
        _studentId: id, _row: existing._row,
        fields: Object.keys(kept).map(function (c) { return { column: c, kept: kept[c] }; })
      });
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
function wouldExport_(m, cfg) {
  var badge = String(field_(m, cfg.COL_BADGE_ID) == null ? '' : field_(m, cfg.COL_BADGE_ID)).trim();
  var campus = String(field_(m, cfg.COL_CAMPUS) == null ? '' : field_(m, cfg.COL_CAMPUS)).trim();
  var paid = (cfg.QUALIFYING_FEE_COLUMNS || []).some(function (c) {
    return isNonZeroFee_(field_(m, c));
  });
  return paid && !!badge && cfg.EXPORT_CAMPUSES.indexOf(campus) !== -1;
}

function findAbsentFromSource_(seenIds, byId, cfg) {
  var absent = [];

  Object.keys(byId).forEach(function (id) {
    if (seenIds[id]) return;

    var m = byId[id];
    var badge = String(field_(m, cfg.COL_BADGE_ID) == null ? '' : field_(m, cfg.COL_BADGE_ID)).trim();
    var campus = String(field_(m, cfg.COL_CAMPUS) == null ? '' : field_(m, cfg.COL_CAMPUS)).trim();

    // Only rows that currently cost somebody a seat are interesting. An absent
    // student with no badge or no fee is already inactive.
    if (!wouldExport_(m, cfg)) return;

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
    ', enrol stamps ' + (plan.enrolStamps || []).length +
    ', blanks kept ' + (plan.keptOverBlank || []).length +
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

/**
 * Registrar tabs from the source workbook, in workbook order.
 *
 * Refuses to return an empty list when a filter is configured. An ingest that
 * applies zero tabs reports success and changes nothing, which from the run
 * summary alone is indistinguishable from an ingest that worked — and the
 * usual cause is a name pattern that no longer matches after the registrar
 * renamed their tabs.
 */
function listSourceTabs_() {
  var cfg = requireConfig_(['SOURCE_SPREADSHEET_ID']);
  assertSourceIsNotMaster_(cfg);
  var ss = getSpreadsheet_(cfg.SOURCE_SPREADSHEET_ID);

  var all = ss.getSheets();
  var kept = all.filter(function (sh) {
    return isIngestableTab_(sh.getName(), sh.getSheetId(), cfg, sh.isSheetHidden());
  });

  if (!kept.length) {
    // The academic year window. Judged from the tab's NAME rather than its
  // position, because "most recent by workbook order" is an assumption about
  // how the registrar appends and a reordered or inserted tab breaks it
  // silently.
  var wanted = resolveIngestAcademicYear_(cfg, today);
  if (wanted != null) {
    var got = academicYearOfTabName_(sheetName, cfg.ACADEMIC_YEAR_START_MONTH);
    if (!got) {
      // Not "include it to be safe": a tab nobody can date is exactly the tab
      // most likely to be an archive from before anyone settled on a format.
      return { ingest: false, reason: 'no academic year in the name (wanted ' +
        wanted + '-' + String(wanted + 1).slice(2) + ')' };
    }
    if (!tabNameInAcademicYear_(sheetName, wanted, cfg.ACADEMIC_YEAR_START_MONTH)) {
      return { ingest: false, reason: 'academic year ' + got.year +
        (got.ambiguous ? ' (bare year)' : '') + ', wanted ' + wanted +
        '-' + String(wanted + 1).slice(2) };
    }
  }

  var pattern = String(cfg.INGEST_TAB_PATTERN || '').trim();
    throw new Error(
      'No registrar tab in "' + ss.getName() + '" is eligible for ingest' +
      (pattern ? ' — INGEST_TAB_PATTERN is /' + pattern + '/ and nothing matches it' : '') +
      (cfg.INGEST_INCLUDE_HIDDEN ? '' : ', and hidden tabs are skipped') +
      '. Run listIngestTabs() to see every tab and the rule that excluded it.'
    );
  }
  return kept;
}

/**
 * Print every tab in the source workbook and what would happen to it.
 *
 * Run this from the editor before changing INGEST_TAB_PATTERN. Guessing a
 * pattern against tab names nobody has looked at is how you end up matching
 * nothing, or matching last year.
 */
function listIngestTabs() {
  var cfg = requireConfig_(['SOURCE_SPREADSHEET_ID']);
  assertSourceIsNotMaster_(cfg);
  var ss = getSpreadsheet_(cfg.SOURCE_SPREADSHEET_ID);

  var done = {};
  try { done = readIngestedTabIds_(); } catch (e) { /* master may be unset */ }

  var today = new Date();
  var ay = resolveIngestAcademicYear_(cfg, today);
  var lines = ['Source workbook: "' + ss.getName() + '"',
               '  academic year:      ' + (ay == null ? '(window off)'
                 : ay + '-' + String(ay + 1).slice(2) + '  (Aug ' + ay + ' → Jul ' + (ay + 1) + ')'),
               '  INGEST_TAB_PATTERN: ' + (cfg.INGEST_TAB_PATTERN || '(none)'),
               '  hidden tabs:        ' + (cfg.INGEST_INCLUDE_HIDDEN ? 'INCLUDED' : 'skipped'),
               ''];
  var eligible = 0, pending = 0;
  var checkThese = [];

  ss.getSheets().forEach(function (sh) {
    var name = sh.getName();
    var hidden = sh.isSheetHidden();
    var e = tabEligibility_(name, sh.getSheetId(), cfg, hidden, today);
    var applied = !!done[String(sh.getSheetId())];
    if (e.ingest) { eligible++; if (!applied) pending++; }
    else if (!hidden && e.reason.indexOf('academic year') !== -1) {
      checkThese.push({ name: name, reason: e.reason });
    }
    lines.push('  ' + (e.ingest ? (applied ? '[done]   ' : '[WILL RUN]') : '[skip]   ') +
      ' ' + name + (hidden ? '  (hidden)' : '') +
      (e.ingest ? '' : '  — ' + e.reason));
  });

  lines.push('', eligible + ' eligible tab(s), ' + pending + ' not yet applied.');

  // A tab somebody left VISIBLE but that the year window excluded is the one
  // discrepancy worth a human's eye. Whoever maintains this workbook hides
  // what they consider finished with, so a visible tab is a claim that it is
  // still live -- and the year in its name says otherwise. One of the two is
  // wrong, and which one changes who rides the bus.
  if (checkThese.length) {
    lines.push('',
      'CHECK: ' + checkThese.length + ' tab(s) are still VISIBLE but were excluded ' +
      'by the academic-year window:');
    checkThese.forEach(function (c) { lines.push('  ' + c.name + '  — ' + c.reason); });
    lines.push(
      '  Visible usually means "still live" in this workbook, since archived tabs ' +
      'get hidden. If one of these belongs to ' + (ay == null ? 'this year' :
        ay + '-' + String(ay + 1).slice(2)) + ', apply it with',
      '    runIngest({ only: "' + checkThese[0].name + '", force: true })',
      '  and ask the registrar to hide it once the year is over.');
  }
  var text = lines.join('\n');
  console.log(text);
  return text;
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
 * Gated by assertWritable_, so against production this is unreachable until
 * Phase 5 and the legacy script keeps doing the real ingest. Against the
 * authorised COPY it runs for real — that is how the write path gets exercised
 * before cutover instead of being written during it.
 *
 * Call it through runIngest(), which handles the per-tab ledger, the re-read
 * between tabs and the log. This function applies ONE plan and nothing else.
 *
 * Order matters: existing rows are edited before new ones are appended, because
 * every edit addresses a row by number and appending first would shift nothing
 * but would make a partial failure much harder to reason about.
 */
function applyIngestPlan_(plan, cfg, sheet) {
  assertWritable_(cfg.MASTER_SHEET_NAME);

  var map = getColumnMap_(sheet, [cfg.COL_STUDENT_ID]);
  var written = { added: 0, updated: 0, stamped: 0, enrolStamped: 0 };

  // 1. Real field changes, batched one write per column.
  var byColumn = {};
  plan.toUpdate.forEach(function (u) {
    u.changes.forEach(function (ch) {
      (byColumn[ch.column] = byColumn[ch.column] || []).push({ row: u._row, value: ch.to });
    });
  });

  // 2. Enrolment type derived from the levy, in the same batch.
  (plan.enrolStamps || []).forEach(function (st) {
    (byColumn[cfg.COL_ENROL_TYPE] = byColumn[cfg.COL_ENROL_TYPE] || [])
      .push({ row: st._row, value: st.to });
    written.enrolStamped = (written.enrolStamped || 0) + 1;
  });

  // 3. Price stamps. Merged into the same per-column batch so a column that is
  //    both changed and stamped is still written exactly once.
  plan.priceStamps.forEach(function (st) {
    Object.keys(st.values).forEach(function (c) {
      (byColumn[c] = byColumn[c] || []).push({ row: st._row, value: st.values[c] });
    });
    // Counted per ROW, matching what the preview reports. Counting cells here
    // and rows there made identical work show up as two different numbers
    // (4246 planned, 4274 applied) with nothing to say why.
    written.stamped++;
  });

  Object.keys(byColumn).forEach(function (c) {
    written.updated += writeColumn_(sheet, col_(map, c), byColumn[c]);
  });

  // 4. New students, appended in one call.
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
    // Rows the cached search index has never seen, and the ingest is exactly
    // when a student first appears. This function only ever writes the master
    // — it asserts as much on its first line.
    invalidateSearchIndex_();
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
    var totals = { add: 0, update: 0, priceStamps: 0, enrolStamps: 0, keptOverBlank: 0,
                   unchanged: 0, blank: 0, absentFromSource: 0, errors: 0 };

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
        totals.keptOverBlank += plan.keptOverBlank.length;
        totals.enrolStamps += plan.enrolStamps.length;
        totals.unchanged += plan.unchanged;
        totals.blank += plan.blank;

        plan.enrolStamps.forEach(function (st) {
          records.push({
            Timestamp: now, Tab: tab, Action: 'ENROL_TYPE', StudentID: st._studentId,
            Detail: 'row ' + st._row + ': "' + st.from + '" -> "' + st.to +
              '" (follows SLBUS)'
          });
        });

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
        // Reported, never applied. A blank source cell that would have cleared
        // a populated master cell is the one case where the source is NOT
        // treated as the authority, so it has to be visible rather than
        // inferred from an update that silently did not happen.
        plan.keptOverBlank.forEach(function (k) {
          records.push({
            Timestamp: now, Tab: tab, Action: 'BLANK_KEPT', StudentID: k._studentId,
            Detail: 'row ' + k._row + ': source blank for ' + k.fields.map(function (f) {
              return f.column + ' (master keeps "' + f.kept + '")';
            }).join('; ') + '. A blank is the absence of a value, not a value, so ' +
              'it is not written. Clear it by hand if the registrar really means empty.'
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
      ', enrol stamps ' + totals.enrolStamps +
      ', blanks kept ' + totals.keptOverBlank +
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

/**
 * Registrar tabs already applied, indexed by sheet ID.
 * Returns {} on the first ever run.
 */
function readIngestedTabIds_() {
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName(INGESTED_TABS);
  if (!sheet || sheet.getLastRow() < 2) return {};
  var seen = {};
  readObjects_(sheet, INGESTED_TABS_HEADERS).rows.forEach(function (r) {
    var id = String(field_(r, 'SheetId') == null ? '' : field_(r, 'SheetId')).trim();
    if (id) seen[id] = String(field_(r, 'Tab') == null ? '' : field_(r, 'Tab'));
  });
  return seen;
}

/**
 * APPLY the registrar source to the master.
 *
 * This is the write counterpart to runIngestPreview(). The source is the
 * authority on every column it sends, so a student whose Student Load moved
 * F -> P (or P -> F), whose campus or level changed, or whose SLBUS/SLBUO
 * amount changed, has the master CORRECTED rather than left holding last
 * term's value. The legacy ingest was add-only and never did this: a returning
 * student was counted as a duplicate and skipped, so every change after the
 * first sighting was lost.
 *
 * Three things worth knowing before running it:
 *
 * - **Each tab is applied once**, recorded in IngestedTabs by sheet ID, and
 *   tabs are applied in workbook order so a later tab's answer wins over an
 *   earlier one's. Without the ledger, re-running would replay a year of
 *   weekly tabs from the oldest forward and leave the master holding whatever
 *   the LAST-processed (not the most recent) tab said.
 *
 * - **The master is re-read between tabs.** Applying tab N changes the rows
 *   tab N+1 is planned against; a stale in-memory copy would re-append a
 *   student the previous tab just added.
 *
 * - **A blank source cell never clears a populated master cell** — see
 *   computeIngestPlan_. Those are logged as BLANK_KEPT and left for a human.
 *
 * Which tabs are even eligible is decided by tabEligibility_(): hidden tabs
 * are archives and are skipped, and INGEST_TAB_PATTERN pins the academic year.
 * Run listIngestTabs() to see the verdict on every tab before running this.
 *
 * @param options {{ only?: string, force?: boolean, maxTabs?: number }}
 *   only    — apply just this tab by name, ignoring workbook order.
 *   force   — apply even if IngestedTabs says it has already been done.
 *   maxTabs — override INGEST_MAX_TABS_PER_RUN for this run.
 */
function runIngest(options) {
  var opts = options || {};
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID', 'SOURCE_SPREADSHEET_ID']);

  // THE INTERLOCK, checked once and up front. applyIngestPlan_ asserts again
  // per tab, but failing here means a blocked run says so immediately instead
  // of reading the whole workbook first and then refusing.
  assertWritable_(cfg.MASTER_SHEET_NAME);

  return withLock_(function () {
    var now = new Date();
    var user = String(Session.getEffectiveUser().getEmail() || 'unknown');
    var done = opts.force ? {} : readIngestedTabIds_();

    var pending = listSourceTabs_().filter(function (sh) {
      if (opts.only) return normalize_(sh.getName()) === normalize_(opts.only);
      return !done[String(sh.getSheetId())];
    });

    // Apps Script kills a function at six minutes and each tab costs a full
    // re-read of a ~10,000-row master, so a first run over a term of weekly
    // tabs would die part-way. The ledger makes stopping safe: what was
    // applied is recorded, and re-running continues from there.
    //
    // The cap is REPORTED, never silent. A run that quietly did five of thirty
    // tabs and said "OK" reads exactly like a run that did all of them.
    var cap = Math.max(1, opts.maxTabs || cfg.INGEST_MAX_TABS_PER_RUN || 5);
    var tabs = pending.slice(0, cap);
    var deferred = pending.length - tabs.length;

    var totals = { tabs: 0, added: 0, updated: 0, stamped: 0, enrolStamped: 0,
                   keptOverBlank: 0, unchanged: 0, blank: 0, errors: 0 };
    var records = [];
    var ledger = [];
    var names = [];

    tabs.forEach(function (sheet) {
      var tab = sheet.getName();
      try {
        // Re-read per tab: the previous tab's writes are part of the state this
        // one must be planned against.
        var master = getMasterSheet_();
        var masterRows = readObjects_(master, [cfg.COL_STUDENT_ID]).rows;
        var sourceRows = readSourceTab_(sheet, cfg);
        var plan = computeIngestPlan_(sourceRows, masterRows, cfg);

        var written = applyIngestPlan_(plan, cfg, master);
        SpreadsheetApp.flush();   // land the writes before the next tab re-reads

        totals.tabs++;
        totals.added += written.added;
        totals.updated += plan.toUpdate.length;
        totals.stamped += written.stamped;
        totals.enrolStamped += plan.enrolStamps.length;
        totals.keptOverBlank += plan.keptOverBlank.length;
        totals.unchanged += plan.unchanged;
        totals.blank += plan.blank;
        names.push(tab);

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
        plan.enrolStamps.forEach(function (st) {
          records.push({
            Timestamp: now, Tab: tab, Action: 'ENROL_TYPE', StudentID: st._studentId,
            Detail: 'row ' + st._row + ': "' + st.from + '" -> "' + st.to + '" (follows SLBUS)'
          });
        });
        plan.priceStamps.forEach(function (st) {
          records.push({
            Timestamp: now, Tab: tab, Action: 'PRICE_STAMP', StudentID: st._studentId,
            Detail: 'row ' + st._row + ': ' + Object.keys(st.values).map(function (c) {
              return c + ' := "' + st.values[c] + '"';
            }).join('; ')
          });
        });
        plan.keptOverBlank.forEach(function (k) {
          records.push({
            Timestamp: now, Tab: tab, Action: 'BLANK_KEPT', StudentID: k._studentId,
            Detail: 'row ' + k._row + ': source blank for ' + k.fields.map(function (f) {
              return f.column + ' (master keeps "' + f.kept + '")';
            }).join('; ') + '. Not written — a blank is the absence of a value, not a value.'
          });
        });

        ledger.push({
          Timestamp: now, Tab: tab, SheetId: String(sheet.getSheetId()),
          Rows: sourceRows.length, Added: written.added, Updated: plan.toUpdate.length,
          PriceStamps: written.stamped, BlanksKept: plan.keptOverBlank.length, User: user
        });
      } catch (e) {
        // A tab that threw is NOT recorded as ingested, so fixing the file and
        // re-running picks it up. Later tabs still run: one malformed weekly
        // file must not hold back the rest of the term.
        totals.errors++;
        records.push({
          Timestamp: now, Tab: tab, Action: 'ERROR', StudentID: '', Detail: e.message
        });
        console.error('Ingest of tab "' + tab + '" failed: ' + e.message);
      }
    });

    // Age the roster. Judged against the MOST RECENT eligible tab(s) only --
    // never a union across the workbook, which contains everyone who was ever
    // enrolled and so can never identify a graduate at all. Advanced once per
    // run rather than once per tab: three tabs applied in one sitting is one
    // observation of who the registrar is currently sending, not three.
    var absence = null;
    if (tabs.length && !opts.only) {
      try {
        absence = advanceAbsenceStreaksFromCurrent_(cfg, now);
      } catch (e) {
        totals.errors++;
        records.push({ Timestamp: now, Tab: '(absence check)', Action: 'ERROR',
                       StudentID: '', Detail: e.message });
      }
    }

    appendRows_('IngestLog', INGEST_LOG_HEADERS, records);
    appendRows_(INGESTED_TABS, INGESTED_TABS_HEADERS, ledger);

    var summary = !tabs.length
      ? 'Ingest: nothing to do — every eligible registrar tab has already been ' +
        'applied (see ' + INGESTED_TABS + '). Run listIngestTabs() to see which ' +
        'tabs are eligible, or re-apply one deliberately with ' +
        'runIngest({ only: "<tab name>", force: true }).'
      : 'Ingest APPLIED to ' + cfg.MASTER_SHEET_NAME + ': ' +
        'add ' + totals.added + ', update ' + totals.updated +
        ', price stamps ' + totals.stamped +
        ', enrol stamps ' + totals.enrolStamped +
        ', blanks kept ' + totals.keptOverBlank +
        ', unchanged ' + totals.unchanged + ', blank IDs ' + totals.blank +
        ', errors ' + totals.errors +
        '\n  tab(s): ' + (names.join(', ') || '(none applied)') +
        (absence
          ? '\n  riding but absent from ' + absence.judgedAgainst + ': ' + absence.absent +
            ' of ' + absence.exportable + ' currently riding' +
            (absence.pct == null ? '' : ' (' + absence.pct + '%)') +
            (absence.excused ? '; ' + absence.excused +
              ' excused as recently added at the counter' : '') +
            '; ' + absence.notCurrent + ' now past ' + cfg.STALE_ROW_INGESTS +
            ' consecutive ingests and marked NOT_CURRENT_STUDENT'
          : '') +
        (deferred
          ? '\n  STOPPED SHORT: ' + deferred + ' eligible tab(s) not applied this run ' +
            '(INGEST_MAX_TABS_PER_RUN is ' + cap + '). Run runIngest() again to continue.'
          : '');

    console.log(summary);
    if (totals.errors) sendAlert_('Ingest had errors', summary, cfg);

    return { totals: totals, tabs: names, deferred: deferred,
             absence: absence, summary: summary };
  });
}

/**
 * Advance the absence streaks against the registrar's CURRENT file.
 *
 * "Current" is the last INGEST_CURRENT_TABS eligible tab(s) that actually
 * yielded student IDs. Tabs that parsed but produced none cannot testify: a
 * tab that failed to read would otherwise make the entire roster look departed
 * in one run.
 *
 * This is the only thing in the system that ages a row out. computeIngestPlan_
 * iterates the SOURCE, so a master row the registrar no longer sends is never
 * visited -- not updated, and, because the price stamp lives inside that loop,
 * never zeroed either. Without this a graduate keeps last term's SLBUS, keeps
 * their UPASSID, keeps Campus = TBAY, and rides indefinitely.
 *
 * It MARKS, it does not delete. Deleting the row would destroy the counter's
 * opt-in record and the card-replacement history, break every row number in
 * flight, and trip STUDENT_ROW_MISSING -- which this codebase treats as the
 * signature of an ingest having wiped rows, i.e. as an alarm. A returning
 * student's mark clears itself the moment the registrar sends them again.
 */
function advanceAbsenceStreaksFromCurrent_(cfg, now) {
  var wanted = Math.max(1, cfg.INGEST_CURRENT_TABS || 1);
  var idPair = cfg.SOURCE_COLUMN_MAP.filter(function (p) {
    return p.master === cfg.COL_STUDENT_ID;
  })[0];

  var withIds = [];
  listSourceTabs_().forEach(function (sheet) {
    var ids = {};
    var n = 0;
    try {
      readSourceTab_(sheet, cfg).forEach(function (r) {
        var id = normalizeStudentId_(field_(r, idPair.source));
        if (id && !ids[id]) { ids[id] = true; n++; }
      });
    } catch (e) {
      return;   // a tab that will not parse cannot testify to who is enrolled
    }
    if (n) withIds.push({ name: sheet.getName(), ids: ids });
  });

  if (!withIds.length) {
    throw new Error('No registrar tab yielded any student IDs, so absence cannot be ' +
      'judged. Refusing to age out a roster on the strength of a workbook that ' +
      'did not read.');
  }

  var current = withIds.slice(-wanted);
  var judgedAgainst = current.map(function (t) { return t.name; }).join(' + ');
  var sent = {};
  current.forEach(function (t) {
    Object.keys(t.ids).forEach(function (id) { sent[id] = true; });
  });

  var masterRows = readObjects_(getMasterSheet_(), [cfg.COL_STUDENT_ID]).rows;
  var byId = {};
  var exportable = 0;
  masterRows.forEach(function (m) {
    var id = normalizeStudentId_(field_(m, cfg.COL_STUDENT_ID));
    if (!id) return;
    byId[id] = m;
    if (wouldExport_(m, cfg)) exportable++;
  });

  // Only students who would CURRENTLY export. A row with no fee or no card is
  // already inactive, so ageing it out costs nobody a seat and tracking it is
  // pure noise -- 5585 rows against the 914 that actually matter.
  var absent = findAbsentFromSource_(sent, byId, cfg);

  // And never the students the counter added because the registrar had not
  // sent them yet. They are absent for exactly the reason they were added.
  var excused = recentlyAddedIds_(readManualAdditions_(), now, cfg.MANUAL_ADD_GRACE_DAYS);
  var excusedCount = 0;
  absent = absent.filter(function (a) {
    if (!excused[a.studentId]) return true;
    excusedCount++;
    return false;
  });

  // And refuse outright when too many are missing at once: that is a partial
  // file, not a graduating class. Throws; runIngest reports and alerts.
  var rate = assertAbsenceRateAcceptable_(absent.length, exportable, cfg);

  var rows = advanceAbsenceStreaks_(readAbsenceStreaks_(),
    absent.map(function (a) { return a.studentId; }), now, judgedAgainst);

  // Replaced wholesale, not appended: this tab reports the CURRENT streak, and
  // a student who has come back must disappear from it rather than sit there
  // beside their own correction.
  replaceRows_(ABSENCE_STREAK, ABSENCE_STREAK_HEADERS, rows);

  return {
    judgedAgainst: judgedAgainst,
    absent: rows.length,
    excused: excusedCount,
    exportable: exportable,
    pct: rate.checked ? Number(rate.pct.toFixed(1)) : null,
    notCurrent: Object.keys(notCurrentIdsFrom_(rows, cfg.STALE_ROW_INGESTS)).length
  };
}
