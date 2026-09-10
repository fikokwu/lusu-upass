/**
 * Inbox ingest — the card office badge feed arrives as a daily email.
 *
 * The original Phase 2 design had the card office SFTP its file to a landing
 * VM, which notified a Cloud Run parser. The card office can send the CSV by
 * email instead, which removes that entire leg: Apps Script reads Gmail
 * natively, on a trigger, in the project that already exists. No subscriber,
 * no container, no second service to deploy or monitor.
 *
 * The registrar leg still uses SFTP (infra/sftp-landing/), so the VM stays.
 *
 * What email does NOT give us, and what this file has to supply instead:
 *
 *   Authentication. An SSH key proves who uploaded. A From header proves
 *   nothing at all — it is a string the sender chooses. So a message is
 *   trusted only if its address is in BADGE_FEED_SENDERS *and* the receiving
 *   server's own Authentication-Results says the domain was verified.
 *
 *   Delivery certainty. An SFTP put visibly succeeds or fails. Email gets
 *   spam-filed, delayed or dropped, and the failure mode is silent: we keep
 *   using yesterday's badges with nothing anywhere saying so. Hence
 *   checkBadgeFeedFreshness(), which is meant to run on its own trigger.
 *
 *   Exactly-once. A resent or corrected file must not ingest twice, so every
 *   message handled is recorded in InboxFiles by Gmail message ID.
 *
 * Nothing here writes to the master. Badges land in our own BadgeFeed tab —
 * a shadow of the master's UPASSID column in the same way Badges shadows
 * Active/ActivatedAt — and are overlaid at activation time.
 */

/** Append-only record of every message considered. Never truncated. */
var INBOX_FILES_HEADERS = ['Timestamp', 'MessageId', 'From', 'Subject', 'Filename', 'Rows', 'Status', 'Notes'];

/** Our shadow of the master's UPASSID column, sourced from the card office. */

var INBOX_STATUS = {
  INGESTED: 'INGESTED',
  REJECTED: 'REJECTED',   // failed the sender/authentication check
  BLOCKED:  'BLOCKED',    // parsed, but the content failed a guard
  SKIPPED:  'SKIPPED'     // no attachment matched; nothing to do
};

// ---------------------------------------------------------------------------
// Pure helpers — no Apps Script APIs, unit-tested under node.
// ---------------------------------------------------------------------------

/**
 * Parse RFC4180 CSV to a matrix of strings.
 *
 * Written out rather than using Utilities.parseCsv() so it can be tested under
 * node, and so the truncation check below exists at all — Utilities.parseCsv
 * accepts an unterminated quote and silently returns whatever it managed.
 *
 * Handles quoted fields containing commas, newlines and doubled quotes, and
 * accepts LF, CRLF or lone CR: the file has been through a report writer,
 * Windows and possibly Excel, and guessing one line ending either drops the
 * last row or splits every row in two.
 */
function parseCsv_(text) {
  var s = String(text == null ? '' : text);

  // Excel writes a UTF-8 BOM. Left in place it becomes part of the first
  // header name, so 'Student ID' would never bind and every row would look
  // like it had no student ID.
  if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);

  var rows = [], row = [], field = '', inQuotes = false, i = 0;

  while (i < s.length) {
    var c = s.charAt(i);

    if (inQuotes) {
      if (c === '"') {
        if (s.charAt(i + 1) === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i += 1; continue;
      }
      field += c; i += 1; continue;
    }

    if (c === '"')  { inQuotes = true; i += 1; continue; }
    if (c === ',')  { row.push(field); field = ''; i += 1; continue; }
    if (c === '\n' || c === '\r') {
      if (c === '\r' && s.charAt(i + 1) === '\n') i += 1;
      row.push(field); rows.push(row);
      row = []; field = ''; i += 1; continue;
    }

    field += c; i += 1;
  }

  // An unclosed quote means the body was truncated in transit. Silently
  // returning the rows we managed to parse would hand a partial roster to the
  // matcher, which is exactly how people fall off the allowlist.
  if (inQuotes) {
    throw new Error('Badge feed CSV ends inside an unclosed quote, so the file is ' +
      'truncated or malformed. Refusing to parse a partial roster.');
  }

  if (field !== '' || row.length) { row.push(field); rows.push(row); }

  // Blank lines carry no information and a trailing newline produces one.
  return rows.filter(function (r) {
    return r.some(function (v) { return String(v).trim() !== ''; });
  });
}

/**
 * Bind a CSV matrix to row objects keyed by normalised header, mirroring
 * readObjects_() so downstream code cannot tell where a row came from.
 *
 * Throws by name on a missing or duplicated column: the feed's header names
 * are provisional (see COL_FEED_* in Config.gs) and a renamed ID column would
 * otherwise match nobody and read as "no new badges today".
 */
function csvToObjects_(matrix, required) {
  if (!matrix || !matrix.length) return [];

  var header = matrix[0];
  var map = {}, dupes = [];
  header.forEach(function (h, i) {
    var key = normalize_(h);
    if (!key) return;
    if (map[key] != null) dupes.push(String(h)); else map[key] = i;
  });

  if (dupes.length) {
    throw new Error('Badge feed has duplicate column header(s): ' + dupes.join(', ') +
      '. Column binding would be ambiguous.');
  }

  var missing = (required || []).filter(function (h) { return map[normalize_(h)] == null; });
  if (missing.length) {
    throw new Error('Badge feed is missing required column(s): ' + missing.join(', ') +
      '. Found: ' + header.filter(String).join(' | '));
  }

  var keys = Object.keys(map);
  return matrix.slice(1).map(function (r, i) {
    var o = { _row: i + 2 };
    keys.forEach(function (k) { o[k] = r[map[k]] == null ? '' : r[map[k]]; });
    return o;
  });
}

/** Bare address from a From header: 'Card Office <co@lusu.ca>' -> 'co@lusu.ca'. */
function parseFromAddress_(from) {
  var s = String(from == null ? '' : from);
  var m = /<([^>]*)>/.exec(s);
  return (m ? m[1] : s).trim().toLowerCase();
}

/**
 * Read the receiving server's verdict on the sender's domain.
 *
 * Takes the FIRST Authentication-Results header only. Headers are prepended as
 * a message is handed along, so the first one was written by the server that
 * delivered to us — the only one we have any reason to trust. Any further
 * Authentication-Results headers arrived with the message and can say whatever
 * the sender wanted them to say.
 *
 * Scanning stops at the end of the header block. An attachment body can
 * contain arbitrary text, including lines that look exactly like a passing
 * authentication header.
 */
function parseAuthResults_(raw) {
  var text = String(raw == null ? '' : raw);
  var end = text.search(/\r?\n\r?\n/);
  var head = end === -1 ? text : text.slice(0, end);

  // Unfold continuations. A long Authentication-Results is wrapped onto
  // following lines that begin with whitespace, and dkim= routinely lands on
  // the continuation rather than the first line.
  var lines = head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/);

  var found = null;
  for (var i = 0; i < lines.length; i++) {
    var m = /^Authentication-Results\s*:\s*(.*)$/i.exec(lines[i]);
    if (m) { found = m[1]; break; }
  }
  if (found == null) return { present: false, dkim: '', spf: '', dmarc: '', raw: '' };

  function verdict(name) {
    var m = new RegExp('(?:^|[;\\s])' + name + '\\s*=\\s*([a-z]+)', 'i').exec(found);
    return m ? m[1].toLowerCase() : '';
  }

  return {
    present: true,
    dkim: verdict('dkim'),
    spf: verdict('spf'),
    dmarc: verdict('dmarc'),
    raw: found
  };
}

/**
 * Decide whether a message may be believed. Returns '' when trusted, or the
 * reason it was not — a string rather than a throw so it is pure and testable,
 * and so the caller can record the rejection before raising it.
 *
 * SPF alone is deliberately NOT sufficient. SPF validates the envelope sender
 * (Return-Path), which nobody ever sees; the From header we match against the
 * allowlist is a separate field entirely, and a message can pass SPF for one
 * domain while showing a From address from another. DKIM and DMARC both bind
 * the visible From, so one of those must pass.
 */
function senderTrustFailure_(meta, cfg) {
  var allowed = (cfg.BADGE_FEED_SENDERS || []).map(function (a) {
    return String(a).trim().toLowerCase();
  }).filter(String);

  if (!allowed.length) {
    return 'BADGE_FEED_SENDERS is empty, which trusts nobody. It fails closed on ' +
      'purpose — set it to the card office address before enabling the feed.';
  }

  var addr = parseFromAddress_(meta.from);
  if (!addr) return 'The message has no usable From address.';
  if (allowed.indexOf(addr) === -1) {
    return 'From "' + addr + '" is not in BADGE_FEED_SENDERS (' + allowed.join(', ') + ').';
  }

  if (!cfg.BADGE_FEED_REQUIRE_AUTH) return '';

  var auth = meta.auth || { present: false };
  if (!auth.present) {
    return 'No Authentication-Results header, so the receiving server did not verify ' +
      'the sending domain and the From address proves nothing.';
  }
  if (auth.dmarc === 'pass' || auth.dkim === 'pass') return '';

  return 'Sending domain not verified: dkim=' + (auth.dkim || 'absent') +
    ', dmarc=' + (auth.dmarc || 'absent') + ', spf=' + (auth.spf || 'absent') +
    '. SPF alone is not accepted — it validates the envelope sender, not the From ' +
    'address this allowlist matches on.';
}

/**
 * Merge incoming feed entries over what we already hold. Pure.
 *
 * A merge, never a replace. If the card office ever sends a delta rather than
 * a full dump — and nobody has confirmed which it is — replacing would drop
 * every badge not in today's file and deactivate those students at the next
 * PIM pull. Merging is wrong in the harmless direction: a card that should
 * have been withdrawn stays until a human withdraws it, rather than ten
 * thousand cards vanishing because one file was partial.
 *
 * The consequence, stated plainly so it is not discovered later: this path
 * cannot remove a badge. Withdrawal is staffAssignBadge()'s job at cutover.
 */
function mergeBadgeFeed_(existing, incoming) {
  var byId = {};
  var order = [];

  function put(e) {
    var id = normalizeStudentId_(e.studentId);
    if (!id) return;
    if (byId[id] == null) order.push(id);
    byId[id] = { studentId: id, badgeId: String(e.badgeId == null ? '' : e.badgeId).trim(),
                 receivedAt: e.receivedAt, messageId: e.messageId };
  }

  (existing || []).forEach(put);

  var added = 0, changed = 0, unchanged = 0;
  (incoming || []).forEach(function (e) {
    var id = normalizeStudentId_(e.studentId);
    if (!id) return;
    var prev = byId[id];
    var next = String(e.badgeId == null ? '' : e.badgeId).trim();
    if (!prev) { added++; put(e); return; }

    if (prev.badgeId === next) {
      // SAME CARD, SO NOT NEWS, AND THE DATE MUST NOT MOVE.
      //
      // ReceivedAt is what mergeBadgeSources_ weighs against the counter's
      // assignedAt. Re-stamping it every morning made a year-old card look
      // like today's information, so every card corrected at the counter was
      // overwritten by the next day's file -- while the student stood there
      // holding the card we had just been told about.
      //
      // The file repeating itself says nothing new. The date stays at the last
      // time this card actually changed, which is what it always meant.
      unchanged++;
      return;
    }

    // A DIFFERENT card is real news -- the card office reissued one -- and it
    // takes the new date and wins on recency, which is how a replacement
    // issued at the library still reaches the bus.
    changed++;
    put(e);
  });

  return {
    entries: order.map(function (id) { return byId[id]; }),
    added: added, changed: changed, unchanged: unchanged
  };
}

/**
 * How stale the feed is. Pure, so the alarm threshold is testable.
 *
 * "No file arrived" has to be loud. It is the failure mode email introduces
 * and SFTP did not have: nothing errors, the pipeline runs happily on
 * yesterday's badges, and the only symptom is a student at the farebox weeks
 * later asking why their new card does not work.
 */
function feedFreshness_(lastReceived, now, maxAgeHours) {
  if (!lastReceived) {
    return { stale: true, ageHours: null,
      reason: 'No badge feed has ever been ingested.' };
  }
  var ms = now.getTime() - new Date(lastReceived).getTime();
  var ageHours = ms / 3600000;
  return {
    stale: ageHours > maxAgeHours,
    ageHours: ageHours,
    reason: 'Last badge feed was ' + ageHours.toFixed(1) + 'h ago (limit ' + maxAgeHours + 'h).'
  };
}

/**
 * The Gmail search that finds candidate messages. Pure, so the query is
 * inspectable in a test rather than only in production logs.
 *
 * Gmail's {a b} braces mean OR. The date bound keeps the search cheap and
 * bounded; it is not a correctness guard, because InboxFiles is what actually
 * prevents reprocessing.
 */
function buildFeedQuery_(cfg) {
  var senders = (cfg.BADGE_FEED_SENDERS || []).map(function (s) {
    return String(s).trim();
  }).filter(String);

  var parts = ['has:attachment'];
  if (senders.length === 1) parts.push('from:' + senders[0]);
  else if (senders.length > 1) {
    parts.push('{' + senders.map(function (s) { return 'from:' + s; }).join(' ') + '}');
  }
  if (cfg.BADGE_FEED_SUBJECT) parts.push('subject:"' + cfg.BADGE_FEED_SUBJECT + '"');
  parts.push('newer_than:' + (cfg.BADGE_FEED_SEARCH_DAYS || 7) + 'd');
  return parts.join(' ');
}

/** Pick the attachment that looks like the feed. Pure. */
function pickAttachmentName_(names, pattern) {
  var re = new RegExp(pattern || '\\.csv$', 'i');
  var hit = (names || []).filter(function (n) { return re.test(String(n)); });
  return hit.length ? hit[0] : '';
}

// ---------------------------------------------------------------------------
// Apps Script side — Gmail, sheets, alerting.
// ---------------------------------------------------------------------------

/**
 * Refuse to run as the wrong account.
 *
 * A time-driven trigger runs as whoever installed it, and GmailApp then reads
 * THAT person's mailbox. Installed from a staff member's own session while
 * they happened to be reading VPFIN@LUSU.ca, the job would search an inbox the
 * feed never arrives in, find nothing, and report success forever.
 *
 * VPFIN@LUSU.ca is a role account and survives staff turnover, so pinning to
 * it is safe; what is not safe is silently pointing at somebody's personal
 * mail. Install the trigger while signed in as the role account.
 */
function assertInboxAccount_(cfg) {
  if (!cfg.BADGE_FEED_MAILBOX) return '';
  var expected = String(cfg.BADGE_FEED_MAILBOX).trim().toLowerCase();
  var actual = String(Session.getEffectiveUser().getEmail() || '').trim().toLowerCase();
  if (actual && actual === expected) return actual;
  throw new Error(
    'This job is running as "' + (actual || 'unknown') + '" but the badge feed arrives ' +
    'at "' + expected + '". A trigger runs as whoever installed it and reads that ' +
    'account\'s mail, so it would search the wrong inbox and report success having ' +
    'found nothing. Reinstall the trigger while signed in as ' + expected +
    ' (or change BADGE_FEED_MAILBOX if the feed genuinely moved).'
  );
}

/**
 * Whether a message already recorded in InboxFiles should be tried again. Pure.
 *
 * Only INGESTED is terminal. REJECTED, BLOCKED and SKIPPED all mean "this
 * message failed a check that a SETTING can fix" -- a sender not yet
 * allowlisted, a column name that did not match, a filename pattern that
 * missed. Treating them as final means correcting the setting changes nothing
 * and the file can never be taken: the run then reports "nothing new" about a
 * message it is deliberately ignoring, which reads exactly like no file having
 * arrived. A real card-office file was BLOCKED on a guessed column name and
 * became permanently unreachable that way.
 *
 * Retrying is self-limiting: BADGE_FEED_SEARCH_DAYS bounds the search window,
 * so a message that keeps failing ages out of it on its own.
 *
 * @param previousStatus the InboxFiles Status, or undefined if never seen
 */
function shouldRetryInboxMessage_(previousStatus) {
  return previousStatus !== INBOX_STATUS.INGESTED;
}

/** Message IDs already handled, and when the last file actually landed. */
function readInboxHistory_() {
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName('InboxFiles');
  if (!sheet || sheet.getLastRow() < 2) return { seen: {}, lastIngestedAt: null };

  var read = readObjects_(sheet, INBOX_FILES_HEADERS);
  var seen = {};
  var last = null;
  read.rows.forEach(function (r) {
    var id = String(field_(r, 'MessageId') == null ? '' : field_(r, 'MessageId')).trim();
    if (id) seen[id] = String(field_(r, 'Status') || '');
    if (String(field_(r, 'Status')) === INBOX_STATUS.INGESTED) {
      var ts = field_(r, 'Timestamp');
      if (ts && (!last || new Date(ts).getTime() > new Date(last).getTime())) last = ts;
    }
  });
  return { seen: seen, lastIngestedAt: last };
}

/**
 * Tell a human. Never throws: an alert that fails must not also destroy the
 * run that was trying to report a problem.
 */
function sendAlert_(subject, body, cfg) {
  var to = (cfg.ALERT_RECIPIENTS || []).filter(String);
  if (!to.length) {
    console.warn('ALERT (not sent, ALERT_RECIPIENTS is empty): ' + subject + '\n' + body);
    return false;
  }
  try {
    MailApp.sendEmail({ to: to.join(','), subject: '[U-Pass] ' + subject, body: body });
    return true;
  } catch (e) {
    console.error('Could not send alert "' + subject + '": ' + e.message);
    return false;
  }
}

/**
 * Ingest every unprocessed badge-feed email.
 *
 * READS the master; writes only our own tabs, so this is safe to run as often
 * as we like before cutover.
 */
function runBadgeFeedIngest() {
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID', 'BADGE_FEED_SENDERS']);
  assertInboxAccount_(cfg);

  return withLock_(function () {
    var history = readInboxHistory_();
    var query = buildFeedQuery_(cfg);
    var threads = GmailApp.search(query, 0, cfg.BADGE_FEED_MAX_THREADS || 25);

    var candidates = [];
    threads.forEach(function (t) {
      t.getMessages().forEach(function (m) {
        if (shouldRetryInboxMessage_(history.seen[m.getId()])) candidates.push(m);
      });
    });

    // Oldest first, so a corrected file resent later in the day is applied
    // after the one it corrects rather than before it.
    candidates.sort(function (a, b) { return a.getDate().getTime() - b.getDate().getTime(); });

    if (!candidates.length) {
      var msg = 'Badge feed: nothing new (' + query + ').';
      console.log(msg);
      return { messages: 0, ingested: 0, entries: 0, summary: msg };
    }

    var master = getMasterSheet_();
    var masterRead = readObjects_(master, [cfg.COL_STUDENT_ID, cfg.COL_BADGE_ID]);
    var existing = readBadgeFeedEntries_();

    // Match against master ⊕ what we already hold, so "replacement" means a
    // genuinely new card rather than one we ingested yesterday.
    var overlaid = applyBadgeFeedOverlay_(masterRead.rows, readEffectiveBadges_(), cfg).rows;

    var audit = [];
    var accepted = [];
    var ingested = 0;
    var now = new Date();

    candidates.forEach(function (m) {
      var id = m.getId();
      var from = m.getFrom();
      var subject = m.getSubject();

      function record(status, filename, rows, notes) {
        audit.push({ Timestamp: now, MessageId: id, From: from, Subject: subject,
                     Filename: filename || '', Rows: rows == null ? '' : rows,
                     Status: status, Notes: notes || '' });
      }

      var failure = senderTrustFailure_({ from: from, auth: parseAuthResults_(m.getRawContent()) }, cfg);
      if (failure) {
        record(INBOX_STATUS.REJECTED, '', null, failure);
        sendAlert_('Badge feed message rejected',
          'A message matching the badge-feed search was NOT trusted and has been ignored.\n\n' +
          'From:    ' + from + '\nSubject: ' + subject + '\nReason:  ' + failure + '\n\n' +
          'If this was genuine, add the address to BADGE_FEED_SENDERS. If it was not, ' +
          'somebody is sending files that look like the card office feed.', cfg);
        return;
      }

      var attachments = m.getAttachments();
      var name = pickAttachmentName_(attachments.map(function (a) { return a.getName(); }),
                                     cfg.BADGE_FEED_FILENAME_PATTERN);
      if (!name) {
        record(INBOX_STATUS.SKIPPED, '', null,
          'No attachment matched ' + (cfg.BADGE_FEED_FILENAME_PATTERN || '\\.csv$') +
          ' (saw: ' + attachments.map(function (a) { return a.getName(); }).join(', ') + ')');
        return;
      }

      var blob = attachments.filter(function (a) { return a.getName() === name; })[0];
      var feedRows;
      try {
        feedRows = csvToObjects_(parseCsv_(blob.getDataAsString()),
                                 [cfg.COL_FEED_STUDENT_ID, cfg.COL_FEED_BADGE_ID]);
      } catch (e) {
        record(INBOX_STATUS.BLOCKED, name, null, e.message);
        sendAlert_('Badge feed could not be parsed',
          'From:    ' + from + '\nFile:    ' + name + '\nError:   ' + e.message, cfg);
        return;
      }

      var matched = matchBadges_(feedRows, overlaid, cfg);
      try {
        assertOrphanRateAcceptable_(matched, cfg);
      } catch (e) {
        record(INBOX_STATUS.BLOCKED, name, feedRows.length, e.message);

        // A block aborts the whole run, so nothing reaches BadgeFeed — which
        // means any message already marked INGESTED above was NOT committed.
        // Recording it would mark it processed, skip it next run, and lose
        // those badges permanently. Only terminal decisions are kept; the
        // uncommitted ones are left unrecorded so they are retried.
        var terminal = audit.filter(function (a) { return a.Status !== INBOX_STATUS.INGESTED; });
        var dropped = audit.length - terminal.length;

        appendRows_('InboxFiles', INBOX_FILES_HEADERS, terminal);
        sendAlert_('Badge feed BLOCKED — orphan rate',
          e.message + (dropped ? '\n\n' + dropped + ' earlier message(s) in this run parsed ' +
            'cleanly but were NOT applied, and are left unprocessed so the next run retries them.' : ''),
          cfg);
        throw e;
      }

      matched.toSet.concat(matched.replacements).forEach(function (b) {
        accepted.push({ studentId: b.studentId, badgeId: b.badgeId,
                        receivedAt: m.getDate(), messageId: id });
      });

      ingested++;
      record(INBOX_STATUS.INGESTED, name, feedRows.length,
        'new ' + matched.toSet.length + ', replacements ' + matched.replacements.length +
        ', unchanged ' + matched.unchanged + ', orphans ' + matched.orphans.length +
        ', invalid ' + matched.invalid.length + ', blank IDs ' + matched.blank);
    });

    var merged = mergeBadgeFeed_(existing, accepted);
    if (accepted.length) {
      invalidateBadgeMap_();
      replaceRows_('BadgeFeed', BADGE_FEED_HEADERS, merged.entries.map(function (e) {
        return { StudentID: e.studentId, BadgeID: e.badgeId,
                 ReceivedAt: e.receivedAt, MessageId: e.messageId };
      }));
    }
    appendRows_('InboxFiles', INBOX_FILES_HEADERS, audit);

    var summary = 'Badge feed: ' + ingested + ' of ' + candidates.length +
      ' message(s) ingested; ' + merged.added + ' new badge(s), ' + merged.changed +
      ' replacement(s), ' + merged.unchanged + ' unchanged. Shadow now holds ' +
      merged.entries.length + ' badge(s). Master untouched.';
    console.log(summary);

    return {
      messages: candidates.length, ingested: ingested,
      entries: merged.entries.length, added: merged.added, changed: merged.changed,
      audit: audit, summary: summary
    };
  });
}

/**
 * Alarm when no badge feed has arrived recently.
 *
 * Meant for its own daily trigger, separate from the ingest. The ingest cannot
 * raise this itself: the exact failure is that it runs, finds nothing, and has
 * nothing to complain about.
 */
function checkBadgeFeedFreshness() {
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);
  var history = readInboxHistory_();
  var f = feedFreshness_(history.lastIngestedAt, new Date(), cfg.BADGE_FEED_MAX_AGE_HOURS);

  if (!f.stale) { console.log('Badge feed OK. ' + f.reason); return f; }

  sendAlert_('Badge feed is stale',
    f.reason + '\n\nThe pipeline is still running, on the badges it already holds. ' +
    'Email has no delivery receipt, so the likely causes are: the card office did not ' +
    'send, the message was spam-filed in ' + (cfg.BADGE_FEED_MAILBOX || 'the feed mailbox') +
    ', or the sending address changed and no longer matches BADGE_FEED_SENDERS.', cfg);
  console.warn('Badge feed STALE. ' + f.reason);
  return f;
}

/**
 * Summarise recent inbox activity for the staff page. Pure.
 *
 * Staff have no other view of whether the pipeline is being fed.
 * checkBadgeFeedFreshness() emails an alert, but an alert nobody happens to be
 * reading is not a status, and the failure mode this guards is silence — the
 * job runs, finds nothing, and reports success.
 *
 * Rejections and blocks are shown alongside successes deliberately. "No file
 * today" and "a file arrived and we refused it" look identical from the badge
 * counts alone and need completely different responses.
 */
function summariseInboxHistory_(rows, badgeCount, now, cfg, limit) {
  var entries = (rows || []).map(function (r) {
    return {
      timestamp: field_(r, 'Timestamp'),
      from: parseFromAddress_(field_(r, 'From')),
      subject: String(field_(r, 'Subject') == null ? '' : field_(r, 'Subject')),
      filename: String(field_(r, 'Filename') == null ? '' : field_(r, 'Filename')),
      rows: field_(r, 'Rows'),
      status: String(field_(r, 'Status') == null ? '' : field_(r, 'Status')),
      notes: String(field_(r, 'Notes') == null ? '' : field_(r, 'Notes'))
    };
  });

  function ms(v) {
    var t = v ? new Date(v).getTime() : NaN;
    return isNaN(t) ? 0 : t;
  }
  entries.sort(function (a, b) { return ms(b.timestamp) - ms(a.timestamp); });

  var counts = {};
  entries.forEach(function (e) { counts[e.status] = (counts[e.status] || 0) + 1; });

  var lastIngested = null;
  for (var i = 0; i < entries.length; i++) {
    if (entries[i].status === INBOX_STATUS.INGESTED) { lastIngested = entries[i]; break; }
  }

  var f = feedFreshness_(lastIngested ? lastIngested.timestamp : null, now,
                         cfg.BADGE_FEED_MAX_AGE_HOURS);

  return {
    mailbox: cfg.BADGE_FEED_MAILBOX || '',
    senders: (cfg.BADGE_FEED_SENDERS || []).slice(),
    maxAgeHours: cfg.BADGE_FEED_MAX_AGE_HOURS,
    stale: f.stale,
    ageHours: f.ageHours == null ? null : Math.round(f.ageHours * 10) / 10,
    reason: f.reason,
    lastIngestedAt: lastIngested ? String(lastIngested.timestamp) : null,
    badgeCount: badgeCount,
    counts: counts,
    recent: entries.slice(0, limit || 15).map(function (e) {
      return {
        timestamp: String(e.timestamp), from: e.from, subject: e.subject,
        filename: e.filename, rows: e.rows === '' || e.rows == null ? null : e.rows,
        status: e.status, notes: e.notes
      };
    })
  };
}

/**
 * Reset every stored feed date to one early instant. Preview by default.
 *
 * BadgeFeed.ReceivedAt was re-stamped to the current file's date on every
 * ingest, for every student, whether or not their card had moved. So the dates
 * in that tab do not record when a card changed -- they record when a file
 * arrived, which is a fact about us and not about the student. Nine counter
 * assignments have already lost to them.
 *
 * Undatable information should not win a recency comparison. Setting them all
 * behind every counter assignment says exactly that: the feed's current values
 * stand where nothing contradicts them, and a card a person actually looked at
 * beats them. A genuine reissue still wins, because a CHANGED value takes a
 * fresh date from that day's file -- see mergeBadgeFeed_.
 *
 * One-off. Once the dates mean what they say, this should never be needed again.
 */
function runResetFeedDates(options) {
  var opts = options || {};
  var cfg = requireConfig_(['MASTER_SPREADSHEET_ID']);
  var floor = new Date(2000, 0, 1);

  return withLock_(function () {
    var entries = readBadgeFeedEntries_();
    var stale = entries.filter(function (e) {
      return toTime_(e.receivedAt) > floor.getTime();
    });

    var shape = stale.length + ' of ' + entries.length + ' feed date(s) to reset';
    if (!opts.apply) {
      var preview = 'Feed date reset PREVIEW (nothing written) — ' + shape + '.\n' +
        '  These dates say when a FILE arrived, not when a card changed, and a\n' +
        '  counter assignment loses to them. Resetting puts every one behind\n' +
        '  every assignment, so a card a person looked at wins and a genuine\n' +
        '  reissue still takes a fresh date.\n' +
        '  Apply with runResetFeedDates({ apply: true, expect: ' + stale.length + ' }).';
      console.log(preview);
      return { applied: false, planned: stale.length, summary: preview };
    }

    if (Number(opts.expect) !== stale.length) {
      throw new Error('Refusing: you approved ' + opts.expect + ' but ' + stale.length +
        ' now qualify. Re-run runResetFeedDates() and check the number.');
    }

    replaceRows_('BadgeFeed', BADGE_FEED_HEADERS, entries.map(function (e) {
      return { StudentID: e.studentId, BadgeID: e.badgeId,
               ReceivedAt: floor, MessageId: e.messageId };
    }));
    invalidateBadgeMap_();

    var summary = 'Feed dates reset — ' + shape + '.\n' +
      '  Card numbers are untouched; only the dates moved.\n' +
      '  Run runActivation() next: the counter assignments that had been\n' +
      '  overwritten should come back. Confirm with diagnoseBadgeMismatch().';
    console.log(summary);
    return { applied: true, planned: stale.length, summary: summary };
  });
}
