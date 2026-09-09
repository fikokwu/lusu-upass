/**
 * LUSU U-Pass — configuration.
 *
 * IDs and tunables come from Script Properties so the SAME code can run
 * against the staging spreadsheet or production by changing one property.
 * Nothing secret is ever committed here.
 *
 * Set properties via: Project Settings -> Script Properties, or setupProperties_().
 */

/**
 * MASTER WRITE SWITCH — the core safety interlock.
 *
 * While false, this system physically cannot modify UPass_Master_list. It may
 * read the master and it may write its own tabs (Badges, ActivationLog,
 * DataQuality, ...), which the frozen legacy script cannot see and is therefore
 * unaffected by.
 *
 * This is a SOURCE constant, not a Script Property, deliberately: flipping it
 * requires a code change, a review and a push, all recorded in git. A property
 * could be toggled from a settings pane with no trace.
 *
 * Flip to true ONLY at Phase 5 cutover, after the export has produced output
 * byte-identical to the legacy script for a full week -- OR, before cutover,
 * to exercise the write paths against a COPY of the master. That second case is
 * why WRITE_TARGET_SPREADSHEET_ID exists.
 */
var MASTER_WRITE_ENABLED = true;

/**
 * WHICH spreadsheet MASTER_WRITE_ENABLED authorises writes to.
 *
 * Without this the interlock has a hole. MASTER_WRITE_ENABLED is a source
 * constant precisely so that enabling writes requires a reviewed, git-recorded
 * change -- but MASTER_SPREADSHEET_ID is a Script Property, editable from a
 * settings pane with no trace. Enabling writes "because we are pointed at a
 * copy" would mean the only thing standing between this code and the live
 * spreadsheet is a property anyone can repoint.
 *
 * So writes to the master sheet are allowed only when the configured
 * MASTER_SPREADSHEET_ID matches this value. Repointing at production
 * re-blocks automatically, and moving the authorisation requires editing
 * source again.
 *
 * Empty means no spreadsheet is authorised, and assertWritable_ will name the
 * currently configured ID so it can be pasted here deliberately.
 */
var WRITE_TARGET_SPREADSHEET_ID = '';  // live U-Pass List ID: set locally, never published

/** Defaults. Any key here can be overridden by a Script Property of the same name. */
var CONFIG_DEFAULTS_ = {
  // --- Spreadsheet wiring -------------------------------------------------
  MASTER_SPREADSHEET_ID: '',                     // REQUIRED. Staging during development.
  MASTER_SHEET_NAME: 'UPass_Master_list',
  SOURCE_SPREADSHEET_ID: '',                     // Registrar weekly-tab workbook.

  // Tabs never treated as a registrar source. Matched with normalize_(), unlike
  // the legacy code which compared raw lowercase and so never actually matched
  // 'UPass_Master_list' against its 'Master_list' entry.
  EXCLUDE_TABS: [
    'UPass_Master_list', 'Run Log', 'Processed Tabs', 'Template',
    'MASTER', 'Master', 'Master_list', 'Badges', 'ActivationLog',
    'ExportHistory', 'InboxFiles', 'DataQuality', 'AuditLog',
    'IngestPreview', 'IngestLog', 'IngestedTabs', 'BadgeFeed', 'BadgeAssignments',
    'AbsenceStreak', 'OptInResetLog', 'OptInPayments', 'ManualAdditions',
    'LegacyExport', 'LegacyDiff', 'LastExportFile', 'StudentDirectory'
  ],
  // Sheet IDs (gid) never ingested — the scratch/pimid paste tab. Excluded by
  // ID because names get renamed and the tab holds several conflicting schemas.
  EXCLUDE_SHEET_IDS: [],

  // A HIDDEN tab is not a source. Hiding it is the only signal a spreadsheet
  // offers for "this is archived, stop looking at it", and whoever hid last
  // year's weekly tabs meant exactly that. Reading them anyway walks the
  // master backwards through a year of superseded data.
  //
  // Set true only to ingest a tab somebody hid by accident, and unhide it
  // instead if you can -- this flag turns the archive back on wholesale.
  INGEST_INCLUDE_HIDDEN: false,

  // Only tabs whose NAME matches this regular expression are ingested. Empty
  // means no name filter at all.
  //
  // The workbook accumulates a tab per week and never loses one, so "every tab
  // that parses" eventually means "every student ever enrolled, at whatever
  // fees they were charged at the time". Pinning the academic year is what
  // keeps an ingest about the students who are here now.
  //
  // A pattern that matches NOTHING is a loud error, not an empty run: an
  // ingest that silently applies zero tabs reports success and changes
  // nothing, which is indistinguishable from working.
  INGEST_TAB_PATTERN: '',

  // Which academic year's tabs to ingest.
  //
  //   'current'  the year today falls in — rolls over on 1 August by itself
  //   '2026'     pin to 2026-27, for reprocessing a past year deliberately
  //   ''         off; fall back to INGEST_TAB_PATTERN and the hidden rule alone
  //
  // 'current' rather than a hardcoded year deliberately. A pinned 2026 keeps
  // working until next August and then silently ingests last year's tabs
  // forever — the precise failure this is here to prevent, and one that
  // reports success the whole time it is happening.
  INGEST_ACADEMIC_YEAR: 'current',

  // August starts the academic year, so Aug 2026 -> Jul 2027 (fall, winter,
  // spring and summer terms) is one year, named 2026.
  ACADEMIC_YEAR_START_MONTH: 8,

  // How many tabs one runIngest() applies before stopping and telling you how
  // many are left. Apps Script kills a function at six minutes, and each tab
  // costs a full re-read of a ~10,000-row master; a first run over a term of
  // weekly tabs would die part-way with no record of where it got to. The
  // ledger makes stopping safe -- re-run to continue where it left off.
  INGEST_MAX_TABS_PER_RUN: 5,

  // --- Registrar (Colleague) source -> master mapping ---------------------
  // Explicit pairs, deliberately. The legacy config expressed this as two
  // parallel arrays (COLUMNS_TO_COPY and MASTER_HEADERS) aligned only by
  // position, with no assertion they were even the same length -- so a change
  // to the Colleague report would have shifted every column silently.
  //
  // Source names are Ellucian Colleague field labels. Confirm them with TSC
  // before trusting them; they are inherited, not documented.
  SOURCE_COLUMN_MAP: [
    { source: 'StudentID',               master: 'Student ID' },
    { source: 'First Name',              master: 'First Name' },
    { source: 'Last Name',               master: 'Last Name'  },
    { source: 'SLBUS',                   master: 'SLBUS'      },
    { source: 'SLBUO',                   master: 'SLBUO'      },
    { source: 'Student Load',            master: 'Status'     },  // F / P
    { source: 'Active Home Loc',         master: 'Campus'     },  // TBAY / ORIL / KENO
    { source: 'Stu Current Acad Levels', master: 'Level'      }   // UG / GR
  ],

  // Fee columns the REGISTRAR owns. These are refreshed from the weekly tab on
  // every ingest, not only when the amount changes: the master's cells are a
  // mirror of Colleague rather than something anyone authors by hand, so a
  // stale or hand-edited price cannot survive a run.
  //
  // 'Optin Fee' is deliberately absent. It records an opt-in taken at the LUSU
  // counter, exists only in the master, and a registrar file has never heard of
  // it -- stamping it from the source would wipe the counter's record of a
  // student who paid in person and take them off the bus.
  REGISTRAR_PRICE_COLUMNS: ['SLBUS', 'SLBUO'],

  // --- Badge feed (card office) -> our BadgeFeed shadow --------------------
  // The feed arrives as a daily EMAIL attachment, not over SFTP. The card
  // office can send the CSV, which removes the Cloud Run parser and the
  // Pub/Sub leg entirely -- Apps Script reads Gmail natively. The registrar
  // leg still uses infra/sftp-landing/, so that VM stays.
  //
  // CONFIRMED against real card-office files, no longer provisional. The
  // "facilities codes and support for SFT process" CSV carries exactly two
  // columns: `Student ID | Card Number`. The badge column was guessed as
  // 'Badge ID' and was wrong -- the header validation caught it and BLOCKED
  // the file rather than matching nothing, which is what it is there for.
  //
  // assertOrphanRateAcceptable_ remains the backstop for a header that matches
  // but holds the wrong content.
  COL_FEED_STUDENT_ID: 'Student ID',
  COL_FEED_BADGE_ID: 'Card Number',

  // Write the card office's badges through to the master's UPASSID column,
  // retiring the in-memory overlay as the only place they are recorded.
  //
  // OFF, and it must stay off until the LEGACY SENDER IS SWITCHED OFF. The
  // legacy export ships column L on `if (rfid)` alone -- no fee test, no campus
  // test, no opt-out test -- so filling that column while its trigger still
  // runs hands Transit every one of our additions and none of our removals, by
  // a path no guard in this project sits on. Our own export does not need this
  // flag at all: applyBadgeFeedOverlay_ already supplies those badges.
  //
  // Turning it on does not itself write anything. See runBadgeWriteThrough().
  BADGE_WRITE_THROUGH_ENABLED: false,

  // Ceiling on an UNATTENDED write-through, which the hourly pipeline runs.
  //
  // The manual path names the exact number of changes it expects, so nothing
  // is written that a person did not read first. A scheduled run cannot do
  // that, so it gets the other half of the same guarantee: a normal hour moves
  // a handful of cards, and anything above this is not a busy afternoon at the
  // card office -- it is the feed or the master having changed shape. Refuses
  // and alerts rather than writing thousands of rows nobody asked for.
  //
  // The first backfill is far larger than this on purpose. Run it by hand with
  // { apply: true, expect: N }, which is not subject to this cap.
  BADGE_WRITE_THROUGH_MAX_PER_RUN: 500,

  // Who may send the feed. Fails CLOSED: an empty list trusts nobody.
  //
  // A From header is a string the sender picks, so the allowlist alone proves
  // nothing -- BADGE_FEED_REQUIRE_AUTH is what makes it mean something, by
  // additionally requiring the receiving server's own DKIM/DMARC verdict.
  // Leave it on. SPF is deliberately not accepted on its own: it validates the
  // envelope sender, not the From address matched here.
  BADGE_FEED_SENDERS: [],
  BADGE_FEED_REQUIRE_AUTH: true,

  // The mailbox the feed lands in. A time-driven trigger runs as whoever
  // installed it and reads THAT account's mail, so this is asserted at run
  // time: installed from a personal session the job would search the wrong
  // inbox, find nothing and report success forever. VPFIN@LUSU.ca is a role
  // account and survives staff turnover, which is why it is safe to pin to.
  BADGE_FEED_MAILBOX: 'VPFIN@LUSU.ca',

  BADGE_FEED_SUBJECT: '',                        // optional extra search filter
  BADGE_FEED_FILENAME_PATTERN: '\\.csv$',
  BADGE_FEED_SEARCH_DAYS: 7,                     // search window; InboxFiles prevents reprocessing
  BADGE_FEED_MAX_THREADS: 25,

  // Email has no delivery receipt. If nothing arrives the pipeline keeps
  // running on the badges it already holds and nothing errors, so staleness
  // has to be alarmed on explicitly. 36h allows a weekend-adjacent late send
  // without crying wolf on an ordinary daily cadence.
  BADGE_FEED_MAX_AGE_HOURS: 36,

  // Master rows absent from the registrar source for this many consecutive
  // ingests are reported as likely graduations. One truncated or partial
  // source file must never be enough to condemn a roster, which is why this is
  // a streak rather than a single observation.
  STALE_ROW_INGESTS: 3,

  // Refuse to advance absence streaks when more than this share of the
  // CURRENTLY RIDING roster is missing from the registrar file at once.
  //
  // Measured, not guessed: a single FALL 2026 AUG 24 tab -- dated before term
  // starts -- is missing 914 of the 2137 riders. About 3,000 people graduated
  // in 2026 across all campuses, so a real share of that 914 HAS left; the
  // rest are continuing students who have not registered yet. One file cannot
  // tell them apart, and they need opposite treatment.
  //
  // Time is what separates them: a continuing student reappears in a later
  // weekly file and their streak clears, a graduate never does. This guard
  // stops the streak running during the weeks when it cannot distinguish
  // them. Expect it to block through registration and pass on its own.
  //
  // It will block again at every annual rollover, which is when it matters
  // most: a genuine roster change and a truncated upload look identical from
  // the data, and the difference is a judgement a person makes.
  ABSENCE_ALERT_PCT: 15,
  // Below this many riders the check is skipped -- on a small staging copy a
  // handful of absences is a large percentage and would block for nothing.
  MIN_ABSENCE_SAMPLE: 50,

  // How long a student added at the counter is exempt from absence ageing.
  //
  // Without this the feature eats itself. A hand-added student is by
  // definition absent from the registrar file -- that is why they were added
  // by hand -- so they would accrue a streak from their very first ingest and
  // be marked NOT_CURRENT_STUDENT after STALE_ROW_INGESTS runs. The student
  // who just paid at the desk would be the first one taken off the bus.
  //
  // 45 days spans a registration lag and a term's worth of weekly files. Past
  // it they are treated like anybody else: if the registrar still does not
  // send them, they probably are not enrolled.
  MANUAL_ADD_GRACE_DAYS: 45,

  // How many of the most recent weekly tabs count as "current" when deciding
  // whether the registrar still sends a student. Judged against the LAST tabs
  // in workbook order, not against every tab ever: a workbook holding a year of
  // weekly tabs contains everyone who was ever enrolled, so a union across all
  // of them can never identify a graduate. The tabs actually used are named in
  // the run summary, because "most recent by position" is an assumption about
  // how the registrar appends and needs to be verifiable at a glance.
  INGEST_CURRENT_TABS: 1,

  // --- Master list columns (bound by NAME, never by index) ----------------
  COL_STUDENT_ID: 'Student ID',
  COL_FIRST_NAME: 'First Name',
  COL_LAST_NAME: 'Last Name',
  COL_SLBUS: 'SLBUS',                            // Thunder Bay bus levy — QUALIFYING
  COL_SLBUO: 'SLBUO',                            // Orillia bus levy — NOT qualifying
  COL_STATUS: 'Status',
  // What the registrar's codes mean, spelled out. 'F' and 'P' are obvious to
  // whoever has worked the counter for a year and opaque to whoever started
  // last week, and the staff app is read by both. Pairs rather than an object
  // so an unrecognised code is echoed as itself instead of vanishing.
  STUDENT_STATUSES: [
    { code: 'F', label: 'Full-time' },
    { code: 'P', label: 'Part-time' }
  ],
  STUDENT_LEVELS: [
    { code: 'UG', label: 'Undergraduate' },
    { code: 'GR', label: 'Graduate' }
  ],
  COL_CAMPUS: 'Campus',
  COL_LEVEL: 'Level',
  COL_ENROL_TYPE: 'EnrolType',                   // renamed from 'Column 9'
  COL_OPTIN_FEE: 'Optin Fee',                    // QUALIFYING (stored as TEXT)
  // Running count of cards replaced for this student. Written by the staff
  // app's assign button when it supersedes a card that already worked; a first
  // issue is not a replacement. Nothing read or wrote this column before --
  // it existed in the master and in this config and was used nowhere, so the
  // count staff were being asked about was not being kept anywhere.
  COL_REPLACEMENTS: 'Replacements',

  // The vocabulary that column actually holds. It is a DATA VALIDATION LIST in
  // the sheet -- NA, RP 1, RP 2, RP 3 -- and setValue() is not blocked by
  // validation, so writing a bare 2 into it succeeds, leaves the cell holding
  // an out-of-list value, and reports nothing anywhere. The read path only
  // survived because parseMoney_('RP 2') strips the prefix and returns 2.
  //
  // Here rather than hardcoded in the writer, so a change to the sheet's
  // vocabulary is a settings edit rather than a push.
  REPLACEMENTS_PREFIX: 'RP ',
  REPLACEMENTS_ZERO_TEXT: 'NA',

  COL_BADGE_ID: 'UPASSID',
  COL_ACTIVE: 'Active',                          // appended at cutover
  COL_ACTIVATED_AT: 'ActivatedAt',               // appended at cutover

  // --- Activation rule ----------------------------------------------------
  // A badge is active if ANY qualifying fee is NON-ZERO, a badge is present,
  // and the campus is in EXPORT_CAMPUSES.
  //
  // The fee test is "not zero", never a specific amount: rates change yearly
  // ($282 in 2025-26, $316 full-year / $210 partial in 2026-27) and any rule
  // keyed to a magnitude breaks silently when they are updated.
  //
  // SLBUO is deliberately absent: it is the Orillia levy and never entitles a
  // student to Thunder Bay Transit.
  QUALIFYING_FEE_COLUMNS: ['SLBUS', 'Optin Fee'],

  // --- EnrolType is an activation input, not a label ----------------------
  //
  // A student charged through tuition ('Auto Enrolled') may request an opt-out
  // under the current policy and be approved. Their SLBUS is the REGISTRAR'S
  // and is stamped back from the weekly file on every ingest, so the counter
  // cannot zero it -- which means the EnrolType marker is the only thing in
  // the system that can take an approved opt-out off the bus. Treating this
  // column as decoration leaves every refunded student riding.
  //
  // Matched with normalize_(), so 'Opt-Out Fee Refunded' and
  // 'opt out fee refunded' are the same value.
  ENROL_OPTED_OUT: ['Opt-Out Fee Refunded', 'Fee Removed'],

  // NOTE: the EnrolType column is a dropdown in the spreadsheet. Add
  // 'Auto Enrolled' to its data-validation list BEFORE the next ingest, or
  // every renamed cell is flagged invalid -- and if the rule is set to reject
  // rather than warn, the write fails outright.

  // EnrolType values that entitle a student to ride with NO fee in either
  // column. EMPTY until confirmed, deliberately: 'Staff' and 'HUM101' are both
  // plausibly fee-exempt, and guessing wrong here either puts people on a bus
  // who should not be on it or takes people off who should. An empty list
  // changes nothing -- those students read as NO_QUALIFYING_FEE today and will
  // keep doing so until somebody says otherwise.
  // EnrolType values that entitle a student to ride with NO fee in either
  // column. These people are on the bus by entitlement rather than by payment,
  // so the fee test is skipped for them entirely -- they still need a card and
  // a Thunder Bay campus like everybody else.
  ENROL_FEE_EXEMPT: ['Staff', 'HUM101', 'IAP'],

  // The full set, for the staff app's dropdown and so an unrecognised value in
  // the column can be reported rather than silently ignored.
  // In the sheet's dropdown order, so the app and the spreadsheet read the same.
  ENROL_TYPES: ['Auto Enrolled', 'Opt-in', 'HUM101', 'Staff', 'Fee Removed',
                'Opt-Out Fee Refunded', 'IAP', 'Not Enrolled'],

  // The only values a staff member may set by hand.
  //
  // Everything else is excluded on purpose. 'Opt-in' and 'Opt-Out Fee Refunded'
  // carry MONEY: setting them from a dropdown would put a student on or off the
  // bus with no amount, no method, no receipt and no dated ledger row -- and
  // the 15 September reset reads that ledger to tell a payment made this year
  // from last year's leftover. A hand-set 'Opt-in' would be wiped in September
  // with nothing anywhere to show the student ever paid.
  //
  // 'Auto Enrolled' and 'Not Enrolled' are excluded too: they follow SLBUS, and
  // a hand-set value would be overwritten by the next ingest anyway.
  ENROL_MANUAL_VALUES: ['Staff', 'HUM101', 'IAP'],

  // Entitlements that only exist at one campus, so the enrolment type settles
  // the campus question by itself.
  //
  // HUM101 and IAP are Thunder Bay programmes -- being on one IS being at
  // Thunder Bay. 'Staff' is deliberately absent: staff work at Orillia too, so
  // it says nothing about where somebody is.
  //
  // This FILLS A BLANK, it does not overrule a recorded campus. 954 rows have
  // no campus at all and those are the ones this rescues. A row that says
  // HUM101 *and* ORIL is a contradiction, and quietly resolving it in favour
  // of Thunder Bay would put an Orillia student on a Thunder Bay bus on the
  // strength of a data-entry error -- so that case is reported for a human
  // instead. See ENROL_CAMPUS_CONFLICT in DataQuality.gs.
  ENROL_IMPLIES_CAMPUS: [
    { enrol: 'HUM101', campus: 'TBAY' },
    { enrol: 'IAP',    campus: 'TBAY' }
  ],

  // Old spellings and their replacements, applied token by token to every
  // EnrolType cell the ingest visits. The rename happens as a side effect of
  // the ordinary weekly run rather than as a migration script somebody has to
  // remember to execute -- and it reaches cells the derivation cannot touch,
  // like 'Auto Enrol, Opt-Out Fee Refunded', where only the one token changes
  // and the opt-out marker is left exactly where it is.
  //
  // Leave the old entry here permanently. Removing it once the sheet looks
  // clean would strand any row that was hidden, filtered out, or added from a
  // stale copy after the rename.
  ENROL_ALIASES: [
    { from: 'Auto Enrol', to: 'Auto Enrolled' }
  ],

  // --- EnrolType derived from the registrar levy --------------------------
  //
  // A student the registrar charges (SLBUS != 0) is automatically enrolled; a
  // student they charge nothing is not. The ingest keeps these two in step
  // with SLBUS so the column means something on every row rather than only on
  // the rows somebody has touched.
  //
  // Both take the double L, which is standard in Canadian and British English
  // for the inflected form: 'enrol' -> 'enrolled', though the noun stays
  // 'enrolment' with one. The sheet's original 'Auto Enrol' is migrated by
  // ENROL_ALIASES above rather than left to drift alongside the new spelling.
  ENROL_AUTO_TEXT: 'Auto Enrolled',
  ENROL_NOT_ENROLLED_TEXT: 'Not Enrolled',

  // ONLY these two values are ever overwritten by that derivation. Everything
  // else in the column is a decision a person made -- an approved opt-out, a
  // counter payment, a staff or HUM101 or IAP entitlement -- and the registrar
  // has no opinion about any of them.
  //
  // This is the guard that matters most in the whole file. Stamping 'Auto
  // Enrol' onto every SLBUS != 0 row would put every APPROVED OPT-OUT back on
  // the bus at the next ingest: those students still carry the levy, because
  // the refund happens in tuition and SLBUS is stamped back from the weekly
  // file regardless. It would silently undo the thing the opt-out marker
  // exists to record.
  //
  // 'Auto Enrol' stays listed as well as 'Auto Enrolled'. It is the old
  // spelling, and dropping it would make every not-yet-renamed row look like a
  // human decision -- so the ingest would stop maintaining those rows and
  // leave them on the old spelling for good.
  ENROL_DERIVED_VALUES: ['Auto Enrolled', 'Auto Enrol', 'Not Enrolled'],
  // TWO LISTS, TWO JOBS. Do not merge them.
  //
  // EXPORT_CAMPUSES is who may ride: it gates activation and wouldExport_, and
  // it is Thunder Bay alone because Thunder Bay Transit is the only operator
  // this pass is good on. KNOWN_CAMPUSES is only a spelling list -- what
  // DataQuality accepts without raising UNKNOWN_CAMPUS, what the staff app
  // offers in its dropdown, and what staffSetCampus validates against.
  //
  // A new campus therefore joins KNOWN_CAMPUSES and nothing else. Adding one to
  // EXPORT_CAMPUSES to silence a data-quality finding would put a campus that
  // Thunder Bay Transit does not serve onto the allowlist, and the finding it
  // silenced (SLBUS_ON_NON_TBAY) is the one that would have told you.
  EXPORT_CAMPUSES: ['TBAY'],
  // BAR2 is the second Barrie campus, added 2026-09-07. Registrar-issued, so
  // it is a real value rather than a typo the scan should keep reporting.
  KNOWN_CAMPUSES: ['TBAY', 'ORIL', 'BARR', 'BAR2', 'KENO'],

  // --- Export -------------------------------------------------------------
  // Every badge is emitted once per facility code. This is intended and
  // permanent: we cannot tell which physical batch a card belongs to, so the
  // card is registered under both. Output is 2x the active-badge count.
  FACILITY_CODES: ['2922', '1943'],
  EXPORT_FILENAME: 'LakeheadTransitCards.txt',   // remote name is FIXED

  // OBSERVED, not inferred. Measured against a real legacy
  // LakeheadTransitCards.txt: 5,014 lines, 50,139 bytes, 2,507 students.
  // Two of the three guesses these replaced were wrong.
  EXPORT_LINE_ENDING: 'lf',                      // 'lf' | 'crlf' — confirmed, zero CR bytes
  // The real file ends on a digit. A trailing newline would have made our
  // output one byte longer than the legacy file on every single run.
  EXPORT_TRAILING_NEWLINE: false,
  // NOT sorted. The legacy file is in master-sheet row order, and sorting
  // "to make diffs meaningful" would have made every line differ instead.
  EXPORT_SORT: false,

  // Facility-major, not student-major: all 2922 tokens in student order, then
  // all 1943 tokens in the SAME student order. Our builder looped students on
  // the outside and emitted 2922X, 1943X, 2922Y — interleaved, so every line
  // after the first would have differed even with identical students.
  EXPORT_GROUP_BY_FACILITY: true,

  // The legacy file contains duplicate tokens where two students hold one
  // card, and reproducing it means keeping them. Deduplicating is tidier and
  // is what this builder used to do, but it silently absorbs a data problem
  // the DUPLICATE_BADGE scan exists to surface — an export that quietly
  // papers over a shared card is how nobody ever notices one.
  EXPORT_DEDUPE_TOKENS: false,
  // --- Transmission to Transit --------------------------------------------
  //
  // The Azure Function that fronts Transit's SFTP server. The URL carries its
  // own function key, so it is a CREDENTIAL: it lives in Script Properties and
  // never in source, and rotating it is a settings change rather than a push.
  //
  // Empty means the send path cannot run at all, which is the correct state
  // until cutover -- see DRY_RUN below, the outbound equivalent of
  // MASTER_WRITE_ENABLED.
  TRANSMIT_URL: '',
  TRANSMIT_TIMEOUT_NOTE: 'UrlFetchApp has no timeout knob; a hung endpoint ' +
    'fails the execution rather than hanging forever.',

  // What was last sent, kept as our own tab rather than a Drive file. The
  // legacy script backs up to Drive; DriveApp needs a Drive OAuth scope, and
  // every scope this project declares is one every web-app user must grant.
  LAST_EXPORT_TAB: 'LastExportFile',

  // Skip a send whose file is byte-identical to the one last accepted.
  //
  // The pipeline now sends every hour, and the roster does not change every
  // hour. Transit keeps the previous file until a new one replaces it, so
  // re-uploading the same bytes changes nothing at the farebox -- it just
  // spends a network call and puts a row in ExportHistory that says a send
  // happened when nothing about the allowlist moved. Twenty-four of those a
  // day makes the log unreadable, which is worse than useless: it is the log
  // somebody will be reading when they need to know when a student's access
  // actually changed.
  //
  // Set false to send unconditionally.
  EXPORT_SKIP_UNCHANGED: true,

  // --- Guardrails ---------------------------------------------------------
  //
  // The breaker triggers only on a DROP, never on growth. That matters here:
  // the roster reaches ~10,000 but fills in gradually through September as
  // students enrol, so the active count climbs steadily for weeks. Growth of
  // any size is always allowed to send.
  //
  // At the annual rollover the count collapses and the breaker will block. That
  // is correct and deliberate -- do NOT "fix" it by widening the threshold or
  // adding a seasonal bypass. A near-total drop is indistinguishable, from the
  // data alone, between "new academic year" and "the ingest just wiped the
  // sheet", and the second one de-provisions every student within about three
  // hours. Requiring one human approveBlockedExport() per year is the whole
  // point: it puts a person in the loop at the single moment the stakes peak.
  CIRCUIT_BREAKER_DROP_PCT: 5,   // block the export if active count falls >5%
  ORPHAN_ALERT_PCT: 10,          // a high orphan rate means an ID-format mismatch
  // Below this many matchable feed rows the orphan check is skipped: on a
  // five-row test file one genuine orphan is 20% and would block for nothing.
  MIN_ORPHAN_SAMPLE: 20,
  // The FORMAT guard: digits only, and a sane length. Its real job is catching
  // a cell holding words -- the legacy export accepted anything truthy and
  // would happily ship '2922Opt-in' to Transit as a credential.
  //
  // The floor is 2 because TSC genuinely sends short card numbers (21, 199,
  // 433, 575 alongside the usual five digits). Raising it back would refuse
  // real cards.
  //
  // Short badges are still REPORTED, as SHORT_BADGE in the data-quality scan.
  // A run of 2- and 3-digit values among five-digit ones is also exactly what
  // stripped leading zeros look like (00021 -> 21), and that would be a wrong
  // card number rather than a short one. Accepting them silently is how such a
  // thing goes unnoticed for a year.
  MIN_BADGE_DIGITS: 2,
  MAX_BADGE_DIGITS: 10,

  // Below this many digits a badge is unusual enough to report, without being
  // refused. Purely an eyebrow: nothing keys off it but the scan.
  SHORT_BADGE_DIGITS: 5,

  // --- Staff web app ------------------------------------------------------
  // An Apps Script web app deployed with domain access is reachable by EVERY
  // account in the domain, students included. This allowlist -- not the
  // deployment setting -- is what makes it staff-only, and it fails CLOSED: an
  // empty list authorises nobody rather than everybody.
  STAFF_EMAILS: [],

  // --- Student lookup -----------------------------------------------------
  //
  // OFF until cutover, deliberately. Before Phase 5 the legacy script is still
  // what PIM reads, and this app answers from OUR activation rule -- which is
  // the corrected one. Telling a student "you are active" while the legacy
  // export drops them is worse than showing nothing, so publishing the page
  // early is made impossible rather than merely discouraged.
  STUDENT_APP_ENABLED: false,

  // Addresses that may open the student page while STUDENT_APP_ENABLED is
  // false, so it can be tested against real data before it is published.
  //
  // This exists so testing does not require flipping the switch for ten
  // thousand people. The switch is what stops a student being told "your pass
  // is active" while the legacy export -- still the thing PIM actually reads
  // -- drops them; being told the wrong thing by an official page is worse
  // than being shown nothing.
  STUDENT_APP_PREVIEW_EMAILS: [],

  // How a student is matched to their record. NEVER by an ID they type: the
  // master holds names, fee status and card numbers, so a typed ID would let
  // anyone read anyone. Identity comes from the signed-in Google account only.
  //
  // The master has no email column today. Until the registrar ingest can add
  // one, the mapping lives in our own StudentDirectory tab -- see
  // runBuildStudentDirectory().
  COL_EMAIL: 'Email',
  SOURCE_EMAIL_COLUMN: '',       // Colleague field name. Confirm with TSC before setting.
  SUPPORT_CONTACT: 'the LUSU U-Pass office',

  // Who ISSUES a student card, which is not who records it. The library issues
  // the card; the student then brings it to the LUSU office, which is what puts
  // the number against their record. Sending a card-less student to LUSU first
  // is a wasted trip -- they have nothing to record yet.
  CARD_ISSUER: 'the library',

  // Who is NOT charged the levy automatically, and therefore has to opt in at
  // the counter to ride. Part-time and graduate students today.
  //
  // Used only to choose which sentence a student is shown when they have no
  // fee. It is not an eligibility rule and activationDecision_ never reads it:
  // eligibility stays "a non-zero fee, whoever you are". Getting these lists
  // wrong shows somebody the wrong advice, not the wrong answer.
  //
  // THE REGISTRAR OWNS Status AND Level. A counter-added row may carry values a
  // staff member typed, and the weekly file corrects them -- see the upsert in
  // computeIngestPlan_. So this advice follows the registrar as soon as it has
  // an opinion, which is the right way round: the counter is guessing until
  // the file arrives.
  // A payment that goes on the student's TUITION, not into our till.
  //
  // It is the registrar's levy by another route, so it is recorded in SLBUS and
  // the enrolment type is the derived 'Auto Enrolled' rather than 'Opt-in'.
  // Every other method is money we took at the counter and belongs in
  // Optin Fee, which the registrar has never heard of.
  //
  // Writing SLBUS from here is the ONE exception to "the registrar owns that
  // column", and it is a bridge rather than a claim: the charge posts to
  // Colleague, so the weekly file returns the same value and the ingest simply
  // confirms it. If it ever stops posting, the ingest zeroes SLBUS and
  // deriveEnrolType_ flips the row to 'Not Enrolled' -- the student drops off
  // quietly, so a change to how these charges post is a change to this.
  OPTIN_TUITION_METHODS: ['student account'],

  OPTIN_REQUIRED_STATUSES: ['P'],
  OPTIN_REQUIRED_LEVELS: ['GR'],

  // --- Annual rollover: the opt-in grace period ---------------------------
  //
  // Last year's opt-in keeps working into the new academic year so nobody is
  // refused at a farebox in the first weeks of September over a charge the
  // registrar has not applied yet. On this date the grace ends: Optin Fee goes
  // to zero and the opt-in marker comes off, and only a fee applied for THIS
  // year keeps somebody riding. See Rollover.gs.
  OPTIN_RESET_MONTH: 9,
  OPTIN_RESET_DAY: 15,

  // What a cleared opt-in cell is set to.
  //
  // A NUMBER, not the string 'CA$0.00'. That column is CURRENCY-TYPED in the
  // sheet: a text cell reading 'CA$0.00' shows "This value does not match the
  // column type currency" and sits there flagged, however right it looks. The
  // number carries no format of its own and the column renders it.
  //
  // Safe on every read path: parseMoney_ takes a number as itself before it
  // does any string work, so nothing has to know which one it is looking at.
  OPTIN_RESET_VALUE: 0,

  // Identifies the opt-in marker inside EnrolType. Deliberately does NOT match
  // 'Opt-Out Fee Refunded', which lives in the same column and records a refund
  // rather than an entitlement -- clearing that would erase the evidence for a
  // refund somebody actually received.
  OPTIN_MARKER_PATTERN: 'opt[\\s._-]*in(\\s+fee)?',

  // What the staff app writes into EnrolType when it records an opt-in. Must
  // be matched by OPTIN_MARKER_PATTERN above, or the September reset will
  // zero the fee and leave the marker behind -- which reads as "opted in but
  // never paid" and is worse than either state on its own.
  OPTIN_MARKER_TEXT: 'Opt-in',

  // What the staff app writes into EnrolType when an opt-out is approved for a
  // student charged through tuition. Must appear in ENROL_OPTED_OUT above, or
  // the marker is written and then ignored by the activation rule -- the
  // student stays on the bus and the record says they should not be.
  ENROL_OPTED_OUT_TEXT: 'Opt-Out Fee Refunded',

  // Currency prefix for cells this system writes. The master holds three
  // different hand-typed formats today; everything written from here uses one.
  OPTIN_CURRENCY_PREFIX: 'CA$',

  // Typo guard on the amount a staff member types, NOT an eligibility rule --
  // that stays "not zero, whatever it was worth", because rates change yearly.
  // This only stops a fat-fingered 28200 reaching a cell nobody reads again.
  OPTIN_MAX_AMOUNT: 1000,

  // --- Alerting -----------------------------------------------------------
  // A distribution list, never a single rotating officer's mailbox.
  ALERT_RECIPIENTS: [],
  DRY_RUN: true
};

/** Without these nothing can run at all. */
var REQUIRED_PROPERTIES_ = ['MASTER_SPREADSHEET_ID'];

/**
 * Report what is wired and what is not. Pure, so the advice is testable.
 *
 * Written as a checklist because the failure modes are all quiet ones: an
 * empty STAFF_EMAILS locks you out of your own app, an unset
 * SOURCE_EMAIL_COLUMN makes the student page unable to identify anybody, and a
 * disabled student app makes the default web-app URL look broken. None of
 * those announce themselves.
 */
function describeSetup_(cfg, masterWriteEnabled) {
  var missing = [];
  var warnings = [];
  var notes = [];

  REQUIRED_PROPERTIES_.forEach(function (k) {
    if (!cfg[k]) missing.push(k + ' — nothing can read the master without it.');
  });

  if (!cfg.SOURCE_SPREADSHEET_ID) {
    warnings.push('SOURCE_SPREADSHEET_ID is unset — the registrar ingest cannot run.');
  }
  if (!(cfg.STAFF_EMAILS || []).length) {
    warnings.push('STAFF_EMAILS is empty — the staff app authorises NOBODY. It fails ' +
      'closed on purpose, so set this before deploying or you will lock yourself out.');
  }
  if (!(cfg.BADGE_FEED_SENDERS || []).length) {
    warnings.push('BADGE_FEED_SENDERS is empty — the badge feed trusts NOBODY, so ' +
      'runBadgeFeedIngest() will reject every message. Set it to the card office address.');
  }
  if (!cfg.BADGE_FEED_REQUIRE_AUTH) {
    warnings.push('BADGE_FEED_REQUIRE_AUTH is false — a From header alone is being trusted, ' +
      'and anyone able to spoof one can decide who rides the bus. Turn this back on.');
  }
  if (!(cfg.ALERT_RECIPIENTS || []).length) {
    warnings.push('ALERT_RECIPIENTS is empty — a stale or rejected badge feed will be ' +
      'logged and nothing else. The whole point of the staleness check is that somebody hears it.');
  }
  if (!cfg.TRANSMIT_URL) {
    notes.push('TRANSMIT_URL is unset, so sendExport() cannot run. That is correct ' +
      'before cutover — the existing Azure job is still what reaches Transit.');
  }
  if (!cfg.DRY_RUN) {
    warnings.push('DRY_RUN is false — sendExport() will transmit to Transit for real. ' +
      'This is the outbound equivalent of MASTER_WRITE_ENABLED and belongs off ' +
      'until Phase 5 is approved.');
  }
  if (cfg.BADGE_WRITE_THROUGH_ENABLED) {
    warnings.push('BADGE_WRITE_THROUGH_ENABLED is true — runBadgeWriteThrough() can fill ' +
      cfg.COL_BADGE_ID + ' in the master. The LEGACY export ships that column with no ' +
      'eligibility rule, so confirm its sender is switched off before writing.');
  }
  if (!cfg.SOURCE_EMAIL_COLUMN) {
    warnings.push('SOURCE_EMAIL_COLUMN is unset — runBuildStudentDirectory() cannot map ' +
      'anyone, so the student page can identify nobody. Confirm the Colleague field name with TSC.');
  }
  if (!cfg.STUDENT_APP_ENABLED) {
    notes.push('STUDENT_APP_ENABLED is false, so the default web-app URL shows ' +
      '"not available yet". That is correct before cutover — the staff app is at ?page=staff.');
  }
  if (!masterWriteEnabled) {
    notes.push('MASTER_WRITE_ENABLED is false, so every write to ' + cfg.MASTER_SHEET_NAME +
      ' is blocked. That is correct until Phase 5.');
  }

  return { ready: missing.length === 0, missing: missing, warnings: warnings, notes: notes };
}

/**
 * Run this from the Apps Script editor to see what still needs wiring.
 */
function checkSetup() {
  var r = describeSetup_(CONFIG_(), MASTER_WRITE_ENABLED);
  var lines = [r.ready ? 'Setup OK.' : 'NOT READY.'];
  r.missing.forEach(function (m) { lines.push('  MISSING  ' + m); });
  r.warnings.forEach(function (m) { lines.push('  WARNING  ' + m); });
  r.notes.forEach(function (m) { lines.push('  note     ' + m); });
  var text = lines.join('\n');
  console.log(text);
  return text;
}

/**
 * Set Script Properties in one go.
 *
 * Takes an object rather than hardcoding values, so a real spreadsheet ID
 * never ends up committed. Unknown keys are rejected: a typo'd property name
 * would otherwise be accepted silently and simply never read.
 *
 *   setupProperties_({ MASTER_SPREADSHEET_ID: '1abc…', STAFF_EMAILS: 'a@x.ca,b@x.ca' })
 */
function setupProperties_(values) {
  if (!values || !Object.keys(values).length) {
    throw new Error('setupProperties_({KEY: value, …}). Known keys: ' +
      Object.keys(CONFIG_DEFAULTS_).join(', '));
  }
  var unknown = Object.keys(values).filter(function (k) {
    return !CONFIG_DEFAULTS_.hasOwnProperty(k);
  });
  if (unknown.length) {
    throw new Error('Unknown propert' + (unknown.length > 1 ? 'ies' : 'y') + ': ' +
      unknown.join(', ') + '. A misspelled name would be stored and never read.');
  }

  var flat = {};
  Object.keys(values).forEach(function (k) {
    var v = values[k];
    flat[k] = Array.isArray(v) ? v.join(',') : String(v);
  });
  PropertiesService.getScriptProperties().setProperties(flat);
  resetConfigCache_();
  return checkSetup();
}

var CONFIG_CACHE_ = null;

/** Memoised config: Script Properties layered over CONFIG_DEFAULTS_. */
function CONFIG_() {
  if (CONFIG_CACHE_) return CONFIG_CACHE_;
  var props = PropertiesService.getScriptProperties().getProperties();
  var cfg = {};
  Object.keys(CONFIG_DEFAULTS_).forEach(function (key) {
    var def = CONFIG_DEFAULTS_[key];
    if (!(key in props) || props[key] === '') { cfg[key] = def; return; }
    var raw = props[key];
    if (Array.isArray(def)) {
      cfg[key] = raw.trim().charAt(0) === '['
        ? JSON.parse(raw)
        : raw.split(',').map(function (s) { return s.trim(); }).filter(String);
    } else if (typeof def === 'number') {
      var n = Number(raw);
      cfg[key] = isNaN(n) ? def : n;
    } else if (typeof def === 'boolean') {
      cfg[key] = String(raw).toLowerCase() === 'true';
    } else {
      cfg[key] = raw;
    }
  });
  CONFIG_CACHE_ = cfg;
  return cfg;
}

/** Clear the memoised config (after changing properties mid-session). */
function resetConfigCache_() { CONFIG_CACHE_ = null; }

/**
 * Fail fast when required wiring is missing, rather than silently operating on
 * the wrong spreadsheet or no spreadsheet at all.
 */
function requireConfig_(keys) {
  var cfg = CONFIG_();
  var missing = keys.filter(function (k) {
    var v = cfg[k];
    return v === '' || v == null || (Array.isArray(v) && v.length === 0);
  });
  if (missing.length) {
    throw new Error(
      'Missing required Script Propert' + (missing.length > 1 ? 'ies' : 'y') + ': ' +
      missing.join(', ') + '. Set them in Project Settings -> Script Properties.'
    );
  }
  return cfg;
}
