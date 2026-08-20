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
  Util.gs      pure helpers, no Apps Script APIs (unit-tested under node)
  Config.gs    Script Properties + MASTER_WRITE_ENABLED interlock
  Sheets.gs    header-name column binding, assertWritable_, locking
test/
  util.test.js    currency/ID parsing against real production values
  sheets.test.js  interlock + column binding against the real header row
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
- [ ] Phase 1 — foundation (helpers done; ingest + data-quality scan pending)
- [ ] Phase 2 — GCP inbound (SFTP landing → GCS → Cloud Run parser)
- [ ] Phase 3 — badge matching + activation engine
- [ ] Phase 4 — `pim-upload` on Cloud Run + hardened export builder
- [ ] Phase 5 — cutover, then Azure decommission
- [ ] Phase 6 — staff web app
- [ ] Phase 7 — student lookup
