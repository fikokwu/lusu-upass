/**
 * Building the email -> student ID directory.
 *
 * SEPARATE FILE, and that separation is load-bearing rather than tidiness.
 *
 * Reading the directory is what the student page does; BUILDING it reads the
 * registrar workbook through listSourceTabs_(), which lives in Ingest.gs and
 * drags the whole ingest with it. The student page is deployed as its own
 * Apps Script project so that ten thousand students grant a spreadsheet scope
 * and nothing else -- see tools/build-student.js. Everything in this file
 * stays in the MAIN project and is never copied there.
 *
 * The directory itself is a shared tab, so the main project builds it on a
 * schedule and the student project only ever reads what it finds.
 */

/**
 * Build the email -> student ID directory from the registrar source.
 *
 * Writes only our own tab. Requires SOURCE_EMAIL_COLUMN to be set to the real
 * Colleague field name — it is left blank rather than guessed, because a wrong
 * guess here would silently match nobody and every student would be told to
 * phone the office.
 */
function runBuildStudentDirectory() {
  var cfg = requireConfig_(['SOURCE_SPREADSHEET_ID', 'SOURCE_EMAIL_COLUMN']);
  assertSourceIsNotMaster_(cfg);

  var idSource = cfg.SOURCE_COLUMN_MAP.filter(function (p) {
    return p.master === cfg.COL_STUDENT_ID;
  })[0].source;

  var now = new Date();
  var seen = {};
  var records = [];
  var examined = 0;
  var skipped = [];
  var headersSeen = {};

  listSourceTabs_().forEach(function (sheet) {
    var matrix = sheet.getDataRange().getValues();
    if (matrix.length < 2) return;
    examined++;
    var header = matrix[0].map(function (h) { return normalize_(h); });
    var emailCol = header.indexOf(normalize_(cfg.SOURCE_EMAIL_COLUMN));
    var idCol = header.indexOf(normalize_(idSource));
    if (emailCol === -1 || idCol === -1) {
      // Recorded rather than skipped in silence. A misspelled header name is
      // the single most likely mistake here and its symptom is an empty
      // directory, which looks exactly like "no students have emails yet".
      skipped.push(sheet.getName() + ' (missing ' +
        (emailCol === -1 ? cfg.SOURCE_EMAIL_COLUMN : '') +
        (emailCol === -1 && idCol === -1 ? ' and ' : '') +
        (idCol === -1 ? idSource : '') + ')');
      matrix[0].forEach(function (h) { if (String(h).trim()) headersSeen[String(h).trim()] = true; });
      return;
    }

    matrix.slice(1).forEach(function (r) {
      var email = String(r[emailCol] == null ? '' : r[emailCol]).trim().toLowerCase();
      var id = normalizeStudentId_(r[idCol]);
      if (!email || !id || seen[email]) return;
      seen[email] = true;
      records.push({ Email: email, StudentID: id, UpdatedAt: now });
    });
  });

  // Refuse to write an empty directory over a working one. replaceRows_ clears
  // before it writes, so a typo in SOURCE_EMAIL_COLUMN would otherwise wipe
  // every mapping and send the whole student body to the phone -- and report
  // success while doing it.
  if (!records.length && examined) {
    throw new Error(
      'No email -> student ID mappings found in ' + examined + ' source tab(s), so the ' +
      'directory has NOT been overwritten. SOURCE_EMAIL_COLUMN is "' + cfg.SOURCE_EMAIL_COLUMN +
      '", matched against header names rather than column positions. Headers actually ' +
      'present: ' + Object.keys(headersSeen).sort().join(' | ') +
      (skipped.length ? '. Skipped: ' + skipped.slice(0, 5).join('; ') : ''));
  }

  replaceRows_('StudentDirectory', STUDENT_DIRECTORY_HEADERS, records);
  var summary = 'Student directory: ' + records.length + ' email -> ID mappings from ' +
    (examined - skipped.length) + ' of ' + examined + ' tab(s).' +
    (skipped.length ? '\n  skipped: ' + skipped.slice(0, 5).join('; ') : '');
  console.log(summary);
  return { mapped: records.length, examined: examined, skipped: skipped, summary: summary };
}
