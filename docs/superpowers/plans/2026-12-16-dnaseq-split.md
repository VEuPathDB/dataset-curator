# DNA-seq split Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** At verify, amend a DNA-seq proposal with more than 100 samples into numbered dataset entries, deliver one samplesheet per entry, and load them under one pattern presenter.

**Architecture:** A pure split rule (`dataset-types/dnaseq/split.js`) decides entries and membership. `amend-proposal.js` (generalised) writes them into `datasets.json` plus `curated/dataset-samples.json`; everything downstream reads those files as an ordinary multi-entry proposal. Presenter, per-entry render and corpus naming key off the recorded `base`.

**Tech Stack:** Node.js ESM, `node --test`, sync-shared / skill-closure.

**Spec:** `docs/superpowers/specs/2026-12-15-dnaseq-split-design.md`

## Global Constraints

- `MAX_SAMPLES_PER_DATASET = 100` (dnaseq). n ≤ 100: no split. n > 100: k = ceil(n / 100) chunks, sizes differ by at most one, earlier chunks take the extra sample (123 → 62, 61), filled in curated `samples` order.
- Entry i (from 1) is named `<base>_<i>`; it copies the base entry's `datasetClass`, `version`, `props`, `source`.
- `curated/dataset-samples.json`: `{ "schemaVersion": 1, "base": "<base>", "datasets": { "<base>_1": [sampleIds], … } }`.
- Presenter for a split proposal: `name="<org>_<base>_(.*)_dnaseqExperiment_RSRC"`, `datasetNamePattern="<org>_<base>_%_dnaseqExperiment_RSRC"`. Unsplit: unchanged.
- EDA/STF corpus: one per organism per proposal, named `<org>_<base>_dnaseqExperiment_RSRC`; corpus `dataset_id` = `datasetIdOf` of that name.
- No change to propose, write-proposal or Phase 1 curated files. ChIP-seq unchanged. Corpus merge stays manual.
- Repo rules (CLAUDE.md): lazy type loading, sharedFiles only where reached, `sync-shared --check` clean, `skill-closure` 0/0, `.gitattributes` in step. Targeted tests per task; full `yarn test` before each commit that touches shared code paths used by other types (Tasks 2, 4, 5) and at the end.
- Branch `feature/dnaseq-split` (stacked on `feature/verify-dnaseq-chipseq`, PR #72). Version `6.8.0` in `package.json` and `.claude-plugin/plugin.json` (Task 6). Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Do not push.

## Review Focus

1. A proposal with exactly 100 samples is not split; 101 splits into 51 + 50. (Task 1 test.)
2. A proposal amended, then revised (samples dropped below 101), re-amends back to one `<base>` entry and removes `dataset-samples.json`. (Task 2 test.)
3. A split proposal whose `dataset-samples.json` and `datasets.json` disagree (hand edit) is refused at validate, at prepare-delivery and at load — never delivered half-consistent. (Tasks 1, 3 tests.)
4. Every curated sample's samplesheet rows land in exactly one entry's `final/samplesheet.csv`, technical-replicate rows (same sample, several runs) staying together. (Task 4 test.)
5. A split proposal whose `<org>_<base>_%` pattern would match an existing dataset in the organism file is refused at build fitness and load. (Task 5 test.)

---

### Task 1: Split rule, sample record and entry-count rule

**Files:**
- Create: `shared/scripts/dataset-types/dnaseq/split.js`
- Modify: `shared/scripts/dataset-types/meta.js` (`DATASET_TYPE_META.dnaseq.maxSamplesPerDataset: 100`)
- Modify: `shared/scripts/dataset-types/dnaseq.js` (export `expectedEntryNames`, `baseEntryOf`; `presenterNames`, `renderPresenter` use `baseEntryOf` instead of `onlyEntry`)
- Modify: `shared/scripts/dataset-types/_sra-experiment.js:41` (presenterNames via an optional `baseNameOf(proposalDir, m)` factory option, default `onlyEntry(...).name`)
- Modify: `shared/scripts/dataset-types/_common.js` (`entryTypeErrors`: when the type has `expectedEntryNames`, compare names to it instead of the single-entry count rule)
- Test: `tests/dnaseq-split.test.js` (new)

**Interfaces:**
- Produces (`dnaseq/split.js`):
  - `SAMPLES_FILENAME = 'dataset-samples.json'`
  - `splitSamples(sampleIds: string[], max: number) -> string[][]` (one chunk when `length <= max`)
  - `planSplit(base: string, sampleIds: string[], max) -> { base, datasets: { [name]: string[] } } | null` (null when unsplit)
  - `readSplit(proposalDir) -> { base, datasets } | null` (null when the file is absent; throws on a bad schemaVersion or shape)
  - `splitProblems(proposalDir, manifest) -> string[]`: record vs `datasets.json` names, every curated sample in exactly one entry, sizes match `planSplit` for the current samples; `[]` for an unsplit proposal with one entry and ≤ max samples; one message `"<n> samples exceed 100: split with amend-proposal.js before validating"` for an unsplit proposal over the limit.
- Produces (`dnaseq.js`): `baseEntryOf(proposalDir, m) -> entry` (the single entry, or for a split proposal the `_1` entry with `name` set to `base`); `expectedEntryNames(proposalDir, m) -> string[]` (`[base]` or `[<base>_1 … <base>_k]` from the record when present, else the one entry's name).

- [ ] **Step 1: Write failing tests** in `tests/dnaseq-split.test.js`: `splitSamples` on 100 ids → 1 chunk; 101 → sizes `[51, 50]`; 123 → `[62, 61]`; 250 → `[84, 83, 83]`; order preserved. `planSplit('b', ids100)` → `null`; `planSplit('b', ids123)` → names `['b_1', 'b_2']`. On a staged dnaseq fixture (`stageSraProposal(t, 'dnaseq', { edit })` adding samples until n = 123): `splitProblems` gives the "exceed 100" message unsplit; after writing a matching record and two entries, `[]`; after moving one sample between entries in the record, a message naming that sample; after deleting `b_2` from `datasets.json`, a message naming `b_2`. `entryTypeErrors` accepts the two-entry split and rejects three entries for 123 samples.
- [ ] **Step 2: Run** `yarn test:one tests/dnaseq-split.test.js` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement** the Produces lists. Run the existing `tests/dataset-types-dnaseq.test.js` too: unsplit behaviour must not change.
- [ ] **Step 4: Run** `yarn test:one tests/dnaseq-split.test.js tests/dataset-types-dnaseq.test.js tests/validators-sra.test.js` — Expected: PASS.
- [ ] **Step 5: Commit** "DNA-seq split rule and entry-count rule".

### Task 2: Amend a DNA-seq proposal

**Files:**
- Modify: `shared/scripts/lib/amend-ops.js` (`amendProposal`): require a work area only when `datasetType.amendsFromWorkArea`; write `organism.json` only when the amendment returns `organism` or `constants`; write each `amendment.files` entry (`{ [curatedName]: text | null }`, `null` deletes)
- Modify: `shared/scripts/dataset-types/genome-assembly.js` (`export const amendsFromWorkArea = true`; behaviour unchanged)
- Modify: `shared/scripts/dataset-types/dnaseq.js` (`preprocessedAmendment({ proposalDir, manifest }) -> { entries, files }`)
- Modify: `shared/scripts/amend-proposal.js` usage/doc line only if it names genome specifics
- Test: `tests/dnaseq-split.test.js`; existing `tests/amend-ops.test.js` (or wherever amendProposal is tested — find it) must pass unchanged

**Interfaces:**
- Consumes: Task 1 `planSplit`, `readSplit`, `SAMPLES_FILENAME`, `baseEntryOf`.
- Produces: dnaseq `preprocessedAmendment` returns `entries` = `[base entry]` when unsplit or `<base>_1..k` when split, and `files = { 'dataset-samples.json': text | null }`. It throws, naming them, when `datasets.json` holds entries that are neither the single base entry nor `<base>_<i>` names.

- [ ] **Step 1: Write failing tests:** on a 123-sample staged proposal inside a git repo from `initRepo` (tests/helpers.js), `amendProposal` writes two entries and a record whose datasets match `planSplit`; running it again leaves `git diff` empty; dropping 23 samples and re-running yields one `base` entry and deletes `dataset-samples.json` (Review Focus 2); an entry renamed by hand to `other` makes it throw naming `other`. A genome amendment test still requires a work area.
- [ ] **Step 2: Run** `yarn test:one tests/dnaseq-split.test.js` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the split test file, the amend-ops tests and the genome amendment tests; then full `yarn test`. Expected: PASS.
- [ ] **Step 5: Commit** "amend-proposal splits large DNA-seq proposals".

### Task 3: Validate the split

**Files:**
- Modify: `shared/scripts/dataset-types/dnaseq/validators/index.js` or `_validators/sra-consistency.js` (a type hook: consistency appends `typeModule.splitProblems?.(proposalDir, manifest)` as errors after `checkCurated`)
- Modify: `shared/scripts/dataset-types/dnaseq.js` (re-export `splitProblems`)
- Test: `tests/validators-sra.test.js`

**Interfaces:**
- Consumes: Task 1 `splitProblems`.

- [ ] **Step 1: Write failing tests:** consistency on an unsplit 123-sample dnaseq fixture → one error matching `/split with amend-proposal\.js/`; on its amended copy (Task 2) → no errors; on the amended copy with a sample moved in the record → one error naming it (Review Focus 3). ChIP-seq consistency unchanged.
- [ ] **Step 2: Run** `yarn test:one tests/validators-sra.test.js` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same — Expected: PASS.
- [ ] **Step 5: Commit** "verify-dnaseq refuses an unsplit or inconsistent split".

### Task 4: Per-entry samplesheets and one corpus per proposal

**Files:**
- Modify: `shared/scripts/dataset-types/_sra-experiment.js` (`renderArtifacts(proposalDir, organism, entry)`: with a split record, keep only `entry`'s samples' samplesheet rows and annotation samples; without, as today)
- Modify: `shared/scripts/lib/delivery-ops.js:~129` and `shared/scripts/render-proposal.js:~51` (pass `l.entry`)
- Modify: `shared/scripts/lib/delivery-ops.js` corpus parts: for `per-organism` corpora build one part per organism, with `datasetName = datasetType.corpusDatasetName?.(d, organism) ?? l.datasetName`
- Modify: `shared/scripts/dataset-types/dnaseq.js` (`corpusDatasetName(proposalDir, organism) -> datasetNameFor(organism, base)`)
- Test: `tests/dnaseq-split.test.js`, existing delivery tests (find with `grep -l prepareDelivery tests/`)

**Interfaces:**
- Consumes: Task 1 `readSplit`.
- Produces: `renderArtifacts(proposalDir, organism, entry)` (third argument ignored by other types).

- [ ] **Step 1: Write failing tests:** amended 123-sample fixture: `renderArtifacts(dir, org, entryOf('b_1'))` samplesheet has exactly the rows of the record's `b_1` samples, `b_2` the rest, union = the curated samplesheet rows, a two-run sample's rows both in one entry (Review Focus 4); `sampleAnnotations.json` likewise split. Unsplit fixture: output identical to today for its one entry. Delivery (with the existing delivery test harness): corpus files written once per organism under `datasetNameFor(org, base)`.
- [ ] **Step 2: Run** the split test file — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** split + delivery + render-proposal tests, then full `yarn test`. Expected: PASS.
- [ ] **Step 5: Commit** "One samplesheet per split DNA-seq entry; one corpus per proposal".

### Task 5: Pattern presenter and clash checks

**Files:**
- Modify: `shared/scripts/dataset-types/dnaseq.js` (`renderPresenter`: split → `name` and `datasetNamePattern` from Global Constraints, `projectName` kept; `presenterNames` → the `(.*)` name; `namePatternFor(name)` and `ownNamePattern(proposalDir) -> string | null`)
- Modify: `shared/scripts/lib/dataset-file.js` `namePatternClash(git, ref, type, { className, name, organisms, pattern })`: when `pattern` is given, check it against existing datasets of the class regardless of organism count
- Modify: `shared/scripts/lib/load-ops.js` and `shared/scripts/lib/build-fitness.js` callers: pass `pattern: datasetType.ownNamePattern?.(dir)`
- Test: `tests/dnaseq-split.test.js`, existing load-ops / build-fitness tests

**Interfaces:**
- Consumes: Task 1 `readSplit`, `baseEntryOf`.

- [ ] **Step 1: Write failing tests:** amended fixture `renderPresenter` contains `name="tfakST1_<base>_(.*)_dnaseqExperiment_RSRC"` and `datasetNamePattern="tfakST1_<base>_%_dnaseqExperiment_RSRC"`; unsplit output unchanged (existing golden assertions). `namePatternClash` with `pattern` reports an existing `<base>_x` dataset in the organism file (Review Focus 5) and nothing for an unrelated name. `presenterNames` returns the `(.*)` name.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** split + load-ops + build-fitness + bulk-rnaseq presenter tests, then full `yarn test`. Expected: PASS.
- [ ] **Step 5: Commit** "Pattern presenter for split DNA-seq proposals".

### Task 6: Skill docs, shared files, version

**Files:**
- Modify: `skills/verify-dnaseq/SKILL.md` (a "Split a large proposal" step before Validate: `start-proposal.js <accession> --type dnaseq` (update mode), `amend-proposal.js --workspace <root> <PROPOSAL>`, `publish-proposal.js`, `merge-proposal.js`, as verify-genome describes; the review list notes the split)
- Modify: `skills/load-proposals/SKILL.md` (a split DNA-seq proposal loads k datasets under one presenter)
- Modify: `package.json` sharedFiles (`verify-dnaseq` gets `amend-proposal.js`, `lib/amend-ops.js`, `start-proposal.js`, `publish-proposal.js`, `merge-proposal.js` and what they import; `dnaseq/split.js` for every skill carrying `dnaseq.js`); version `6.8.0`; `.claude-plugin/plugin.json` `6.8.0`

- [ ] **Step 1: Edit docs and sharedFiles; `yarn sync-shared`.**
- [ ] **Step 2: Run** `node bin/sync-shared.js --check` and `node bin/skill-closure.js` — Expected: clean, 0/0.
- [ ] **Step 3: Run** `yarn test` — Expected: all PASS.
- [ ] **Step 4: Commit** "verify-dnaseq split step; 6.8.0".
