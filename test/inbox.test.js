/**
 * Tests for the email badge feed.
 *
 * Email replaces an SFTP upload here, and the cases below are written around
 * the three things that swap costs us:
 *   - an SSH key proved who uploaded; a From header proves nothing
 *   - a put failed loudly; a missing email fails silently
 *   - a re-sent correction must not be ingested twice
 *
 * Plus the one that decides whether Phase 2 connects at all: a badge that
 * exists only in the feed has to reach the export, because before cutover it
 * cannot be written to the master.
 */

const test = require('node:test');
const assert = require('node:assert');
const { loadScope, fakeSheet, MASTER_HEADERS } = require('./_harness');

const FILES = ['src/Util.gs', 'src/Config.gs', 'src/Sheets.gs', 'src/Activation.gs', 'src/Inbox.gs'];
const EXPOSE = [
  'parseCsv_', 'csvToObjects_', 'parseFromAddress_', 'parseAuthResults_',
  'senderTrustFailure_', 'mergeBadgeFeed_', 'feedFreshness_', 'buildFeedQuery_',
  'pickAttachmentName_', 'applyBadgeFeedOverlay_', 'computeActivation_',
  'INBOX_FILES_HEADERS', 'BADGE_FEED_HEADERS',
  'readObjects_', 'CONFIG_', 'field_', 'normalize_'
];
const load = () => loadScope(FILES, EXPOSE);
const cfgWith = (S, over) => Object.assign({}, S.CONFIG_(), over);

// --- CSV parsing ----------------------------------------------------------

test('parseCsv_ keeps commas and newlines inside quoted fields', () => {
  const S = load();
  const m = S.parseCsv_('Student ID,Name\n2348,"Doe, Jane"\n2349,"line1\nline2"\n');
  assert.deepStrictEqual(m, [
    ['Student ID', 'Name'],
    ['2348', 'Doe, Jane'],
    ['2349', 'line1\nline2']
  ]);
});

test('parseCsv_ unescapes doubled quotes', () => {
  const S = load();
  assert.deepStrictEqual(S.parseCsv_('a\n"say ""hi"""'), [['a'], ['say "hi"']]);
});

test('parseCsv_ accepts LF, CRLF and lone CR alike', () => {
  const S = load();
  const expected = [['a', 'b'], ['1', '2']];
  assert.deepStrictEqual(S.parseCsv_('a,b\n1,2'), expected);
  assert.deepStrictEqual(S.parseCsv_('a,b\r\n1,2'), expected);
  assert.deepStrictEqual(S.parseCsv_('a,b\r1,2'), expected);
});

test('parseCsv_ strips the BOM Excel writes', () => {
  const S = load();
  // Left in place the BOM joins the first header, so 'Student ID' never binds
  // and every row reads as having no student ID.
  const m = S.parseCsv_('﻿Student ID,Badge ID\n2348,39070');
  assert.strictEqual(m[0][0], 'Student ID');
});

test('parseCsv_ drops blank lines and a trailing newline', () => {
  const S = load();
  assert.deepStrictEqual(S.parseCsv_('a,b\n1,2\n\n\n'), [['a', 'b'], ['1', '2']]);
});

test('parseCsv_ refuses a file truncated inside a quote', () => {
  const S = load();
  // Returning the rows it managed to parse would hand a partial roster to the
  // matcher, which is precisely how people fall off the allowlist.
  assert.throws(() => S.parseCsv_('a,b\n1,"unterminated'), /truncated or malformed/);
});

test('csvToObjects_ binds by normalised header and names a missing column', () => {
  const S = load();
  const rows = S.csvToObjects_(S.parseCsv_('student_id,BadgeID\n0002348,39070'),
    ['Student ID', 'Badge ID']);
  assert.strictEqual(S.field_(rows[0], 'Student ID'), '0002348');
  assert.strictEqual(S.field_(rows[0], 'Badge ID'), '39070');

  assert.throws(
    () => S.csvToObjects_(S.parseCsv_('Student ID\n2348'), ['Student ID', 'Badge ID']),
    /missing required column\(s\): Badge ID/
  );
});

test('csvToObjects_ refuses a duplicated header rather than picking one', () => {
  const S = load();
  assert.throws(
    () => S.csvToObjects_(S.parseCsv_('Student ID,Student ID\n1,2'), []),
    /duplicate column header/
  );
});

// --- who sent it ----------------------------------------------------------

test('parseFromAddress_ handles display-name and bare forms', () => {
  const S = load();
  assert.strictEqual(S.parseFromAddress_('Card Office <CO@lusu.ca>'), 'co@lusu.ca');
  assert.strictEqual(S.parseFromAddress_('  CO@LUSU.ca '), 'co@lusu.ca');
});

test('parseAuthResults_ reads the receiving server verdict, unfolding continuations', () => {
  const S = load();
  const raw = 'Authentication-Results: mx.google.com;\r\n' +
              '       dkim=pass header.i=@lusu.ca;\r\n' +
              '       spf=pass; dmarc=pass\r\n' +
              'From: Card Office <co@lusu.ca>\r\n\r\nbody';
  const a = S.parseAuthResults_(raw);
  assert.strictEqual(a.present, true);
  assert.strictEqual(a.dkim, 'pass');
  assert.strictEqual(a.dmarc, 'pass');
});

test('parseAuthResults_ trusts only the FIRST header, not ones that arrived with the message', () => {
  const S = load();
  // Headers are prepended in transit, so the first was written by the server
  // that delivered to us. Any below it are the sender's own claims.
  const raw = 'Authentication-Results: mx.google.com; dkim=fail; dmarc=fail\r\n' +
              'Authentication-Results: attacker.example; dkim=pass; dmarc=pass\r\n' +
              'From: x\r\n\r\nbody';
  assert.strictEqual(S.parseAuthResults_(raw).dkim, 'fail');
});

test('parseAuthResults_ stops at the body, which an attachment controls', () => {
  const S = load();
  const raw = 'Authentication-Results: mx.google.com; dkim=fail\r\n' +
              'From: x\r\n\r\n' +
              'Authentication-Results: mx.google.com; dkim=pass\r\n';
  assert.strictEqual(S.parseAuthResults_(raw).dkim, 'fail');
});

test('parseAuthResults_ reports absence rather than guessing', () => {
  const S = load();
  assert.deepStrictEqual(S.parseAuthResults_('From: x\r\n\r\nbody').present, false);
});

// --- may we believe it ----------------------------------------------------

const AUTH = { pass: { present: true, dkim: 'pass', spf: 'pass', dmarc: 'pass' },
               spfOnly: { present: true, dkim: 'fail', spf: 'pass', dmarc: 'fail' },
               none: { present: false, dkim: '', spf: '', dmarc: '' } };

test('an empty sender allowlist trusts nobody', () => {
  const S = load();
  const why = S.senderTrustFailure_({ from: 'co@lusu.ca', auth: AUTH.pass },
    cfgWith(S, { BADGE_FEED_SENDERS: [] }));
  assert.match(why, /trusts nobody/);
});

test('an allowlisted, DKIM-verified sender is trusted', () => {
  const S = load();
  const why = S.senderTrustFailure_({ from: 'Card Office <co@lusu.ca>', auth: AUTH.pass },
    cfgWith(S, { BADGE_FEED_SENDERS: ['co@lusu.ca'] }));
  assert.strictEqual(why, '');
});

test('an unlisted sender is refused even with perfect authentication', () => {
  const S = load();
  const why = S.senderTrustFailure_({ from: 'someone@elsewhere.ca', auth: AUTH.pass },
    cfgWith(S, { BADGE_FEED_SENDERS: ['co@lusu.ca'] }));
  assert.match(why, /not in BADGE_FEED_SENDERS/);
});

test('SPF alone does not authenticate the From address', () => {
  const S = load();
  // SPF validates the envelope sender, which nobody sees. The From header the
  // allowlist matches on is a different field the sender chooses freely.
  const why = S.senderTrustFailure_({ from: 'co@lusu.ca', auth: AUTH.spfOnly },
    cfgWith(S, { BADGE_FEED_SENDERS: ['co@lusu.ca'] }));
  assert.match(why, /SPF alone is not accepted/);
});

test('a message the receiving server never verified is refused', () => {
  const S = load();
  const why = S.senderTrustFailure_({ from: 'co@lusu.ca', auth: AUTH.none },
    cfgWith(S, { BADGE_FEED_SENDERS: ['co@lusu.ca'] }));
  assert.match(why, /No Authentication-Results/);
});

// --- the shadow -----------------------------------------------------------

test('mergeBadgeFeed_ never drops a badge missing from a partial feed', () => {
  const S = load();
  // If the card office ever sends a delta rather than a full dump, replacing
  // would deactivate everyone absent from today's file at the next PIM pull.
  const merged = S.mergeBadgeFeed_(
    [{ studentId: '2348', badgeId: '39070' }, { studentId: '2349', badgeId: '29071' }],
    [{ studentId: '2350', badgeId: '29072' }]
  );
  assert.strictEqual(merged.entries.length, 3);
  assert.strictEqual(merged.added, 1);
});

test('mergeBadgeFeed_ applies a replacement card and counts it', () => {
  const S = load();
  const merged = S.mergeBadgeFeed_(
    [{ studentId: '2348', badgeId: '39070' }],
    [{ studentId: '0002348', badgeId: '31500' }]   // padded ID, same student
  );
  assert.strictEqual(merged.entries.length, 1);
  assert.strictEqual(merged.entries[0].badgeId, '31500');
  assert.strictEqual(merged.changed, 1);
});

// --- the overlay: does Phase 2 actually connect? --------------------------

function rowsFrom(S, headers, rows) {
  return S.readObjects_(fakeSheet('t', [headers, ...rows]), []).rows;
}
/** [id, first, last, slbus, slbuo, status, campus, level, enrol, optin, repl, badge] */
function row(over) {
  const base = ['500', 'A', 'B', 'CA$0.00', 'CA$0.00', 'F', 'TBAY', 'UG', '', '', '', ''];
  const idx = { id: 0, slbus: 3, campus: 6, optin: 9, badge: 11 };
  Object.keys(over).forEach((k) => { base[idx[k]] = over[k]; });
  return base;
}
const master = (S, rows) => rowsFrom(S, MASTER_HEADERS, rows);

test('a badge that exists only in the feed reaches the export', () => {
  const S = load();
  // The whole point of the overlay. Before cutover this badge cannot be
  // written to the master, so without it the student reads as NO_BADGE.
  const rows = master(S, [row({ id: '2348', slbus: 'CA$282.00', badge: '' })]);
  const o = S.applyBadgeFeedOverlay_(rows, { 2348: '39070' }, S.CONFIG_());
  assert.strictEqual(o.added, 1);

  const result = S.computeActivation_(o.rows, S.CONFIG_());
  assert.strictEqual(result.counts.active, 1);
  assert.strictEqual(result.decisions[0].badgeId, '39070');
});

test('the overlay does not mutate the master rows it was given', () => {
  const S = load();
  const rows = master(S, [row({ id: '2348', slbus: 'CA$282.00', badge: '11111' })]);
  const before = S.field_(rows[0], 'UPASSID');
  S.applyBadgeFeedOverlay_(rows, { 2348: '39070' }, S.CONFIG_());
  assert.strictEqual(S.field_(rows[0], 'UPASSID'), before);
});

test('a replacement card supersedes the master value', () => {
  const S = load();
  const rows = master(S, [row({ id: '2348', slbus: 'CA$282.00', badge: '11111' })]);
  const o = S.applyBadgeFeedOverlay_(rows, { 2348: '39070' }, S.CONFIG_());
  assert.strictEqual(o.replaced, 1);
  assert.strictEqual(S.field_(o.rows[0], 'UPASSID'), '39070');
});

test('a student absent from the feed keeps the badge the master holds', () => {
  const S = load();
  const rows = master(S, [row({ id: '2348', slbus: 'CA$282.00', badge: '11111' })]);
  const o = S.applyBadgeFeedOverlay_(rows, { 9999: '39070' }, S.CONFIG_());
  assert.strictEqual(S.field_(o.rows[0], 'UPASSID'), '11111');
  assert.strictEqual(o.added + o.replaced, 0);
});

// --- silence is the failure mode -----------------------------------------

test('a feed that has never arrived is stale, not merely unknown', () => {
  const S = load();
  const f = S.feedFreshness_(null, new Date('2026-08-27T12:00:00Z'), 36);
  assert.strictEqual(f.stale, true);
  assert.match(f.reason, /has ever been ingested/);
});

test('freshness is measured against the configured limit', () => {
  const S = load();
  const now = new Date('2026-08-27T12:00:00Z');
  assert.strictEqual(S.feedFreshness_(new Date('2026-08-26T12:00:00Z'), now, 36).stale, false);
  assert.strictEqual(S.feedFreshness_(new Date('2026-08-25T12:00:00Z'), now, 36).stale, true);
});

// --- the search -----------------------------------------------------------

test('buildFeedQuery_ ORs multiple senders and honours a subject filter', () => {
  const S = load();
  const q = S.buildFeedQuery_(cfgWith(S, {
    BADGE_FEED_SENDERS: ['a@lusu.ca', 'b@lusu.ca'],
    BADGE_FEED_SUBJECT: 'Daily cards', BADGE_FEED_SEARCH_DAYS: 7
  }));
  assert.match(q, /\{from:a@lusu\.ca from:b@lusu\.ca\}/);
  assert.match(q, /subject:"Daily cards"/);
  assert.match(q, /newer_than:7d/);
});

test('pickAttachmentName_ takes the CSV and ignores a signature image', () => {
  const S = load();
  assert.strictEqual(
    S.pickAttachmentName_(['logo.png', 'cards_2026-08-27.CSV'], '\\.csv$'),
    'cards_2026-08-27.CSV'
  );
  assert.strictEqual(S.pickAttachmentName_(['logo.png'], '\\.csv$'), '');
});
