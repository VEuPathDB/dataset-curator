# Genome report for verify-genome

## Intent

A QA team checks each release's genomes against what we delivered. Last release a genome
whose provider annotation carried gene names reached the site without them, and nothing in
our pipeline said how many there should have been. This feature gives that team a
systematic record of everything about the genome we deliver: its sequences, its gene
structure and its functional annotation, counted at every stage it passes through, so a
loss shows up as a count that drops between two columns.

Three requests from John fold into one design:

1. A qualifier report before the ISF load (the old `reportFeatureQualifiers`).
2. Post-load QA after the trial ISF load (the old `postLoadIsfQA`).
3. A genome report for the QA team.

## Goals

- A `genome-pipeline.js report --workDir <work>` command that writes
  `report/genome-report.json` and `report/genome-report.md` in the work area.
- Per partition (nuclear primary plus each organelle, so "was there a mitochondrial
  genome?" has a direct answer), counted per stage:
  - **Sequences:** count, total length, count by SO term (chromosome / supercontig /
    contig), gaps.
  - **Structure:** genes by type, transcripts by type (mRNA versus each non-coding type:
    tRNA, rRNA, ncRNA, …), transcripts per gene (distribution), exons, CDS features,
    coding transcripts, proteins, pseudogenes.
  - **Functional annotation:** for each functional class (product names, gene names,
    comments, aliases, synonyms, Dbxrefs, GO, EC): how many genes/transcripts/proteins
    carry one, and how many rows.
  - **Qualifier inventory** (request 1): feature type × qualifier key, with counts, for the
    provider GFF and the final GFF.
- Stages:
  - **provider:** the NCBI GFF and FASTA in `fetch/`, features bucketed into partitions by
    sequence ID using the build's partition plan.
  - **delivered:** `final/<partition>/genome.gff` and `genome.fasta`, and the functional
    files under the functional output.
  - **trial:** structural counts from the sandbox ISF load (from `trial/trial.json`, see
    below).
- Drops: every count lower downstream than upstream is listed. A drop the recipe explains
  (a stripped attribute, a transform that removes features) is shown with that cause. An
  unexplained drop is a warning finding (`[report]`), reviewed with the user like other
  findings.
- Request 2: port the checks of ApiCommonData's `postLoadIsfQA` into `trial/qa.js` as
  trial findings, in Postgres, set-based (no per-transcript queries).
- The report travels with the delivery and goes on the ticket.

## Non-goals

- Checking the release database or the live site. The report stops at delivery; the QA
  team compares the release against it. A post-release check may come later and should be
  able to reuse the same counting functions against database rows.
- Running the Perl `reportFeatureQualifiers` or `postLoadIsfQA`. The first needs BioPerl and
  GUS_HOME at survey time and covers only one stage; the second uses `DBD::Oracle` and
  `gus.config` and cannot reach the Postgres sandbox.

## Anti-goals

- The report must not need the sandbox to be alive or query any database: it reads files
  only, so it can be rerun at any time before mark-ready removes the work area.
- It must not change what gets built or delivered other than adding itself.
- No large committed fixtures in tests: golden outputs as counts or digests.

## Approaches

- **A. One `report` command (chosen).** Reads the artifacts already in the work area and
  applies one pure counting function per stage. Rerunnable, nothing stored twice, one place
  to change.
- **B. Each stage records its own counts.** Survey, build, functional and trial each add a
  counts block to their record; a renderer combines them. Counts captured at run time, but
  the tallying is spread across four commands, and an older work area lacks columns.
- **Dropped: wrap the two Perl scripts.** One cannot reach the sandbox, neither covers the
  functional files (where last release's gene names were lost).

John picked A.

## Decided design

### Counting

One pure function, `countGenome({ gff, fasta, partitionOf })` → per-partition counts, used
for the provider and delivered stages. Feature typing reuses `gff.js` / `isf-map.js` (the
same trees the build and trial use), so "gene", "coding transcript" and "pseudogene" mean
the same thing in the report as in `expectedModels`. A second pure function counts the
functional files per class from the rows `functional` wrote.

Functional counts are compared against the qualifier counts that feed each class (the
`keys` in `functional/classes.js`: `gene` → gene names, `product` → product names, …) in the
provider GFF. That comparison is the one that would have caught last release's miss.

### Trial counts and post-load QA

The trial already holds a connection to the sandbox and runs QA SELECTs. It gains:

- **Count queries** per partition release: sequences and total length, genes by
  `dots.genefeature.name`, transcripts, `translatedaafeature`, exons, `dots.miscellaneous` by
  name, `scaffoldgapfeature`, `repeats`, `transposableelement`. The results are saved in
  `trial/trial.json` so `report` never connects.
- **Ported `postLoadIsfQA` checks** as trial findings. Severity follows what the script
  actually did (my call): the checks it `die`s on (null `source_id`, duplicate `source_id`,
  exon with null `na_sequence_id`) → error, which fails the trial; the checks it only
  printed, `ERROR` or `WARNING` alike → warning, since several fire on valid genomes (the
  script says so for the translation counts) and an error has no override short of a full
  reload; overlapping/duplicated genes → info:
  - null `source_id` in genefeature, externalnasequence, transcript, exonfeature,
    translatedaafeature, translatedaasequence
  - duplicate `source_id` in the same tables
  - exonfeature with null `na_sequence_id`
  - chromosome sequences without `chromosome` or `chromosome_order_num`
  - sequence IDs of 50 or more characters
  - translated sequences null or shorter than 10 aa
  - translatedaafeature with null or negative `translation_start`/`translation_stop`
  - translatedaasequence / translatedaafeature count against coding transcripts
  - genes ending beyond their sequence's length
  - duplicated exons in a transcript; overlapping exons in a transcript
  - internal UTRs (the script's cases 1 to 6)
  - genes duplicated or overlapping at the same position on a sequence
  - transcripts shorter than the sum of their exons
  - translated features with no coding exon
  - Not ported: check L (exon `coding_start`/`coding_end` on non-coding genes), which the
    script itself notes is always null in GUS4.

### Command and placement

- `report` runs after `functional`. It requires `genome-build.json`; it uses
  `functional.json` and `trial/trial.json` when present and marks a missing stage
  "not run" in the report instead of failing.
- A trial that passed before this change has no counts in `trial.json`; its trial column is
  "not run" (John's choice). No QA-only rerun: the new counts and checks arrive with the
  next full trial.
- `report/genome-report.json` records the sha256 of every input it read, like the other
  pipeline records. It is a pipeline record (my call): `validate-proposal`'s `records`
  check requires it, fingerprints it and checks it is not older than its inputs, and its
  findings join `pipelineFindings`. A proposal in progress without one just runs `report`,
  which is cheap. `prepare-delivery` refuses a report older than its inputs and copies
  both files into the primary sequence entry's `workspace/`; `delivery.json` records the
  report's sha256.
- **Ticket (John's choice: summary on the ticket).** `report` also writes
  `report/genome-report-summary.md`: per partition, the stage table of sequence, structure
  and functional counts, plus the drops with their causes; no qualifier inventory, so it
  stays well under GitHub's 65,536-character comment limit. `validate-proposal` includes it
  as a section of the report it already posts (my call: one posting path, and it is posted
  against the same fingerprinted work area). The full report lives in the delivery.
- `genome-report.md` is readable on its own: a summary table per partition (stage columns,
  drops highlighted), then the qualifier inventory, then the drops with their causes.
- SKILL.md: a new step after functional, and the report's warnings added to "Review with
  the user".

## Left to the builder

- Exact JSON shape of the report and the Markdown layout, within the above.
- How a recipe transform is matched to the drop it explains.
- SQL for the set-based ports (window functions for overlaps and internal UTRs).
- Test fixtures: small synthetic GFFs; trial SQL tested the way `qa.js` is tested today.
- Version bump (a minor release of the skills package).
