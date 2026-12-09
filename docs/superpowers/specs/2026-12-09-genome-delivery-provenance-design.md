# Genome delivery provenance: provider files and workspace

## Intent

An annotated genome's manual delivery holds `final/` (what ISF loads) but not
what it was made from. A person reading the delivery later cannot see the
source, or how we got from it to `final/`. The manual delivery convention
already has a place for each:

- `fromProvider/`: the original source, exactly as received.
- `workspace/`: what we made from the source with scripts on the way to
  `final/`, plus a record of the scripts and commands.

Neither directory is read by anything downstream. They are for people.

For an NCBI (GenBank or RefSeq) genome, `fromProvider/` gets the three files
`genome-pipeline.js fetch` downloads: `<assembly>_genomic.gff.gz`,
`<assembly>_genomic.fna.gz` and `<assembly>_assembly_report.txt`.

## Goals

- prepare-delivery puts the fetched NCBI files, byte for byte, in the
  delivery's `fromProvider/`.
- prepare-delivery puts the pipeline's intermediate files, the curator's
  decision files, the pipeline records and a commands file in `workspace/`.
- A re-run replaces what the previous run wrote in `workspace/` and removes
  what it wrote that this run no longer writes; it never touches anything a
  person put there.
- The contract is generic: any dataset type with `preprocessedFiles` can name
  `fromProvider` and `workspace` files.

## Non-goals

- Other dataset types using it now (bulk RNA-seq, provider-supplied GFF in
  sub-project G). G's provider files already arrive through staging into
  `fromProvider/`; G only needs to name its workspace files.
- A literal log of the commands people typed. The pipeline keeps no such log;
  the commands file is reconstructed from the records.

## Anti-goals

- A stale pipeline file left in the local delivery's `workspace/` beside
  fresh ones, misleading whoever reads it. The server copy is out of scope
  (John's decision): the handoff stays `rsync -rlt` without deletes, so files
  a re-run removed locally can remain on the server after an earlier sync,
  as `final/` files already can.
- Overwriting or deleting a file a person put in, or edited in, `workspace/`.
- Any of this changing what `final/` holds or how it is checked.

## Approaches

1. **The type names the files; the shared delivery code places them.**
   (Chosen.) `preprocessedFiles` returns `fromProvider` and `workspace` lists
   beside `files`; `collectPreprocessed` checks them as it checks `files`;
   `writeDeliveryTree` places them and records them. One contract, reusable
   by other types; the cost is that `writeDeliveryTree` must update a kept
   `workspace/` in place, crash-safely.
2. **The pipeline lays out the directories.** A new `genome-pipeline.js` step
   writes `deliverable/fromProvider/` and `deliverable/workspace/` in the work
   area; prepare-delivery copies them. Rejected: big files copied twice, a
   second notion of what is delivered, nothing checking it matches
   `genome-build.json`.
3. **Link into the work area.** Rejected: the work area is a scratch area on
   the verifier's machine; rsync would carry dangling links to the server.

`workspace/` layout: pipeline files go directly in `workspace/` (not in a
pipeline-owned subdirectory), chosen by John. Staleness is handled by
recording what the pipeline wrote (below).

## Design

### Contract

`datasetType.preprocessedFiles(proposalDir, location, ctx)` returns, besides
`files`, `problems`, `provenance`:

- `fromProvider: [{ path, from }]`: path relative to the proposal's home
  `fromProvider/` (the first final's; the others are links to it).
- `workspace: [{ path, from }]`: path relative to the location's
  `workspace/` (beside its `final/`).

Both optional, default `[]`. `from` is an absolute path in the work area, as
for `files`.

`collectPreprocessed` applies the existing checks to both (relative, no `..`,
inside the work area after resolving links, a regular file). Additionally:

- `fromProvider` paths may repeat across locations if they name the same real
  source; a path given with two different sources is a problem. They must not
  clash with the proposal copy (`<proposalId>/`) or the staging files.
- `workspace` paths must be unique within one location's workspace.

It returns `{ sources, fromProvider, workspace, provenance }`, where
`fromProvider` maps home-relative paths to sources and `workspace` maps
delivery-relative paths (`<final's dir>/workspace/<path>`) to sources.

### Placing them

`fromProvider` files are copied (reflinked where possible) into the home
`fromProvider/` in the `.next` tree, like `sources`. They are ordinary
delivery files: listed with sha256 in `delivery.json` `files`, swapped in
with the rest.

`workspace` files cannot go through `.next`, since `workspace/` is carried
over from the old tree. `writeDeliveryTree`:

1. Before anything is written (in `assertDeliverable`, so the check runs
   before staging is pulled): reads the previous `delivery.json`, if any. For
   each path the new run will write, and each path the previous run wrote
   that the new run will not, compares the file on disk with the previous
   record. A file whose content differs from what the previous run recorded
   was edited by a person: refuse, naming it. A file at a path the new run
   writes, absent from the previous record, whose content differs from what
   the new run writes, was put there by a person: refuse, naming it.
   A workspace the new finals no longer use (an entry dropped, a location
   renamed) is handled the same way: the previous run's unedited files are
   removed, then the directory if empty. Anything left (a person's file) is
   refused as today, naming where to move it. (Our call.)
2. Updates each kept workspace in the live tree, before `.next` exists: each
   new file by copy to `<file>.part` then rename, then removes the previous
   run's files the new run does not write, and directories left empty that
   held only those. Workspaces that do not exist yet are created and filled
   in `.next`, as empty ones are today.
3. Builds and checks `.next` as today, and swaps it in, carrying each kept
   workspace over.

Doing the in-place update first means a crash never leaves a `.next` holding
kept workspace data, so the existing leftover refusal (`.next`/`.old` "may
hold a workspace/") stays as is. A crash after step 2 leaves the old
`delivery.json` with new workspace content, so step 1 accepts any file whose
content matches what the new run writes, whatever the old record says, and
treats a recorded file that is already gone as removed. (Our call.)

`delivery.json` gains `workspace: [{ path, sha256 }]` (delivery-relative
paths), separate from `files`; `files` keeps excluding `workspace/`. A
previous record without `workspace` counts as having written nothing.
`DELIVERY_SCHEMA_VERSION` goes to 2; a version 1 record is still read as the
previous record.

### Genome files

From the work area records `readPreprocessed` already reads (fetch,
genomeBuild, trial, functional):

`fromProvider/`, for every location (deduplicated by path):
`fetch.json`'s `files.gff`, `files.fasta`, `files.report`, under their NCBI
names, each verified against `fetch.json`'s sha256 (`verifyFetch`); a
mismatch is a problem: re-run fetch.

`workspace/`, genome-wide files once, on the primary sequence entry's
location (`fasta_primary_genome_sequence`, the one entry every annotated
genome has):

| workspace path | from work area |
|---|---|
| `fetch.json` | `fetch/fetch.json` |
| `survey.json` | `survey.json` (not hashed by any record; copied as is) |
| `recipe.json` | `recipe.json` |
| ids and partitions files, under their own names | the files `recipe.ids` and `recipe.partitions` name, when set |
| `normalized.gff3` | `build/normalized.gff3` |
| `build.json` | `build/build.json` |
| `genome-build.json` | `genome-build.json` |
| `trial.json` | `trial/trial.json` |
| `commands.md` | written by prepare-delivery (below) |

Every file `build.json` records a sha256 for (recipe, ids, partitions,
`normalized.gff3`, each partition's build files) must match it on disk;
a mismatch is a problem (re-run build onward), as a changed `final/` file is
today. Otherwise the workspace could disagree with `final/`. (Our call.)

Each partition's features entry, in its own workspace:
`<partition>/genome.gff3` from `build/<partition>/genome.gff3`, the input
`preprocessGFF3` turned into `final/genome.gff`. Build FASTA and chromosome
maps are not copied: finalize copies them unchanged into `final/`.

Functional entries get `commands.md` only.

### commands.md

Generated text, so it is a rendered file rather than a work-area source; the
contract grows a third list, `workspaceText: { path: text }`, placed and
recorded like `workspace`. Content, from the records, in order:

- the pipeline commands that produced the work area (fetch with the
  accession; survey; build; finalize with the ApiCommonData commit, the
  preprocessGFF3 sha256 and whether it was overridden; trial with the
  sandbox template image and database; functional), each with its recorded
  time where the record has one;
- the generator version from `genome-build.json`;
- which workspace and fromProvider file each step read and wrote.

It states that it is reconstructed from the records, not a log.

### Docs

`verify-procedure.md` (shared, synced): what prepare-delivery now writes into
`fromProvider/` and `workspace/`, that re-runs replace the pipeline's own
workspace files and refuse if a person edited them. `verify-genome`
SKILL.md where it describes the delivery. `docs/development.md` table row.

## Left to the builder

- Exact refusal messages; follow the existing "what, why, next step" style.
- commands.md wording and layout.
- Whether `workspaceText` is a separate list or `workspace` entries carry
  either `from` or `text`.
- Test fixtures: small synthetic work areas; no large committed files.
