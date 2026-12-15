# Provider GFF annotation in verify-genome

## Problem

`verify-genome` handles only GenBank-annotated assemblies. The proposal side
already records provider annotation (`2026-11-03-genome-annotation-source-design.md`):

```json
"annotation": { "source": "provider", "provider": "<lab>", "version": "<v>",
                "functionalProvider": "<lab>", "functionalVersion": "<v>" },
"staging": [{ "path": "genome.gff", "sha256": "…" }]
```

The verify side does not. `genome-pipeline.js fetch` reads only NCBI FTP and
fails with `has no annotation GFF`, and `amendment.js` throws for any source
other than `genbank`. First case: GCA_025948275.1 (*F. avenaceum* WV21P1A,
#171). The submitters' GFF is at
`dataStaging/FungiDB_GCA_025948275.1_faveWV21P1A/genome.gff`.

## Principle

A provider GFF is a second **source** for the same pipeline, not a second
pipeline. Sequence, assembly report and the rest stay as they are: NCBI
FASTA, partitions, build, finalize, trial, functional, report, amend, validate
and delivery. Only these change:

1. where the GFF comes from, and how that is recorded;
2. what a GFF from a provider can be assumed to look like (seqids, IDs,
   attributes);
3. what names the source in history and functional datasets.

Every difference is recorded in the work area and checked against the
manifest. Nothing is inferred from which file happens to sit in `fetch/`.

## Scope

In scope:
- `fetch` with a provider GFF, and optionally a provider protein FASTA
- survey checks and recipe transforms for provider GFFs
- the provider as the source of the functional datasets
- amend, validate, delivery and report for `annotation.source === "provider"`
- skill text

Out of scope:
- GTF input (survey refuses it; the curator converts)
- provider FASTA (the sequence always comes from NCBI)
- unannotated genomes

## 1. Fetch: the provider GFF and its provenance

```bash
genome-pipeline.js fetch <ACCESSION> --workDir <work> \
  --providerGff <local path> --providerSource <where it came from> \
  [--providerProtein <local path>] [--providerChecksums <MD5SUMS>]
```

- **The data loader copies the file; the pipeline never contacts a remote
  host.** The skill asks for the local path and for where the file came from.
  It offers `<staging.host>:<staging.root>/<PROPOSAL>/<manifest.staging gff path>`
  as the default source, and the data loader may give any other (for example
  `yew:/veupath/dataStaging/FungiDB_GCA_025948275.1_faveWV21P1A/genome.gff`).
  It shows the `rsync` command for the copy but never runs it.
- A file outside `fetch/` is copied in. A file already in `fetch/` is adopted
  where it is. Either way it is used only when `--providerGff` names it, never
  just because it is there.
- `--providerSource` is recorded as the data loader gave it. It is checked
  later: when `manifest.staging` lists the file and the staging host is
  reachable, prepare-delivery compares the staged copy's sha256 with
  `fetch.json`'s, and refuses on a mismatch.
- Later option (not in this version): `--providerGff host:path`, copied by
  fetch with `rsync`. yew no longer allows `scp`.
- NCBI FASTA and the assembly report are downloaded as now, and so is the
  NCBI protein FASTA when present. A missing NCBI GFF is not an error with
  `--providerGff`. If NCBI does have a GFF, fetch records a warning
  (`ncbiGffIgnored`: provider annotation replaces GenBank's).
- The `fetch.json` gff role becomes:

  ```json
  "gff": { "name": "genome.gff", "origin": "provider",
           "source": "yew:/veupath/dataStaging/…/genome.gff",
           "url": null, "sha256": "…", "fetchedAt": "…" }
  ```

  `annotationSource: "provider"` is added at the top level. NCBI roles keep
  `origin: "ncbi"`; records without `origin` read as `ncbi`.
- If `manifest.staging` lists the file with a `sha256`, the two must match,
  or fetch refuses (`staged file changed since it was proposed`).
- A re-run with a different `--providerGff` sha256 refuses, as NCBI drift
  does now: start a fresh work area.
- Plain or gzip input are both accepted (`readText` already handles both).

`verifyFetch`, `delivery.js providerFiles` and `commands.js` read `origin` and
`source`. The `fetch` section of `commands.md` records the path given and the
sha256 rather than an NCBI URL.

## 2. Survey: what a provider GFF breaks

Survey adds group `provider` (run only when `fetch.json` says provider):

| Check | Severity | Suggested recipe |
|---|---|---|
| `gtfInput`: GTF syntax (`gene_id "…"`) | error | none; ask for GFF3 |
| `seqidNotInFasta`: GFF seqids absent from NCBI FASTA | error unless mapped | `mapSeqids` (below) |
| `seqidByName`: seqids that match a report `Sequence-Name` rather than an accession | info | `mapSeqids: "reportSequenceName"` |
| `seqidUnmatched`: seqids matching neither | error | `ids.tsv` `sequence` lines, or a revision |
| `featureOffSequence`: feature end > sequence length | error | none; wrong assembly version |
| `noExons` / `transcriptTypeIsTranscript` / `orphanCds` | warning | existing `addExonPerCds`, `addMrnaToGeneCds`, `parentOrphanRnas` |
| `noLocusTag` | info | idPolicy `providerDefault` |
| `functionalAttributes`: attribute keys that look functional (`product`, `Name`, `Note`, `Ontology_term`, `Dbxref`, `go_*`, `EC_number`, `description`) and their counts | info | `functionalAttributes` map |

`suggestedRecipe` for a provider GFF starts from `idPolicy: "providerDefault"`
and adds the transforms above. As now, only `recipe.json` runs, and the user
confirms it.

### `mapSeqids` transform

`"mapSeqids": "reportSequenceName"` renames each GFF seqid that equals an
assembly-report `Sequence-Name` (or `Assigned-Molecule` for chromosomes) to
that row's `GenBank-Accn`. The rename comes before partition planning, which
matches by accession only (`findReportRow`). An ambiguous name is an error.
Renames are written to `build.json`, so the report's "as provider gave"
counts can be traced back to them.

### ID policy `providerDefault`

`ncbiDefault` strips `gene-`/`rna-` and prefers `locus_tag`/`protein_id`,
which are NCBI conventions. `providerDefault` keeps the provider's `ID`s as
they are, except that a protein with no ID of its own gets `<transcript>-p1`,
since ISF needs one.

**`idPrefix`** (recipe, optional) prepends a prefix to gene, transcript and
protein IDs. Survey suggests it only when the gene IDs share no common prefix
(for example `g1`, `g2`, or `FUN_000001` from different organisms). When every
gene ID already starts with the same `<letters/digits>_` stem (for example
`OHN20_`), survey reports `idPrefixPresent` (info) and suggests no
`idPrefix`. ID prompt 1 still asks.

### `unifyCdsIds` transform

MAKER and similar tools give each CDS segment its own ID
(`X.1.CDS.1`, `X.1.CDS.2`, …) and no `protein_id`. Grouped by ID, those
segments become one protein each. Survey reports `cdsIdPerSegment` (error
unless fixed) and suggests `unifyCdsIds`, which gives every CDS of a
transcript one ID (`<transcript>-p1` under `providerDefault`), so ISF sees one
protein per transcript.

## 3. Functional: attribute map and source

- **Source and version.** The functional source and version are the
  structural ones: `annotation.provider` and `annotation.version`. If the
  manifest has `functionalProvider`/`functionalVersion`, they must equal
  those, or validation warns. When the manifest has no provider annotation
  yet, the skill first reads the proposal ticket's comments for a stated
  provider and version and offers what it finds. If it finds none, it asks
  the data loader. It never derives them from GenBank or the assembly
  submitter.
- `commands/functional.js sourceOf(accession)` returns `GenBank`/`RefSeq` from
  the accession prefix. For a provider genome it must return the provider
  instead; otherwise the product and GO datasets are named after GenBank,
  which is wrong in the database for good. `functional` takes the source from
  `annotationOf()` and does not guess it.
- **Where values sit.** NCBI puts `product` on CDS (and on RNAs without a
  CDS), and the current classes read it there. Provider GFFs often put
  `product`, `Note`, `Dbxref` and `Ontology_term` on the mRNA and gene.
  `recipe.json` gains an optional `functionalAttributes` map of class to keys
  and feature levels, for example
  `{ "productNames": { "keys": ["product"], "from": "transcript" }, "GO": { "keys": ["Ontology_term"], "from": "transcript" } }`.
  Survey suggests it from where the keys actually occur.
- **GO follows the GenBank/RefSeq design.** It uses the same `GO` class,
  the same GAF writer and the same IDs and levels as NCBI's `go_*` values.
  `Ontology_term` values (`GO:0005524`) carry no aspect or evidence, so the
  aspect comes from the GO OBO in ApiCommonData and the evidence is `IEA`,
  the code NCBI's own pipeline gives InterPro-derived terms. A term that is
  not in the OBO is the same `badGo` warning as now.
- `Dbxref` (`InterPro:`, `Pfam:`) feeds the existing `dbxref_simple` class
  unchanged. `Alias` values (the provider's earlier IDs) feed `aliases` when
  the recipe maps them.
- The `aliases`/`gbProteinId` class is skipped when there is no `protein_id`.
- A new finding `noFunctionalValues` (warning) is raised when a mapped class
  extracts nothing, so a wrong map is never silent.

## 4. Amend, validate, delivery, report

- **amendment.js**: accept `provider`. History comes from the manifest
  (`genome-assembly.js:221` already does this). Entries' source URLs for
  features and functional entries are `files.gff.url ?? files.gff.source`.
- **New validator `annotationSourceAgrees`**: `fetch.json.annotationSource`
  must equal `annotationOf(proposal)`. A provider work area against a
  `genbank` proposal (or the reverse) is an error. This is what stops a
  hand-placed GFF from passing as GenBank annotation.
- **prepare-delivery**: `fromProvider/` takes the provider GFF from `fetch/`
  as recorded. If `manifest.staging` also lists it, the staging pull checks
  the sha256 and copies one file, not two. When the staging directory is not
  `dataStaging/<PROPOSAL>/` (as with #171), the pull uses `fetch.json`'s
  `source` and does not fail on the conventional path.
- **report**: the "provider" stage counts the provider GFF. Seqid renames and
  collapsed or added features from the recipe are explained drops (info), as
  now.
- **commands.md**: the fetch section names the provider path, the sha256 and
  the `--providerGff` command line.

## 5. Skill text (verify-genome SKILL.md)

- At Preprocess: if `annotationOf()` is `provider`, ask the data loader for
  the GFF path (offering the staging default) and the optional protein FASTA,
  then run fetch with `--providerGff`.
- If NCBI has no GFF and the manifest says `genbank`: ask whether annotation
  is available elsewhere before recommending a revision. If it is, the
  proposal must be revised to `source: provider` (manifest and presenter
  history) before amend. Fetch and the trial may go ahead first; validation
  enforces the match.
- Review list: provider survey findings, seqid mapping, the functional
  attribute map and the functional source name.

## Testing

Fixtures: a small provider GFF3 (contig-name seqids, `g1.t1` IDs, no exons,
`Ontology_term`, `product`, `Note`), a GTF, and a GFF on the wrong assembly.

- fetch: local path copied in, adoption from `fetch/`, `host:path` refused,
  `MD5SUMS` match and mismatch, staging sha256 mismatch at prepare-delivery, drift on re-run, NCBI GFF present gives
  `ncbiGffIgnored`.
- survey: each provider check; suggested recipe.
- `mapSeqids`: by name, by assigned molecule, ambiguous, unmatched.
- `providerDefault` IDs, with and without `idPrefix`; collisions.
- functional: provider source name; `Ontology_term` aspect from OBO;
  `noFunctionalValues`.
- amendment, `annotationSourceAgrees`, prepare-delivery with a non-standard
  staging directory.

## Version

Minor bump to 6.5.0: fetch gains options, and `fetch.json` and `recipe.json`
gain fields. Records without them read as before.

## Decisions

1. `idPrefix` only when the provider's gene IDs share no prefix already.
2. GO from a provider GFF follows the GenBank/RefSeq design (same class,
   GAF, levels; aspect from OBO, evidence `IEA`).
3. The functional source and version equal the structural ones. They are
   taken from the proposal ticket's comments when stated there, and
   otherwise asked for.
4. Fetch takes a local file only, which the data loader copies with `rsync`,
   plus the stated source. The staged copy is checked at prepare-delivery.
   Fetch copying `host:path` with `rsync` itself may be added later.

## First case: GCA_025948275.1 (MAKER GFF)

- Annotation provider `GottschalkLab`, version `2026-12-04`, which are also
  the functional source and version. Copied with `rsync` from
  `yew:/veupath/dataStaging/FungiDB_GCA_025948275.1_faveWV21P1A/genome.gff`.

- Seqids are GenBank accessions (CP109663.1–CP109671.1), so no `mapSeqids`
  is needed.
- 14,000 genes (13,585 mRNA, 313 tRNA, 102 rRNA). All IDs start `OHN20_` and
  every gene has a `locus_tag`, so no `idPrefix`.
- No `protein_id`, and one ID per CDS segment: needs `unifyCdsIds`.
- `product` and `Note` are on the mRNA (`product` on 13,585 of them, `Note` on
  the gene too). `Ontology_term` and `Dbxref` (InterPro, Pfam) are on 65
  genes and their mRNAs. `Alias` carries the earlier `Fusav_` IDs.
- The staging directory also holds `genome.fasta` (stated to be identical to
  GenBank), `function/` and `MD5SUMS`. Fetch checks the GFF against
  `MD5SUMS` when one is given (`--providerChecksums`).
