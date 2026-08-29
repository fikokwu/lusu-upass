/**
 * Pure helpers — no Apps Script APIs, no globals.
 *
 * Everything here is deliberately dependency-free so it can be unit-tested
 * under plain node (see test/util.test.js). If you need SpreadsheetApp,
 * PropertiesService or anything else from the Apps Script runtime, it does
 * not belong in this file.
 */

/**
 * Space/punctuation-insensitive key for header matching.
 * "Student ID" === "StudentID" === "student_id".
 * Ported from the legacy WeeklyIngest_Tbay.js:202.
 */
function normalize_(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/[\s_]+/g, '')
    .replace(/[^a-z0-9]/g, '')
    .trim();
}

/**
 * Parse a currency cell to a number.
 *
 * The master sheet is inconsistent about how money is stored, and getting this
 * wrong silently revokes bus passes. Observed real values:
 *   SLBUS      -> 'CA$282.00'    (text, no inner space)
 *   SLBUS      -> '282'          (bare text, one row)
 *   Optin Fee  -> ' CA$ 282.00 ' (text, inner space AND surrounding padding)
 *   any        -> 282            (a real number, if someone retypes the cell)
 *
 * A naive `value > 0` reads every opt-in student as unpaid, because
 * ' CA$ 282.00 ' > 0 is false. Always parse before comparing.
 */
function parseMoney_(v) {
  if (typeof v === 'number') return isFinite(v) ? v : 0;
  var s = String(v == null ? '' : v).replace(/[^\d.\-]/g, '').trim();
  if (s === '' || s === '-' || s === '.') return 0;
  var n = parseFloat(s);
  return isNaN(n) || !isFinite(n) ? 0 : n;
}

/**
 * Has a fee been applied at all?
 *
 * The test is "not zero", deliberately NOT "greater than some amount" and not
 * "equals the current rate". Fees change every year -- 2025-26 was $282, and
 * 2026-27 is $316 full-year / $210 partial -- so any rule keyed to a magnitude
 * silently stops working the moment rates are updated. Non-zero means a levy or
 * payment was applied, whatever it was worth.
 *
 * Note this also treats a NEGATIVE amount as "applied". Refunds do occur here
 * (the EnrolType column contains 'Opt-Out Fee Refunded'), so DataQuality flags
 * negative fees as NEGATIVE_FEE for a human to look at rather than letting a
 * refunded student quietly remain active.
 *
 * Junk and blanks parse to 0 and are therefore inactive, which is the safe
 * default: a cell nobody can interpret never puts someone on a bus.
 */
function isNonZeroFee_(v) {
  return parseMoney_(v) !== 0;
}

/**
 * Canonical student ID for comparison across systems.
 *
 * Ellucian Colleague zero-pads student IDs; the master sheet does not. The
 * same student is '0002348' in a Colleague export and '2348' in the master.
 * If the badge feed is matched without normalising, EVERY row fails to match,
 * every badge becomes an orphan, and the pipeline reports success while
 * activating nobody. Apply this to BOTH sides of every comparison.
 *
 * Returns '' for anything with no digits, so callers can treat blank uniformly.
 */
function normalizeStudentId_(v) {
  var digits = String(v == null ? '' : v).trim().replace(/\D/g, '');
  var trimmed = digits.replace(/^0+/, '');
  return trimmed;
}

/**
 * Is this plausibly a badge/RFID number rather than a stray cell value?
 *
 * The legacy export accepted anything truthy in column L, so a mis-keyed
 * 'Opt-in' or 'CA$282.00' would ship to Transit as a credential. Observed
 * live badges are 5 digits; the default 4-10 leaves headroom for new card
 * batches without accepting free text.
 *
 * Bounds are parameters so callers can pass MIN_BADGE_DIGITS/MAX_BADGE_DIGITS.
 * A config knob that silently governs nothing is worse than no knob: someone
 * widens the range for a new card batch, sees the setting accepted, and only
 * finds out it did nothing when the batch is rejected at the farebox.
 */
function isPlausibleBadgeId_(v, minDigits, maxDigits) {
  var min = minDigits || 4;
  var max = maxDigits || 10;
  var s = String(v == null ? '' : v).trim();
  return new RegExp('^\\d{' + min + ',' + max + '}$').test(s);
}

/**
 * Build the PIM credential token: bare facility-code + badge concatenation.
 * Confirmed against real `pimid` values in the sheet. Illustration: 2922 + 35519
 * -> '292235519'. No delimiter, no padding.
 */
function pimToken_(facilityCode, badgeId) {
  return String(facilityCode).trim() + String(badgeId).trim();
}

/**
 * Milliseconds since epoch for a sheet cell, or 0 when there is no usable date.
 *
 * Apps Script hands back a Date for a real date cell and a string for a cell
 * somebody typed into, and the two are compared constantly here to decide
 * which of two records about the same card is more recent. Anything
 * unparseable returns 0 and therefore LOSES that comparison, which is the safe
 * direction: an undated record must never outrank a dated one.
 */
function toTime_(v) {
  if (v instanceof Date) { var t = v.getTime(); return isNaN(t) ? 0 : t; }
  if (v == null || v === '') return 0;
  var d = new Date(v);
  var ms = d.getTime();
  return isNaN(ms) ? 0 : ms;
}

/**
 * The academic year a date falls in, named by the calendar year it STARTS in.
 *
 * 2026-08-29 -> 2026, meaning "2026-27": August starts the year, so everything
 * from August 2026 through July 2027 — fall, winter, spring and summer terms —
 * is one academic year. This is a rolling rule on purpose. A hardcoded 2026
 * would keep working until the following August and then silently start
 * ingesting last year's tabs forever, which is the exact failure it exists to
 * prevent.
 */
function academicYearOf_(date, startMonth) {
  var m = startMonth || 8;
  var d = (date instanceof Date) ? date : new Date(date);
  if (isNaN(d.getTime())) return null;
  return (d.getMonth() + 1) >= m ? d.getFullYear() : d.getFullYear() - 1;
}

var SEASON_MONTH_ = {
  fall: 9, autumn: 9, winter: 1, spring: 5, summer: 7
};
var MONTH_NAMES_ = ['jan', 'feb', 'mar', 'apr', 'may', 'jun',
                    'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * Which academic year a registrar tab NAME refers to, or null when its name
 * does not say.
 *
 * The registrar names tabs however they like and nobody has promised a format,
 * so three shapes are read, most specific first:
 *
 *   '2026-09-14', '2026/09'      an explicit date — the month decides
 *   'Fall 2026', 'Winter 2027'   a season — fall starts a year, the rest end one
 *   'Sept 2026', 'Aug 2026 W2'   a month name and a year
 *   '2026 W3'                    a bare year, AMBIGUOUS — see below
 *
 * A bare year cannot say which academic year it means: tabs for 2026-27 are
 * legitimately named both '2026' (fall) and '2027' (winter onward). So a bare
 * year is reported as ambiguous and the caller accepts it for EITHER adjoining
 * academic year, which is right for a workbook covering one year at a time.
 *
 * A name with no year at all returns null. That is not treated as "include it":
 * a tab nobody can date is exactly the tab most likely to be an archive.
 */
function academicYearOfTabName_(name, startMonth) {
  var s = String(name == null ? '' : name).toLowerCase();
  var m = startMonth || 8;

  // yyyy-mm or yyyy-mm-dd, with any of - / . as the separator.
  var iso = s.match(/(20\d{2})[-\/.](\d{1,2})/);
  if (iso) {
    var mon = parseInt(iso[2], 10);
    if (mon >= 1 && mon <= 12) {
      return { year: (mon >= m ? +iso[1] : +iso[1] - 1), ambiguous: false };
    }
  }

  var years = s.match(/20\d{2}/g);
  if (!years || !years.length) return null;
  var year = parseInt(years[years.length - 1], 10);

  var season = Object.keys(SEASON_MONTH_).filter(function (k) {
    return s.indexOf(k) !== -1;
  })[0];
  if (season) {
    return { year: (SEASON_MONTH_[season] >= m ? year : year - 1), ambiguous: false };
  }

  for (var i = 0; i < MONTH_NAMES_.length; i++) {
    if (s.indexOf(MONTH_NAMES_[i]) !== -1) {
      return { year: ((i + 1) >= m ? year : year - 1), ambiguous: false };
    }
  }

  return { year: year, ambiguous: true };
}

/**
 * Does a tab name belong to the given academic year? Pure.
 *
 * An ambiguous bare year matches the year it starts OR the year it ends in,
 * because '2027 W20' is a winter tab of the 2026-27 year and '2026 W3' is an
 * autumn one. An undateable name matches nothing.
 */
function tabNameInAcademicYear_(name, academicYear, startMonth) {
  var got = academicYearOfTabName_(name, startMonth);
  if (!got) return false;
  if (got.ambiguous) return got.year === academicYear || got.year === academicYear + 1;
  return got.year === academicYear;
}

/**
 * Clean up a card number typed or SCANNED at the counter. Pure.
 *
 * A barcode or RFID reader is a keyboard that types very fast and presses
 * Enter, and what it types is not always the number printed on the card:
 *
 *   - Readers append CR/LF and some prepend a symbology character, so the
 *     value arrives with punctuation around it. Everything non-numeric goes.
 *
 *   - An RFID reader often emits the FULL credential -- facility code plus
 *     card number, '2922' + '35519' -> '292235519', the same concatenation
 *     pimToken_ builds. Stored raw, the export would then emit
 *     '2922292235519' and Transit would refuse a card the student is holding.
 *     Nine digits is inside the 4-10 plausible range, so nothing downstream
 *     would have caught it.
 *
 *   - Some readers zero-pad. The card office feed does not, and badges are
 *     compared as raw strings, so '0035519' and '35519' would become two
 *     credentials for one physical card.
 *
 * Every correction is REPORTED rather than applied silently: a staff member
 * who scans one number and sees another recorded needs to be told why, or the
 * next thing they do is type it again by hand to "fix" it.
 *
 * @returns {{badgeId: string, notes: string[]}}
 */
function normaliseScannedBadge_(raw, facilityCodes, minDigits, maxDigits) {
  var notes = [];
  var text = String(raw == null ? '' : raw).trim();
  var digits = text.replace(/\D/g, '');
  if (digits !== text && digits) {
    notes.push('ignored the non-numeric characters your reader added');
  }
  if (!digits) return { badgeId: '', notes: notes };

  // Facility code prefix. Only stripped when what remains is itself a
  // plausible badge AND the prefix is a whole facility code -- a genuine
  // 5-digit badge starting '2922' leaves one digit behind and is left alone.
  var bareFacility = false;
  (facilityCodes || []).forEach(function (fc) {
    var code = String(fc).trim();
    if (!code || digits.indexOf(code) !== 0) return;
    var rest = digits.slice(code.length);
    if (!rest) {
      // Only the facility code came through. It is four digits, so it would
      // otherwise pass as a badge and become the credential '29222922'.
      // A read that stopped early is far likelier than a card numbered
      // exactly the same as its own facility code.
      bareFacility = true;
      return;
    }
    if (isPlausibleBadgeId_(rest, minDigits, maxDigits)) {
      notes.push('removed the facility code ' + code + ' your reader included');
      digits = rest;
    }
  });
  if (bareFacility) {
    notes.push('that is the facility code on its own — the read did not include ' +
      'a card number');
    return { badgeId: '', notes: notes };
  }

  var unpadded = digits.replace(/^0+/, '');
  if (unpadded !== digits && isPlausibleBadgeId_(unpadded, minDigits, maxDigits)) {
    notes.push('removed the leading zeros, so this matches the card office feed');
    digits = unpadded;
  }

  return { badgeId: digits, notes: notes };
}

/**
 * Spell out a registrar code. Pure.
 *
 * An unrecognised code is returned AS ITSELF rather than blanked: the master
 * carries values nobody documented (a fourth campus, 'KENO', turned up that
 * way), and a code the app cannot name is still information a staff member can
 * act on. Silently dropping it would hide the fact that it exists.
 */
function codeLabel_(code, pairs) {
  var c = String(code == null ? '' : code).trim();
  if (!c) return '';
  var hit = (pairs || []).filter(function (p) {
    return normalize_(p.code) === normalize_(c);
  })[0];
  return hit ? hit.label : c;
}

/** Split an array into fixed-size chunks (for CacheService 100KB/key limits). */
function chunk_(arr, size) {
  var out = [];
  for (var i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/* Export for the node test harness; harmless no-op inside Apps Script. */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    normalize_: normalize_,
    parseMoney_: parseMoney_,
    isNonZeroFee_: isNonZeroFee_,
    normalizeStudentId_: normalizeStudentId_,
    isPlausibleBadgeId_: isPlausibleBadgeId_,
    pimToken_: pimToken_,
    toTime_: toTime_,
    codeLabel_: codeLabel_,
    normaliseScannedBadge_: normaliseScannedBadge_,
    academicYearOf_: academicYearOf_,
    academicYearOfTabName_: academicYearOfTabName_,
    tabNameInAcademicYear_: tabNameInAcademicYear_,
    chunk_: chunk_
  };
}
