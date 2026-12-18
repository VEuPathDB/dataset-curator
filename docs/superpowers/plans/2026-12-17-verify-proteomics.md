# verify-proteomics Implementation Plan (PR 3 of 3)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A data loader can verify a merged proteomics proposal with `verify-proteomics`: fetch its staged supplements, inventory and map each entry's tab, convert to `final/` (MassSpecTransform for peptides, a gene × sample tab plus `analysisConfig.xml` for quant), validate, deliver, and mark ready, with every step from provider file to `final/` scripted and recorded.

**Architecture:** First fix the shared gaps PR 1–2 left (per-organism delivery, verify-time helpers). Then add a dependency-free xlsx reader, a `proteomics.js` verify CLI modelled on `functional-update.js` (fetch → inventory → map → convert), validators and delivery hooks for the type, and the skill. Release once as 6.8.0.

**Tech Stack:** Node.js ESM, `node:test`, `node:zlib`; zero runtime dependencies; Perl via the validation workspace's ApiCommonData build.

**Spec:** `docs/superpowers/specs/2026-12-16-proteomics-design.md` ("verify-proteomics", "Delivery layout", "Quant final/").

## Global Constraints

- Branch `feature/verify-proteomics` off `main` (452898b); never commit to `main`; commit locally only.
- Release: bump `package.json` and `.claude-plugin/plugin.json` to `6.8.0` in the last task (stacked PRs bump only on the last).
- Work area: `workAreaOf(typeDir, proposalId)` = `<root>/proteomics-validation/proposals/<id>/preprocess/`. Delivery directories: `fromProvider/` (staged supplements), `workspace/` (extracted TSVs, confirmed mappings, transform configs, ApiCommonData sha, quant before/after), `final/` (only what the workflow reads).
- Every human choice (tab, columns, measure, logged/base, level, row filter, samples, MassSpecTransform subclass, modification symbols) is proposed with evidence and written only after the data loader confirms (the `--write` pattern of `functional-update.js columns`).
- `final/` is reproducible: rerunning the recorded recipe against `fromProvider/` yields byte-identical files; `convert.json` records sha256 of every input and output.
- No gene-ID, accession-prefix or peptide-sequence checks. The reference-strain gate is re-run at verify.
- Existing types' verify, delivery and load behaviour unchanged. Zero runtime dependencies. Small fixtures (build xlsx fixtures in tests, don't commit large workbooks). Use Opus for every subagent.

## Review Focus

1. A two-organism proteomics proposal delivers each entry only under its own organism — Task 1 test.
2. A workbook with shared strings, inline strings, numbers, empty cells and a gap in column letters reads to the right grid; an encrypted or ZIP64 workbook is refused with a clear message — Task 2 test.
3. `convert` refuses when the confirmed mapping is older than the fetched supplement (sha changed) — Task 4 test.
4. A peptide table whose layout needs a MassSpecTransform subclass that doesn't exist stops with "needs a new MassSpecTransform subclass in ApiCommonData" rather than writing a wrong file — Task 5 test.
5. Quant sample columns that don't match the proposal's samples are an error at validate — Task 6 test.

---

### Task 1: Shared gaps from PR 1–2

**Files:** `shared/scripts/dataset-types/_common.js` (`entryDeliveries`, `entryTypeErrors`), `shared/scripts/lib/delivery-ops.js`, `shared/scripts/render-proposal.js`, `shared/scripts/lib/organisms.js` (receive `pendingReferenceStrainFlag` from `lib/proposal-ops.js`), `shared/scripts/lib/proteomics-repositories.js` and `dataset-types/proteomics/curated.js` (move `repositoryInputName` to `dataset-types/_common.js` so the lib no longer imports the type). Tests: `tests/delivery-ops.test.js`, `tests/dataset-types.test.js`, `tests/organisms.test.js`, `tests/proteomics-*.test.js`.

**Interfaces:**
- `entryDeliveries(manifest, entries, { classOf, constants, datasetType, dir })` places each entry under `organismsOfEntry(datasetType, dir, manifest, entry)`; `entryTypeErrors` checks clashes per entry's own organisms. Both callers pass the settled proposal dir.
- `pendingReferenceStrainFlag(git, ref, accession)` exported from `lib/organisms.js`; `proposal-ops.js` imports it from there.

- [ ] **Step 1: Failing tests** — two-organism proteomics delivery (Review Focus 1); other types' deliveries identical (existing tests).
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run affected tests, `sync-shared --check`, `skill-closure` — PASS.
- [ ] **Step 5:** Commit `Per-organism delivery for entryOrganisms types; verify-time helpers in lib`.

### Task 2: Dependency-free xlsx reader

**Files:** Create `shared/scripts/lib/xlsx.js`. Test: `tests/xlsx.test.js` with a small in-test zip writer (stored and deflated entries) in `tests/helpers.js` or the test file.

**Interfaces:**
- `listSheets(path) -> [{ name, index }]` (from `xl/workbook.xml` + rels).
- `readSheet(path, name) -> { rows: string[][], maxColumn }`: cell values as text; shared strings, inline strings, booleans and numbers (numbers as written in the XML, no float reformatting); empty cells as `''`; column letters → indices with gaps filled. Dates are not interpreted.
- `sheetToTsv(rows) -> string` (tabs/newlines in cells replaced by spaces, reported as a count).
- Refusals: not a zip; ZIP64; encrypted (`EncryptedPackage`) — `<file> is password-protected; ask the provider for an unprotected copy`; a sheet name not in the workbook (lists the names). `.xlsm` macros are ignored, never executed.

- [ ] **Step 1: Failing tests** — Review Focus 2 cases; `.xlsm` with a `vbaProject.bin` reads its sheets.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement with `node:zlib` `inflateRawSync` and central-directory parsing. **Step 4:** Run — PASS.
- [ ] **Step 5:** Commit `Dependency-free xlsx reader`.

### Task 3: Verify CLI — fetch and inventory

**Files:** Create `shared/scripts/proteomics.js` (CLI: `fetch|inventory|map|convert`), `shared/scripts/dataset-types/proteomics/commands.js`. Test: `tests/proteomics-verify.test.js`.

**Interfaces:**
- `proteomics.js fetch <P> --workspace <root> --against origin/rebuildRR`: copies every `manifest.staging` file from dataStaging into `<workArea>/input/` (reuse functional-update's staging fetch helper), checks each sha256 against `manifest.staging` (mismatch refused — the PR 2 carry-over), writes `fetch.json`.
- `proteomics.js inventory <P> --workspace <root>`: per staged workbook (or tab/CSV file), every sheet: name, row count, header row guess, per-column non-empty count, numeric min/max, and a logged guess (`raw` / `log2?` / `log10?` from value range), plus the description sheet's text flagged when it names a different study size or design. Writes `inventory.json`, prints a readable summary.

- [ ] **Step 1: Failing tests** with a built xlsx fixture shaped like #306's S9 (Pk and Hs rows, 10 abundance columns) and #242's tab B (peptide rows, lowercase modifications); sha mismatch refused.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5:** Commit `proteomics verify: fetch and inventory`.

### Task 4: Map and quant convert

**Files:** `shared/scripts/dataset-types/proteomics/commands.js`, `proteomics/quant.js`. Test: `tests/proteomics-verify.test.js`.

**Interfaces:**
- `proteomics.js map <P> --workspace <root> --entry <class>/<name>` prints a proposed mapping JSON; with `--write --from <json file>` saves `mapping/<class>__<name>.json` after the loader confirms. Quant mapping: `{ file, sheet, headerRow, idColumn, level: 'protein-group'|'gene', groupSeparator?, idStrip?: [regex], rowFilter?: { column, equals }, measure, logged: 'no'|'log2'|'log10', samples: [{ sampleId, column }] }`. The `samples[].sampleId` set must equal the entry's samples in `samples.json`.
- `proteomics.js convert <P> --workspace <root> [--entry ...]` for quant writes `final/<class>__<name>/<name>.tab` (header `ID\t<sampleId…>`, one row per id; protein groups split on the separator, duplicates after splitting reported and the first kept) and `analysisConfig.xml` with one `ApiCommonData::Load::QuantitativeProteomicsAnalysis` step: `profileSetName` = entry name, `inputFile` = the tab, `makePercentiles` = `1`, `isLogged` = `1` when `logged` ≠ `no`, else `0`. Writes `workspace/` copies of the extracted TSV and the mapping, and `convert.json` (sha256 of inputs, mapping and outputs, findings).
- Convert refuses a mapping whose recorded input sha differs from `fetch.json` (Review Focus 3).

- [ ] **Step 1: Failing tests** — #306-shaped quant: Pk rows only, `-p1`/`.1` stripped, 8 of 10 channels, raw values unchanged; group splitting; stale mapping refused; `analysisConfig.xml` parses back to the expected step (string check; the Perl round-trip is Task 6's validator).
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5:** Commit `proteomics verify: map and quant convert`.

### Task 5: Peptide convert through MassSpecTransform

**Files:** `proteomics/peptides.js`, `shared/scripts/lib/tools/apicommondata.js` (resolver also requires `bin/parseSimpleMassSpec.pl` and `ApiCommonData/Load/MassSpecTransform.pm`, reported as missing otherwise). Test: `tests/proteomics-verify.test.js` with a fake `exec`; one test guarded to run only when a validation workspace with ApiCommonData is configured (skipped otherwise, as existing Perl tests do).

**Interfaces:**
- Peptide mapping: `{ file, sheet, skipLines, headerRegex?, delimiter: '\t', class, proteinIdColumn, geneSourceIdColumn?, peptideSequenceColumn, peptideIonScoreColumn?, trimPeptideRegex?, samples: [{ sampleId, peptideSpectrumColumn }] }`. `class` must be one of the subclass packages found in the build's `MassSpecTransform.pm` (listed by scanning `package ApiCommonData::Load::MassSpecTransform::…`); an unknown one stops with `needs a new MassSpecTransform subclass in ApiCommonData (<class> not in <ApiCommonData sha>)` (Review Focus 4).
- Convert extracts the sheet to `workspace/<class>__<name>/<sheet>.tsv`, writes one `CBIL::Util::PropertySet` config per sample (`workspace/.../<sampleId>.props`, 0-based columns), runs `perl parseSimpleMassSpec.pl -data_file <tsv> -output_file final/<class>__<name>/<sampleId>.tab -config_file <props>` with stdin closed and the tool env, and records the ApiCommonData sha in `convert.json`. One sample file per sample (each peptide file is one sample).

- [ ] **Step 1: Failing tests** — props content per sample; exec called once per sample with the right args; unknown subclass refused; missing script reported as a missing tool.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5:** Commit `proteomics verify: peptide convert through MassSpecTransform`.

### Task 6: Validators and delivery hooks

**Files:** `shared/scripts/dataset-types/proteomics/validators/{index,reference-strain,converted,quant-shape,peptide-shape,analysis-config}.js`, register in `dataset-types/validators.js`; `proteomics/delivery.js` (`preprocessedFiles`, `stagingProblems`); `dataset-types/meta.js` (`hasValidators: true`). Test: `tests/validators-proteomics.test.js`, `tests/proteomics-delivery.test.js`.

**Interfaces:**
- `reference-strain` (content): re-runs `crossCheckOrganisms` with `index = readOrganismIndex(git, against)`, `claims = pendingGenomeProposals(git, ['origin/master'])`, `referenceOf` from `pendingReferenceStrainFlag`; errors become findings.
- `converted` (preprocess): every entry has a current `convert.json` (input, mapping and output shas match); records `ctx.extras.preprocess`.
- `quant-shape` (preprocess): header is `ID` + exactly the entry's sampleIds; no empty or duplicate ids; values numeric or empty (Review Focus 5).
- `peptide-shape` (preprocess): one `.tab` per sample, each non-empty with at least one `#` protein block.
- `analysis-config` (preprocess, `tools: ['apiCommonData']`): parses each quant `analysisConfig.xml` through `parseAnalysisConfig` and checks the step class and properties.
- `preprocessedFiles`: per location, `final/` files of that entry; `workspace/` gets mapping, props, extracted TSV, convert.json; `fromProvider/` gets the staged supplements; problems when the report's preprocess hash is stale. `stagingProblems`: staged files missing or with a different sha256.

- [ ] **Step 1: Failing tests** for each validator and the delivery layout (two-organism case included).
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run the files, `sync-shared --check`, `skill-closure` — PASS.
- [ ] **Step 5:** Commit `proteomics: validators and delivery`.

### Task 7: The verify-proteomics skill and release

**Files:** Create `skills/verify-proteomics/SKILL.md` (modelled on `skills/verify-functional-update/SKILL.md` and `resources/verify-procedure.md`); `package.json` `sharedFiles` (verify CLI, xlsx lib, proteomics subtree, validators, tools — only for `verify-proteomics`, plus what `load-proposals` needs for content validators); `.gitattributes`; `docs/development.md`; `CLAUDE.md` repository structure; version `6.8.0` in `package.json` and `.claude-plugin/plugin.json`.

SKILL.md workflow: claim → `proteomics.js fetch` → `inventory` (show the summary; flag boilerplate descriptions) → per entry `map` (propose, confirm each choice with the loader, then `--write`) → `convert` → `validate-proposal.js --against` → `prepare-delivery.js` → review with the user → `mark-ready.js` or `request-revision.js`. It names the stop for a new MassSpecTransform subclass (a Perl change in ApiCommonData; request revision or hold) and how to retrofit #242/#243/#306.

- [ ] **Step 1:** Write the skill, wiring, docs, version bump.
- [ ] **Step 2:** `node bin/sync-shared.js --check`, `node bin/skill-closure.js` (0/0 every skill), full `yarn test` — PASS.
- [ ] **Step 3:** Dry run in a temporary repo built with the test helpers and a fake exec (no network, no ssh, no push) on #306- and #242-shaped fixtures through `prepare-delivery`; transcript in the report.
- [ ] **Step 4:** Commit `verify-proteomics skill (6.8.0)`.
