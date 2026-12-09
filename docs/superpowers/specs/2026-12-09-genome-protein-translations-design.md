# Genome protein translations: provider proteins on transcript rows

## Intent

When the annotation provider publishes protein sequences, ISF should load
those, not translations it computes from the CDS. A computed translation can
be wrong where the provider's is right (`transl_except`, partial codons,
frameshifts). ISF already takes a provided protein: the ISF map
(`genemRNAExonCDS2Gus.xml`) gives `mRNA` and other transcript types a
`translation` qualifier handled by `setProvidedTranslation`, and
`preprocessGFF3` carries it into `final/genome.gff`.

For NCBI assemblies the proteins are `<assembly>_protein.faa.gz`, beside the
GFF, FASTA and assembly report. Other annotated sources (sub-project G) may
supply an equivalent file later.

## Goals

- `genome-pipeline.js fetch` also downloads `<assembly>_protein.faa.gz` when
  NCBI has it.
- A recipe transform, `addTranslations`, sets `translation=<protein>` on each
  protein-coding transcript row from that file.
- Survey suggests `addTranslations` whenever a protein file was fetched, and
  reports matching problems early.
- Matching follows John's rules (below).

## Non-goals

- Non-NCBI protein files (G will supply its own file to the same transform).
- Checking a provided protein against the translation of its CDS.
- Translations on CDS or gene rows; only transcript rows.

## Anti-goals

- A GenBank genome with a protein file loading computed translations without
  anyone having chosen that (mitigated by survey suggesting the transform and
  build warning when it is left out; see below).
- A transcript silently getting another transcript's protein.

## Approaches

1. **An always-on build step**: rejected by John in favour of 2.
2. **A recipe transform `addTranslations`** (chosen): consistent with how
   every other change to the provider GFF is declared, recorded and
   reviewable in `recipe.json`; survey suggests it; a curator can drop it.
3. **At finalize**: rejected; the workspace build GFF3 would not be the one
   carrying the proteins, and finalize only runs `preprocessGFF3`.

## Design

### Fetch

`FILES` gains `protein: '_protein.faa.gz'`, optional: a 404 records
`files.protein: null` instead of failing. Present, it is checked like the
other gzip files (gzip magic, sha256 drift on re-run). `verifyFetch` and
`recordProblems` accept `protein: null` and return `paths.protein` as null.

A `fetch.json` written before this change has no `protein` key. Re-running
fetch on such a work area adds the protein role to the kept record (keeping
`fetchedAt` and the other files' entries unchanged) rather than ignoring it.
Survey and build treat a missing key as "not fetched", with the next step
"run fetch again to look for a protein file".

`inputsOf` (build.json and survey.json `inputs`) includes the protein file
when present, so the build records which proteins it used.

### Reading the proteins

`loadInputs` reads the protein FASTA when `paths.protein` is set into
`inputs.proteins: Map<firstHeaderWord, sequence>` (sequence without
whitespace, any trailing `*` kept as the provider gave it). A repeated
header ID is a fetch-level error (same handling as repeated genome FASTA
IDs).

### The transform

`addTranslations`, kind `attributes`, no args, canonical position before
`stripAttributes` (it reads `protein_id`, which a strip could remove).
Transforms gain a third argument, `context: { proteins, inputIdOf }`,
supplied by `planBuild` from `inputs.proteins` and `policy.inputIdOf`;
existing transforms ignore it.

A protein belongs to a transcript, not the other way round (John): the
transform looks for each transcript's protein, and a transcript with no
mapping to one is skipped, left for ISF to translate.

Skipped without a finding:

- transcripts without CDS children (tRNA, ncRNA);
- pseudo transcripts: the transcript, its gene or any of its CDSs carries
  `pseudo=true`, or the gene's type is `pseudogene`, or the transcript's type
  maps to `pseudogenic_transcript` in the ISF map;
- transcripts with no mapping: no CDS `protein_id`, and no protein keyed by
  the transcript's input ID.

For each remaining transcript-level feature (by `levelOf`):

1. The CDS children's `protein_id` values (unique). The existing
   `multipleProteinIds` check already makes more than one an error.
2. Exactly one `protein_id` and it is a key in `proteins`: use it.
3. Otherwise, the transcript's input ID (`inputIdOf`, i.e. the ID before ID
   policy renames), when it is a key in `proteins`, the transcript has at
   most one `protein_id`, and no other transcript matched that same key in
   step 2 or 3 ("1:1 transcript:protein only"): use it.
4. Otherwise, the CDS names a `protein_id` that `proteins` lacks and the
   fallback found nothing: the transcript is unmatched (an error, per John's
   first rule: the GFF declares a protein the provider's file does not have).

Set `translation` on the transcript row (replacing any existing one). A context with no `proteins` makes the transform throw: "no protein
file was fetched; remove addTranslations from recipe.json".

The transform does not throw for matching problems (so survey's preview
still lists every other suggested finding). Transforms may return
`findings` beside `graph` and `changes`; `runTransforms` collects them into
`run.findings`, and `planBuild` appends them to its findings, where build's
existing "the result still has errors" stop and survey's `suggested`
findings pick them up. (Our call.) Findings use the existing `finding(...)`
shape, group `proteins`:

- `unmatchedProtein`, severity `error`: transcripts with no match, up to 20
  IDs and the count; next: "check protein.faa against the GFF's protein_id
  values and transcript IDs; take it up with the provider".
- `unclaimedProtein`, severity `warning`: proteins no transcript claimed, up
  to 20 IDs and the count, telling the curator to look at them before going
  on (they usually mean pseudogenes or dropped features). Build does not stop.
- `sharedProteinId`, severity `warning`: a `protein_id` matched by more than
  one transcript, naming them. Allowed, but never silent. (Our call.)

The fallback key is the input ID because that is what a provider's protein
file can know; transcripts a transform created (`addMrnaToGeneCds`) have no
input ID and match only by `protein_id`. (Our call.)
- `changes`: one per transcript given a translation, with
  `{ id, from: { level: 'transcript', id } }` and a `via: 'protein_id' |
  'transcriptId'` count summary in the result, so build.json shows how many
  fell back.

### Survey

When `paths.protein` is set, the suggested recipe includes
`{ name: 'addTranslations' }` in canonical position, and the suggested-recipe
preview runs it, so unmatched transcripts and unclaimed proteins appear as
`suggested` findings before anyone writes `recipe.json`.

### Build without the transform

If a protein file was fetched and `recipe.json` has no `addTranslations`,
build adds a warning: "a protein file was fetched but the recipe does not add
translations; ISF will compute them". (Our call; it records the choice
without forcing it.)

### Downstream

- The trial loads `final/genome.gff` as today; the `translation` qualifier is
  already in the ISF map for transcript types.
- This lands before the provenance work. The provenance design
  (2026-12-09-genome-delivery-provenance) lists the protein file among the
  `fromProvider/` files when `fetch.json` records it; this plan edits that
  plan's Task 3 document only, not delivery code.

## Left to the builder

- Exact message wording, in the pipeline's "file: problem / Next:" style.
- Whether the protein index is a Map in memory or streamed; genomes run to
  tens of thousands of proteins, so a Map is fine.
- Fixture shape: small synthetic protein FASTA in temp dirs, no large
  committed files.
