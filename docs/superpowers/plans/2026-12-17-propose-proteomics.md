# propose-proteomics Implementation Plan (PR 2 of 3)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A curator can propose a proteomics study end to end with the `propose-proteomics` skill: start (optionally attached to an existing ticket), stage one or more supplement files, record entries, samples and presenters, and publish the PR and ticket.

**Architecture:** Start by consolidating `writeProposal`'s entry sourcing (left over from PR 1). Then add the three shared capabilities proteomics needs and no existing type has: several staged files per proposal, attaching an existing ticket, and repository metadata from PRIDE/MassIVE. Harden the curated records, then write the skill on top.

**Tech Stack:** Node.js ESM, `node:test`, zero dependencies (`fetch` for HTTP); shared files synced into skills by `bin/sync-shared.js`.

**Spec:** `docs/superpowers/specs/2026-12-16-proteomics-design.md` (sections "propose-proteomics", "Samples", "Existing tickets").

## Global Constraints

- Branch `feature/propose-proteomics` off `main` (dbc3619); never commit to `main`; no version bump (PR 3 bumps). Commit locally; the controller pushes.
- Existing types' write, publish and staging behaviour unchanged; `propose-functional-update`'s use of `stage-file.js` and `<proposal>_staged.json` unchanged.
- One proposal per study; proposal id is the accession (`MSV…` or `PXD…`). Organism rule `{ new: false, referenceStrain: true }`.
- Repository metadata is a suggestion, never trusted: anything derived from it is shown to the curator for confirmation.
- No gene-ID, accession-prefix or peptide-sequence checks.
- Load type modules only through `loadDatasetType`; list proteomics files in `sharedFiles` only for skills that reach them; `node bin/sync-shared.js --check` and `node bin/skill-closure.js` (0/0) clean; `.gitattributes` in step.
- Use Opus for every subagent.

## Review Focus

1. A study with three staged files (TMT, LFQ, peptides) where each entry draws from a different file — Task 2 test.
2. `--ticket` given a ticket that is closed or not in an updatable status is refused before anything is written — Task 3 test.
3. Repository metadata fetch failing (network down, 404, unexpected JSON) does not block the proposal; the curator gets a warning and fills in the fields by hand — Task 4 test.
4. Re-running write-proposal after changing one entry leaves the other entries' samples and presenters intact — Task 5 test.
5. A proposal attached to an existing ticket publishes without renaming or relabelling that ticket — Task 3 test.

---

### Task 1: Consolidate writeProposal entry sourcing

**Files:** Modify `shared/scripts/lib/proposal-ops.js` (`writeProposal`, `entryIdentityFor`, `chosenEntries`, `derivedPresenter`). Test: `tests/proposal-ops.test.js`, `tests/derive-entries.test.js`, `tests/proteomics-write.test.js`.

**Interfaces:**
- Produces: `entrySourceOf(datasetType) -> { kind: 'single' | 'chosen' | 'preprocessing', presenterAfterEntries: boolean }` used once in `writeProposal`; the three `deriveEntries` branches collapse into one switch on `kind`.

- [ ] **Step 1:** No new behaviour, so no failing test first: run `yarn test` and record the pass count as the baseline.
- [ ] **Step 2:** Refactor. `writeProposal` reads `entrySourceOf` once; no other `datasetType.deriveEntries` checks remain in it (`grep -n deriveEntries shared/scripts/lib/proposal-ops.js` shows only `entrySourceOf` and `chosenEntries`).
- [ ] **Step 3:** Run `yarn test` — same pass count; `tests/regression-goldens.test.js` green.
- [ ] **Step 4:** Commit `writeProposal: one entry-source switch`.

### Task 2: Several staged files per proposal

**Files:** Modify `shared/scripts/stage-file.js`; `shared/scripts/dataset-types/proteomics/curated.js`; fixture `tests/fixtures/proposals/MSV000101814/` (replace `inputs/MSV000101814_staged.json` with per-file records). Test: `tests/staging-upload.test.js` (or a new `tests/stage-file.test.js`), `tests/dataset-types-proteomics.test.js`.

**Interfaces:**
- `stage-file.js` additionally writes `.curation/tmp/<proposal>_staged_<file>.json` (same record shape as today) for each staged file; `<proposal>_staged.json` is still written, unchanged.
- Override entries gain a required `staged: "<file name>"` for proteomics. `deriveEntries` reads input `<accession>_staged_<file>.json` and sets that entry's `source: { type: 'server', paths: [record.path] }`. Refused: `entry <class>/<name> names staged file <file>, which was not staged (run stage-file.js)`.
- The `staging` override must list every file an entry names (existing manifest staging check).

- [ ] **Step 1: Failing tests** — staging two files leaves two per-file records and the legacy record naming the last; three entries each naming a different staged file get three different `source.paths` (Review Focus 1); an entry naming an unstaged file is refused with the message above; functional-update tests untouched and green.
- [ ] **Step 2:** Run `node --test tests/dataset-types-proteomics.test.js` plus the staging test — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run those plus `tests/functional-update*.test.js tests/import-graph.test.js` — PASS.
- [ ] **Step 5:** Commit `proteomics: entries draw from named staged files`.

### Task 3: Attach an existing ticket

**Files:** Modify `shared/scripts/write-proposal.js` and `shared/scripts/lib/proposal-ops.js` (`writeProposal` options); possibly `shared/scripts/lib/ticket/` for a URL parser. Test: `tests/proposal-ops.test.js`, `tests/ticket.test.js`.

**Interfaces:**
- `write-proposal.js --ticket <url>`: parses a GitHub issue URL into `{ system: 'github', id, url }` (the shape `ticketErrors` in `lib/manifest.js` accepts), checks with the ticket client that it exists and its status is in `UPDATABLE_STATUSES`, and records it as `manifest.ticket`. Any type may use it.
- Refusals, before anything is written: `--ticket <url> is not a GitHub issue URL`; `ticket <url> has status "<status>"; only <list> can be attached`.
- `publishProposal` already reuses `manifest.ticket` and never renames or relabels it; no change there.

- [ ] **Step 1: Failing tests** — a valid open ticket is recorded in the manifest; a closed or non-updatable one is refused and no proposal files change (Review Focus 2); publish with an attached ticket creates no ticket and does not change its title or labels (Review Focus 5, with the fake ticket client existing tests use).
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run `tests/proposal-ops.test.js tests/ticket.test.js tests/import-graph.test.js` — PASS.
- [ ] **Step 5:** Commit `write-proposal --ticket attaches an existing ticket`.

### Task 4: Repository metadata

**Files:** Create `shared/scripts/fetch-proteomics-metadata.js` (CLI) and `shared/scripts/lib/proteomics-repositories.js`. Modify `shared/scripts/dataset-types/proteomics/presenters.js` (`derivePresenter` defaults). Test: `tests/proteomics-repositories.test.js` with recorded JSON fixtures (small, hand-trimmed).

**Interfaces:**
- `fetchRepositoryMetadata(accession, { fetch }) -> { repository: 'PRIDE' | 'MassIVE', title, description, species: string[], instruments: string[], pubmedIds: string[], dois: string[], submitters: string[], url }`. `PXD…` → PRIDE Archive API v2 project endpoint; `MSV…` → MassIVE dataset API. Pick the documented public JSON endpoints and record them in the module.
- CLI writes `.curation/tmp/<accession>_repository.json` and prints it; on any failure it writes `{ unavailable: "<reason>" }`, prints a warning and exits 0 (Review Focus 3).
- `derivePresenter` uses that input when present for `shared` defaults (`summary`/`description` seed, `pubmedIds`, a repository `link`), and nothing else; absent or unavailable means today's defaults.

- [ ] **Step 1: Failing tests** — PRIDE and MassIVE fixtures parse to the shape above; 404, network error and malformed JSON each give `unavailable`; `derivePresenter` with the input seeds the shared fields, without it is unchanged.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement (inject `fetch`; no live network in tests). **Step 4:** Run — PASS.
- [ ] **Step 5:** Commit `proteomics: repository metadata from PRIDE and MassIVE`.

### Task 5: Curated-record hardening

**Files:** Modify `shared/scripts/dataset-types/proteomics/curated.js`, `proteomics/presenters.js`. Test: `tests/dataset-types-proteomics.test.js`, `tests/proteomics-write.test.js`.

Requirements (from PR 1's review, all curator-facing now):
- Each sample is an object with non-empty string `sampleId` and `label`: `entry <key>: sample <i> needs sampleId and label`.
- Two override entries with the same `<class>/<name>` are refused in `deriveEntries` (not silently merged).
- `organism` that is `null` or `''` gets `entry <key> names no organism`.
- `injectorProps` keys are checked against the class's declared props: `entry <key>: injectorProps.<k> is not a <injector> prop`.
- `hasMultipleSamples` is derived from the entry's sample count (`'true'` when more than one) unless overridden.
- `presenter.shared` refuses `organisms`.

- [ ] **Step 1: Failing tests** for each requirement, plus Review Focus 4 (re-write after changing one entry keeps the others).
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run the two files plus `tests/import-graph.test.js` — PASS.
- [ ] **Step 5:** Commit `proteomics: stricter curated records`.

### Task 6: The propose-proteomics skill

**Files:** Create `skills/propose-proteomics/SKILL.md` and its resources (copied by sync from `shared/`). Modify `package.json` `sharedFiles` (proteomics module and subtree, `stage-file.js`, `fetch-proteomics-metadata.js`, lifecycle scripts, as the closure requires), `.gitattributes`, `docs/development.md` (scripts table), `CLAUDE.md` (repository structure list). Test: `tests/skill-closure.test.js`, `tests/gitattributes.test.js`, `tests/skill-imports.test.js`.

SKILL.md follows `skills/propose-functional-update/SKILL.md`'s shape. Workflow:
0. `check-workspace.js`; `start-proposal.js <ACCESSION> --type proteomics`.
1. `fetch-proteomics-metadata.js <ACCESSION>`; show it as suggestions, flagged untrusted.
2. Confirm with the curator: organism (must be the species' reference strain; the write refuses otherwise), project, entries (class, name, version, which staged file, PTMs for peptides, `hasTimeSeries`/`isLogged` for quant), samples per entry, contacts, rebuild branch.
3. `stage-file.js <ACCESSION> <file>` once per file.
4. Overrides with `entries`, `staging`, `presenter.shared`/`presenter.entries`; `write-proposal.js ... --type proteomics [--ticket <url>]`; preview with `render-proposal.js`.
5. `publish-proposal.js` (`--build` only for a new ticket).
Plus: tabs, values and columns are decided at verification, not here; how to re-propose VEuPathDB/VEuPathDatasets#242, #243 and #306 (attach with `--ticket`; #242 and #243 are one proposal, MSV000101814, attached to #242 with #243 linked in the summary).

- [ ] **Step 1:** Write the skill and wiring.
- [ ] **Step 2:** Run `node bin/sync-shared.js --check`, `node bin/skill-closure.js propose-proteomics` (0 unresolved, 0 unreachable), then full `yarn test` — all PASS.
- [ ] **Step 3:** Dry run: in a scratch VEuPathDatasets clone (no push), follow SKILL.md for the #306 data shape up to `render-proposal.js`, with a fake staging host or the test helpers; record the transcript of commands and outputs in the report.
- [ ] **Step 4:** Commit `propose-proteomics skill`.
