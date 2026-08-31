/**
 * Student lookup — "is my U-Pass working, and if not, what do I do?"
 *
 * The whole design turns on one rule: A STUDENT IS IDENTIFIED BY THEIR SIGNED-IN
 * ACCOUNT, NEVER BY AN ID THEY TYPE.
 *
 * The master holds names, fee status and card numbers. If the page accepted a
 * typed student number, anyone could read anyone — and student numbers are
 * short, sequential and printed on every card, so it would also be trivially
 * enumerable. There is no "look up someone else" path here, not even a
 * restricted one, and no fallback when identity cannot be established: it says
 * so and stops.
 *
 * The master has no email column today, so the mapping lives in our own
 * StudentDirectory tab until the registrar ingest can supply one. See
 * runBuildStudentDirectory().
 *
 * NOT PUBLISHED BEFORE CUTOVER. STUDENT_APP_ENABLED is false, because until
 * Phase 5 the legacy script is still what PIM reads while this page answers
 * from the corrected activation rule. Telling a student they are active while
 * the legacy export drops them is worse than showing nothing at all.
 */

var STUDENT_DIRECTORY_HEADERS = ['Email', 'StudentID', 'UpdatedAt'];

/**
 * Plain language for each reason code.
 *
 * Students get a sentence and an action, never a raw code — but the code is
 * shown as a small reference, so when someone phones the office the two ends of
 * the conversation are talking about the same thing.
 */
var STUDENT_REASON_TEXT_ = {
  NO_QUALIFYING_FEE: {
    headline: 'We have no U-Pass fee on your account.',
    action: 'If you believe you have paid or should have been charged automatically, contact %s.'
  },
  NO_BADGE: {
    headline: 'You have paid, but we have no card on file for you.',
    action: 'Bring photo ID to %s and they will issue your card.'
  },
  BADGE_NOT_PLAUSIBLE: {
    headline: 'There is a problem with the card number recorded against your account.',
    action: 'Contact %s — this needs to be corrected by hand.'
  },
  OPTED_OUT: {
    headline: 'You opted out of the U-Pass for this year.',
    action: 'Your bus fee was refunded, so the pass is not active. If you have ' +
            'changed your mind you can opt back in by paying the fee at %s — ' +
            'your pass works again the same day.'
  },
  NOT_CURRENT_STUDENT: {
    // Never "you have graduated" or "you withdrew". We infer this from the
    // registrar's file having stopped listing them, which is not the same as
    // knowing why -- and telling a currently-enrolled student they are no
    // longer enrolled is a worse error than saying nothing useful.
    headline: 'Your student record is not currently active with the Registrar.',
    action: 'The U-Pass follows your enrolment record, so this has to be sorted ' +
            'out with the Registrar first. If you are enrolled this term, contact ' +
            'them — then %s can restore your pass.'
  },
  CAMPUS_BLANK: {
    headline: 'We cannot confirm which campus you are registered at.',
    action: 'Contact %s so your record can be corrected.'
  },
  CAMPUS_NOT_EXPORTED: {
    headline: 'The U-Pass covers Thunder Bay Transit, and your record is not at the Thunder Bay campus.',
    action: 'If that is wrong, contact %s.'
  },
  DUPLICATE_BADGE: {
    headline: 'Your card number is recorded against more than one student.',
    action: 'Contact %s — this has to be resolved before your card will work.'
  },
  DUPLICATE_STUDENT_ROW: {
    headline: 'You appear more than once in our records.',
    action: 'Contact %s so the duplicate can be merged.'
  },
  NO_STUDENT_ID: {
    headline: 'Your record is incomplete.',
    action: 'Contact %s.'
  }
};

/**
 * Which reason to lead with when several apply.
 *
 * CAMPUS_NOT_EXPORTED comes first because it is the only definitive one — an
 * Orillia student must not be told to come and collect a Thunder Bay card. The
 * fee outranks the card for the same reason: collecting a card you are not
 * entitled to use is a wasted trip.
 */
var STUDENT_REASON_PRIORITY_ = [
  'CAMPUS_NOT_EXPORTED',
  // Ahead of the fee and the card: somebody the registrar no longer lists has
  // to sort that out first, and sending them to pay a fee or collect a card
  // they cannot be issued wastes their trip and our counter's time.
  'NOT_CURRENT_STUDENT',
  // Ahead of the fee codes: an opted-out student HAS a fee on their row, so
  // NO_QUALIFYING_FEE will not fire and "we have no fee on your account" would
  // be flatly untrue. They opted out, and the way back is to pay.
  'OPTED_OUT',
  'CAMPUS_BLANK',
  'NO_QUALIFYING_FEE',
  'NO_BADGE',
  'BADGE_NOT_PLAUSIBLE',
  'DUPLICATE_BADGE',
  'DUPLICATE_STUDENT_ROW',
  'NO_STUDENT_ID'
];

/**
 * Map a signed-in address to a master row. Pure.
 *
 * Tries the master's own email column first — that is where the mapping will
 * live once the registrar ingest supplies it — and falls back to our
 * StudentDirectory tab, which is how this works before cutover.
 *
 * Returns null rather than guessing. There is no name-matching fallback: two
 * students share a name often enough that a wrong match would show one person
 * another's fee status.
 */
function resolveStudentByEmail_(email, masterRows, directoryRows, cfg) {
  var me = String(email == null ? '' : email).trim().toLowerCase();
  if (!me) return null;

  var direct = null;
  masterRows.forEach(function (r) {
    if (direct) return;
    var e = String(field_(r, cfg.COL_EMAIL) == null ? '' : field_(r, cfg.COL_EMAIL)).trim().toLowerCase();
    if (e && e === me) direct = r;
  });
  if (direct) return direct;

  var wantedId = null;
  (directoryRows || []).forEach(function (d) {
    if (wantedId) return;
    var e = String(field_(d, 'Email') == null ? '' : field_(d, 'Email')).trim().toLowerCase();
    if (e === me) wantedId = normalizeStudentId_(field_(d, 'StudentID'));
  });
  if (!wantedId) return null;

  var byId = null;
  masterRows.forEach(function (r) {
    if (byId) return;
    if (normalizeStudentId_(field_(r, cfg.COL_STUDENT_ID)) === wantedId) byId = r;
  });
  return byId;
}

/**
 * The answer shown to one student. Pure.
 *
 * Deliberately narrow: whether the pass works, what to do if not, and nothing
 * else. No fee amounts, no other students, no internal row numbers.
 */
function studentAnswer_(row, cfg) {
  var d = activationDecision_(row, cfg);
  var contact = cfg.SUPPORT_CONTACT || 'the U-Pass office';

  if (d.active) {
    return {
      active: true,
      firstName: String(field_(row, cfg.COL_FIRST_NAME) || ''),
      headline: 'Your U-Pass is active.',
      action: '',
      reference: ''
    };
  }

  var primary = null;
  for (var i = 0; i < STUDENT_REASON_PRIORITY_.length && !primary; i++) {
    if (d.reasons.indexOf(STUDENT_REASON_PRIORITY_[i]) !== -1) {
      primary = STUDENT_REASON_PRIORITY_[i];
    }
  }
  // Any reason the priority list has not heard of still gets a usable answer
  // rather than a blank page.
  var text = STUDENT_REASON_TEXT_[primary] || {
    headline: 'Your U-Pass is not active.',
    action: 'Contact %s.'
  };

  return {
    active: false,
    firstName: String(field_(row, cfg.COL_FIRST_NAME) || ''),
    headline: text.headline,
    action: text.action.replace('%s', contact),
    reference: primary || 'UNKNOWN'
  };
}

/**
 * The endpoint the page calls. Identity comes from the session, and from
 * nowhere else — this function takes no arguments on purpose.
 */
function studentStatus() {
  var cfg = CONFIG_();
  var email = String(Session.getActiveUser().getEmail() || '').trim().toLowerCase();

  // Testers get the real page while it is still switched off for everybody
  // else, so it can be exercised against live data without publishing it.
  // Read BEFORE the enabled check, and it is the only thing that can bypass
  // that check.
  var preview = !cfg.STUDENT_APP_ENABLED && email &&
    (cfg.STUDENT_APP_PREVIEW_EMAILS || []).some(function (e) {
      return String(e).trim().toLowerCase() === email;
    });

  if (!cfg.STUDENT_APP_ENABLED && !preview) {
    return { available: false, message: 'The U-Pass status page is not available yet.' };
  }

  // Never dressed up as the real thing. Whoever is testing has to be able to
  // tell a preview answer from a published one, or a wrong answer gets
  // reported as a page bug instead of as the data problem it is.
  var previewNotice = preview
    ? 'PREVIEW — this page is not published yet. The legacy script is still what ' +
      'Transit reads, so what it says here may not match what happens at the farebox.'
    : '';
  if (!email) {
    return {
      preview: preview, previewNotice: previewNotice,
      available: true, known: false,
      message: 'Please sign in with your Lakehead account to see your U-Pass status.'
    };
  }

  // Overlaid with the badge feed, because this page must answer with the same
  // facts the export acts on. Telling a student they have no card while their
  // credential is already in the allowlist is the exact mismatch this app
  // exists to avoid.
  var master = applyNotCurrentOverlay_(
    applyBadgeFeedOverlay_(
      readObjects_(getMasterSheet_(), [cfg.COL_STUDENT_ID]).rows,
      readEffectiveBadges_(), cfg).rows,
    readNotCurrentIds_(), cfg).rows;

  var ss = getSpreadsheet_();
  var dirSheet = ss.getSheetByName('StudentDirectory');
  var directory = (dirSheet && dirSheet.getLastRow() > 1)
    ? readObjects_(dirSheet, STUDENT_DIRECTORY_HEADERS).rows
    : [];

  var row = resolveStudentByEmail_(email, master, directory, cfg);
  if (!row) {
    // Not a fallback to a typed ID — that is the whole thing this app refuses
    // to do. A student we cannot identify is sent to a human.
    return {
      preview: preview, previewNotice: previewNotice,
      available: true, known: false,
      message: 'We could not match ' + email + ' to a student record. Contact ' +
        (cfg.SUPPORT_CONTACT || 'the U-Pass office') + ' and they can check it for you.'
    };
  }

  var answer = studentAnswer_(row, cfg);
  answer.available = true;
  answer.known = true;
  answer.preview = preview;
  answer.previewNotice = previewNotice;
  // Six pulls a day, so an update made this morning is not necessarily live at
  // the farebox yet. Saying so prevents a second trip to the office.
  answer.timing = 'Changes reach Thunder Bay Transit at the next scheduled ' +
    'update (1AM, 9AM, 12PM, 3PM, 6PM and 11PM).';
  return answer;
}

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
