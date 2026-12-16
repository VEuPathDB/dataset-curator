# verify-dnaseq and verify-chipseq Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Static verification for DNA-seq and ChIP-seq proposals, on one shared short-read library check that propose and verify (and bulk RNA-seq) all use.

**Architecture:** `shared/scripts/lib/library-checks.js` becomes the single home of the platform rule, read-length plausibility and a per-type depth floor on bases; per-type settings are static facts in `dataset-types/meta.js`. Two generic validator factories (`_validators/sra-library.js`, `_validators/sra-consistency.js`) plus the moved study-wrangler `stf` validator make up each new type's validator list. Two new verify skills are SKILL.md plus synced shared copies.

**Tech Stack:** Node.js ESM, `node --test`, sync-shared/skill-closure tooling.

**Spec:** `docs/superpowers/specs/2026-12-15-verify-dnaseq-chipseq-design.md`

## Global Constraints

- Static only: validators read the proposal and its `inputs/<accession>_sra_metadata.json`; no network, no reads.
- Depth floors on bases per sample (sum of `base_count`): DNA-seq `100_000_000`, ChIP-seq `50_000_000`; bulk RNA-seq keeps `MIN_SPOTS = 1_000_000` spots.
- Severity table from the spec ("Severity per rule") is binding: long-read/other platform, zero counts, non-GENOMIC = error everywhere; depth = warning at propose, error at verify; MGI/Ion Torrent, strategy, RNA selection, >300 bp Illumina = warning everywhere.
- Long-read platforms: `OXFORD_NANOPORE`, `PACBIO_SMRT`. MGI: `BGISEQ`, `DNBSEQ`. Ion Torrent: `ION_TORRENT`. Anything else not Illumina is "other" (error).
- Illumina is recognised as today's `isIllumina`: platform `ILLUMINA` or a model matching `/illumina|novaseq|hiseq|nextseq|miseq/i`.
- Pipeline names in messages: bulk RNA-seq `bulk-rnaseq-nextflow`, DNA-seq `dnaseq-nextflow`, ChIP-seq `bowtie-mapping-nextflow`.
- Bulk RNA-seq validator messages and outcomes do not change (its existing tests pass unedited, apart from the moved `stf` import path).
- Repo rules (CLAUDE.md): type modules load lazily via literal-path loaders; list shared files only for skills that reach them; `node bin/sync-shared.js --check` and `node bin/skill-closure.js` report 0 unresolved, 0 unreachable; `.gitattributes` stays in step (`tests/gitattributes.test.js`).
- Fresh worktrees have no husky hook: run `yarn sync-shared` before each commit that touches `shared/`.
- Run only the task's test file plus files importing what it changed; full `yarn test` at the end of each PR.
- No large committed fixtures; reuse `tests/fixtures/proposals/PRJNA000010` (dnaseq) and `PRJNA000011` (chipseq).
- Two PRs. PR 1 (Tasks 1–3) on branch `feature/sra-library-check` (rename the current `feature/verify-dnaseq-chipseq`; the spec and this plan are its first commit), version `6.6.0`. PR 2 (Tasks 4–7) on `feature/verify-dnaseq-chipseq` branched from PR 1, version `6.7.0`. Bump `package.json` and `.claude-plugin/plugin.json` together.

## Review Focus

1. A run with an instrument model like `Illumina MiSeq` but a missing `instrument_platform` must count as Illumina, not "other": propose must not start refusing it. (Task 1 test.)
2. A run with empty or missing `base_count` must make depth an error naming the run, never a NaN that slips past the floor. (Task 1 test.)
3. A curated sample whose run is missing from the SRA snapshot must be a finding naming sample and run, not a thrown exception. (Task 4 test.)
4. ChIP runs mixing SINGLE and PAIRED layouts: `pairedEndsOf` throws; the validator must report one error, not crash the report. (Task 5 test.)
5. A schemaVersion 1 proposal (`curated/dataset.json`, as PRJNA1162695 and PRJNA704774) must validate like a `datasets.json` one. (Task 5 test.)

---

## PR 1 — shared SRA library check

### Task 1: Platform classes, per-type depth floor and severities in `library-checks.js`

**Files:**
- Modify: `shared/scripts/lib/library-checks.js`
- Modify: `shared/scripts/dataset-types/meta.js`
- Test: `tests/library-checks.test.js`

**Interfaces:**
- Produces (`library-checks.js`):
  - `PLATFORM_CLASSES` — `{ longRead: ['OXFORD_NANOPORE','PACBIO_SMRT'], mgi: ['BGISEQ','DNBSEQ'], ionTorrent: ['ION_TORRENT'] }`
  - `platformClass(run) -> 'illumina' | 'mgi' | 'ionTorrent' | 'longRead' | 'other'`
  - `runList(ids: string[]) -> string` (moved from bulk-rnaseq `library-type.js`, same output)
  - `platformFindings(runs, { pipeline, longReadHint = '', warningText = {} }) -> Array<{ severity: 'error'|'warning', message }>` grouped by `instrument_platform` (missing → `(missing)`), in first-seen order. Error message: `` `${platform} (${runList(ids)}) is not a short-read platform ${pipeline} handles${longRead ? longReadHint : ''}` ``. Warning message: `` `${platform} (${runList(ids)}): ${warningText[cls] ?? default}` `` where the default names `pipeline` and says it clips only Illumina adapters.
  - `depthProblems(runs, samples: Map<string, Set<string>>, { minSampleBases }) -> string[]` — per sample: runs absent from `runs` → `` `${sample}: ${ids} not in the SRA metadata` ``; any run without a numeric `base_count` → `` `${sample}: no base_count for ${ids}` ``; total < floor → `` `${sample} has ${mb} Mb in ${ids}; at least ${floorMb} Mb are needed` `` (Mb = bases/1e6 rounded to whole Mb).
  - `libraryProblems(runs, { used, strategies = ['WGS'], minSampleBases, pipeline = 'our short-read pipelines', longReadHint, warningText })` — same return shape as today. Without `minSampleBases` it checks no depth (callers keep working between Task 1 and Task 2; Task 4 relies on it). Adds to `runErrors` one message per long-read/other run: `` `${id}: ${platform} is not a short-read platform ${pipeline} handles` ``; adds MGI/Ion Torrent warnings via `platformFindings`; replaces the `MIN_SAMPLE_READS` warning with `depthProblems` grouped by `sample_accession`, as warnings, for every platform. Remove `MIN_SAMPLE_READS`.
- Produces (`meta.js`): `DATASET_TYPE_META[type].library` —
  - `dnaseq`: `{ pipeline: 'dnaseq-nextflow', minSampleBases: 100_000_000 }`
  - `chipseq`: `{ pipeline: 'bowtie-mapping-nextflow', minSampleBases: 50_000_000 }`
  - `'bulk-rnaseq'`: `{ pipeline: 'bulk-rnaseq-nextflow', longReadHint: '; long reads belong in long-read-rnaseq-nextflow' }`

- [ ] **Step 1: Write the failing tests** in `tests/library-checks.test.js`
  - `platformClass` returns `'illumina'` for `{ instrument_platform: undefined, instrument_model: 'Illumina MiSeq' }`, `'longRead'` for `OXFORD_NANOPORE` and `PACBIO_SMRT`, `'mgi'` for `DNBSEQ`, `'ionTorrent'` for `ION_TORRENT`, `'other'` for `LS454` and for no platform and no model.
  - Replace the test "low depth is a warning only for samples sequenced entirely on Illumina" with: a Nanopore run under `libraryProblems(runs, { pipeline: 'dnaseq-nextflow', minSampleBases: 1e8 })` gives `runErrors` `['SRR1: OXFORD_NANOPORE is not a short-read platform dnaseq-nextflow handles']`.
  - `depthProblems(runs, new Map([['s1', new Set(['SRR1','SRR2'])]]), { minSampleBases: 1e8 })` with base counts `'40000000'` and `'50000000'` → `['s1 has 90 Mb in SRR1, SRR2; at least 100 Mb are needed']`; with `'60000000'`+`'50000000'` → `[]`; with `base_count: ''` on SRR2 → `['s1: no base_count for SRR2']`; with SRR2 absent → `['s1: SRR2 not in the SRA metadata']`.
  - `libraryProblems` with a DNBSEQ run gives one warning containing `DNBSEQ (SRR1)` and `clips only Illumina adapters`.
  - The depth warning in `libraryProblems` uses the floor: two runs of one `sample_accession` totalling 90 Mb at `minSampleBases: 1e8` → warning `SAMN1 has 90 Mb in SRR1, SRR2; at least 100 Mb are needed`.
  - `DATASET_TYPE_META.dnaseq.library.minSampleBases === 100_000_000` and `DATASET_TYPE_META.chipseq.library.minSampleBases === 50_000_000`.
  - Update any existing assertion that names `MIN_SAMPLE_READS` or the old `reads, under 1000000` text to the new depth message.

- [ ] **Step 2: Run and see them fail**
  Run: `yarn test:one tests/library-checks.test.js`
  Expected: FAIL (`platformClass` / `depthProblems` not exported).

- [ ] **Step 3: Implement** the Produces list above in `library-checks.js` and `meta.js`. Keep `meta.js` import-free.

- [ ] **Step 4: Run and see them pass**
  Run: `yarn test:one tests/library-checks.test.js`
  Expected: PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add shared/scripts/lib/library-checks.js shared/scripts/dataset-types/meta.js tests/library-checks.test.js
  git commit -m "Platform classes and a per-type base floor in library-checks"
  ```

### Task 2: Propose and bulk RNA-seq use the shared check

**Files:**
- Modify: `shared/scripts/check-library.js` (pass the type's `library` config; with no `--type`, use `DATASET_TYPE_META.dnaseq.library`, matching today's WGS default)
- Modify: `shared/scripts/dataset-types/dnaseq.js:89`, `shared/scripts/dataset-types/chipseq.js:138` (spread `DATASET_TYPE_META.<type>.library` into the `libraryProblems` options)
- Modify: `shared/scripts/dataset-types/bulk-rnaseq/validators/library-type.js` (replace local `platforms`, `LONG_READ`, `runList` with `platformFindings(runs, { ...DATASET_TYPE_META['bulk-rnaseq'].library, warningText: { mgi: MGI_WARNING, ionTorrent: ION_TORRENT_WARNING } })`, each finding tagged `validator: 'libraryType'`; keep exporting `MIN_SPOTS`, `MGI_WARNING`, `ION_TORRENT_WARNING`)
- Modify: `package.json` sharedFiles: add `verify-bulk-rnaseq` to `scripts/lib/library-checks.js`
- Test: `tests/library-checks.test.js`, `tests/validators-bulk-rnaseq.test.js`, `tests/dataset-types-dnaseq.test.js`, `tests/dataset-types-chipseq.test.js`

**Interfaces:**
- Consumes: Task 1's `platformFindings`, `libraryProblems`, `DATASET_TYPE_META[type].library`.

- [ ] **Step 1: Write the failing tests**
  - `tests/library-checks.test.js`: `check-library` with `--type chipseq` and a PacBio run exits `3` with stderr matching `/^Error: SRR1: PACBIO_SMRT is not a short-read platform bowtie-mapping-nextflow handles \(drop this run/m`.
  - `tests/dataset-types-dnaseq.test.js`: `deriveDataset` throws `/OXFORD_NANOPORE is not a short-read platform dnaseq-nextflow handles/` when a used run of the fixture is edited to `instrument_platform: 'OXFORD_NANOPORE'`.
  - `tests/validators-bulk-rnaseq.test.js`: no new test; its existing platform tests are the guard.
- [ ] **Step 2: Run and see the new ones fail**
  Run: `yarn test:one tests/library-checks.test.js tests/dataset-types-dnaseq.test.js`
  Expected: FAIL on the new assertions only.
- [ ] **Step 3: Implement** the modifications listed under Files.
- [ ] **Step 4: Run** `yarn test:one tests/library-checks.test.js tests/dataset-types-dnaseq.test.js tests/dataset-types-chipseq.test.js tests/validators-bulk-rnaseq.test.js` — Expected: PASS, bulk RNA-seq tests unedited.
- [ ] **Step 5: Commit**
  ```bash
  yarn sync-shared
  git add shared package.json skills tests
  git commit -m "Propose and bulk RNA-seq share the platform rule"
  ```

### Task 3: Move the `stf` validator to a shared location; close out PR 1

**Files:**
- Move: `shared/scripts/dataset-types/bulk-rnaseq/validators/stf.js` → `shared/scripts/dataset-types/_validators/stf.js` (fix its `study-wrangler.js` import depth)
- Modify: `shared/scripts/dataset-types/bulk-rnaseq/validators/index.js` (import from `../../_validators/stf.js`)
- Modify: `package.json` (rename the sharedFiles key; same skills: `verify-bulk-rnaseq`, `load-proposals`; version `6.6.0`), `.claude-plugin/plugin.json` (version `6.6.0`)
- Modify: `tests/validators-bulk-rnaseq.test.js:190` (import path only)

**Interfaces:**
- Produces: `stf` validator at `shared/scripts/dataset-types/_validators/stf.js`, unchanged shape `{ name: 'stf', kind: 'content', tools: ['studyWrangler'], run }`.

- [ ] **Step 1: Move and re-point imports** as listed.
- [ ] **Step 2: Run** `yarn sync-shared` then `node bin/sync-shared.js --check` and `node bin/skill-closure.js` — Expected: in sync; 0 unresolved, 0 unreachable. Delete stale copies under `skills/*/scripts/dataset-types/bulk-rnaseq/validators/stf.js` if sync leaves them.
- [ ] **Step 3: Run** `yarn test` — Expected: all PASS (includes `gitattributes.test.js`, `skill-closure.test.js`).
- [ ] **Step 4: Commit and open PR 1**
  ```bash
  git add -A shared skills tests package.json .claude-plugin/plugin.json docs
  git commit -m "Shared stf validator; 6.6.0"
  git push -u origin feature/sra-library-check
  ```
  Open the PR against `main`; body states long reads are now refused at propose for DNA-seq and ChIP-seq, and depth warns on bases.

## PR 2 — verify-dnaseq and verify-chipseq

Branch `feature/verify-dnaseq-chipseq` from `feature/sra-library-check`.

### Task 4: Shared SRA library validator

**Files:**
- Create: `shared/scripts/dataset-types/_validators/sra-library.js`
- Test: `tests/validators-sra.test.js` (new; build staged proposals the way `staged()` does in `tests/dataset-types-dnaseq.test.js` / `-chipseq.test.js` — move that helper to `tests/helpers.js` as `stageSraProposal(t, type, { dataset, edit })` and use it from all three files)

**Interfaces:**
- Consumes: `libraryProblems`, `depthProblems` (Task 1); `DATASET_TYPE_META[type]`; `runsOf`, `annotationsFile`, `sraFile` from `_sra-experiment.js`; `readCuratedJson` from `_common.js`.
- Produces: `sraLibraryValidator(type: 'dnaseq'|'chipseq', { extra = (runs) => [] } = {}) -> { name: 'library', kind: 'content', tools: [], run({ proposalDir, manifest }) }`. `run` returns findings `{ validator: 'library', severity, message }`:
  - snapshot missing → one error `` `inputs/${sraFile(m)} is missing, so library type and depth cannot be checked` ``
  - samples = `Map(sampleId → Set(runs))` from the curated annotations; runs = snapshot runs used by those samples
  - `libraryProblems(runs, { used, strategies: meta.libraryStrategies, pipeline: meta.library.pipeline })` (no `minSampleBases`, so no per-BioSample depth) errors → `error`, warnings → `warning`
  - `depthProblems(runs, samples, meta.library)` → `error`
  - `extra(runs)` findings appended as returned

- [ ] **Step 1: Write the failing tests** in `tests/validators-sra.test.js`
  - Staged dnaseq fixture passes with no `error` findings.
  - A used run set to `OXFORD_NANOPORE` → error `SRR…: OXFORD_NANOPORE is not a short-read platform dnaseq-nextflow handles`.
  - Base counts edited so one sample totals 90 Mb → error `… has 90 Mb in …; at least 100 Mb are needed`; the same edit on chipseq at 60 Mb → no depth error (floor 50 Mb).
  - Review Focus 3: a sample's run removed from the snapshot → error `<sample>: <run> not in the SRA metadata`, and `run` resolves (no throw).
  - Snapshot file deleted → the one "is missing" error.
- [ ] **Step 2: Run** `yarn test:one tests/validators-sra.test.js` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `sraLibraryValidator` as specified.
- [ ] **Step 4: Run** `yarn test:one tests/validators-sra.test.js tests/dataset-types-dnaseq.test.js tests/dataset-types-chipseq.test.js` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Shared SRA library validator"` (with `git add` of the files above).

### Task 5: Shared SRA consistency validator; per-type validator lists and registration

**Files:**
- Create: `shared/scripts/dataset-types/_validators/sra-consistency.js`
- Create: `shared/scripts/dataset-types/dnaseq/validators/index.js`, `shared/scripts/dataset-types/chipseq/validators/index.js`
- Modify: `shared/scripts/dataset-types/meta.js` (`hasValidators: true` for `dnaseq`, `chipseq`)
- Modify: `shared/scripts/dataset-types/validators.js` (literal-path loaders `dnaseq: () => import('./dnaseq/validators/index.js')`, `chipseq: () => import('./chipseq/validators/index.js')`)
- Test: `tests/validators-sra.test.js`, plus the existing registration test in `tests/dataset-types-chipseq.test.js:243` (extend for `hasValidators`)

**Interfaces:**
- Consumes: the type module (`checkCurated`, `entryProblems`, optional `curatedWarnings`); `datasetsOf` from `_common.js`; `readDatasetClassOnRef(git, ref, className)` from `lib/dataset-classes.js`; Task 3's `stf`; Task 4's `sraLibraryValidator`.
- Produces:
  - `sraConsistencyValidator(typeModule) -> { name: 'consistency', kind: 'content', tools: [], run({ proposalDir, manifest, git }) }`: `checkCurated` messages → `error`; if any, stop there. Then, only when `git` is in the context (verify; load re-checks entries when it renders), each entry's `entryProblems(proposalDir, manifest, entry, readDatasetClassOnRef(git, 'origin/master', entry.datasetClass))` → `error`; a throw from `entryProblems` (e.g. `pairedEndsOf` on mixed layouts) → one `error` with its message. Then `curatedWarnings?.(proposalDir)` → `warning`.
  - `dnaseq/validators/index.js`: `validators = [sraLibraryValidator('dnaseq', { extra: targetedCaptureWarning }), sraConsistencyValidator(dnaseq), stf]` where `targetedCaptureWarning(runs)` returns one `warning` when any run has `library_strategy === 'Targeted-Capture'`: `` `${runList(ids)}: Targeted-Capture libraries; host reads may dominate, and ngs-samples-nextflow may drop samples under its on-target fraction` ``.
  - `chipseq/validators/index.js`: `validators = [sraLibraryValidator('chipseq'), sraConsistencyValidator(chipseq), stf]`.
  - The type module is passed in by the index file through a static import of `../../dnaseq.js` / `../../chipseq.js` (the index is itself lazily loaded, so this is allowed).

- [ ] **Step 1: Write the failing tests**
  - `validatorsFor('dnaseq')` and `validatorsFor('chipseq')` return names `['library', 'consistency', 'stf']`; `hasValidators('dnaseq')` and `hasValidators('chipseq')` are `true`.
  - consistency on a staged chipseq fixture whose `samplesheet.csv` input column disagrees with the annotations → an `error` containing `has input`.
  - consistency surfaces `curatedWarnings` as warnings: chipseq fixture with an input no ChIP sample names → warning `input <id> is not the input of any ChIP sample`.
  - Git stub for these tests: `{ fileExistsOnRef: () => true, showFile: () => readFileSync(join(fixtures, 'classes.xml'), 'utf-8') }` (what `readDatasetClassOnRef` calls).
  - Review Focus 4: chipseq fixture with used runs set to mixed `SINGLE`/`PAIRED` in the snapshot after staging, run with the git stub → exactly one `error` matching `/mix library layouts/`, and `run` resolves.
  - Review Focus 5: the staged helper writes the old shape (`curated/dataset.json`, name/version in the manifest); consistency with the git stub gives no errors on it, and none on a copy converted with `convertToDatasetsJson` from `tests/helpers.js`.
  - Without `git` in the context, `entryProblems` is not called (a fixture with `props.ploidy: '2'` gives no error without `git`, and `props.ploidy must be $$ploidy$$` with it).
- [ ] **Step 2: Run** `yarn test:one tests/validators-sra.test.js tests/dataset-types-chipseq.test.js` — Expected: FAIL.
- [ ] **Step 3: Implement** the Produces list.
- [ ] **Step 4: Run** the same command — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "dnaseq and chipseq validators"`.

### Task 6: The two verify skills

**Files:**
- Create: `skills/verify-dnaseq/SKILL.md`, `skills/verify-chipseq/SKILL.md`
- Modify: `package.json` sharedFiles: add both skills to every list that has `verify-bulk-rnaseq`, except `bulk-rnaseq`-only files (`dataset-types/bulk-rnaseq.js`, `bulk-rnaseq/**`, `lib/geo-xref.js`); add `verify-dnaseq` to `dataset-types/dnaseq.js` and `dnaseq/validators/index.js`, `verify-chipseq` to `dataset-types/chipseq.js` and `chipseq/validators/index.js`; both to `_sra-experiment.js`, `_sra-samples.js`, `lib/library-checks.js`, `_validators/*.js`; `load-proposals` to the new validator files. Then let `skill-closure` decide the rest.
- Modify: `CLAUDE.md` (repository structure lists both skills), `shared/resources/proposal-workflow.md` (names the verify skill for these types, wherever it lists `verify-bulk-rnaseq`)
- Modify: `.gitattributes` only if `tests/gitattributes.test.js` asks.

**Interfaces:**
- Consumes: the verify scripts every verify skill carries (`start-verification.js`, `validate-proposal.js`, `prepare-delivery.js`, `mark-ready.js`, `request-revision.js`, `list-proposals.js`, `check-workspace.js`) and `resources/verify-procedure.md`.

- [ ] **Step 1: Write each SKILL.md** in the shape of `skills/verify-bulk-rnaseq/SKILL.md`: frontmatter `name`, `description` (what is checked, in the style of the bulk one); sections Workspace (`dnaseq-validation/` / `chipseq-validation/`), Validate (library: platform, strategy, base floor; consistency; stf; build fitness), Prepare the delivery (`final/`, `fromProvider/`, per-organism STF corpus; due date on the `Build NN` milestone; no preprocessing work area), Review with the user (each warning; runs still resolve; annotations read sensibly; curator notes; presenter text). DNA-seq review adds: the organism file on the rebuild branch defines `ploidy`, or the loader passes `--ploidy`; Targeted-Capture warnings. ChIP-seq review adds: input pairing and `experimentType` read sensibly.
- [ ] **Step 2: Update sharedFiles**, then `yarn sync-shared`.
- [ ] **Step 3: Run** `node bin/sync-shared.js --check` and `node bin/skill-closure.js verify-dnaseq verify-chipseq load-proposals verify-bulk-rnaseq` — Expected: 0 unresolved, 0 unreachable. Adjust sharedFiles until true.
- [ ] **Step 4: Run** `yarn test` — Expected: all PASS.
- [ ] **Step 5: Commit** `git commit -m "verify-dnaseq and verify-chipseq skills"`.

### Task 7: Acceptance on the open proposals; close out PR 2

**Files:**
- Modify: `package.json`, `.claude-plugin/plugin.json` (version `6.7.0`)

- [ ] **Step 1: Confirm no proposal of these types is past `proposed`**
  Run (from a VEuPathDatasets clone): `node <curator>/shared/scripts/list-proposals.js --json` — Expected: every `dnaseq`/`chipseq` entry has `"status": "proposed"`. If not, stop and ask John.
- [ ] **Step 2: Validate each open DNA-seq and ChIP-seq proposal** without posting: run `validate-proposal.js` per proposal with the workspace John names and posting turned off (see `skills/verify-bulk-rnaseq/resources/verify-procedure.md` for flags). Expected: no `library` errors on any of the 7 DNA-seq (incl. PRJNA1238920_dnaseq) and 3 ChIP-seq proposals; both schemaVersion 1 proposals validate. Record each verdict and every error/warning count in the PR body; report anything unexpected to John rather than changing floors.
- [ ] **Step 3: prepare-delivery dry run** for one DNA-seq and one ChIP-seq proposal into a scratch delivery root — Expected: `final/samplesheet.csv`, `final/sampleAnnotations.json` and the per-organism STF corpus files exist.
- [ ] **Step 4: Bump to 6.7.0, run `yarn test`, commit, push, open PR 2** against `main` (base it on PR 1 until that merges).
  ```bash
  git commit -am "verify-dnaseq and verify-chipseq; 6.7.0"
  git push -u origin feature/verify-dnaseq-chipseq
  ```
