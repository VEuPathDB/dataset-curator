---
name: verify-genome
description: Data loading team - verify a merged annotated genome assembly proposal before it loads. Claims it, preprocesses its NCBI or provider-GFF annotation in the proposal's work area (genome-pipeline.js fetch, survey, build, finalize; runs the trial ISF load in a sandbox container of the template image; functional; report), asks about ID changes before and after the trial, amends the proposal with its dataset entries and organism props by pull request (amend-proposal, publish-proposal, merge-proposal), runs validate-proposal (pipeline records, functional IDs, the amendment against the build, pipeline findings, entry shape, organism record), prepares the manual delivery from the work area with prepare-delivery, reviews it with the user, then mark-ready or request-revision
---

# Verify an Annotated Genome Proposal

Follow [the verification procedure](resources/verify-procedure.md) step by
step. This page adds what is specific to annotated genomes: preprocessing,
which makes the files a genome loads, and the amendment, which writes what
preprocessing settled into the proposal.

The annotation is GenBank's or RefSeq's (manifest `annotation.source`
`genbank`), or the provider's own GFF (`provider`). Unannotated genomes are not
handled by verify-genome: amend-proposal refuses them.

## Workspace

This type's directory under the validation root is
`annotated-genome-validation/`. Its `env.json` names no repos and no build:

```json
{ "schemaVersion": 2, "repos": {}, "executables": {},
  "staging": { "host": "<ssh host>", "root": "<dataStaging root>" },
  "manualDelivery": { "host": "<ssh host>", "root": "<manualDelivery root>" },
  "sandbox": { "image": "<gus_isf image>", "templateImage": "<template image, e.g. isf-template:latest>" } }
```

`sandbox` is what `trial` needs: the GUS image, and the local template image
each sandbox container is started from. Both must already be in the local
Docker image store; `trial` never pulls.

The data loader, not Claude, builds the template image with
`scripts/isf-template/buildIsfTemplateImage.bash`, using their own credentials
from the environment. Claude may show the command, never handles a password
and never runs it:

```bash
bash scripts/isf-template/buildIsfTemplateImage.bash [--refresh] <source host> <source port> <source db> <login role> <gus user> <project>
```

Run from a work directory outside the repository (the dump, hundreds of MB,
goes in `./dump`; `--refresh` dumps again). The script reads the source
server's credentials the way libpq does and forwards them to `pg_dump` by name
only: `PGUSER`, `PGPASSWORD` and `PGSERVICE` when set, and the files named by
`PGPASSFILE` (default `~/.pgpass`) and `PGSERVICEFILE` (default
`~/.pg_service.conf`) when they exist, as read-only mounts. It restores through
`scripts/isf-template/filterRestoreList.js`, which applies the reviewed rules
in `restore-filter.json`, and fails if any role in the image has a password.
The image carries the labels `trial` needs (database, login, gus user and
project); the login role has no password until `trial` sets one for the
sandbox.

The proposal's work area is
`<root>/annotated-genome-validation/proposals/<PROPOSAL>/preprocess/`; below
it is `<work>`. Every `genome-pipeline.js` command takes it as `--workDir`.
**Never pass any other `--workDir`**: validation and prepare-delivery read only
this one, and mark-ready removes it.

Also ask the data loader for the ApiCommonData checkout (`<ApiCommonData>`).

## Order

1. Claim: `node scripts/start-verification.js <PROPOSAL>`.
2. Preprocess, with both ID prompts.
3. Amend the proposal by pull request.
4. Validate, prepare the delivery, review and decide, as the procedure says:

   ```bash
   node scripts/mark-ready.js --workspace <root> <PROPOSAL> "<what was checked>"
   node scripts/request-revision.js --workspace <root> <PROPOSAL> "<what the curator must fix>"
   ```

   Both remove the proposal's sandbox container; `--workspace` is required.

## Preprocess

```bash
node scripts/genome/genome-pipeline.js fetch <ACCESSION> --workDir <work>
node scripts/genome/genome-pipeline.js survey --workDir <work> --apiCommonData <ApiCommonData>
```

**No annotation on NCBI.** If fetch fails with `has no annotation GFF`, ask the
user whether the annotation is available elsewhere (the submitters' GFF on
dataStaging, a paper supplement or repository, a newer GCF_/GCA_ version)
before suggesting request-revision. A provider GFF goes through the provider
fetch below; the proposal must then say `annotation.source` `provider` before
amend (validation refuses a mismatch), which may take a proposal revision.

**Provider GFF.** When the annotation is the provider's, its files come one of
two ways, as the manifest's `staging` lists each:

- **By URL** (an entry with `url`): pass that URL as `--providerGff` (or
  `--providerProtein`). fetch downloads it into `<work>/fetch/` under the URL's
  file name, records the URL as its source with its sha256 and md5, and keeps
  the copy on a re-run. Leave `--providerSource` out. It refuses a landing page
  or a missing file; ask the curator for the file's own download URL. Never
  take a URL from the ticket or elsewhere: only the manifest's counts, and the
  `annotationSource` validator refuses a file fetched from any other source.
- **From dataStaging** (an entry with only `path`): fetch takes the GFF from a
  local file and never contacts a remote host, as below.

For a dataStaging file, ask the user for:

- the local path (the user copies the file with rsync, for example
  `rsync -av <staging.host>:<staging.root>/<PROPOSAL>/genome.gff <work>/fetch/`;
  show the command, never run it), and where it was copied from
  (`--providerSource`: `host:/absolute/path`, `/absolute/path` or an http(s)
  URL). Offer `<staging.host>:<staging.root>/<PROPOSAL>/<manifest.staging path>`
  as the default source; the user may give any other.
- the annotation provider and version (`--providerName`, `--providerVersion`):
  the manifest's `annotation.provider` and `annotation.version` when it has
  them; else look for them in the proposal ticket's comments and offer what
  you find; else ask. Never derive them from GenBank or the assembly
  submitter. The functional source and version are the same.
- optionally the provider's protein FASTA (`--providerProtein`) and an
  md5sum-style checksums file (`--providerChecksums`).

```bash
node scripts/genome/genome-pipeline.js fetch <ACCESSION> --workDir <work> \
  --providerGff <work>/fetch/genome.gff --providerSource <host:/path/genome.gff> \
  --providerName <provider> --providerVersion <version>
```

NCBI still gives the FASTA and assembly report. `fetch.json` records the
provider file's source and sha256 and an `annotation` block; functional names
its datasets after the provider, reads products from the mRNA when the CDS has
none, and turns `Ontology_term` GO terms into GAF rows with evidence `IEA` and
no aspect (`goAspectMissing` warning). From a Companion (GeneDB-style) GFF it
reads product and `Ontology_term` from the `polypeptide` that `Derives_from`
each transcript, decoding `term=…;evidence=…;is_preferred=true` products to
their term (the preferred one first), and takes gene symbols from the gene's
`Name`. An ID rename also rewrites `Derives_from` and a `Name` that repeats
the old ID, so neither keeps a stale ID. The `annotationSource` validator refuses a
work area whose annotation (source, provider, version, or a staged file's
sha256) is not the proposal's.

A provider GFF may name its sequences by the assembly report's Sequence-Name
instead of by accession. Survey and build map each such name to its row's
GenBank or RefSeq accession in the FASTA (`sequenceNameResolved` info finding;
`sequenceNames` in `survey.json` and `build/build.json`). From then on the
accession is the sequence's input ID, so an `ids.tsv` sequence line names it.

A provider GFF may instead name a sequence by another accession than the
assembly's (a WGS contig ID for a chromosome the assembly gives as `CM…`).
Confirm the two are the same sequence, then write an `ids.tsv` sequence line,
GFF ID as `old` and the FASTA ID as `new`. Survey (when `ids.tsv` exists) and
build resolve such a line before anything else, as they do a Sequence-Name
(`source` `ids.tsv` in `sequenceNames`), and the GFF ID becomes a
`PreviousSequenceIDs` alias.
functional then writes an `aliases` dataset `PreviousSequenceIDs`
(`idType` previous id, `target` NASequence, `viewName` ExternalNASequence),
one row per sequence: its loaded ID (after `ids.tsv`) and the provider's name.
Its entry takes `$$genomeVersion$$` and the assembly report as its source; the
`ids` validator checks its IDs against the final FASTA.

survey writes `<work>/survey.json` with its findings and a `suggestedRecipe`;
it does not write `recipe.json`. Show the user every finding, then copy
`suggestedRecipe` into `<work>/recipe.json` (unchanged, unless the user changes
it).

When fetch found NCBI's protein FASTA, the suggested recipe includes
`addTranslations`, which sets each protein-coding transcript's `translation`
from it (matched by CDS `protein_id`, else by input transcript ID); without
the protein file ISF computes translations. Its findings, group `proteins`:
`unmatchedProtein` (error: a transcript's protein is missing from the file),
`unclaimedProtein` (warning: a protein no transcript claims) and
`sharedProteinId` (warning: one protein ID on several transcripts). When the
file names each protein as its transcript ID with a fixed prefix or suffix
(for example `.polypeptide`), and the user confirms it, give them as
`{ "name": "addTranslations", "args": { "proteinIdPrefix": "<prefix>", "proteinIdSuffix": "<suffix>" } }`
(either one alone is fine).

A `proteinFileUnknown` survey warning (and the same build warning) means
`fetch.json` predates the protein file, so none was looked for: run fetch
again. When a protein file was fetched but `recipe.json` has no
`addTranslations`, build warns that ISF will compute the translations; tell
the user, who decides whether to add it.

When a provider GFF annotates sequences that do not match the assembly (a
different contig numbering, contigs missing from the FASTA), and the curator
agrees to load those sequences unannotated, add
`{ "name": "dropFeaturesOn", "args": { "sequences": [...] } }` after any `missingAsDot` in
`recipe.json`, listing them as the GFF names them. Never add it on your own:
it removes annotation. The genome report shows what it removed as info drops.

A `frameshiftCds` error (a CDS that shifts frame by 1 or 2 bases inside one
exon, as RefSeq writes ribosomal frameshift genes) comes with
`{ "name": "mergeFrameshiftCds" }` in the suggested recipe. It joins the
segments (`frameshiftCdsMerged` info); the protein then comes from
`addTranslations`, and without a protein file the transform warns
`frameshiftWithoutProtein`.

A `pseudogeneBareExons` warning (a pseudogene whose exons hang on the gene
with no transcript, as RefSeq writes most pseudogenes; ISF drops them) comes
with `{ "name": "addPseudogenicTranscript" }` in the suggested recipe. It adds a
`pseudogenic_transcript` `<gene>.1` over the exons, so the pseudogenes load.

An `identicalExons` error (transcripts of one gene with the same exons but
different proteins, as RefSeq writes PEG10; ISF would merge them into one broken
transcript) comes with `{ "name": "keepLongestProtein" }` in the suggested
recipe. It keeps the transcript with the longest protein and drops the others.
This removes annotation, so show the user the IDs before building and record
the `identicalExonsDropped` warning on the ticket. Each dropped protein also
shows as `unclaimedProtein`, which is expected.

Immunoglobulin and T-cell receptor `V_gene_segment` and `C_gene_segment`
features load by default as `misc_feature` RNAs (SO ncRNA, no protein). When
the user wants them loaded as coding genes, add `{ "name": "segmentToMrna" }`
before `addTranslations`. It makes them mRNAs, so ISF translates their CDS,
and moves the CDS `exception` to the Note. Never add it on your own.

When a provider GFF (Companion) puts EC numbers in transcript Notes, as
`Note=3.1.3.16 (Protein-serine/threonine phosphatase)`, and the user wants them
loaded as EC, add `{ "name": "ecFromNote" }`. It moves each such Note to
`EC_number` on the transcript's CDS, so functional writes an
`EnzymeCommissionAssociations` dataset; a transcript with no CDS (a pseudogene
loads no protein) keeps its Note as a comment (`ecNoteKept` info). The report
names it as the cause of the fewer comments. Never add it on your own.

When the user gives genes IDs of their own in `ids.tsv` and wants NCBI's IDs
kept as aliases, add `"geneAliases": { "name": "<dataset name>", "dbxref":
"GeneID", "prefix": "LOC" }` to `recipe.json` with the name they choose.
functional writes it as a gene-level `aliases` dataset (`geneAliasMissing`
warns about genes without that Dbxref).

**ID prompt 1.** Ask the user: do any sequence, gene, transcript or protein IDs
need changing before the trial? `ids.default.tsv` appears after the first build
and shows the default IDs, so the first build is how the user sees them. A
change is a line in `<work>/ids.tsv` (header `level old new`, tab-separated;
`old` as NCBI wrote it) and `"ids": "ids.tsv"` in `recipe.json`; then run build
again. Needs are vague and occasional: ask, never assume.

```bash
node scripts/genome/genome-pipeline.js build --workDir <work> --apiCommonData <ApiCommonData>
node scripts/genome/genome-pipeline.js finalize --workDir <work> --apiCommonData <ApiCommonData>
```

**The trial runs in the proposal's sandbox.** `trial` starts a container named
`<user>_sbx_<id>_<hash>` from the template image, loads the genome into the
database baked into it and keeps the container running so the data loader can
inspect it during review:

```bash
node scripts/genome/genome-pipeline.js trial --workDir <work> --taxonId <taxon id>
```

**`trial` is long-running.** The ISF load can take a while. Run `trial` and
`trial --undo` with the Bash tool's `run_in_background`, then wait for the exit
notification; never in the
foreground, where the timeout kills Node and leaves the container running and
the lock behind. Never start a second `trial` for the proposal while one is
running. If a run reports that a container `… is still running` or that
`trial/.lock` `is stale`, show the user the message and follow its `Next:`
step; never remove a container or a lock without the user's say-so.

`<taxon id>` is the proposal's NCBI taxon id. The image and template image come
from `env.json`; `trial` takes no `--image` or `--keep`. A rerun
resumes an interrupted trial in the same sandbox when nothing changed (a
stopped container is started again). A finished trial, a failure after rows
loaded, a changed image or template image, a sandbox that is gone, or a sandbox
made on another machine starts from a fresh container and prints
`Restarted: <reason>`.

When `trial` finishes it prints two lines, then the steps and findings:

```
Sandbox: <container> (<template image>, <short image ID>)
Connect: docker exec -it <container> psql -U <login> -d <database>
```

A resume that had to start a stopped container adds `Started sandbox
<container> again (it was <status>); port <port>` after them.

Show the `Connect:` line to the data loader, who runs it to inspect the
sandbox (psql inside the container, no password). **Never read
`proposals/<PROPOSAL>/sandbox/gus.config`** (it holds the sandbox's password),
`pg_service.conf` or `.pgpass`. To remove the sandbox
container and clear `trial.json`:

```bash
node scripts/genome/genome-pipeline.js trial --workDir <work> --undo
```

It prints `Removed sandbox <container>; removed <trial.json>`. A sandbox belongs
to the machine that ran `trial`: whoever revises a proposal starts over with a
fresh sandbox on their own machine. When the recorded host is not this one,
`trial --undo`, mark-ready and request-revision remove nothing and say
`sandbox <container> is on host <host>; run trial --undo on <host>, or drop it
there with sandbox.js drop`; relay that to the user. A trial record from the
server-database mode (schema 3) is refused with a `Next:` naming the database
to drop by hand; show it and follow it.

mark-ready and request-revision remove the sandbox too. You may run `node
scripts/sandbox.js --workspace <root> --type genome-assembly list
[--all-users]`, which shows one line per sandbox container (name, proposal id,
user, created, `workspace` or `orphan`, `running` or `exited`) and marks
orphans (those whose `proposals/<PROPOSAL>/` is gone). Run `node
scripts/sandbox.js --workspace <root> --type genome-assembly drop <PROPOSAL>`
only for a proposal id the data loader names, and add `--all-users` to it only
when the data loader explicitly says to. After a reboot, run `node
scripts/sandbox.js --workspace <root> --type genome-assembly connect
<PROPOSAL>` to start the kept sandbox and print its `Connect:` line (and
`Started sandbox <container> again (it was <status>); port <port>`). When it
prints `Next: run trial again`, relay why and follow it.

When the trial passes, run:

```bash
node scripts/genome/genome-pipeline.js functional --workDir <work>
```

A coding transcript with no product is a `noProducts` error. When the data
loader decides to load the genome without those products, run functional again
with `--allowMissingProducts`: the finding becomes a warning to accept at review,
and `functional.json` records `allowMissingProducts`. Never add it on your own.

**ID prompt 2.** Show the user the built IDs (`final/<partition>/transcriptInfoAndIds`
and the functional files) and ask the same question. A change goes back to
`ids.tsv`, then build, finalize, `trial` (it restarts with a fresh container),
functional and report.

Then write the genome report, which counts the genome as the provider
gave it, as delivered and as the trial loaded it, and flags what dropped
between them:

```bash
node scripts/genome/genome-pipeline.js report --workDir <work>
```

It reads files only and writes `report/genome-report.json`,
`report/genome-report.md` and `report/genome-report-summary.md` in `<work>`. A
trial without counts shows as `not run`. Run it again after any rebuild, trial
or functional: validate-proposal refuses a report that is missing, older
than its inputs, or whose markdown changed since it was written (it records
their sha256), and posts the summary only as recorded.

## Amend

```bash
node scripts/start-proposal.js <ACCESSION> --type genome-assembly
node scripts/amend-proposal.js --workspace <root> --organism orthomclAbbrev=<abbrev> <PROPOSAL>
node scripts/publish-proposal.js <PROPOSAL>
node scripts/merge-proposal.js <PROPOSAL>
```

start-proposal must report `update` mode. If it refuses because
`proposal/<PROPOSAL>` still exists (merged branches are kept), confirm with
the user that its pull request merged, then run the delete commands it prints.

`orthomclAbbrev` is never derived; amend-proposal suggests one. Run it first
without `--organism orthomclAbbrev`: it refuses, naming the suggestion (genus
initial and the species' first three letters, with the fourth letter varied
when that is taken) and every candidate already used in a project file,
`OrthoMCL.xml` or a proposal on `origin/master`. Offer the suggestion to the
user and pass the abbrev they choose (4 to 8 lowercase letters, not used by
another organism); a taken one is refused the same way. If `familyRepOrganismAbbrev` in
`curated/organism.json` is empty, amend-proposal refuses: ask the user for
`--organism familyRepOrganismAbbrev=<abbrev>`, or, when this organism
represents its family, `--organism isFamilyRepresentative=true` with
`--organism familyNcbiTaxonIds=<taxon ids>` and
`--organism familyNameForFiles=<name>`. Any other organism prop can be set the
same way when the user says so.

amend-proposal prints every derived value with its source and the diff against
master. Review them with the user before publishing. Merge only when the user
says the pull request was reviewed; merge-proposal keeps the ticket at
Preprocessing. A re-run replaces the entries and the props it owns and keeps
everything else in `curated/organism.json`.

## Validate

The validators read the work area (`records`: the pipeline records agree and
the trial passed, and the genome report is present and current; `matchesBuild`: master's entries and constants are the
work area's; `ids`: every functional ID is one ISF loads;
`pipelineFindings`: build, trial and functional findings; `productNames`: an
annotated genome has a productNames entry, unless `functional.json` records
`allowMissingProducts`) and the proposal
(`entryShape`, `organismRecord`). The report records the pipeline records'
sha256s; prepare-delivery refuses a work area that changed since. The genome
report's findings appear tagged `[report]`, and its summary is a section of
the ticket comment.

## Review with the user

- For a provider GFF: the provider, version and source `fetch.json` records,
  the functional dataset names, and `goAspectMissing`.
- Build warnings and findings (`[build]`).
- Trial QA findings and profile (`[trial]`). The trial runs checks ported
  from ApiCommonData's `postLoadIsfQA`: a null or duplicate `source_id`, or an
  exon without a sequence, fails the trial; the rest are warnings or info. A
  check whose query fails is a `postLoadCheckFailed` warning, never a failed
  trial.
- Functional warnings and info (`[functional]`).
- Genome report drops (`[report]`). An info drop is explained by the recipe
  (its strips, its collapsed genes); a warning drop needs a look and usually a
  revision or a recipe change.
- The derived organism props and their sources (amend-proposal's output).
- The entries against the partitions: one sequence entry per partition, one
  features entry per partition ISF loads anything from.
- Presenter text: `Proposals/<PROPOSAL>/curated/presenter.json` on `origin/master`.

## Prepare the delivery

prepare-delivery copies each entry's files from the work area into `final/`:
the partition's `genome.fasta` (and `chromosomeMap.txt` for a chromosome
primary), `genome.gff` and `transcriptInfoAndIds`, and each functional file.
`fromProvider/` takes the NCBI files from `fetch/` (GFF, FASTA, assembly
report, and the protein FASTA when fetched). The primary features entry's
`workspace/` (the primary sequence entry's when the primary partition loads no
features) takes the genome-wide pipeline files (`fetch.json`, `recipe.json`,
`normalized.gff3`, `build.json`, `genome-build.json`, `trial.json`, and
`survey.json` when present; the ids and partitions files under their own names
when `recipe.json` sets them), the genome report (`genome-report.json` and
`genome-report.md`) and `commands.md`; each features entry's
`workspace/` its partition's build GFF3; each functional entry's `workspace/` a
`commands.md`. Your own preprocessing can sit beside them.
A re-run replaces or removes only these, and refuses if one was edited by hand
(rename it or move it out of `workspace/`, then re-run). It lists the ones it
removed: one may remain on the server after an earlier rsync, so remove it
there too.
`delivery.json` records the pipeline records' sha256s, the template database
name (`database`), the template image digest (`templateImage`), the release and
the generator version.

## After mark-ready

mark-ready (with `--workspace <root>`) removes the proposal's sandbox and removes
`proposals/<PROPOSAL>/`, the work area with it. At load,
`load-proposal.js` writes the new organism's file and its organism dataset in
the project file.

## Rules

- The shared procedure says never push. The one exception: the amendment's
  publish-proposal and merge-proposal push only `proposal/<PROPOSAL>`.
- Create or remove sandboxes only through `trial`, `trial --undo`, mark-ready,
  request-revision, and `sandbox.js drop` for a proposal id the data loader
  names (`--all-users` only on their explicit say-so). Never read
  `proposals/<PROPOSAL>/sandbox/gus.config`, a `pg_service.conf` or a `.pgpass`;
  show the `Connect:` line instead. Never build the template image.
- Never pass a `--workDir` other than the proposal's work area.
- Never choose `orthomclAbbrev` or family props on the user's behalf: suggest, and pass only what the user confirms.
