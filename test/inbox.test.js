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
  'summariseInboxHistory_', 'INBOX_STATUS',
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

// --- what the staff page is told ------------------------------------------

/** [Timestamp, MessageId, From, Subject, Filename, Rows, Status, Notes] */
const inbox = (S, list) => S.readObjects_(
  fakeSheet('InboxFiles', [S.INBOX_FILES_HEADERS, ...list]), []).rows;

const NOW = new Date('2026-08-27T12:00:00Z');

test('a rejected message today does not make the feed look fresh', () => {
  const S = load();
  // The whole point of the panel. A file that arrived and was refused is not
  // a file that arrived — and from the badge counts alone the two are
  // indistinguishable, which is why rejections are shown next to successes.
  const rows = inbox(S, [
    ['2026-08-20T06:00:00Z', 'a', 'co@lusu.ca', 's', 'cards.csv', 900, 'INGESTED', ''],
    ['2026-08-27T06:00:00Z', 'b', 'evil@x.ca', 's', '', '', 'REJECTED', 'not allowlisted']
  ]);
  const f = S.summariseInboxHistory_(rows, 900, NOW, cfgWith(S, { BADGE_FEED_MAX_AGE_HOURS: 36 }));
  assert.strictEqual(f.stale, true);
  assert.match(f.lastIngestedAt, /2026-08-20/);
});

test('freshness follows the newest INGESTED message', () => {
  const S = load();
  const rows = inbox(S, [
    ['2026-08-20T06:00:00Z', 'a', 'co@lusu.ca', 's', 'old.csv', 900, 'INGESTED', ''],
    ['2026-08-27T06:00:00Z', 'b', 'co@lusu.ca', 's', 'new.csv', 950, 'INGESTED', '']
  ]);
  const f = S.summariseInboxHistory_(rows, 950, NOW, cfgWith(S, { BADGE_FEED_MAX_AGE_HOURS: 36 }));
  assert.strictEqual(f.stale, false);
  assert.match(f.lastIngestedAt, /2026-08-27/);
});

test('recent messages come back newest first, whatever order the tab is in', () => {
  const S = load();
  const rows = inbox(S, [
    ['2026-08-25T06:00:00Z', 'a', 'co@lusu.ca', 's', 'mid.csv', 1, 'INGESTED', ''],
    ['2026-08-27T06:00:00Z', 'b', 'co@lusu.ca', 's', 'new.csv', 2, 'INGESTED', ''],
    ['2026-08-20T06:00:00Z', 'c', 'co@lusu.ca', 's', 'old.csv', 3, 'SKIPPED', '']
  ]);
  const f = S.summariseInboxHistory_(rows, 0, NOW, S.CONFIG_());
  assert.deepStrictEqual(f.recent.map((m) => m.filename), ['new.csv', 'mid.csv', 'old.csv']);
  assert.deepStrictEqual(f.counts, { INGESTED: 2, SKIPPED: 1 });
});

test('a feed that has never run reports so rather than looking healthy', () => {
  const S = load();
  const f = S.summariseInboxHistory_([], 0, NOW, S.CONFIG_());
  assert.strictEqual(f.stale, true);
  assert.strictEqual(f.lastIngestedAt, null);
  assert.deepStrictEqual(f.recent, []);
});

test('the sender is shown as a bare address, not a display name', () => {
  const S = load();
  // Display names are attacker-chosen and can read like a different address.
  const rows = inbox(S, [
    ['2026-08-27T06:00:00Z', 'a', 'Card Office <co@lusu.ca>', 's', 'c.csv', 1, 'INGESTED', '']
  ]);
  const f = S.summariseInboxHistory_(rows, 1, NOW, S.CONFIG_());
  assert.strictEqual(f.recent[0].from, 'co@lusu.ca');
});

test('a BLOCKED message is retried once the setting is fixed', () => {
  const S = loadScope(FILES, EXPOSE.concat(['shouldRetryInboxMessage_', 'INBOX_STATUS']));

  // A real card-office file was BLOCKED on a guessed column name. Treating
  // BLOCKED as terminal meant correcting the column changed nothing: the next
  // run reported "nothing new" about the very message it was ignoring, which
  // is indistinguishable from no file having arrived.
  assert.strictEqual(S.shouldRetryInboxMessage_(S.INBOX_STATUS.BLOCKED), true);
  assert.strictEqual(S.shouldRetryInboxMessage_(S.INBOX_STATUS.REJECTED), true,
    'fix BADGE_FEED_SENDERS and the message must become reachable again');
  assert.strictEqual(S.shouldRetryInboxMessage_(S.INBOX_STATUS.SKIPPED), true,
    'fix BADGE_FEED_FILENAME_PATTERN and the attachment must be found');

  // The one terminal state. Re-ingesting a file already applied would replay
  // it over newer badges.
  assert.strictEqual(S.shouldRetryInboxMessage_(S.INBOX_STATUS.INGESTED), false);
  // Never seen at all.
  assert.strictEqual(S.shouldRetryInboxMessage_(undefined), true);
});

// --- the feed repeating itself is not news ---------------------------------

test('an unchanged card keeps its original date, not today\'s', () => {
  const S = loadScope(FILES, EXPOSE.concat(['mergeBadgeFeed_']));
  const old = new Date('2026-01-15T09:00:00Z');
  const today = new Date('2026-09-10T09:00:00Z');

  const merged = S.mergeBadgeFeed_(
    [{ studentId: '500', badgeId: '35519', receivedAt: old, messageId: 'm1' }],
    [{ studentId: '500', badgeId: '35519', receivedAt: today, messageId: 'm2' }]);

  assert.strictEqual(merged.unchanged, 1);
  assert.strictEqual(merged.entries[0].receivedAt.getTime(), old.getTime(),
    'the same card arriving again says nothing new, so the date must not move');
});

test('a changed card takes the new date, so a reissue still wins', () => {
  const S = loadScope(FILES, EXPOSE.concat(['mergeBadgeFeed_']));
  const old = new Date('2026-01-15T09:00:00Z');
  const today = new Date('2026-09-10T09:00:00Z');

  const merged = S.mergeBadgeFeed_(
    [{ studentId: '500', badgeId: '35519', receivedAt: old, messageId: 'm1' }],
    [{ studentId: '500', badgeId: '44444', receivedAt: today, messageId: 'm2' }]);

  assert.strictEqual(merged.changed, 1);
  assert.strictEqual(merged.entries[0].badgeId, '44444');
  assert.strictEqual(merged.entries[0].receivedAt.getTime(), today.getTime());
});

test('a card corrected at the counter survives the next morning\'s file', () => {
  const S = loadScope(FILES, EXPOSE.concat(['mergeBadgeFeed_', 'mergeBadgeSources_']));
  const januaryFile = new Date('2026-01-15T09:00:00Z');
  const counterFix = new Date('2026-09-09T14:00:00Z');
  const nextMorning = new Date('2026-09-10T09:00:00Z');

  // The feed has been repeating a stale card since January. A staff member saw
  // the physical card yesterday and corrected it. This morning's file says the
  // same stale thing it has said all year.
  const feed = S.mergeBadgeFeed_(
    [{ studentId: '500', badgeId: '35519', receivedAt: januaryFile, messageId: 'm1' }],
    [{ studentId: '500', badgeId: '35519', receivedAt: nextMorning, messageId: 'm2' }]);

  const merged = S.mergeBadgeSources_(feed.entries,
    [{ studentId: '500', badgeId: '77777', assignedAt: counterFix,
       previousBadgeId: '35519' }]);

  assert.strictEqual(merged.byId['500'], '77777',
    'the counter saw the card; the file only repeated itself');
});

test('but a genuine reissue still beats the counter', () => {
  const S = loadScope(FILES, EXPOSE.concat(['mergeBadgeFeed_', 'mergeBadgeSources_']));
  const counterFix = new Date('2026-09-09T14:00:00Z');
  const nextMorning = new Date('2026-09-10T09:00:00Z');

  // The library issued a replacement after the counter's correction.
  const feed = S.mergeBadgeFeed_(
    [{ studentId: '500', badgeId: '35519', receivedAt: new Date('2026-01-15'), messageId: 'm1' }],
    [{ studentId: '500', badgeId: '88888', receivedAt: nextMorning, messageId: 'm2' }]);

  // previousBadgeId is what the record said when staff looked: 35519. The feed
  // now says 88888, so the card office has moved on and that is real news.
  const merged = S.mergeBadgeSources_(feed.entries,
    [{ studentId: '500', badgeId: '77777', assignedAt: counterFix,
       previousBadgeId: '35519' }]);

  assert.strictEqual(merged.byId['500'], '88888',
    'a card that actually changed is news, and the student is carrying it');
});
