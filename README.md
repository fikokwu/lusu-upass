# LUSU U-Pass — v2

Badge activation pipeline for the Lakehead University Student Union U-Pass.
Replaces the frozen legacy Apps Script, which stays live until cutover.

## The one rule

**`MASTER_WRITE_ENABLED` is `false` and stays `false` until Phase 5.**

While it is false this system cannot modify `UPass_Master_list`. It reads the
master freely and writes its own tabs (`Badges`, `ActivationLog`,
`DataQuality`, …), which the legacy script cannot see and is unaffected by.
Every write path calls `assertWritable_()` first.

This matters because ~10,000 students board buses on the output of this system,
and Thunder Bay Transit's PIM pulls the allowlist **six times a day** — 1AM,
9AM, 12PM, 3PM, 6PM, 11PM. The uploaded file *is* the allowlist: any badge
missing from it is deactivated by the next pull. A bug here must not be able to
take someone off the bus.

Flipping the switch is a source change, reviewed and recorded in git — never a
Script Property that could be toggled without a trace.

## Layout

```
src/
  Util.gs         pure helpers, no Apps Script APIs (unit-tested under node)
  Config.gs       Script Properties + MASTER_WRITE_ENABLED interlock
  Sheets.gs       header-name column binding, assertWritable_, locking
  Ingest.gs       registrar weekly tabs -> master (plans only, pre-cutover)
  DataQuality.gs  read-only scan for drift that would silently exclude someone
  Activation.gs   badge matching + the activation engine
  Export.gs       token builder, circuit breaker, legacy-diff gate
  WebApp.gs       the single doGet; routes to the staff or student page
  StaffApp.gs     staff web app — server side
  StaffApp.html   staff web app — page
  StudentApp.gs   student lookup — server side
  StudentApp.html student lookup — page
test/
  util.test.js        currency/ID parsing against real production values
  sheets.test.js      interlock + column binding against the real header row
  ingest.test.js      the four legacy ingest defects, each as a case
  dataquality.test.js drift drawn from the production sheet, not invented
  activation.test.js  the rule, row collisions, transitions, orphan guard
  export.test.js      tokens, the Phase 5 diff gate, the circuit breaker
  staffapp.test.js    fail-closed auth, lookup, the assignment guard
  studentapp.test.js  identity, what a student is told, the publication gate
infra/
  sftp-landing/   inbound SFTP VM + landing bucket + parser trigger (Terraform)
  pim-upload/     Cloud Run service that hands the file to Transit over SFTP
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

- **Inbound** — the registrar and card office connect *in* and upload, so we run
  a server. That is `infra/sftp-landing/`: one hardened VM whose only job is to
  accept files into a bucket, which notifies the Cloud Run parser. It holds no
  credential for the master and cannot reach Transit.
- **Outbound** — we connect *out* to Transit, so `pim-upload` is just a Cloud
  Run job with an SFTP client and a pinned host key. No server.

Azure Blob Storage has native SFTP, which is very likely how the legacy
pipeline did this. There is no equivalent to migrate onto; the VM is the cost of
finishing the Azure decommission.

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

`StaffApp.gs` + `StaffApp.html`, deployed as an Apps Script web app. Three
things, in the order the counter needs them:

1. **Worklist** — who has paid and cannot ride. Read straight from the master
   rather than from the last data-quality scan, because someone standing at the
   desk has usually just been dealt with and a stale list sends them away again.
   A second list covers paid-but-campus-unknown, which is a different job.
2. **Lookup** — a student asks why their card does not work. The answer is the
   activation engine's reason codes, read from `activationDecision_` rather than
   re-derived, so a student is never told one thing while the export does
   another.
3. **Assignment** — recording a badge. This writes to the master and is
   therefore **blocked until Phase 5**, and the page says so in a banner instead
   of hiding the button. An app that appeared to assign a badge while the legacy
   script is still what PIM reads would send staff away believing a student was
   sorted when nothing had changed. There is no parallel write path to reconcile
   later: at cutover the same button starts working.

Two things worth knowing about it:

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

Point at staging or production by changing one Script Property
(`MASTER_SPREADSHEET_ID`). Nothing else differs between environments.

Required Script Properties are listed in `src/Config.gs`; `requireConfig_()`
fails fast and by name when one is missing.

## Status

- [x] Phase 0 — legacy archived and frozen, project scaffolded
- [x] Phase 1 — foundation: helpers, ingest planner, data-quality scan
- [ ] Phase 2 — GCP inbound: landing VM, bucket and Pub/Sub trigger done
      (`infra/sftp-landing/`); the Cloud Run parser is next
- [x] Phase 3 — badge matching + activation engine (state in our `Badges` tab;
      writing it through to the master is part of the Phase 5 cutover)
- [x] Phase 4 — export builder, circuit breaker and `pim-upload` (running in
      `DRY_RUN` until the legacy diff is clean)
- [ ] Phase 5 — cutover, then Azure decommission
- [x] Phase 6 — staff web app (worklist and lookup live now; assignment
      unblocks itself at cutover)
- [x] Phase 7 — student lookup (built and disabled; STUDENT_APP_ENABLED comes
      on at cutover, once the export diff is clean)
