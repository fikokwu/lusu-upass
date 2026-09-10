/**
 * Staff web app — server side.
 *
 * What the counter needs, in order of how often they will need it:
 *   1. The worklist. Who has paid and cannot ride (33 students today). This is
 *      the reason the project exists, and it works right now, read-only.
 *   2. Lookup. A student at the desk asks why their card does not work; the
 *      answer is the reason codes the activation engine already records.
 *   3. Assignment. Recording a badge against a student.
 *
 * (3) writes to UPass_Master_list and is therefore BLOCKED until Phase 5 by the
 * same interlock as everything else. That is deliberate and the UI says so
 * plainly rather than hiding the button: an app that appears to assign a badge
 * while the legacy script is still the thing PIM reads would send staff away
 * believing a student was sorted when nothing had changed. There is no parallel
 * write path to reconcile later — at cutover the same button starts working.
 */

var STAFF_SEARCH_LIMIT_ = 50;

/**
 * Authorise the caller. Pure so the fail-closed behaviour is directly testable.
 *
 * A web app deployed with domain access is reachable by every account in the
 * domain — students included — so this allowlist, not the deployment setting,
 * is what makes the app staff-only. An empty list therefore authorises NOBODY:
 * a misconfiguration must lock staff out, never let students in.
 */
function assertStaff_(email, cfg) {
  var allow = (cfg.STAFF_EMAILS || []).map(function (e) {
    return String(e).trim().toLowerCase();
  }).filter(String);

  if (!allow.length) {
    throw new Error(
      'BLOCKED: STAFF_EMAILS is empty, so nobody is authorised. This app is ' +
      'reachable by every account in the domain, so an empty list locks it ' +
      'rather than opening it. Set STAFF_EMAILS in Script Properties.'
    );
  }

  var me = String(email == null ? '' : email).trim().toLowerCase();
  if (!me) {
    throw new Error(
      'Could not identify you. Sign in with your Lakehead account, and check ' +
      'the deployment is set to execute as the accessing user.'
    );
  }
  if (allow.indexOf(me) === -1) {
    throw new Error(me + ' is not on the U-Pass staff list. Ask an administrator to add you.');
  }
  return me;
}

function currentStaff_() {
  return assertStaff_(Session.getActiveUser().getEmail(), CONFIG_());
}

/**
 * Find students by ID or by name. Pure.
 *
 * A query containing digits is treated as a student ID and matched exactly
 * after normalisation, so '0002348' and '2348' both find the one student. Any
 * other query is a case-insensitive name substring.
 *
 * Results are capped, and the cap is REPORTED. A silently truncated list at a
 * service counter means someone gets told "you are not in the system".
 */
function staffSearchRows_(rows, query, cfg) {
  var q = String(query == null ? '' : query).trim();
  if (!q) return { matches: [], truncated: false, total: 0 };

  var hits;
  if (/\d/.test(q)) {
    var wanted = normalizeStudentId_(q);
    hits = rows.filter(function (r) {
      return normalizeStudentId_(field_(r, cfg.COL_STUDENT_ID)) === wanted;
    });
  } else {
    var needle = q.toLowerCase();
    hits = rows.filter(function (r) {
      var name = String(field_(r, cfg.COL_FIRST_NAME) || '') + ' ' +
                 String(field_(r, cfg.COL_LAST_NAME) || '');
      return name.toLowerCase().indexOf(needle) !== -1;
    });
  }

  return {
    matches: hits.slice(0, STAFF_SEARCH_LIMIT_),
    truncated: hits.length > STAFF_SEARCH_LIMIT_,
    total: hits.length
  };
}

/**
 * Everything the counter needs about one student, in one object. Pure.
 *
 * Reasons come from the activation engine rather than being re-derived here, so
 * what a staff member is told matches exactly what the export will do.
 */
function describeStudent_(row, cfg) {
  var d = activationDecision_(row, cfg);
  var fees = {};
  cfg.QUALIFYING_FEE_COLUMNS.forEach(function (c) {
    fees[c] = { raw: String(field_(row, c) == null ? '' : field_(row, c)), value: parseMoney_(field_(row, c)) };
  });

  return {
    studentId: d.studentId,
    rawStudentId: String(field_(row, cfg.COL_STUDENT_ID) == null ? '' : field_(row, cfg.COL_STUDENT_ID)),
    firstName: String(field_(row, cfg.COL_FIRST_NAME) || ''),
    lastName: String(field_(row, cfg.COL_LAST_NAME) || ''),
    campus: d.campus,
    status: String(field_(row, cfg.COL_STATUS) || ''),
    level: String(field_(row, cfg.COL_LEVEL) || ''),
    statusLabel: codeLabel_(field_(row, cfg.COL_STATUS), cfg.STUDENT_STATUSES),
    levelLabel: codeLabel_(field_(row, cfg.COL_LEVEL), cfg.STUDENT_LEVELS),
    badgeId: d.badgeId,
    replacements: parseMoney_(field_(row, cfg.COL_REPLACEMENTS)),
    optInFee: parseMoney_(field_(row, cfg.COL_OPTIN_FEE)),
    enrolType: String(field_(row, cfg.COL_ENROL_TYPE) || ''),
    // The levy is the registrar's and is re-stamped every ingest, so the
    // counter can neither grant nor reverse it. The page uses this to show
    // "on the registrar levy" instead of an opt-out button that would be
    // silently undone within the week.
    onRegistrarLevy: isNonZeroFee_(field_(row, cfg.COL_SLBUS)),
    optedOut: enrolMatches_(field_(row, cfg.COL_ENROL_TYPE), cfg.ENROL_OPTED_OUT),
    entitlement: (cfg.ENROL_MANUAL_VALUES || []).filter(function (v) {
      return enrolMatches_(field_(row, cfg.COL_ENROL_TYPE), [v]);
    })[0] || '',
    manualEnrolTypes: cfg.ENROL_MANUAL_VALUES || [],
    fees: fees,
    paid: d.paid,
    active: d.active,
    reasons: d.reasons,
    // The code stays -- it is how the counter and a student name the same
    // problem -- but it is carried alongside plain English rather than being
    // the only thing shown. 'NO_QUALIFYING_FEE' at a service desk reads as a
    // verdict on the student; "Bus fee not applied" reads as a fixable state.
    reasonText: d.reasons.map(reasonText_),
    row: d._row
  };
}

/**
 * Check an assignment before anything is written. Pure.
 *
 * The important case is the second one: a badge already recorded against
 * someone else. PIM keys on the credential rather than on a person, so
 * assigning one card to two students hands the second student's access to the
 * first — and the export deduplicates, so it would never show up as an error.
 */
function validateBadgeAssignment_(studentId, badgeId, rows, cfg, conflictRow) {
  var id = normalizeStudentId_(studentId);

  // Typed or scanned, the value goes through the same cleanup. A reader that
  // emits the full facility-code-plus-card credential would otherwise store a
  // number the export turns into a credential Transit refuses.
  var scanned = normaliseScannedBadge_(badgeId, cfg.FACILITY_CODES,
    cfg.MIN_BADGE_DIGITS, cfg.MAX_BADGE_DIGITS);
  var badge = scanned.badgeId;

  if (!id) throw new Error('No student ID given.');

  if (!isPlausibleBadgeId_(badge, cfg.MIN_BADGE_DIGITS, cfg.MAX_BADGE_DIGITS)) {
    throw new Error(
      'Card "' + String(badgeId == null ? '' : badgeId).trim() + '" is not ' +
      cfg.MIN_BADGE_DIGITS + '-' + cfg.MAX_BADGE_DIGITS + ' digits' +
      (badge && badge !== String(badgeId).trim() ? ' (read as "' + badge + '")' : '') +
      '. The export would reject it, so it is refused here instead of failing ' +
      'silently later.' +
      (scanned.notes.length ? ' Your reader ' + scanned.notes.join('; ') + '.' : '') +
      ' Try scanning again, or type the number printed on the card.'
    );
  }

  // The caller decides HOW it found these -- the whole sheet in a test, an
  // index lookup at the counter -- and this decides what they mean.
  var target = null;
  var conflict = conflictRow || null;
  rows.forEach(function (r) {
    var rid = normalizeStudentId_(field_(r, cfg.COL_STUDENT_ID));
    if (rid === id && !target) target = r;
    if (conflictRow === undefined) {
      var rb = String(field_(r, cfg.COL_BADGE_ID) == null ? '' : field_(r, cfg.COL_BADGE_ID)).trim();
      if (rb === badge && rid !== id && !conflict) conflict = r;
    }
  });

  if (!target) throw new Error('Student ' + id + ' is not in the master list.');

  if (conflict) {
    throw new Error(
      'Badge ' + badge + ' is already recorded against student ' +
      normalizeStudentId_(field_(conflict, cfg.COL_STUDENT_ID)) + ' (row ' + conflict._row +
      '). Two students cannot share one card — the export would give that ' +
      'credential to whichever row comes first.'
    );
  }

  var previous = String(field_(target, cfg.COL_BADGE_ID) == null ? '' : field_(target, cfg.COL_BADGE_ID)).trim();

  if (previous === badge) {
    throw new Error(
      'Student ' + id + ' already holds card ' + badge + '. Nothing to do — and ' +
      'recording it again would count as a replacement they never had.'
    );
  }

  // A REPLACEMENT supersedes a different card that already worked; a first
  // issue does not. Counting both the same would make the replacement figure
  // useless -- it would just be "number of times anyone touched this row".
  var isReplacement = previous !== '';

  return {
    row: target._row, studentId: id, badgeId: badge, previousBadgeId: previous,
    scanNotes: scanned.notes,
    isReplacement: isReplacement,
    replacements: parseMoney_(field_(target, cfg.COL_REPLACEMENTS)) + (isReplacement ? 1 : 0)
  };
}

/**
 * Render the replacement count in the vocabulary the column actually uses. Pure.
 *
 * That column is a validation list -- NA, RP 1, RP 2, RP 3 -- and setValue()
 * ignores validation, so the previous bare integer wrote 2 over 'RP 1' and 1
 * over 'NA' and left the cell out-of-list with nothing reporting it.
 *
 * Counts past the list's RP 3 still render as 'RP 4'. Capping at 3 would
 * under-report a replacement that genuinely happened, and the count is the
 * whole point of the column; an out-of-list value is at least visible and
 * prompts somebody to extend the dropdown.
 *
 * parseMoney_ reads every one of these back to the same number, which is what
 * the count carrying forward depends on.
 */
function formatReplacements_(count, cfg) {
  var n = Number(count) || 0;
  if (n <= 0) return (cfg && cfg.REPLACEMENTS_ZERO_TEXT) || 'NA';
  return ((cfg && cfg.REPLACEMENTS_PREFIX) || 'RP ') + n;
}

// --- Server endpoints called by the page ----------------------------------

/** Header state: who am I, is the interlock on, what did the last export do. */
function staffStatus() {
  var email = currentStaff_();
  var cfg = CONFIG_();
  var out = {
    email: email,
    masterWriteEnabled: MASTER_WRITE_ENABLED,
    masterSheet: cfg.MASTER_SHEET_NAME,
    // The page frames its own deployment for the service-area map, so it needs
    // to know where it is. Hardcoding the URL would break on every redeploy
    // that mints a new one.
    webAppUrl: '',
    // For the add-student form's dropdowns, so the page and the validator can
    // never disagree about what a real value is. Statuses and levels go as
    // code/label pairs because 'F' and 'UG' mean nothing to somebody who
    // started last week, and the counter is read by both.
    campuses: cfg.KNOWN_CAMPUSES || [],
    statuses: cfg.STUDENT_STATUSES || [],
    levels: cfg.STUDENT_LEVELS || [],
    lastExport: null
  };
  try {
    out.webAppUrl = ScriptApp.getService().getUrl() || '';
  } catch (e) {
    // Only costs the service-area tab, so it must not take the app down with it.
    out.webAppUrl = '';
  }

  var ss = getSpreadsheet_();
  var hist = ss.getSheetByName('ExportHistory');
  if (hist && hist.getLastRow() > 1) {
    var rows = readObjects_(hist, EXPORT_HISTORY_HEADERS).rows;
    var last = rows[rows.length - 1];
    out.lastExport = {
      timestamp: String(field_(last, 'Timestamp')),
      activeStudents: field_(last, 'ActiveStudents'),
      tokens: field_(last, 'Tokens'),
      status: String(field_(last, 'Status')),
      notes: String(field_(last, 'Notes'))
    };
  }
  return out;
}

/**
 * The worklist: students who have paid and cannot ride.
 *
 * Read straight from the master so it is current, rather than from the last
 * data-quality scan — somebody standing at the counter has usually just been
 * dealt with, and a stale list sends them away again.
 */
function staffWorklist() {
  currentStaff_();
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);
  var read = readObjects_(getMasterSheet_(), [cfg.COL_STUDENT_ID, cfg.COL_BADGE_ID, cfg.COL_CAMPUS]);

  // The card office's badges live in our BadgeFeed tab until cutover, so the
  // master's UPASSID column is not the whole truth. Without this overlay a
  // student whose card arrived by email reads as NO_BADGE and appears on the
  // "needs a card" list -- and staff send them away to collect one they are
  // already carrying, while the export has them active.
  var rows = applyNotCurrentOverlay_(
    applyBadgeFeedOverlay_(read.rows, readEffectiveBadges_(), cfg).rows,
    readNotCurrentIds_(), cfg).rows;

  var queues = { paidNoBadge: [], blankCampusPaid: [], optedOut: [], notCurrent: [] };
  var totals = { rows: 0, active: 0 };

  rows.forEach(function (r) {
    var d = describeStudent_(r, cfg);
    if (!d.studentId) return;
    totals.rows++;
    if (d.active) { totals.active++; return; }

    // COMPACT rows, not the full describeStudent_ object. The paid-no-card
    // queue is 2186 students against a 13,975-row master, and shipping the
    // whole description of each would be megabytes over google.script.run for
    // a list that only ever shows a name and a campus. Full detail is one
    // click away through staffLookup.
    var brief = {
      studentId: d.studentId,
      name: (d.firstName + ' ' + d.lastName).trim(),
      campus: d.campus,
      enrolType: d.enrolType,
      // What kind of student, at a glance. A part-time graduate and a
      // full-time undergraduate get handled differently at the counter, and
      // opening each record to find out is what makes a queue slow.
      studentType: [
        codeLabel_(d.status, cfg.STUDENT_STATUSES),
        codeLabel_(d.level, cfg.STUDENT_LEVELS)
      ].filter(String).join(' · '),
      row: d.row
    };

    var isTbay = cfg.EXPORT_CAMPUSES.indexOf(d.campus) !== -1;

    if (d.reasons.indexOf(INACTIVE_REASONS.NOT_CURRENT_STUDENT) !== -1) {
      queues.notCurrent.push(brief);
    } else if (d.reasons.indexOf(INACTIVE_REASONS.OPTED_OUT) !== -1) {
      queues.optedOut.push(brief);
    } else if (d.paid && d.reasons.indexOf(INACTIVE_REASONS.NO_BADGE) !== -1 && isTbay) {
      queues.paidNoBadge.push(brief);
    } else if (d.paid && d.reasons.indexOf(INACTIVE_REASONS.CAMPUS_BLANK) !== -1) {
      // Paid, but nobody knows which campus — so eligibility cannot be decided
      // at all. A different job from "needs a card", hence a separate list.
      queues.blankCampusPaid.push(brief);
    }
  });

  // Sorted by name so the same student is in the same place between visits.
  Object.keys(queues).forEach(function (k) {
    queues[k].sort(function (a, b) { return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0); });
  });

  return {
    queues: queues,
    counts: {
      paidNoBadge: queues.paidNoBadge.length,
      blankCampusPaid: queues.blankCampusPaid.length,
      optedOut: queues.optedOut.length,
      notCurrent: queues.notCurrent.length
    },
    totals: totals
  };
}

/**
 * Badge feed health.
 *
 * The feed is now the pipeline's main input, and before this the only way to
 * tell whether it had arrived was to open a spreadsheet tab or wait for an
 * alert email. Staff at a counter will not do either.
 */
function staffBadgeFeed() {
  currentStaff_();
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);
  var sheet = getSpreadsheet_().getSheetByName('InboxFiles');
  var rows = (sheet && sheet.getLastRow() > 1)
    ? readObjects_(sheet, INBOX_FILES_HEADERS).rows
    : [];
  return summariseInboxHistory_(rows, readBadgeFeedEntries_().length, new Date(), cfg);
}

/** Look a student up by ID or name. */
/**
 * Find a student for the counter.
 *
 * Reads the identity columns ONLY to find the match, then pulls the full rows
 * for the handful that matched. The master is 14,000 rows by 12 columns and
 * fetching all of it took 2.3 seconds of a 5-second search, to answer a
 * question that needs three columns -- and at a counter that number is almost
 * always a student number matching exactly one row.
 *
 * Student ID, First Name and Last Name are adjacent (columns 1-3), so the
 * narrow read is one contiguous range and still one round trip.
 *
 * The overlays run on the MATCHES, not on the sheet. They only touch the badge
 * column and a not-current flag, neither of which the search matches on, so
 * applying them after filtering is the same answer for a fraction of the work.
 */
function staffLookup(query) {
  var t = [], whole = Date.now(), mark = function (label, fn) {
    var t0 = Date.now(); var out = fn(); t.push(label + ' ' + (Date.now() - t0)); return out;
  };

  mark('auth', function () { return currentStaff_(); });
  var cfg = mark('config', function () {
    return requireConfig_(['MASTER_SPREADSHEET_ID']);
  });

  var q = String(query == null ? '' : query).trim();
  if (!q) return { matches: [], truncated: false, total: 0 };

  var master = mark('open', function () { return getMasterSheet_(); });
  var found = mark('find', function () { return findMasterRows_(master, q, cfg); });
  if (!found.rows.length) {
    console.log('staffLookup ' + (Date.now() - whole) + 'ms (no match) — ' + t.join(', '));
    return { matches: [], truncated: found.truncated, total: found.total };
  }

  var badges = mark('badges', function () { return cachedEffectiveBadges_(); });
  var absent = mark('absence', function () { return readNotCurrentIds_(); });

  // Only now, and only for what matched.
  var rows = mark('overlay', function () {
    return applyNotCurrentOverlay_(
      applyBadgeFeedOverlay_(found.rows, badges, cfg).rows, absent, cfg).rows;
  });
  var out = mark('describe', function () {
    return rows.map(function (r) { return describeStudent_(r, cfg); });
  });

  console.log('staffLookup ' + (Date.now() - whole) + 'ms — ' + t.join(', ') +
    ' (' + found.total + ' match)');

  return { matches: out, truncated: found.truncated, total: found.total };
}

var BADGE_MAP_KEY_ = 'upass.badgemap';
var BADGE_MAP_TTL_ = 900;

/**
 * The card each student holds, cached.
 *
 * readEffectiveBadges_ reads every BadgeFeed row -- 1,749ms of a 3,162ms search
 * -- to answer a question about one student. Same shape of problem as the
 * search index and the same answer.
 *
 * Unlike the index this one IS the answer rather than a pointer to it, so it is
 * dropped by everything that changes a card: the counter assigning one, and the
 * feed ingest landing a file. A stale entry here would show an old card number,
 * so the invalidation is the correctness guarantee and not just an optimisation.
 */
function cachedEffectiveBadges_() {
  var cache = CacheService.getScriptCache();
  try {
    var head = cache.get(BADGE_MAP_KEY_ + '.meta');
    if (head) {
      var n = JSON.parse(head).chunks;
      var keys = [];
      for (var i = 0; i < n; i++) keys.push(BADGE_MAP_KEY_ + '.' + i);
      var got = cache.getAll(keys);
      var pairs = [];
      var complete = true;
      for (var j = 0; j < n; j++) {
        var part = got[BADGE_MAP_KEY_ + '.' + j];
        if (!part) { complete = false; break; }
        pairs = pairs.concat(JSON.parse(part));
      }
      if (complete) {
        var out = {};
        pairs.forEach(function (p) { out[p[0]] = p[1]; });
        return out;
      }
    }
  } catch (e) {
    console.warn('Badge map cache unreadable: ' + e.message);
  }

  var byId = readEffectiveBadges_();
  try {
    var flat = Object.keys(byId).map(function (k) { return [k, byId[k]]; });
    var parts = chunk_(flat, 3000);
    var put = {};
    parts.forEach(function (p, i) { put[BADGE_MAP_KEY_ + '.' + i] = JSON.stringify(p); });
    cache.putAll(put, BADGE_MAP_TTL_);
    cache.put(BADGE_MAP_KEY_ + '.meta',
      JSON.stringify({ chunks: parts.length }), BADGE_MAP_TTL_);
  } catch (e) {
    console.warn('Badge map not cached: ' + e.message);
  }
  return byId;
}

function invalidateBadgeMap_() {
  try {
    var cache = CacheService.getScriptCache();
    var head = cache.get(BADGE_MAP_KEY_ + '.meta');
    var keys = [BADGE_MAP_KEY_ + '.meta'];
    if (head) {
      var n = JSON.parse(head).chunks;
      for (var i = 0; i < n; i++) keys.push(BADGE_MAP_KEY_ + '.' + i);
    }
    cache.removeAll(keys);
  } catch (e) {
    console.warn('Could not clear the badge map: ' + e.message);
  }
}

var SEARCH_INDEX_PREFIX_ = 'upass.searchindex.';
var SEARCH_INDEX_TTL_ = 900;          // 15 minutes
var SEARCH_INDEX_ROWS_PER_KEY_ = 2000;

/**
 * The identity columns, cached, because the sheet is slow PER ROW.
 *
 * Measured on the live master: 170,000 cells took 2,283ms and 42,600 cells took
 * 2,000ms. Four times less data, same time -- Sheets serialises per row, so
 * narrowing the columns bought nothing and the only way to make a search fast
 * is to stop reading fourteen thousand rows to find one.
 *
 * STALENESS CANNOT PRODUCE A WRONG ANSWER. The index only says which row to
 * look at; the row itself is always read fresh, and the caller re-checks that
 * the student ID there is the one it went looking for. A stale index therefore
 * causes a miss and a re-read, never somebody else's record.
 */
function readSearchIndex_(sheet, cfg) {
  var cache = CacheService.getScriptCache();
  var head = cache.get(SEARCH_INDEX_PREFIX_ + 'meta');
  if (head) {
    var meta = JSON.parse(head);
    var keys = [];
    for (var k = 0; k < meta.chunks; k++) keys.push(SEARCH_INDEX_PREFIX_ + k);
    var got = cache.getAll(keys);
    var all = [];
    var complete = true;
    for (var j = 0; j < meta.chunks; j++) {
      var part = got[SEARCH_INDEX_PREFIX_ + j];
      if (!part) { complete = false; break; }
      all = all.concat(JSON.parse(part));
    }
    // A chunk can expire on its own, and half an index is worse than none.
    // The column map rides along, so a match does not need a second round
    // trip just to re-read the header row it already knows.
    if (complete) return { rows: all, from: meta.from, map: meta.map, cached: true };
  }
  return buildSearchIndex_(sheet, cfg, cache);
}

function buildSearchIndex_(sheet, cfg, cache) {
  var map = getColumnMap_(sheet, [cfg.COL_STUDENT_ID, cfg.COL_FIRST_NAME,
                                  cfg.COL_LAST_NAME, cfg.COL_BADGE_ID]);
  var idCol = map[normalize_(cfg.COL_STUDENT_ID)];
  var firstCol = map[normalize_(cfg.COL_FIRST_NAME)];
  var lastCol = map[normalize_(cfg.COL_LAST_NAME)];
  var badgeCol = map[normalize_(cfg.COL_BADGE_ID)];
  // The card is in here so the duplicate-card guard can be answered without a
  // second pass over the sheet. It widens the range to the whole row, which
  // costs nothing: the read is priced per ROW, which is the entire finding
  // this cache exists because of.
  var from = Math.min(idCol, firstCol, lastCol, badgeCol);
  var to = Math.max(idCol, firstCol, lastCol, badgeCol);

  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return { rows: [], from: from, map: map, cached: false };

  var narrow = sheet.getRange(2, from, lastRow - 1, to - from + 1).getValues();
  // [id, first, last] per row, positional to keep the cached payload small --
  // a keyed object roughly triples it and CacheService caps a key at 100KB.
  var rows = narrow.map(function (r) {
    return [String(r[idCol - from]), String(r[firstCol - from]),
            String(r[lastCol - from]), String(r[badgeCol - from]).trim()];
  });

  try {
    var parts = chunk_(rows, SEARCH_INDEX_ROWS_PER_KEY_);
    var put = {};
    parts.forEach(function (p, i) { put[SEARCH_INDEX_PREFIX_ + i] = JSON.stringify(p); });
    cache.putAll(put, SEARCH_INDEX_TTL_);
    cache.put(SEARCH_INDEX_PREFIX_ + 'meta',
      JSON.stringify({ chunks: parts.length, from: from, map: map }),
      SEARCH_INDEX_TTL_);
  } catch (e) {
    // A cache that refuses to store is a slow search, not a broken one.
    console.warn('Search index not cached: ' + e.message);
  }

  return { rows: rows, from: from, map: map, cached: false };
}

/**
 * Drop the cached index. Called after anything that adds or moves a master row.
 *
 * Cheap insurance rather than the correctness guarantee -- that is the
 * re-check in findMasterRows_. Missing a call here costs a stale miss and a
 * re-read, not a wrong record.
 */
function invalidateSearchIndex_() {
  try {
    var cache = CacheService.getScriptCache();
    var meta = cache.get(SEARCH_INDEX_PREFIX_ + 'meta');
    var keys = [SEARCH_INDEX_PREFIX_ + 'meta'];
    if (meta) {
      var n = JSON.parse(meta).chunks;
      for (var i = 0; i < n; i++) keys.push(SEARCH_INDEX_PREFIX_ + i);
    }
    cache.removeAll(keys);
  } catch (e) {
    console.warn('Could not clear the search index: ' + e.message);
  }
}

/**
 * Row objects for the students matching a counter query.
 *
 * Two reads: the identity columns to decide WHICH rows, then those rows in one
 * range. The second read spans min to max of the matches, which for a student
 * number is a single row and for a name is a handful -- and is still one round
 * trip rather than fifty.
 */
function findMasterRows_(sheet, query, cfg) {
  var t0 = Date.now();
  var index = readSearchIndex_(sheet, cfg);
  var tIndex = Date.now() - t0;
  if (!index.rows.length) return { rows: [], truncated: false, total: 0 };

  var idKey = normalize_(cfg.COL_STUDENT_ID);
  var firstKey = normalize_(cfg.COL_FIRST_NAME);
  var lastKey = normalize_(cfg.COL_LAST_NAME);
  var slim = index.rows.map(function (r, i) {
    var o = { _row: i + 2 };
    o[idKey] = r[0]; o[firstKey] = r[1]; o[lastKey] = r[2];
    return o;
  });

  // One matcher, wherever the rows came from.
  var found = staffSearchRows_(slim, query, cfg);
  var hitRows = found.matches.map(function (r) { return r._row; });
  if (!hitRows.length) {
    console.log('  findMasterRows_ — index ' + tIndex + 'ms' +
      (index.cached ? ' (cached)' : ' (rebuilt)') + ', no match');
    return { rows: [], truncated: false, total: 0 };
  }

  var t1 = Date.now();
  var map = index.map;
  var width = 0;
  Object.keys(map).forEach(function (k) { if (map[k] > width) width = map[k]; });
  var top = hitRows[0], bottom = hitRows[hitRows.length - 1];
  var block = sheet.getRange(top, 1, bottom - top + 1, width).getValues();
  var keys = Object.keys(map);

  var rows = hitRows.map(function (rowNum) {
    var raw = block[rowNum - top];
    var obj = { _row: rowNum };
    keys.forEach(function (k) { obj[k] = raw[map[k] - 1]; });
    return obj;
  });

  // THE RE-CHECK that makes a cached index safe. Rows move when the ingest
  // appends or somebody sorts the sheet, and an index pointing at the wrong row
  // would otherwise show one student another's record. Verified against the
  // sheet itself; a single mismatch throws the index away and reads again.
  var stale = rows.some(function (r, i) {
    return normalizeStudentId_(field_(r, cfg.COL_STUDENT_ID)) !==
           normalizeStudentId_(found.matches[i][idKey]);
  });
  if (stale && index.cached) {
    console.warn('Search index was stale — rebuilding and retrying.');
    invalidateSearchIndex_();
    return findMasterRows_(sheet, query, cfg);
  }

  console.log('  findMasterRows_ — index ' + tIndex + 'ms' +
    (index.cached ? ' (cached)' : ' (rebuilt)') + ', rows ' + (Date.now() - t1) + 'ms');

  return { rows: rows, map: map, truncated: found.truncated, total: found.total };
}

/**
 * Who else already holds this card. Returns null when nobody does.
 *
 * THE GUARD BETWEEN ONE STUDENT AND ANOTHER'S ACCESS, so read what it can and
 * cannot promise. The index proposes a candidate; the candidate's row is then
 * read FRESH and re-checked, so a false accusation is impossible -- nobody is
 * ever refused a card over a stale cache.
 *
 * A false negative is possible in one narrow case: a card assigned to somebody
 * else in the last few minutes by a path that failed to drop the index. Every
 * path that writes a card does drop it, and computeActivation_'s DUPLICATE_BADGE
 * plus the data-quality scan both still catch it afterwards -- this is the
 * first of three, not the only one.
 */
function findBadgeHolder_(sheet, badge, exceptId, cfg) {
  var wanted = String(badge == null ? '' : badge).trim();
  if (!wanted) return null;

  var index = readSearchIndex_(sheet, cfg);
  var want = normalizeStudentId_(exceptId);

  for (var i = 0; i < index.rows.length; i++) {
    if (index.rows[i][3] !== wanted) continue;
    if (normalizeStudentId_(index.rows[i][0]) === want) continue;

    // Confirm against the sheet before refusing anybody.
    var rowNum = i + 2;
    var width = 0;
    Object.keys(index.map).forEach(function (k) {
      if (index.map[k] > width) width = index.map[k];
    });
    var raw = sheet.getRange(rowNum, 1, 1, width).getValues()[0];
    var obj = { _row: rowNum };
    Object.keys(index.map).forEach(function (k) { obj[k] = raw[index.map[k] - 1]; });

    var stillHolds =
      String(field_(obj, cfg.COL_BADGE_ID) == null ? '' : field_(obj, cfg.COL_BADGE_ID)).trim() === wanted &&
      normalizeStudentId_(field_(obj, cfg.COL_STUDENT_ID)) !== want;
    if (stillHolds) return obj;
  }
  return null;
}


/**
 * Record a badge against a student.
 *
 * WRITES THE LIVE MASTER. This was blocked until Phase 5, and Phase 5 has
 * happened: MASTER_WRITE_ENABLED is true and WRITE_TARGET_SPREADSHEET_ID names
 * the live U-Pass List, so assertWritable_ passes and the card lands. It
 * reaches Transit at the next hourly pipeline run.
 */
function staffAssignBadge(studentId, badgeId) {
  var email = currentStaff_();
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);

  return withLock_(function () {
    var master = getMasterSheet_();
    // One student, not fourteen thousand. The row comes back fresh and
    // re-checked; see findMasterRows_.
    var found = findMasterRows_(master, String(studentId), cfg);
    var read = { map: found.map };

    // Still validated against master ⊕ feed, so the duplicate guard sees cards
    // issued by the card office too — assigning one already in the feed would
    // otherwise pass and hand one student's access to another.
    var rows = applyBadgeFeedOverlay_(found.rows, cachedEffectiveBadges_(), cfg).rows;

    var scannedBadge = normaliseScannedBadge_(badgeId, cfg.FACILITY_CODES,
      cfg.MIN_BADGE_DIGITS, cfg.MAX_BADGE_DIGITS).badgeId;
    var conflict = findBadgeHolder_(master, scannedBadge, studentId, cfg);

    var plan = validateBadgeAssignment_(studentId, badgeId, rows, cfg, conflict);

    // THE INTERLOCK. Everything above this line is a read.
    assertWritable_(cfg.MASTER_SHEET_NAME);

    var now = new Date();
    master.getRange(plan.row, col_(read.map, cfg.COL_BADGE_ID)).setValue(plan.badgeId);

    // Bind Replacements by name and only if the column exists. It is not in
    // the required list on purpose: a copy of the master made before the
    // column was added must still be able to assign a card, rather than
    // refusing at the counter over a bookkeeping figure.
    var replacementsCol = read.map[normalize_(cfg.COL_REPLACEMENTS)];
    if (plan.isReplacement && replacementsCol) {
      // In the column's own vocabulary, not as a bare number. See
      // formatReplacements_: this cell is a validation list and setValue()
      // does not respect it.
      master.getRange(plan.row, replacementsCol)
        .setValue(formatReplacements_(plan.replacements, cfg));
    } else if (plan.isReplacement) {
      // Onto scanNotes, which the page already renders. This used to be set on
      // its own key that nothing read, so the one case it exists to report --
      // the count silently not being kept -- was invisible at the counter.
      plan.scanNotes = (plan.scanNotes || []).concat([
        'assigned the card, but there is no "' + cfg.COL_REPLACEMENTS + '" column in ' +
        cfg.MASTER_SHEET_NAME + ', so the replacement count was not updated ' +
        '(the ' + BADGE_ASSIGNMENTS + ' tab still records it)'
      ]);
    }

    // Two records, deliberately. AuditLog is "who did what", read when
    // something looks wrong. BadgeAssignments is the counter's badge record,
    // read by mergeBadgeSources_ every activation run to decide whether this
    // assignment or the card office's file is the more recent word on this
    // student's card -- so it needs its own timestamped row per assignment,
    // not a prose Detail string.
    // The card just changed, so the cached map is wrong until this clears it.
    invalidateBadgeMap_();

    appendRows_(BADGE_ASSIGNMENTS, BADGE_ASSIGNMENT_HEADERS, [{
      AssignedAt: now, StudentID: plan.studentId, BadgeID: plan.badgeId,
      PreviousBadgeID: plan.previousBadgeId,
      Replacement: plan.isReplacement, User: email
    }]);

    appendRows_('AuditLog', ['Timestamp', 'User', 'Action', 'StudentID', 'Detail'], [{
      Timestamp: now, User: email,
      Action: plan.isReplacement ? 'REPLACE_BADGE' : 'ASSIGN_BADGE',
      StudentID: plan.studentId,
      Detail: 'row ' + plan.row + ': badge "' + plan.previousBadgeId + '" -> "' +
        plan.badgeId + '"' +
        (plan.isReplacement ? ' (replacement #' + plan.replacements + ')' : ' (first card)')
    }]);

    return plan;
  });
}

/**
 * One student's card history: every replacement, most recent first.
 *
 * The Replacements column is a running total and answers "how many", which is
 * the question a fee or a limit would turn on. It cannot answer "when", or
 * "who issued it", or "what was the number before" -- and those are what get
 * asked when a student says they have been through three cards this term.
 */
function staffBadgeHistory(studentId) {
  currentStaff_();
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);
  var id = normalizeStudentId_(studentId);
  if (!id) return { studentId: '', assignments: [], replacements: 0 };

  var mine = readBadgeAssignmentRows_().filter(function (a) {
    return normalizeStudentId_(a.studentId) === id;
  });
  mine.sort(function (a, b) { return toTime_(b.assignedAt) - toTime_(a.assignedAt); });

  return {
    studentId: id,
    replacements: mine.filter(function (a) { return a.replacement; }).length,
    assignments: mine.map(function (a) {
      return {
        assignedAt: String(a.assignedAt), badgeId: a.badgeId,
        previousBadgeId: a.previousBadgeId,
        replacement: a.replacement, user: a.user
      };
    })
  };
}


// --- Adding a student the registrar has not sent yet ----------------------

/**
 * Students added at the counter, before the registrar's file caught up.
 *
 * Its own tab rather than a column on the master, for two reasons. The master
 * is a mirror of Colleague and a row's provenance is not something Colleague
 * has an opinion about; and this list has to be readable by the absence check,
 * which runs nowhere near the staff app.
 */
var MANUAL_ADDITIONS = 'ManualAdditions';
var MANUAL_ADDITION_HEADERS =
  ['AddedAt', 'StudentID', 'FirstName', 'LastName', 'Campus', 'Status', 'Level',
   'User', 'Note'];

/**
 * Check a new student before anything is written. Pure.
 *
 * The dangerous input is the student number. A typo creates a person who does
 * not exist, rides on whatever is paid for them, and never matches a registrar
 * row -- so it is checked against the master first, normalised, so a padded
 * '0002348' cannot become a second copy of '2348'.
 */
function validateNewStudent_(fields, rows, cfg) {
  var f = fields || {};
  var id = normalizeStudentId_(f.studentId);
  if (!id) {
    throw new Error('A student number is required, and it must contain digits.');
  }

  var first = String(f.firstName == null ? '' : f.firstName).trim();
  var last = String(f.lastName == null ? '' : f.lastName).trim();
  if (!first || !last) {
    throw new Error('First and last name are both required. A row with no name ' +
      'cannot be matched to a person by anybody looking at it later.');
  }

  var campus = String(f.campus == null ? '' : f.campus).trim().toUpperCase();
  if ((cfg.KNOWN_CAMPUSES || []).indexOf(campus) === -1) {
    throw new Error('Campus must be one of ' + (cfg.KNOWN_CAMPUSES || []).join(', ') +
      '. Leaving it blank would make the student CAMPUS_BLANK and keep them off ' +
      'the bus whatever they pay.');
  }

  // Optional, unlike campus. A blank campus makes the student CAMPUS_BLANK and
  // keeps them off the bus whatever they pay; a blank status or level costs
  // nothing -- activationDecision_ never reads either, and the registrar file
  // fills them in when it catches up. So a counter that does not know is not
  // made to guess. What IS refused is a code nobody recognises, because that
  // survives every ingest and reads as fact.
  var oneOf = function (raw, pairs, what) {
    var v = String(raw == null ? '' : raw).trim().toUpperCase();
    if (!v) return '';
    var known = (pairs || []).filter(function (p) {
      return normalize_(p.code) === normalize_(v);
    })[0];
    if (!known) {
      throw new Error(what + ' must be one of ' + (pairs || []).map(function (p) {
        return p.code + ' (' + p.label + ')';
      }).join(', ') + ', or left blank.');
    }
    return known.code;
  };
  var status = oneOf(f.status, cfg.STUDENT_STATUSES, 'Status');
  var level = oneOf(f.level, cfg.STUDENT_LEVELS, 'Level');

  var clash = null;
  (rows || []).forEach(function (r) {
    if (!clash && normalizeStudentId_(field_(r, cfg.COL_STUDENT_ID)) === id) clash = r;
  });
  if (clash) {
    throw new Error('Student ' + id + ' is already in the master list (row ' +
      clash._row + ', ' + String(field_(clash, cfg.COL_FIRST_NAME) || '') + ' ' +
      String(field_(clash, cfg.COL_LAST_NAME) || '').trim() + '). Search for them ' +
      'instead of adding a second row — two rows for one student and the export ' +
      'uses whichever sits higher.');
  }

  return {
    studentId: id, firstName: first, lastName: last, campus: campus,
    status: status, level: level,
    note: String(f.note == null ? '' : f.note).trim()
  };
}

/**
 * Add a student the registrar has not sent yet.
 *
 * A student registers, pays at the counter, and is not in the weekly file for
 * another week. Without this they cannot be given a card and cannot ride, and
 * the counter's only recourse is to edit the master by hand — which is the
 * thing this whole app exists to stop.
 *
 * The row is created bare: name, campus, and an enrolment type derived from
 * having no levy. The fee and the card go on through the ordinary controls, so
 * a hand-added student is recorded exactly like anybody else from there on.
 *
 * When the registrar's file does catch up, computeIngestPlan_ upserts on the
 * normalised student ID and UPDATES this row rather than adding a second one —
 * which is why the ID is validated so hard above.
 */
function staffAddStudent(fields) {
  var email = currentStaff_();
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);

  return withLock_(function () {
    var master = getMasterSheet_();
    // Only to prove the student is NOT already there, so the one row the index
    // points at is the whole question.
    var found = findMasterRows_(master, String((fields || {}).studentId || ''), cfg);
    var read = { map: found.map };
    var plan = validateNewStudent_(fields, found.rows, cfg);

    // THE INTERLOCK. Everything above this line is a read.
    assertWritable_(cfg.MASTER_SHEET_NAME);

    var now = new Date();
    var width = master.getLastColumn();
    var row = new Array(width).fill('');

    function put(col, value) {
      var idx = read.map[normalize_(col)];
      if (idx) row[idx - 1] = value;
    }
    put(cfg.COL_STUDENT_ID, plan.studentId);
    put(cfg.COL_FIRST_NAME, plan.firstName);
    put(cfg.COL_LAST_NAME, plan.lastName);
    put(cfg.COL_CAMPUS, plan.campus);
    if (plan.status) put(cfg.COL_STATUS, plan.status);
    if (plan.level) put(cfg.COL_LEVEL, plan.level);
    // No levy, so the derived value is the not-enrolled one. Set here rather
    // than left blank so the row reads the same as every other row from the
    // moment it exists, instead of waiting for the next ingest to fill it in.
    put(cfg.COL_ENROL_TYPE, deriveEnrolType_('', '', cfg) || '');

    // The ledger lands FIRST. It is what exempts this student from absence
    // ageing, and a master row created without it would be marked
    // NOT_CURRENT_STUDENT within three ingests.
    appendRows_(MANUAL_ADDITIONS, MANUAL_ADDITION_HEADERS, [{
      AddedAt: now, StudentID: plan.studentId, FirstName: plan.firstName,
      LastName: plan.lastName, Campus: plan.campus,
      Status: plan.status, Level: plan.level, User: email, Note: plan.note
    }]);
    SpreadsheetApp.flush();

    var at = master.getLastRow() + 1;
    master.getRange(at, 1, 1, width).setValues([row]);
    // A student added at the counter has to be findable on the next search,
    // not in fifteen minutes when the index expires.
    invalidateSearchIndex_();

    appendRows_('AuditLog', ['Timestamp', 'User', 'Action', 'StudentID', 'Detail'], [{
      Timestamp: now, User: email, Action: 'ADD_STUDENT', StudentID: plan.studentId,
      Detail: 'row ' + at + ': ' + plan.firstName + ' ' + plan.lastName + ', ' +
        plan.campus +
        (plan.status || plan.level
          ? ', ' + [plan.status, plan.level].filter(String).join('/')
          : '') +
        ', added at the counter before the registrar sent them' +
        (plan.note ? '. ' + plan.note : '')
    }]);

    return { studentId: plan.studentId, row: at, campus: plan.campus,
             status: plan.status, level: plan.level };
  });
}

/** Counter-added students, as stored. Returns [] before the first one. */
function readManualAdditions_() {
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName(MANUAL_ADDITIONS);
  if (!sheet || sheet.getLastRow() < 2) return [];
  return readObjects_(sheet, MANUAL_ADDITION_HEADERS).rows.map(function (r) {
    return {
      addedAt: field_(r, 'AddedAt'),
      studentId: normalizeStudentId_(field_(r, 'StudentID'))
    };
  });
}
