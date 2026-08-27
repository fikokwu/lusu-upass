# LUSU U-Pass — v2

Badge activation pipeline for the Lakehead University Student Union U-Pass.
Replaces the frozen legacy Apps Script, which stays live until cutover.

## The one rule

**This system cannot modify the live `UPass_Master_list`.** Every write path
calls `assertWritable_()` first, and two source constants have to agree before
a master write is permitted:

- `MASTER_WRITE_ENABLED` — writes are on at all.
- `WRITE_TARGET_SPREADSHEET_ID` — *which* spreadsheet they are on for.

Both live in `Config.gs`, not in Script Properties, so enabling writes is a
reviewed change recorded in git. The pair matters because
`MASTER_SPREADSHEET_ID` **is** a Script Property. Enabling writes "because we
are pointed at a copy" would leave a settings-pane value as the only thing
between this code and ten thousand riders; instead, repointing at production
re-blocks automatically and moving the authorisation means editing source
again.

Writes to our own tabs (`Badges`, `ActivationLog`, `BadgeFeed`, `DataQuality`,
…) are always allowed. The legacy script cannot see them and is unaffected.

This matters because ~10,000 students board buses on the output of this system,
and Thunder Bay Transit's PIM pulls the allowlist **six times a day** — 1AM,
9AM, 12PM, 3PM, 6PM, 11PM. The uploaded file *is* the allowlist: any badge
missing from it is deactivated by the next pull. A bug here must not be able to
take someone off the bus.

Pre-cutover, pointing `MASTER_SPREADSHEET_ID` at a **copy** and authorising
that copy is how the write paths get exercised without risking the live sheet.

## Layout

```
src/
  Util.gs         pure helpers, no Apps Script APIs (unit-tested under node)
  Config.gs       Script Properties + MASTER_WRITE_ENABLED interlock
  Sheets.gs       header-name column binding, assertWritable_, locking
  Ingest.gs       registrar weekly tabs -> master (plans only, pre-cutover)
  DataQuality.gs  read-only scan for drift that would silently exclude someone
  Activation.gs   badge matching + the activation engine
  Inbox.gs        the card office badge feed, read from email
  Export.gs       token builder, circuit breaker, legacy-diff gate, transmission
  Triggers.gs     the scheduled pipeline and its installer
  WebApp.gs       the single doGet; routes to the staff or student page
  StaffApp.gs     staff web app — server side
  StaffPage.html  staff web app — page
  StudentApp.gs   student lookup — server side
  StudentPage.html student lookup — page
test/
  util.test.js        currency/ID parsing against real production values
  sheets.test.js      interlock + column binding against the real header row
  ingest.test.js      the four legacy ingest defects, each as a case
  dataquality.test.js drift drawn from the production sheet, not invented
  activation.test.js  the rule, row collisions, transitions, orphan guard
  inbox.test.js       CSV parsing, sender authentication, the feed overlay
  export.test.js      tokens, the Phase 5 diff gate, the circuit breaker
  staffapp.test.js    fail-closed auth, lookup, the assignment guard
  studentapp.test.js  identity, what a student is told, the publication gate
infra/
  sftp-landing/   inbound SFTP VM + landing bucket, for the REGISTRAR (Terraform)
```

## Two bugs the helpers exist to prevent

**Currency is stored as text.** The master holds `SLBUS` as `'CA$282.00'` but
`Optin Fee` as `' CA$ 282.00 '` — note the inner space and the padding — and one
row as the bare string `'282'`. In raw JavaScript `' CA$ 282.00 ' > 0` is
**false**, so a naive comparison reads every opt-in student as unpaid and
revokes their pass. Always `parseMoney_()` before comparing.

**Student IDs are zero-padded inconsistently.** Ellucian Colleague pads them;
the master sheet does not. The same student is `0002348` in a Colleague export
and `2348` in the master. Matching without `normalizeStudentId_()` on *both*
sides makes every row fail, every badge become an orphan, and the pipeline
report success while activating nobody.

## Activation rule

```
active = (SLBUS != 0 || Optin Fee != 0) && badge present && Campus === 'TBAY'
```

The fee test is **not zero** — never "greater than" a threshold and never equal
to a specific amount. Rates change every year ($282 in 2025-26; $316 full-year
and $210 partial in 2026-27), so any rule keyed to a magnitude stops working
silently the moment fees are updated. Non-zero means a levy or payment was
applied, whatever it was worth.

Two consequences worth knowing:

- Junk and blanks parse to `0` and are therefore **inactive**. That is the safe
  default — a cell nobody can interpret must never put someone on a bus.
- A **negative** fee also counts as applied. Refunds are real here (`EnrolType`
  contains `'Opt-Out Fee Refunded'`), so the data-quality scan raises
  `NEGATIVE_FEE` for a human rather than letting a refunded student quietly stay
  active.

`SLBUS` is the **Thunder Bay** bus levy and qualifies. `SLBUO` is the
**Orillia** levy and never does — confirmed in the data: every non-zero `SLBUO`
row is `Campus = ORIL`, at $160 versus Thunder Bay's $282. The campus filter and
the fee rule are deliberately redundant; each independently stops an Orillia
student reaching Thunder Bay Transit.

## Every decision says why

An inactive student always carries a reason code — `NO_QUALIFYING_FEE`,
`NO_BADGE`, `BADGE_NOT_PLAUSIBLE`, `CAMPUS_BLANK`, `CAMPUS_NOT_EXPORTED`,
`DUPLICATE_BADGE`, … — and all failing reasons are collected, not just the
first. Someone with no fee *and* no card needs both dealt with; reporting only
the fee sends them away to pay and be refused again for the card.

`CAMPUS_BLANK` is deliberately separate from `CAMPUS_NOT_EXPORTED`. "We do not
know where this student is" is a data gap to chase; "this student is in Orillia"
is the system working. One code for both loses that distinction.

The legacy script computed activation inline inside the export loop, so a
student who fell out of the file left no record at all. When they were refused
at the farebox there was nothing to look at. Here a student going active →
inactive is logged as a `DEACTIVATE` carrying the reason, and a new card is a
`REPLACE` naming the credential that just stopped working.

`STUDENT_ROW_MISSING` is its own code for a reason: a previously active student
whose master row has vanished entirely is the signature of an ingest having
deleted rows, not of a student leaving, and it must not be skimmed past among
the ordinary deactivations.

## Activation state lives in our own tab

Before cutover we cannot write `Active` / `ActivatedAt` to the master, so
`runActivation()` keeps the state in a `Badges` tab — a shadow of what the
master will hold at Phase 5 — and appends changes to `ActivationLog`. It reads
the master and writes neither, so it can run as often as we like while the
legacy script stays live.

Two collisions are resolved there, both deliberately:

- **Two rows, one student.** The first wins. Otherwise the outcome depends on
  which row happens to sit lower in the sheet.
- **Two rows, one badge.** The first stays **active**. PIM keys on the
  credential, not on a person, and someone is physically carrying that card —
  deactivating both would take a real rider off the bus to punish a clerical
  error. The duplicate is flagged for a human instead.

## A feed that matches nothing is a blocked run, not a quiet one

`matchBadges_()` normalises IDs on both sides, and
`assertOrphanRateAcceptable_()` refuses to proceed when more than
`ORPHAN_ALERT_PCT` of a feed matches no student. A feed that orphans everything
almost never means the card office issued cards to strangers — it means the two
sides are keyed differently, or it is the wrong file. Left alone it writes no
badges, reports success, and drops those students from the next export.

Feeds below `MIN_ORPHAN_SAMPLE` rows are exempt: one genuine orphan in a
five-row test file is 20% and would block for nothing.

## Nothing is silently excluded

The export filters on `Campus === 'TBAY'`, and in the staging copy **Campus is
blank on 173 of 371 rows**. Applied naively that filter would drop every one of
them: a student who paid and holds a card would simply never reach Transit, with
nothing anywhere saying why.

So `runDataQualityScan()` reports anything ambiguous to the `DataQuality` tab
instead — blank or unknown campus, shifted rows (a campus token in `Status`), a
badge number in `EnrolType`, duplicate badges, zero-padding duplicates, and
`PAID_NO_BADGE`: students who have paid but have no card. **33 students are in
that last state today.** Closing that gap is the point of this project.

## SFTP has to be built, not enabled

**Google Cloud has no managed SFTP service.** Cloud Storage does not speak the
protocol and Storage Transfer Service cannot read it, so the two legs cost very
different amounts:

- **Inbound** — the registrar connects *in* and uploads, so we run a server.
  That is `infra/sftp-landing/`: one hardened VM whose only job is to accept
  files into a bucket. It holds no credential for the master and cannot reach
  Transit. The card office does **not** use this leg — see below.
- **Outbound** — unchanged and out of scope. The existing Azure job still sends
  `LakeheadTransitCards.txt` to Transit's SFTP server. This project builds the
  file; it does not transmit it.

Azure Blob Storage has native SFTP, which is very likely how the legacy
pipeline did this. There is no equivalent to migrate onto; the VM is the cost of
moving the registrar's inbound leg off Azure. The outbound leg to Transit stays
where it is, so this is not a full Azure decommission.

## The card office feed arrives as email

The card office can send its CSV daily by email, so it does not use the SFTP
leg at all. That removes the Cloud Run parser and the Pub/Sub subscriber
outright: Apps Script reads Gmail natively, on a trigger, in the project that
already exists. `Inbox.gs` is the whole of it.

What SFTP gave for free and email does not, each of which is a guard here:

- **Authentication.** An SSH key proves who uploaded. A `From` header is a
  string the sender picks. A message is believed only if its address is in
  `BADGE_FEED_SENDERS` *and* the receiving server's own first
  `Authentication-Results` header says the domain was verified. **SPF alone is
  refused** — it validates the envelope sender, which nobody ever sees, not the
  `From` address the allowlist matches on, so a message can pass SPF for one
  domain while displaying another. DKIM or DMARC must pass.
- **Delivery certainty.** An SFTP `put` succeeds or fails visibly; email gets
  spam-filed, delayed or dropped, and nothing errors. The pipeline would run
  happily on last week's badges with no symptom until a student is refused at
  the farebox. `checkBadgeFeedFreshness()` runs on its own trigger and alarms
  after `BADGE_FEED_MAX_AGE_HOURS`. The ingest cannot raise this itself: the
  exact failure is that it runs, finds nothing and has nothing to report.
- **Exactly-once.** Every message considered is recorded in `InboxFiles` by
  Gmail message ID — ingested, rejected, blocked or skipped — so a resent
  correction cannot be applied twice, and a rejection leaves a trail rather
  than a gap.

Only the first `Authentication-Results` header is read, and only the header
block is scanned. Headers are prepended in transit, so the first one was
written by the server that delivered to us and the rest are the sender's own
claims; and an attachment body can contain text that looks exactly like a
passing authentication header.

**The feed is merged, never replaced.** Nobody has confirmed whether the daily
file is a full dump or only that day's new cards. If it is a delta, replacing
would drop every badge absent from today's file and deactivate those students
at the next pull. Merging is wrong in the harmless direction. The stated
consequence: this path cannot *remove* a badge — withdrawal is the staff app's
job at cutover.

Badges land in our own `BadgeFeed` tab and are laid over the master in memory
by `applyBadgeFeedOverlay_()` at activation time, exactly as `Badges` shadows
`Active`/`ActivatedAt`. Without that overlay a card that exists only in the
feed reads as `NO_BADGE` and the student never reaches the export. At Phase 5
the overlay becomes a real write and the shadow retires.

### The mailbox is the deployment

A time-driven trigger runs as **whoever installed it**, and `GmailApp` then
reads that account's mail. Installed from a staff member's own session the job
would search the wrong inbox, find nothing, and report success forever — so
`BADGE_FEED_MAILBOX` is asserted at run time and the job refuses to start as
the wrong account. Install the triggers signed in as `VPFIN@LUSU.ca`, which is
a role account and survives staff turnover.

## Nobody ages out

**Graduated students are not currently handled anywhere.**

`computeIngestPlan_()` iterates the *source*, so a master row whose student is
absent from the weekly Colleague tab is never visited — not updated, and,
because the price stamp lives inside that loop, never zeroed either. A graduate
keeps last term's `SLBUS`, keeps their `UPASSID`, keeps `Campus = TBAY`, and
stays active indefinitely. `Optin Fee` is worse: it is deliberately never
stamped, so a counter opt-in persists by design. Nothing else in the system
ages a row out.

How bad this is depends on a fact nobody has confirmed: if the weekly tab is a
full roster carrying former students at `$0`, the existing price stamp already
handles them. If it holds only currently-enrolled students, they are still
riding. `findAbsentFromSource_()` reports master rows that would export but
that the registrar no longer sends, as `ABSENT_FROM_SOURCE` in `IngestPreview`
— **run the preview and read that count; it is what answers the question.**

Absence is judged against the **most recent tab(s) only** — `INGEST_CURRENT_TABS`,
default 1 — and the tabs actually used are named in the run summary, because
"most recent by workbook position" is an assumption about how the registrar
appends and needs to be verifiable at a glance. A union across every tab cannot
identify a graduate at all: a workbook holding a year of weekly tabs contains
everyone who was ever enrolled, so anyone who left still appears somewhere.
Only tabs that actually yielded student IDs can testify, so a tab that failed
to parse never makes the roster look departed.

It stays report-only. Acting on it automatically needs a streak
(`STALE_ROW_INGESTS`) and a reason code of its own, distinct from
`NO_QUALIFYING_FEE`: "you graduated" and "you did not pay" send a student to
different places.

## Scheduling

`Triggers.gs`. `installTriggers()` is idempotent and removes only handlers it
owns, so a trigger added by hand for something else survives.

`runPipeline()` runs badge feed → activation → export build, in that order, once
a day at 06:00. The feed may fail without stopping anything, because yesterday's
cards are still real cards; activation is fatal, because an export built after
it failed would describe a state nothing produced.

Nothing here is time-critical against PIM's pull schedule: **the outbound leg is
unchanged.** The existing Azure job still sends `LakeheadTransitCards.txt` to
Transit's SFTP server, and this project does not touch it. `buildExport()`
transmits nothing — it keeps `ExportHistory` current and gives
`compareWithLegacyExport_()` something to diff at Phase 5.

Two read-only jobs run in working hours so a person is there to read them:
`runDataQualityScan` at 07:00 and `checkBadgeFeedFreshness` at 10:00.
`runIngestPreview()` is run by hand — the registrar file is weekly, not daily.

## The registrar owns the price

Fee columns named in `REGISTRAR_PRICE_COLUMNS` (`SLBUS`, `SLBUO`) are stamped
back from the weekly tab on **every** ingest, not only when the amount changes.
The master's price cells are a mirror of Colleague; a stale figure from last
year, or a number typed at the counter to make somebody active, is overwritten
rather than preserved. Cells already byte-identical are skipped, so this costs
no quota when nothing moved.

`Optin Fee` is deliberately **not** in that list. It records an opt-in taken at
the LUSU counter, exists only in the master, and a registrar file has never
heard of it — stamping it would wipe the record of a student who paid in person
and take them off the bus.

## Nothing sends by accident

`buildExport()` reads the `Badges` tab rather than recomputing, so the file and
the activation log always describe the same run, and it sends nothing itself.
Three things stand between a bad run and Transit:

- **The circuit breaker.** Blocks a drop over `CIRCUIT_BREAKER_DROP_PCT`, never
  blocks growth. At the annual rollover it *will* block, which is the point —
  `approveBlockedExport(count)` makes a human type the exact number they are
  approving, and the approval is single-use.
- **An empty file is never approvable.** A large drop at rollover is genuine; an
  empty allowlist containing nobody is not, so no approval unlocks it.
- **`compareWithLegacyExport_()`** makes the Phase 5 gate mechanical. It reports
  the set difference separately from ordering and line endings, so "same
  students, different order" is distinguishable from "we are about to deactivate
  eighty people".

The export's line ending, trailing newline and sort order are **inferred, not
observed**. Diff a real legacy file before `DRY_RUN` comes off.


## The staff app tells the truth about what it can do

`StaffApp.gs` + `StaffPage.html`, deployed as an Apps Script web app. Four
things, in the order the counter needs them:

1. **Worklist** — who has paid and cannot ride. Read straight from the master
   rather than from the last data-quality scan, because someone standing at the
   desk has usually just been dealt with and a stale list sends them away again.
   A second list covers paid-but-campus-unknown, which is a different job.
2. **Lookup** — a student asks why their card does not work. The answer is the
   activation engine's reason codes, read from `activationDecision_` rather than
   re-derived, so a student is never told one thing while the export does
   another.
3. **Badge feed** — is the pipeline actually being fed. The feed is the main
   input now, and before this tab the only ways to know were opening a
   spreadsheet tab or waiting for an alert email; nobody at a counter does
   either. It answers the headline question first — current or not, and how
   long since the last file — then lists recent messages with their status.
   Rejections and blocks are shown next to successes deliberately: "no file
   today" and "a file arrived and we refused it" are indistinguishable from
   the badge counts alone and need completely different responses. When it is
   stale it names the three fixable causes rather than just saying so.

4. **Assignment** — recording a badge. This writes to the master and is
   therefore **blocked until Phase 5**, and the page says so in a banner instead
   of hiding the button. An app that appeared to assign a badge while the legacy
   script is still what PIM reads would send staff away believing a student was
   sorted when nothing had changed. There is no parallel write path to reconcile
   later: at cutover the same button starts working.

Two things worth knowing about it:

All four read the master **overlaid with the badge feed**, because the card
office's badges live in our `BadgeFeed` tab until cutover. Reading the master
raw would put a student whose card arrived by email on the "needs a card" list
and send them away to collect one they are already carrying, while the export
had them active the whole time.

- **Authorisation fails closed.** A web app deployed with domain access is
  reachable by every account in the domain, students included. `STAFF_EMAILS` —
  not the deployment setting — is what makes it staff-only, and an empty list
  authorises *nobody*.
- **Assignment refuses a badge already held by someone else.** The export
  deduplicates tokens, so a shared card would never surface as an error; it
  would just hand one student's access to the other.

## A student is identified by their account, never by a typed ID

The student page answers one question — is my U-Pass working, and if not, what
do I do — and the whole design turns on that rule.

The master holds names, fee status and card numbers. If the page accepted a
typed student number, anyone could read anyone; student numbers are short,
sequential and printed on every card, so it would also be trivially enumerable.
`studentStatus()` therefore **takes no arguments**: identity comes from
`Session.getActiveUser()` and nowhere else, there is no restricted "look up
someone else" path, and there is no name-matching fallback — two students share
a name often enough that a wrong match would show one person another's fees.

A student we cannot identify is told so and pointed at a human. That is the
whole failure path.

The master has no email column, so the mapping lives in our own
`StudentDirectory` tab until the registrar ingest can supply one.
`SOURCE_EMAIL_COLUMN` is left **blank rather than guessed**: a wrong Colleague
field name would match nobody and send every student to the phone.

What comes back is deliberately narrow — active or not, one instruction, and a
short reference code so the office and the student are discussing the same
thing. No fee amounts, no card numbers, no row numbers. The reasons are ordered
so an Orillia student is never told to come and collect a Thunder Bay card, and
so nobody is sent to collect a card for a pass they have not paid for.

**`STUDENT_APP_ENABLED` ships `false`.** Until cutover the legacy script is
still what PIM reads while this page answers from the corrected activation
rule, and telling a student they are active while the legacy export drops them
is worse than showing nothing. Turn it on with the interlock, not before.

## One doGet

Apps Script allows exactly one `doGet` per project, and a second definition in
another file silently wins rather than erroring. Routing lives in `WebApp.gs`
and nowhere else: the default route is the student page, and staff use
`?page=staff`. The URL grants nothing — the staff page checks `STAFF_EMAILS`
server-side on every call it makes.

## Facility codes

Every badge is emitted **once per facility code** (`2922` and `1943`), so the
export is 2× the active-badge count. This is intended and permanent: we cannot
tell which physical card batch a credential belongs to, so it is registered
under both. Format is bare concatenation — `2922` + `35519` → `292235519`,
verified against real `pimid` values.

## Development

```bash
npm test          # run all unit tests
clasp push        # deploy to Apps Script
```

Then, **signed in as `VPFIN@LUSU.ca`**, run `installTriggers()` once from the
Apps Script editor. Triggers run as whoever installs them; installed as anyone
else the badge feed reads the wrong mailbox, and `assertInboxAccount_()` will
refuse to run rather than report success on an empty inbox. `checkSetup()`
lists what is still unwired, and `listTriggers()` shows what is installed and
as whom.

Point at staging or production by changing one Script Property
(`MASTER_SPREADSHEET_ID`). Nothing else differs between environments.

Required Script Properties are listed in `src/Config.gs`; `requireConfig_()`
fails fast and by name when one is missing.

## Status

- [x] Phase 0 — legacy archived and frozen, project scaffolded
- [x] Phase 1 — foundation: helpers, ingest planner, data-quality scan
- [x] Phase 2 — inbound. Registrar over SFTP (`infra/sftp-landing/`); card
      office by email (`Inbox.gs`), which removed the Cloud Run parser
- [x] Phase 3 — badge matching + activation engine (state in our `Badges` tab;
      writing it through to the master is part of the Phase 5 cutover)
- [x] Phase 4 — export builder and circuit breaker. The outbound leg to Transit
      stays on the existing Azure job and is out of scope for this project
- [ ] Phase 5 — cutover, then Azure decommission
- [x] Phase 6 — staff web app (worklist and lookup live now; assignment
      unblocks itself at cutover)
- [x] Phase 7 — student lookup (built and disabled; STUDENT_APP_ENABLED comes
      on at cutover, once the export diff is clean)

### Before cutover

Code-complete is not cutover. What is still needed, none of it code:

- A **real legacy output file** to diff. `EXPORT_LINE_ENDING`,
  `EXPORT_TRAILING_NEWLINE` and `EXPORT_SORT` are inferred; the README has said
  so since Phase 4 and it is still true. `compareWithLegacyExport_()` must
  report `identical` for a full week.
- **Confirmation from TSC** of the Colleague field labels in
  `SOURCE_COLUMN_MAP`, and of `SOURCE_EMAIL_COLUMN`, which is blank rather than
  guessed.
- **A real card-office file** to confirm `COL_FEED_STUDENT_ID` /
  `COL_FEED_BADGE_ID`, and an answer to whether it is a full dump or a delta.
- Script Properties still empty: `MASTER_SPREADSHEET_ID`,
  `SOURCE_SPREADSHEET_ID`, `STAFF_EMAILS`, `ALERT_RECIPIENTS`,
  `BADGE_FEED_SENDERS`.
- A decision on **graduated students** — see *Nobody ages out*. Run
  `runIngestPreview()` and read the `ABSENT_FROM_SOURCE` count first.
- A decision on **OAuth scopes vs. the student app** — see below.

### One thing worth deciding early

`appsscript.json` now declares its scopes explicitly, which narrows Gmail from
the `https://mail.google.com/` full-access scope that Apps Script infers on its
own down to `gmail.readonly`. That is strictly better, but it does not solve
the underlying problem:

**the web app is deployed `executeAs: USER_ACCESSING`, so every user who opens
it authorises every scope the project declares — including Gmail.** Today only
staff reach the app and `STUDENT_APP_ENABLED` is `false`, so nothing is broken.
At cutover, asking ten thousand students to grant Gmail access to open a page
that tells them whether their bus pass works is not acceptable.

The clean fix is to split the Gmail-touching pipeline into its own Apps Script
project, leaving the web apps with only the scopes a page needs. The
alternative — `executeAs: USER_DEPLOYING` — is cheaper but changes what
`Session.getActiveUser()` returns across domains, and the student page's entire
identity model rests on that call. Decide it before Phase 7 comes on, not
during.
