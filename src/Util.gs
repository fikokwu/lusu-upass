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
    chunk_: chunk_
  };
}
