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
  Ingest.gs       registrar weekly tabs -> master (preview, and the apply path)
  DataQuality.gs  read-only scan for drift that would silently exclude someone
  Activation.gs   badge matching + the activation engine
  Inbox.gs        the card office badge feed, read from email
  Export.gs       token builder, circuit breaker, legacy-diff gate, transmission
  OptIn.gs        opt-in / opt-out recorded at the counter
  Rollover.gs     the annual opt-in grace period and its reset
  Triggers.gs     the scheduled pipeline and its installer
  WebApp.gs       the single doGet; routes to the staff, student or map page
  ServiceAreaPage.html  Transit's service boundary, for opt-out decisions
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
  optin.test.js       the guards a hand-edited cell does not have
  rollover.test.js    the grace-period date guard and what a clear preserves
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

## The academic year

**August starts it.** Aug 2026 through Jul 2027 — fall, winter, spring and
summer — is one academic year, named `2026`. `INGEST_ACADEMIC_YEAR` defaults to
`'current'`, which computes that from today and **rolls over on 1 August by
itself**. A hardcoded `2026` would keep working until next August and then
silently ingest last year's tabs forever, reporting success the whole time.

The year is read from the tab's **name**, not its position — "most recent by
workbook order" is an assumption about how the registrar appends, and a
reordered or inserted tab breaks it with no symptom. Three shapes are
understood, most specific first: an explicit date (`2026-09-14`), a season
(`Fall 2026` → 2026, `Winter 2027` → 2026), or a month name (`Aug 2026 W2`).

A **bare year** (`2026 W3`) is ambiguous and says so: a workbook for 2026-27
legitimately names tabs both `2026` and `2027`, so a bare year is accepted for
either adjoining year. A name with **no year at all** belongs to no academic
year and is excluded — not waved through. Including it "to be safe" is
backwards; an undateable tab is the one most likely to predate any convention.

If the registrar does not put years in their tab names at all, set
`INGEST_ACADEMIC_YEAR` to `''` and use `INGEST_TAB_PATTERN` instead.
`listSourceTabs_()` throws rather than returning empty, so this is a loud
failure on the first run, not a quiet one.

## Nobody ages out — until now

`computeIngestPlan_()` iterates the *source*, so a master row whose student is
absent from the weekly Colleague tab is never visited: not updated, and,
because the price stamp lives inside that loop, never zeroed either. A graduate
keeps last term's `SLBUS`, keeps their `UPASSID`, keeps `Campus = TBAY`, and
would ride indefinitely. `advanceAbsenceStreaksFromCurrent_()` is the only
thing in the system that ages a row out.

**It marks; it does not delete.** Deleting the row would destroy the counter's
opt-in record and the card-replacement history, break every row number in
flight, and trip `STUDENT_ROW_MISSING` — which this codebase treats as the
signature of an ingest having wiped rows, i.e. as an alarm rather than as
routine. A returning student's mark clears itself the moment the registrar
sends them again.

A **streak**, never a single observation: `STALE_ROW_INGESTS` (default 3)
consecutive ingests missing from the registrar's current file. One truncated or
partially uploaded weekly file would otherwise condemn a roster in one run, and
being wrong here means taking a paid-up student off the bus. A student the
source *did* send has their streak cleared outright rather than decremented —
they are demonstrably current, and a decaying counter would let somebody who
missed two files months apart accumulate their way to being marked gone.

Streaks live in `AbsenceStreak` and are advanced by `runIngest()` only, judged
against the most recent eligible tab(s) — never a union across the workbook,
which contains everyone who was ever enrolled and so can never identify a
graduate. They are advanced once per *run*, not once per tab: three tabs
applied in one sitting is one observation of who the registrar is sending now.

Past the threshold, `applyNotCurrentOverlay_()` marks the row and
`activationDecision_()` adds `NOT_CURRENT_STUDENT` — its own code, never folded
into `NO_QUALIFYING_FEE`. "You graduated" and "you did not pay" send a student
to different places, and one of those places is the Registrar rather than our
counter. The student page says *"Your student record is not currently active
with the Registrar"* and never *"you have graduated"*: we infer this from the
registrar's file having stopped listing them, which is not the same as knowing
why, and telling an enrolled student they are not enrolled is the worse error.

## EnrolType is an activation input, not a label

The column holds six values: `Auto Enrol`, `Opt-in`, `HUM101`, `Staff`,
`Fee Removed`, `Opt-Out Fee Refunded`. Two of them decide who rides.

A student charged through **tuition** is `Auto Enrol` — `SLBUS` is non-zero and
they ride automatically. Some of them request an opt-out under the current
policy and are approved; they are refunded and **must not ride** unless they
later pay at the office.

Here is why that cannot be expressed in the fee columns: **`SLBUS` belongs to
the registrar**, and `REGISTRAR_PRICE_COLUMNS` stamps it back from the weekly
file on *every* ingest. The counter cannot zero it — a write would be reverted
within the week. So the marker in `EnrolType` is the only durable record of the
decision, and `activationDecision_()` reads it. Treating that column as
decoration leaves every refunded student riding for free.

It also closes a hole the README has flagged since Phase 1: `isNonZeroFee_()`
treats a **negative** amount as applied, so a refund posted as `-316` reads as
"paid" from the fee columns alone. The marker is what stops it.

`ENROL_OPTED_OUT` names the blocking values (`Opt-Out Fee Refunded`,
`Fee Removed`), matched with `normalize_()` and as a substring, because the
column carries several tokens at once — `Auto Enrol, Opt-Out Fee Refunded`.

`ENROL_FEE_EXEMPT` names the values that ride with **no fee in either column**:
`Staff`, `HUM101` and `IAP`. They are on the bus by entitlement rather than by
payment, so only the fee test is skipped — a card and a Thunder Bay campus are
still required, and a test pins that.

### The registrar's levy sets the enrolment type

`SLBUS != 0` means the registrar charged them, so the row is `Auto Enrolled`;
nothing charged means `Not Enrolled`. The ingest keeps the column in step on
every run, so it means something on every row rather than only on rows somebody
has touched, and a new student arrives with it already set.

**`ENROL_DERIVED_VALUES` is the guard that matters most.** Only the
auto-enrolled and not-enrolled values are ever overwritten; `deriveEnrolType_()`
returns `null` for anything else, looking at each token in the cell rather than
the whole string.

Without it the ingest would silently undo every approved opt-out. Those students
were refunded **through tuition**, so `SLBUS` is still non-zero and is stamped
back from the weekly file on *every single run* — a naive "levy → Auto Enrol"
would rewrite `Auto Enrol, Opt-Out Fee Refunded` back to `Auto Enrol` and put
them on the bus again the run after they opted out. The same guard protects a
counter `Opt-in` (whose levy is zero precisely because they paid at the desk)
and the three entitlements.

### Renaming a value

*enrolled* takes the double L — standard in Canadian and British English for
the inflected form (*enrol* → *enrolled*, though the noun stays *enrolment* with
one). The sheet's original `Auto Enrol` is migrated to `Auto Enrolled` rather
than left to drift beside the new spelling.

`ENROL_ALIASES` maps old spellings to new, token by token, and the rename
happens as a side effect of the ordinary weekly ingest — no migration script for
anyone to remember. It reaches cells the derivation itself will not touch:
`Auto Enrol, Opt-Out Fee Refunded` is a human decision and stays one, but the
stale token in it is still corrected while the opt-out marker beside it is left
exactly where it is. Only whole tokens match, so a future `Auto Enrol Pending`
would not be mangled.

**Leave the old entry in `ENROL_ALIASES` and in `ENROL_DERIVED_VALUES`
permanently.** Removing either once the sheet looks clean strands any row that
was hidden, filtered out, or pasted back from a stale copy after the rename —
and dropping it from `ENROL_DERIVED_VALUES` is worse, because those rows then
read as human decisions the ingest must not touch, and stay on the old spelling
for good.

**The column is a dropdown.** Add `Auto Enrolled` to its data-validation list
*before* the next ingest, or every renamed cell is flagged invalid — and if the
rule rejects rather than warns, the write fails outright.

### Opting out does two different things under one name

- **Tuition-charged** (`SLBUS` non-zero): `SLBUS` is never written. The
  approved opt-out is recorded in `EnrolType`, and only the named value is
  added — `Auto Enrol` survives, because the record that they are
  tuition-charged is still true. The staff page says the levy will not change,
  since staff would otherwise watch the number stay put and conclude the
  opt-out failed.
- **Counter opt-in** (`Optin Fee` non-zero): we own that column, so it is
  zeroed and the `Opt-in` marker removed.
- **Both**: both.

### Paying at the office is the way back

Recording an opt-in **lifts the opt-out** in the same action —
`stripEnrolValues_()` removes only the opt-out value and leaves the rest of the
cell. Without that, a student's own history would refuse the payment they just
made, and the row would read as opted-out and paid at once.

## There is no activate switch

Activation is **computed** — `fee != 0 && badge && Campus === 'TBAY'` — and
every decision carries a reason. A boolean staff can flip has no reason
attached, and the next `runActivation()` either reverts it or silently outranks
the rule. That is precisely the legacy system's failure mode, where activation
was computed inline in the export loop and a student who fell out left no
record at all.

**Recording the payment is how a student is activated.** The fee goes non-zero,
the rule sees it, and the reason they are active is the true one rather than
one somebody asserted. Read backwards, the same control is how they come off.

### Why this is not a spreadsheet edit

Editing `Optin Fee` by hand needs edit access to the master, which is the same
access as `SLBUS`, `Campus` and `UPASSID` — that is how a number gets typed
into `SLBUS` to make somebody active, the exact thing the registrar price stamp
exists to overwrite. It is also where the currency mess came from: the live
sheet holds `'CA$282.00'`, `' CA$ 282.00 '` and one bare `'282'`, and
`' CA$ 282.00 ' > 0` is `false`.

`OptIn.gs` gives four things a cell cannot:

- **One format.** `parseMoney_()` validates whatever was typed and the cell is
  written as `CA$316.00` every time.
- **An author and a date.** Who took the money, when, how, against what
  receipt. "I paid at the desk in September" has nothing to check it against
  otherwise.
- **An academic year** — which the 15 September reset needs; see below.
- **Guards.** A zero or unparseable amount is refused and points at opt-out; a
  negative one is a refund and must go through opt-out so the reason is
  captured; a fat-fingered `28200` is caught by `OPTIN_MAX_AMOUNT`. That
  ceiling is an *input* guard, never the eligibility rule — that stays "not
  zero, whatever it was worth", because rates change yearly.

An opt-out requires a **reason**. It is the one counter action whose whole
effect is removing somebody's transport, and a bare deactivation is
unanswerable the moment anyone asks why. A student riding on `SLBUS` **can** be opted
out — see above; the marker does it, not the fee.

The marker this writes (`OPTIN_MARKER_TEXT`) must be matched by
`OPTIN_MARKER_PATTERN`, and a test asserts the round trip. If they disagree the
September reset zeroes the fee and leaves the marker behind, which reads as
"opted in but never paid" — worse than either state alone.

## The opt-in grace period ends on 15 September

Last year's opt-in keeps working into the new academic year, so nobody is
refused at a farebox in the first weeks of September over a charge the
registrar has not applied yet. **The grace period needs no code** — the old
value is simply still in the cell, and the date guard *is* the grace period.
What needs code is ending it.

On 15 September `runOptInReset()` sets `Optin Fee` to zero and strips the
opt-in marker from `EnrolType`, so from then on only a fee applied for *this*
year keeps somebody riding. `SLBUS` is never touched: it is the registrar's
levy, stamped from the weekly file on every ingest, so zeroing it here would be
overwritten within the week — and in the meantime it takes a fully paid-up
student off the bus.

This is the most destructive path in the system. It clears the **only** record
that a student paid at the LUSU counter — no registrar file has ever heard of
`Optin Fee`, so no ingest can put it back. Hence:

- **Never automatic.** `checkOptInReset()` runs daily and alarms when the reset
  is due and has not been run; a person runs the reset. Without that alarm the
  failure is pure silence — the grace simply never ends, last year's opt-ins
  keep riding, and the system looks healthy right up until an auditor asks.
- **Preview, then type the number.** `runOptInReset()` with no argument reports
  the count and writes nothing; `runOptInReset(<count>)` applies it. Same shape
  as `approveBlockedExport()`, for the same reason. A count that no longer
  matches means the sheet moved and the run is refused.
- **The log goes down first.** Every cleared cell is written to `OptInResetLog`
  with its old value *before* the master is touched and flushed. If that write
  fails, nothing is cleared. It is the only way to answer "I paid in August,
  why am I off the bus".
- **Once per academic year**, enforced from that same log.
- **A payment made during the grace period is spared.** The grace runs to 15
  September, so a student can pay at the desk on 1 September for *this* year —
  and their brand-new opt-in sits in the same cell as everybody's leftover with
  nothing in the cell to tell them apart. `currentYearOptInIds_()` reads the
  `OptInPayments` ledger and excludes them, using their *latest* action so
  somebody who paid and then took a refund is not protected by their own
  reversed payment. Without this the reset charges a student and takes them off
  the bus a fortnight later, which is the worst thing this job can do.
- **Late is still due.** If nobody runs it until October the grace has
  over-run; skipping the year would leave every lapsed opt-in riding until the
  following September.

Expect the export circuit breaker to block the next build. That is correct and
is the whole point of the breaker — a human approves the new count.

## What the ingest still never touches

`Optin Fee` is not stamped from the registrar — it exists only in the master,
records an opt-in taken at the LUSU counter, and a Colleague file has never
heard of it. It is aged out by the September reset above, not by an ingest.

`findAbsentFromSource_()` still reports `ABSENT_FROM_SOURCE` in `IngestPreview`
as a single observation, so a preview shows who *would* be aged out before any
streak has accumulated. The streak in `AbsenceStreak` is the thing that acts.

One fact still unconfirmed: whether the weekly tab is a full roster carrying
former students at `$0`, or only currently-enrolled students. If it is a full
roster the price stamp already zeroes graduates and the absence streaks will
stay near-empty. **Run `runIngestPreview()` and read the `ABSENT_FROM_SOURCE`
count; that is what answers it.**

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

## The source overrides the master

The registrar is the authority on every column it sends. A student whose
`Student Load` moves `F` → `P` (or `P` → `F`), whose `Campus` or `Level`
changed, or whose `SLBUS` amount changed, has the master **corrected** — not
left holding last term's value.

The legacy ingest could not do this. Its `idSet` counted a returning student as
a duplicate and skipped the row, so the master only ever grew and every change
after a student's first sighting was lost. `computeIngestPlan_()` upserts, and
reports only the fields that actually differ so a review of the plan shows real
churn rather than a wall of no-ops.

Fee columns named in `REGISTRAR_PRICE_COLUMNS` (`SLBUS`, `SLBUO`) go further
and are stamped back on **every** ingest, not only when the amount changes. The
master's price cells are a mirror of Colleague; a stale figure from last year,
or a number typed at the counter to make somebody active, is overwritten rather
than preserved. Cells already byte-identical are skipped, so this costs no
quota when nothing moved.

`Optin Fee` is deliberately **not** in that list. It records an opt-in taken at
the LUSU counter, exists only in the master, and a registrar file has never
heard of it — stamping it would wipe the record of a student who paid in person
and take them off the bus.

### A blank is the absence of a value, not a value

The one thing the source cannot do is **clear** a populated master cell. A
blank cell and "the registrar asserts this is now empty" are indistinguishable
in a spreadsheet export, and the two readings have very different costs:
blanking `Campus` alone moves a student to `CAMPUS_BLANK` and takes them off
the bus at the next PIM pull, on the strength of one empty cell in one weekly
file. Blanking `SLBUS` over `CA$282.00` makes a paid student
`NO_QUALIFYING_FEE`.

So blanks are kept and reported as `BLANK_KEPT`, in `IngestPreview` and in
`IngestLog`, for a human who can see the file. The guard is one-directional:
filling an *empty* master cell from the source is exactly what the ingest is
for and is always applied. And a real zero still comes through — Colleague
sends `0` / `CA$0.00` for a levy that was not applied, which is a value and is
written.

### Which tabs are even eligible

The registrar workbook accumulates a tab per week and never loses one, so "every
tab that parses" eventually means *every student ever enrolled, at whatever fee
they were charged at the time*. Two rules stop that, both in `tabEligibility_()`:

- **Hidden tabs are archives.** Hiding a tab is the only signal a spreadsheet
  offers for "this is done with", and whoever hid last year's weekly tabs meant
  exactly that. `INGEST_INCLUDE_HIDDEN` turns them back on wholesale; unhide the
  one tab instead if you can.
- **`INGEST_TAB_PATTERN`** pins the academic year — a regular expression matched
  against the tab name. Empty by default, so it filters nothing until somebody
  has actually looked at the names.

A pattern that matches **nothing** is a loud error, not an empty run: an ingest
that applies zero tabs reports success and changes nothing, which from the
summary alone is indistinguishable from one that worked. A **malformed** pattern
throws too, rather than degrading to "match everything" and letting a year of
archived tabs back in on a typo. Exclusions (`EXCLUDE_TABS`, the master itself)
still win over a matching pattern.

**Run `listIngestTabs()` before setting the pattern.** It prints every tab in
the workbook with its hidden state, whether it will run, whether it already has,
and which rule excluded it. Guessing a pattern against names nobody has read is
how you match nothing — or match last year.

### Running it

`runIngestPreview()` plans and writes nothing. `runIngest()` applies:

```
runIngest()                                  // every not-yet-applied tab, in workbook order
runIngest({ only: 'Week 12' })               // one tab
runIngest({ only: 'Week 12', force: true })  // re-apply one deliberately
```

It is **not** on the daily trigger — the registrar file is weekly, and an
ingest that rewrites master rows should be run by someone who has just read the
preview.

Each weekly tab is applied once and recorded in `IngestedTabs` **by sheet ID**,
not by name: a tab renamed after ingest would otherwise be applied twice,
re-adding students and reverting whatever a later tab had already corrected.
Tabs run in workbook order so a later tab's answer wins, and the master is
re-read between tabs — applying tab N changes the rows tab N+1 is planned
against, and a stale in-memory copy would re-append a student the previous tab
just added.

A tab that throws is **not** recorded as ingested, so fixing the file and
re-running picks it up; later tabs still run, because one malformed weekly file
must not hold back the rest of the term.

One run applies at most `INGEST_MAX_TABS_PER_RUN` tabs (default 5). Apps Script
kills a function at six minutes and each tab costs a full re-read of a
~10,000-row master, so a first run over a term of weekly tabs would die
part-way; the ledger makes stopping safe, and re-running continues from where it
left off. **The cap is reported** — a run that quietly did five of thirty tabs
and said "OK" reads exactly like a run that did all of them. `assertWritable_` is checked once, up
front, so a blocked run says so immediately instead of reading the whole
workbook first.

## Transmission to Transit

`sendExport()` builds the file and POSTs it to the Azure Function that fronts
Transit's SFTP server — the same endpoint and the same payload shape the legacy
script uses (`{ filename, mimeType, contentBase64 }`). This leg is being taken
over, not redesigned; the far side is not ours to change.

**`DRY_RUN` is the outbound interlock**, the exact counterpart of
`MASTER_WRITE_ENABLED` for the spreadsheet. While it is true `sendExport()`
refuses, so the existing Azure job stays the only thing Transit hears from. Two
systems sending the same file is worse than either sending it alone.

`TRANSMIT_URL` carries the Azure function key, so it is a **credential**: it
lives in Script Properties and never in source, and rotating it is a settings
change rather than a push. Unset, the send path cannot run at all.

**Sending is separate from building, deliberately.** `buildExport()` is safe to
run at any time and sits in the daily pipeline. `sendExport()` is the one
action in this system that reaches ten thousand riders, and it should be
something somebody chose to do rather than a step that happens to follow
another one. It calls `buildExport()`, so the circuit breaker, the
empty-file rule and the single-use approval all still stand between a bad run
and Transit — a blocked build throws before the network is touched.

An HTTP failure is **recorded, not thrown away**: `transmitExport_()` returns
the code and body rather than raising, so `ExportHistory` gets `SEND_FAILED`
with the reason and `ALERT_RECIPIENTS` hear about it. Transit keeps the
previous file either way, so a failed send does not take anybody off a bus — it
just means nothing new reaches them until it succeeds.

What was sent is kept in a `LastExportFile` tab rather than a Drive file. The
legacy script backs up to Drive; `DriveApp` needs a Drive OAuth scope, and
every scope this project declares is one every web-app user must grant.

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

## The counter used to be the eligibility rule

The legacy exporter, in full:

```js
const values = sheet.getRange(2, 12, lastRow - 1, 1).getValues();  // column L
CONFIG.FACILITY_CODES.forEach(fc => {
  values.forEach(row => {
    const rfid = String(row[0]).trim();
    if (rfid) lines.push(fc + rfid);       // <- the entire test
  });
});
```

`if (rfid)` looks like a missing rule and is not one. **Badge numbers only
reached column L because a student came to the office and staff put them
there.** The eligibility check happened at the desk, in person, before the cell
was ever written — so a non-empty `UPASSID` genuinely meant "approved". The
column *was* the allowlist, and the export was right to trust it.

**What breaks that is the TSC feed.** Once badge numbers arrive automatically
from the card office, column L fills for students who never came to a counter,
and `if (rfid)` stops meaning "approved" and starts meaning "has a card". The
rules in this project are not correcting a historical mistake; they are
replacing a control that automation removes.

One real gap does survive from the old design. The counter was an **entry**
control and there was never an **exit** one: nothing revisited column L, so a
student who was approved once stayed in the file after their circumstances
changed. That is most of the 2,507-vs-2,137 difference, and it is why 212
students who were approved to opt out and refunded are still in the live file.
Drift, not fraud.

**So byte-identical to legacy is the wrong gate.** The old file is the union of
every approval ever granted; the new one is who qualifies today. The gate is
that every difference is *explained and intended*, which is what
`runLegacyDiff()` reports.

## Diffing against the live legacy export

Paste the legacy `LakeheadTransitCards.txt` into cell A1 of a `LegacyExport`
tab — Sheets splits it one token per row — then run `runLegacyDiff()`.

A tab rather than reading the Drive file the legacy script writes, because
`DriveApp` needs a Drive OAuth scope and **every scope this project declares is
one every user of the web app has to grant**. That is already what is holding
the student page back. One paste a week beats putting Drive on ten thousand
students' consent screens.

The output is not a line count. Every legacy token belongs to a student, and
that student has an activation decision with reasons attached, so the report
reads:

```
in legacy but not ours: 740 token(s)
    212 student(s): OPTED_OUT
     90 student(s): NO_QUALIFYING_FEE
     68 student(s): CAMPUS_NOT_EXPORTED
in ours but not legacy: 0 token(s)
```

Counted **per student, not per token** — everybody appears under both facility
codes and counting tokens would double every figure.

`OURS_ONLY` is reported separately and never mixed in: that is the direction
that puts somebody on a bus who is not on one today, and it is the one to read
first.

### The file format is measured now, not inferred

A real legacy `LakeheadTransitCards.txt` settled it: **5,014 lines, 50,139
bytes, 2,507 students, LF, no trailing newline, unsorted, facility-major**,
with three duplicated badges left in. Three of the four things the builder did
were wrong, and each one would have made *every* line differ from the file it
has to match:

| | assumed | measured |
|---|---|---|
| Line ending | LF | LF ✓ |
| Trailing newline | yes | **no** — the file ends on a digit |
| Sort order | sorted | **unsorted** — master-sheet row order |
| Facility grouping | interleaved `2922A, 1943A, 2922B` | **facility-major** — all 2922 in student order, then all 1943 in the same order |
| Duplicate tokens | deduplicated | **kept** — two students sharing a card appear twice |

Sorting was the instructive one: it was there to *make diffs readable*, and it
would have made the diff maximally unreadable by shifting every line.

Deduplicating was defensible and is now off, because it silently absorbs the
shared card that `DUPLICATE_BADGE` exists to surface — and an export that
quietly papers over a data problem is how nobody ever notices one.

Fed the real file's own badges back through `buildExportTokens_()` and
`renderExportFile_()`, the output is **byte-identical**: 50,139 bytes, 5,014
lines, zero rejected. The format half of the Phase 5 gate is closed; what
remains is running it against live activation output for a week and confirming
the *students* match, which is a different question from the bytes.


## Ageing out will not fire on a partial file

Measured on the real master: a single `FALL 2026 AUG 24` tab — dated before
term starts — is missing **914 of the 2137 currently-riding students**. About
**3,000 people graduated in 2026** across all campuses, so a real share of that
914 has genuinely left and should be aged out. The rest are continuing students
who have not registered for the term yet.

From one file those two groups are indistinguishable, and they need opposite
treatment. **What separates them is time**: a continuing student reappears in a
later weekly file and their streak clears; a graduate never does. The streak is
the instrument that tells them apart, and `assertAbsenceRateAcceptable_()`
exists to stop it running during the weeks when it cannot — not to claim that
nobody graduated.

It refuses past `ABSENCE_ALERT_PCT` of the riding roster, the same shape as
`assertOrphanRateAcceptable_()` on the badge feed. The ingest itself still
completes; only the ageing-out is skipped, and it alarms.

**Expect it to block through registration and pass on its own** as continuing
students reappear and drop out of the count. Once it settles, the remainder are
the ones worth acting on. It will block again at every annual rollover, which
is when it matters most: a genuine roster change and a truncated upload look
identical from the data, and the difference is a judgement a person makes.

Streaks also track only students who **would currently export**. Tracking every
absent row put 5585 students in `AbsenceStreak` against the 914 who could
actually lose a pass — six times the noise, and none of the extra rows could
cost anybody a seat, because a student with no fee or no card is already
inactive.

## The staff app tells the truth about what it can do

`StaffApp.gs` + `StaffPage.html`, deployed as an Apps Script web app.

**The page is built around the sequence a counter actually follows**, because
a student is standing there and the job is to answer one question and then fix
whatever the answer was.

- **Front desk.** Search is the front door — a number matches exactly after
  normalisation, anything else is a name. One student fills the screen: the
  **verdict first** ("their card works" / "their card does not work"), then a
  four-step pipeline showing *where they are stuck* — fee or entitlement, card
  issued, Thunder Bay campus, sent to Transit — then the fix for the first
  blocking step, bordered, with the others still reachable below it. Reading a
  list of reason codes and working out which to deal with first is work the
  page should be doing.

  A recent-students strip and `/` to jump back to search: staff deal with the
  same student twice more often than you would expect, and retyping a
  nine-digit number to check whether the last change landed is how a queue
  stalls. Every action re-reads the student and reports what to do next —
  recording a payment for someone with no card says *"now issue them a card —
  Step 2 below"*.

- **Work queues.** Four of them, with counts: paid-no-card, paid-campus-unknown,
  opted out, no longer current. **2186 students are in the first one**, so a
  flat list is a wall rather than a queue: it filters, pages, reports its own
  total, and every row is one click from the front desk where the fix lives.
  The server sends compact rows for these — shipping the full description of
  2186 students over `google.script.run` for a list that shows a name and a
  campus would be megabytes.

- **Adding a student.** A student registers, pays, and does not appear in the
  weekly registrar file for another week. Without a way to add them the
  counter's only recourse is to edit the master by hand — the thing this app
  exists to stop. `staffAddStudent()` creates the row so a fee and a card can
  go on the same day, and the form appears where a search comes up empty,
  which is exactly when somebody needs it.

  The student number is validated hard, because a typo creates a person who
  does not exist and rides on whatever is paid for them. It is checked against
  the master **normalised**, so a padded `0002348` cannot become a second copy
  of `2348`. Campus is required and must be a known one: blank would make them
  `CAMPUS_BLANK` and keep them off the bus whatever they pay, showing up later
  as an unexplained inactive student.

  When the registrar's file catches up, `computeIngestPlan_()` upserts on the
  normalised ID and **updates this row** rather than adding a second one.

  **The trap, and the fix.** A hand-added student is absent from the registrar
  file *by definition* — that is why somebody added them — so they would accrue
  an absence streak from their first ingest and be marked
  `NOT_CURRENT_STUDENT` after `STALE_ROW_INGESTS` runs. The student who just
  paid at the desk would be the first one taken off the bus, and the feature
  would quietly eat its own output. `recentlyAddedIds_()` excuses them for
  `MANUAL_ADD_GRACE_DAYS` (45), which spans a registration lag and a term of
  weekly files; past that they are treated like anybody else. An undated ledger
  row is **not** excused — it cannot vouch for how recent it is.

- **Service area.** Transit's boundary, for deciding an opt-out. A student
  living outside the service area cannot use the bus, which is one of the
  grounds for approving one — so the check belongs beside the opt-out control
  rather than in a browser tab somebody has to go and find.

  Search an address or click the map; the verdict is *inside*, *served by the
  400m Neebing corridor*, or *outside*. **Copy for the record** produces a line
  naming the address, the verdict and the coordinates, to paste into the
  opt-out reason — so the record says what was checked rather than just
  "outside the service area".

  It arrived as a bundler artifact — base64 fonts, a gzipped Leaflet blob and a
  runtime minting blob URLs, about a megabyte. That was un-bundled to a 12KB
  page: same coordinates, same rules, Leaflet from a CDN, LUSU's palette. The
  boundary is the one thing anybody will need to edit, and inside a build
  artifact it could not be diffed or corrected.

  The coordinates are digitised from the service-area map the City provided for
  this use, which is the authority for it. The map is a lookup, not a decision:
  it is deliberately not wired into any automatic eligibility check, and an
  opt-out is still approved by a person.

  Tiles come from OpenStreetMap and are muted in CSS, rather than from a
  pre-styled basemap. CARTO's `light_all` was the obvious choice for the look
  and now answers with an API-KEY-REQUIRED watermark; anything else that needs
  a key puts a credential and a billing relationship between the counter and a
  boundary check. When tiles fail to load the map says so — the boundary and
  the address check still work without a basemap, and staff need to know that
  is what they are looking at rather than an empty grid.

  Framed rather than inlined, so its tiles and geocoder are not fetched until
  somebody opens the tab. `doGet` serves it `ALLOWALL` — an Apps Script page
  refuses framing by default, and without that the tab is an empty box whose
  reason appears only in the console. It is not gated on `STAFF_EMAILS`: it
  holds no student data, and gating would break the frame while buying nothing.

- **System.** Is the pipeline being fed, and what did it last send. Both
  failure modes here are silent ones, so both are answered before anything
  else on the tab.

What each part is for:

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

**Reason codes carry plain English.** `NO_QUALIFYING_FEE` is precise, stable
and greppable, and it is how a phone call about one student stays about one
student — but at a service desk it reads as a verdict on the person rather than
as a fixable state, and it tells a staff member nothing about what to do next.
So `reasonText_()` gives every code a label and an action ("Bus fee not
applied" / "No U-Pass levy or opt-in fee is on this account…"), and both are
shown: the label as the chip, the code beside it. A code with no wording is
echoed as itself rather than swallowed, and a test asserts every member of
`INACTIVE_REASONS` has both — a code added and forgotten would otherwise reach
a student as a bare token.

### Two sources say what card a student holds

The card office feed and the counter both answer that question, and they
disagree exactly when it matters most: a student loses a card, staff issue a
replacement at the desk, and the card office's file still carries yesterday's
number. The overlay used to prefer the feed unconditionally, so a replacement
assigned at the counter was reverted at the next activation run and the student
was refused at the farebox holding a card a staff member had watched them
receive.

`mergeBadgeSources_()` resolves them: **most recent wins**. Not "the feed is
authoritative" — it is authoritative about cards it has heard of, and one
issued an hour ago is not among them. Not "the counter is authoritative"
either, or the card office could never correct a number mis-keyed at the desk.
A tie goes to the counter, because a tie means the same second and somebody
physically had the card in their hand for one of those two records. An undated
row loses to a dated one.

Counter assignments live in their own `BadgeAssignments` tab rather than in
`BadgeFeed`: `BadgeFeed` is the card office's record and has to stay a faithful
copy of what they sent so it can be diffed against their file.

### Replacements are counted now

The master has always had a `Replacements` column and **nothing read or wrote
it** — it was declared in `Config.gs` and used nowhere, so the number staff were
being asked for was not being kept anywhere.

The assign button now maintains it. Superseding a card that already worked is a
replacement and increments the count; issuing a first card to somebody who had
none is not. Re-recording the card a student already holds is refused outright
rather than silently no-oping, because the write would bank a replacement that
never happened and leave a ledger row that could later outrank the feed.

The count answers "how many", which is what a fee or a limit turns on.
`staffBadgeHistory()` answers "when, by whom, and what was the number before" —
`BadgeAssignments` holds a timestamped row per assignment, and the Lookup tab
shows it behind a link for any student with a non-zero count. The column is
bound by name and **only written if it exists**, so a copy of the master made
before the column was added still assigns cards rather than refusing at the
counter over a bookkeeping figure.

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
cp .clasp.json.example .clasp.json   # once; set scriptId to the Apps Script project
clasp push        # deploy to Apps Script
```

The production script ID and spreadsheet IDs are not in this public repo.
`WRITE_TARGET_SPREADSHEET_ID` ships empty, so a deploy from a fresh clone
cannot write to the master until it is set locally; `assertWritable_()` names
the ID to paste.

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
- [x] Phase 1 — foundation: helpers, ingest planner + apply path, data-quality
      scan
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

- ~~A **real legacy output file** to diff.~~ Done — see *The legacy export has
  no eligibility rule* below. The format is measured and reproduced byte for
  byte; the remaining work is accounting for the student-set difference, which
  `runLegacyDiff()` does by reason.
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
- A first real `runIngest()` **against the authorised copy**, with the preview
  read beforehand and `IngestLog` read afterwards. The apply path is tested but
  has not yet touched a spreadsheet.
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

## Claude in GitHub

Mention `@claude` in an issue, a PR comment or a review to hand Claude a task;
it answers in the thread and can push a branch. Each new PR also gets a Claude
review, focused on student-facing correctness, the write interlocks and data
leaks. Only the owner and collaborators can trigger either. Both workflows need
a `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) or `ANTHROPIC_API_KEY`
repository secret.

Claude is not credited as a contributor. Its commits are authored by the
repository owner, `.claude/settings.json` turns off the Co-Authored-By trailer
for anyone using Claude Code here, and `attribution.yml` fails any commit that
credits Claude.
