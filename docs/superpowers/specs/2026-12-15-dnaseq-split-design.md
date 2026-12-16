# Splitting large DNA-seq proposals into numbered datasets

## Intent

The DNA-seq workflow runs one `snpAndCnvDNASeq` subgraph per `dnaseqExperiment`. Studies with hundreds
or a thousand isolates are split into datasets of about 100 samples, all shown by one presenter that
matches them with a `datasetNamePattern`. VEuPathDatasets already holds this shape, e.g.
`FungiDB.xml:27356`:

```xml
<datasetPresenter name="caurB8441_299_Clinical_Isolates_(.*)_dnaseqExperiment_RSRC"
                  datasetNamePattern="caurB8441_299_Clinical_Isolates_%_dnaseqExperiment_RSRC">
```

with entries `299_Clinical_Isolates_1` … `_6` (same version, same props) in `caurB8441.xml`.
The curator pipeline should produce the same shape for any DNA-seq proposal over 100 samples.

## Decisions (John)

- Proposals stay as curated: one entry, one samplesheet, whatever the size. PRJNA1162695 (123
  samples, on master) is fine as is.
- The split happens at verify: the data loader amends the proposal into numbered entries (approach B
  below), and prepare-delivery writes one manual-delivery dataset per entry with that entry's
  samplesheet.
- EDA (`entity-sample.tsv`/`.yaml`) is **not** split: one per organism per proposal in the manual
  delivery, as today. The per-organism merge into the corpus stays the manual step load prints
  (`corpusStep`); automating it is out of scope until the load-time work is revisited.
- DNA-seq only; ChIP-seq stays single-entry.

## Goals

- At verify, a DNA-seq proposal with more than 100 curated samples is amended (by pull request, as
  verify-genome does) into k = ceil(n / 100) entries `<base>_1` … `<base>_k`, plus a curated record of
  which samples each entry holds.
- Build fitness, prepare-delivery and load read the amended entries like any multi-entry proposal.
- Load renders one presenter with `name="<org>_<base>_(.*)_dnaseqExperiment_RSRC"` and
  `datasetNamePattern="<org>_<base>_%_dnaseqExperiment_RSRC"` when there are several entries; one
  entry renders exactly as today.

## Non-goals / anti-goals

- No change to propose, write-proposal or the Phase 1 curated files.
- Load does not plan the split; it renders what the proposal holds.
- No split of EDA files, no automated corpus merge.
- Not an anti-goal but a guard: verify must never deliver a proposal whose entries and sample
  assignment disagree.

## Approaches

- **A. Delivery record carries the split; load expands.** Entries exist only at load; build fitness
  (which runs before prepare-delivery) would have to re-derive the split. Rejected.
- **B. Verify amends the proposal (chosen).** `datasets.json` becomes the single record of what loads,
  reviewable in git; build fitness, delivery and load already handle multiple entries. Cost: one
  amendment PR per large DNA-seq proposal during verify.
- **C. Derive the split from the sample count everywhere.** Nothing records what was delivered; a
  changed threshold or sample list silently desynchronises delivery and load. Rejected.

## Design

### The split rule
- `MAX_SAMPLES_PER_DATASET = 100` for dnaseq, a static fact in `dataset-types/meta.js`.
- n ≤ 100: no split. n > 100: k = ceil(n / 100) chunks, balanced (sizes differ by at most one; 123 →
  62 + 61), filled in curated sample order (the order of `samples` in the sample annotations).
- Chunk i is entry `<base>_<i>`, i from 1, where `<base>` is the proposal's original entry name. Each
  chunk entry copies the original's class, version, props and source.

### The amendment
- `amend-proposal.js` (verify-genome's command) gains DNA-seq. Its lib (`lib/amend-ops.js`) is
  generalised: a type's `preprocessedAmendment` may return only `entries` and extra curated files;
  `curated/organism.json` is written only when the type returns organism changes, and a work area is
  required only for types that read one (flag on the type, e.g. `amendsFromWorkArea`).
- dnaseq's `preprocessedAmendment({ proposalDir, manifest })` returns the k entries and
  `curated/dataset-samples.json`:
  `{ "schemaVersion": 1, "base": "<base>", "datasets": { "<base>_1": ["sampleId", …], … } }`.
  `base` records the original entry name so the split can be recomputed later.
- Re-running (my call): the split is recomputed from `base` and the current curated samples and
  rewritten, so a proposal revised after amendment (samples added or dropped) re-splits cleanly; an
  unchanged proposal produces no diff. If `datasets.json` holds entries that are neither the single
  `base` entry nor `<base>_1..k`, refuse and name them.
- Publish and merge with `publish-proposal.js` / `merge-proposal.js`, as verify-genome does.

### Entry-count rule
- dnaseq keeps `singleEntry` semantics for Phase 1 (one curated identity). `entryTypeErrors` accepts,
  for dnaseq, either one entry or exactly the k entries the rule gives for the curated samples (a
  type hook, e.g. `expectedEntryNames(proposalDir)`), so a hand-edited or stale split is an error.

### Validation (verify-dnaseq)
- Consistency adds: when n > 100 and the proposal is not amended → error "split it with
  amend-proposal.js before validating"; when amended → `dataset-samples.json` names exactly the
  entries in `datasets.json`, every curated sample appears in exactly one entry, sizes follow the
  rule. Depth and library checks are per curated sample and do not change.

### Delivery
- `renderArtifacts` takes the entry it renders for (`renderArtifacts(dir, organism, entry)`);
  `delivery-ops.js` and `render-proposal.js` pass it. For a split dnaseq proposal each entry's
  `final/samplesheet.csv` holds that entry's rows; `sampleAnnotations.json` holds that entry's samples.
  Unsplit proposals and other types render as today.
- The STF corpus stays one per organism per proposal: `corpusDir` / `corpusClashes` take a
  proposal-level name for per-organism corpora (`<org>_<base>_dnaseqExperiment_RSRC`, the unsplit
  dataset name) instead of one part per entry, so `incoming/` gets one directory, not k copies.
- The corpus `dataset_id` for a split study is one per proposal (John): `datasetIdOf` of that unsplit
  name, even though no dataset loads under it. `corpusClashes` checks that one id. An unsplit proposal's
  name is its only entry's dataset name, so nothing changes for it.

### Load and presenter
- `presenterNames` and `renderPresenter` for a split dnaseq proposal give the `(.*)` name and the `%`
  pattern; the name-pattern clash checks bulk RNA-seq uses (`namePatternFor`, `proposal-ops.js`,
  `load-ops.js`) cover it, so a pattern that would match another dataset is refused.
- Load renders the k entries from `datasets.json` unchanged.

### Docs
- `verify-dnaseq` SKILL.md: a step before Validate for proposals over 100 samples (amend, publish,
  merge), and the review list notes the split.
- `load-proposals`: a split DNA-seq proposal loads k datasets under one presenter.

## Delivery

Its own PR, stacked on the verify-dnaseq/verify-chipseq PR (#72). Minor version bump.

## Left to the builder

- Exact hook names (`expectedEntryNames`, `amendsFromWorkArea`) and where the split function lives
  (dnaseq module or a small `dataset-types/dnaseq/split.js`).
- How `corpusDir` learns the proposal-level name (a type method or a field on the location).
- Message wording.
