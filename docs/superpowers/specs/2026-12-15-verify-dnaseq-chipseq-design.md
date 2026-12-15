# verify-dnaseq and verify-chipseq: static validation on a shared SRA library check

## Intent

DNA-seq and ChIP-seq proposals are merging on VEuPathDatasets master (7 DNA-seq, 3 ChIP-seq at the
time of writing) with no verification step. Bulk RNA-seq, genome and functional-update proposals
each have a `verify-*` skill; these two types go from merged proposal to load unchecked.

The data loading team needs the same claim → validate → review → prepare-delivery → mark-ready or
request-revision flow for both. Validation is **static only**: read the proposal and its proposal-time
SRA snapshot, never fetch or run reads. ngs-samples-nextflow already subsamples and screens
contamination at build time; verify only has to catch proposals that cannot work.

## Goals

- `verify-dnaseq` and `verify-chipseq` skills, following `resources/verify-procedure.md` like
  `verify-bulk-rnaseq`.
- One definition of "can our short-read pipelines take these runs", used by propose and verify for
  every short-read SRA type.
- Long-read runs (`OXFORD_NANOPORE`, `PACBIO_SMRT`) are an **error** for bulk RNA-seq, DNA-seq and
  ChIP-seq. Today propose-dnaseq/chipseq let them through silently (`tests/library-checks.test.js`
  asserts a Nanopore run produces no warning).

## Non-goals

- Running ngs-samples-nextflow or any trial; no preprocessing work area.
- Coverage from genome size. A flat floor on bases is enough; the pipeline subsamples down.
- Long-read RNA-seq. Nothing proposes it yet; the shared check should not preclude it (it would be
  a config that inverts the platform rule), but nothing is built for it.
- A library check in propose-bulk-rnaseq (it has none today). Follow-up.
- Multi-organism or non-SRA sources for DNA-seq/ChIP-seq (both are SRA, single organism by design).

## Anti-goals

- A second or third copy of the platform rule. Bulk-rnaseq's `library-type.js` already owns one;
  this work moves it, not copies it.
- Verify passing a proposal that propose would reject. Verify may be stricter than propose only
  where this doc says so (the depth floor).

## Severity per rule (my call)

One severity per rule, the same in propose and verify, except depth:

| rule | propose | verify |
|---|---|---|
| long-read platform; "other" platform (anything not Illumina, MGI or Ion Torrent, as bulk-rnaseq does today) | error | error |
| zero `read_count`/`base_count`; non-GENOMIC source (DNA-seq/ChIP-seq) | error | error |
| depth below the type's floor | warning | error |
| MGI or Ion Torrent platform | warning | warning |
| strategy not in the type's list (incl. DNA-seq `Targeted-Capture`, `OTHER`) | warning | warning |
| ChIP per-role strategy (verify only; propose has no roles yet) | — | warning |
| RNA `library_selection`; Illumina mean read length > 300 bp | warning | warning |

The depth floor applies to every curated sample, ChIP inputs included, whatever its platform
(long-read samples already fail on platform). New short-read platforms (Element AVITI, Ultima) stay
"other" until someone proposes one; adding one is a one-line classifier change.

## What the workflow needs (static view)

Both `snpAndCnvDNASeq.xml` and `processChipSeqExperiment.xml` hand `final/samplesheet.csv` to
ngs-samples-nextflow, then dnaseq-nextflow (Trimmomatic with Illumina adapters → bwa-mem →
GATK/FreeBayes) or the chipseq pipeline (bowtie). All of these are short-read. ChIP's 4th samplesheet
column (`input`) travels through ngs-samples as `var1`.

| | DNA-seq | ChIP-seq |
|---|---|---|
| props | `fromSRA`, `ploidy: $$ploidy$$` (organism constant) | `experimentType`, `hasPairedEnds`, `readsFileType`, `fromSRA`, `extraBowtieParams` |
| samplesheet | `sample,fastq_1,fastq_2` | plus `input` (empty for `histonemod_noInput`) |
| strategies | `WGS` (Targeted-Capture warns) | per `experimentType` via `CHIPSEQ_STRATEGY_OF`; inputs may be `WGS` |

Existing proposals: two DNA-seq proposals (PRJNA1162695, PRJNA704774) use the schemaVersion 1
`dataset.json`; `_common.js` already reads that shape as one entry.

## Depth floors

Flat, on **bases per curated sample** (sum of `base_count` over the sample's runs). Spots mislead for
long-paired MiSeq (PRJNA996760: median 677k spots, 327 Mb; a 1M-spot floor fails 47 of 76 good samples).

| type | floor | open proposals below it |
|---|---|---|
| DNA-seq | 100 Mb | none (lowest 203 Mb) |
| ChIP-seq | 50 Mb | none (lowest 81 Mb) |
| bulk RNA-seq | unchanged: 1M spots (`MIN_SPOTS`) | — |

Verify: below the floor is an error. Propose: the same floor is a warning (replacing
`MIN_SAMPLE_READS`), so the curator hears it before the PR exists.

## Approaches

- **A. One shared library check, configured per type (chosen).** Platform rule, read-length
  plausibility and depth floor live in `lib/library-checks.js` (already pure, already used by propose
  for DNA-seq/ChIP-seq). Each type supplies strategies, floor and pipeline name. Bulk-rnaseq's
  validator delegates its platform rule. Bigger diff; each rule defined once; long-read RNA-seq can
  plug in later.
- **B. Copy bulk-rnaseq's validators per type.** Fastest, three copies of the platform rule, propose
  gap stays open.
- **C. Shared core for DNA-seq/ChIP-seq only.** Two copies; a half-done extraction.

John chose A.

## Delivery: two PRs

### PR 1 — shared SRA library check (minor bump)

1. `lib/library-checks.js`
   - A platform classifier: Illumina (incl. model fallback as `isIllumina` does today), MGI
     (`BGISEQ`, `DNBSEQ`), Ion Torrent, long read (`OXFORD_NANOPORE`, `PACBIO_SMRT`), other.
   - Per-type config: `{ strategies, minSampleBases | minSampleSpots, pipeline }`. Long read and
     "other" are errors; MGI and Ion Torrent are warnings whose text names the type's pipeline.
   - `libraryProblems` takes that config. Long-read runs become `runErrors`. The depth warning uses
     the type's floor, per curated sample when the caller gives samples, else per `sample_accession`
     as today. Each finding carries its severity from the table above; the caller does not remap.
   - Keep the existing checks (GENOMIC source, zero counts, RNA selections, >300 bp Illumina mean
     read length).
2. `dataset-types/meta.js` gets each SRA type's library config (static facts, no imports), next to
   `libraryStrategies`.
3. Bulk-rnaseq `library-type.js` uses the shared classifier for platforms. Its own messages may stay
   RNA-specific (HISAT2 wording); behaviour unchanged, which existing tests must confirm.
4. Move `bulk-rnaseq/validators/stf.js` to a shared validators location (it has nothing
   RNA-specific); bulk-rnaseq imports it from there.
5. Propose-dnaseq/chipseq: `deriveDataset` already throws on `libraryProblems` errors, so long reads
   now stop the proposal. `check-library.js` reports them.
6. Tests: update `tests/library-checks.test.js` (the Nanopore case flips to an error), add classifier
   and floor tests; bulk-rnaseq validator tests unchanged in outcome.
7. `sharedFiles`, `.gitattributes`, `sync-shared --check`, `skill-closure` clean.

### PR 2 — verify-dnaseq and verify-chipseq (minor bump)

1. Validators, run order = report order:
   - **library**: the shared check with the type's config, as errors/warnings, over the runs the
     curated samples use. DNA-seq adds a warning for `Targeted-Capture` (host reads may dominate;
     ngs-samples' on-target floor may reject samples). ChIP-seq warns per role: ChIP samples against
     `CHIPSEQ_STRATEGY_OF[experimentType]`, inputs may also be `WGS`; and errors on more than one
     library layout across used runs (today `pairedEndsOf` throws on mixed layouts). Depth below the
     floor is the one finding verify raises from warning to error.
   - **consistency**: the type's `checkCurated` (samplesheet, STF, annotations, runs, provenance; for
     ChIP the input pairing and `experimentType`/input agreement) plus the type's `entryProblems`
     (derived props such as `hasPairedEnds` still match the runs; `experimentType` vocabulary).
     ChIP's `curatedWarnings` become warnings.
   - **stf**: the shared study-wrangler validator from PR 1.
   - Build fitness runs as for every type with validators.
2. `meta.js`: `hasValidators: true` for both; `validators.js` gets literal-path loaders for both.
3. Skills `skills/verify-dnaseq/`, `skills/verify-chipseq/`: `SKILL.md` in the shape of
   `verify-bulk-rnaseq` (workspace `dnaseq-validation/` / `chipseq-validation/`, what the validators
   check, delivery, review list). Review list adds, for DNA-seq, that the organism file on the rebuild
   branch defines `ploidy` (or the loader passes `--ploidy`).
4. `sharedFiles` for the new skills and for `load-proposals` (it runs content validators at load).
5. prepare-delivery: both types already define `renderArtifacts` and a per-organism `corpus`;
   confirm a delivery for one proposal of each type end to end.
6. Turning on `hasValidators` makes mark-ready, prepare-delivery and load-proposals require a report
   for these types. On 2026-12-15 every DNA-seq and ChIP-seq proposal was `proposed` (none ready or
   loading), so no grandfathering path is needed; re-check with `list-proposals.js` before merging.
7. Acceptance: run validate-proposal on every open DNA-seq and ChIP-seq proposal from
   `list-proposals.js` (7 DNA-seq incl. PRJNA1238920_dnaseq, 3 ChIP-seq; two use schemaVersion 1);
   expect no depth or platform errors, and report anything else found.

## Left to the builder

- Exact function signatures and where the shared validators directory lives under
  `dataset-types/` (keep the lazy-loader and closure rules in `docs/development.md`).
- Message wording, as long as each names the run(s), the value found and what was expected.
- Whether the ChIP strategy-per-role check lives in the shared library validator (via a config hook)
  or in a ChIP-only validator.
- Test fixtures: small hand-built run lists, not copies of real snapshots (golden outputs as counts,
  not files).
