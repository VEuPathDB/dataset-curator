---
name: propose-genome-assembly
description: Propose a genome assembly dataset for VEuPathDB - fetch NCBI metadata, curate contacts, write a proposal to VEuPathDatasets, open the PR and ticket
---

# Propose a Genome Assembly Dataset

This skill gathers metadata for a genome assembly, curates contacts, and writes
a **proposal** to VEuPathDatasets. It ends with a pull request against
`master` and a ticket. Presenter XML is rendered later by the `load-proposals`
skill when the data loading team starts a build. See
[proposal workflow](resources/proposal-workflow.md).

## Prerequisites Check

The workspace is a **VEuPathDatasets** checkout. Run this from its top
directory before anything else:

```bash
node scripts/check-workspace.js
```

It refuses to run anywhere else, and creates `.curation/` and adds it to the
clone's `.git/info/exclude`. Ticket settings ship with the skills in
`resources/curator.config.json`. To use different settings, for example a test
repository, put a copy at `.curation/curator.config.json` in the checkout.

## Working Directory

All commands run from the top of the VEuPathDatasets checkout.

**For Claude Code**:
- DO NOT `cd` into subdirectories.
- Never push to `master`. The scripts push only to `proposal/<accession>`.
- Intermediate files go in `.curation/tmp/`, which `check-workspace.js` creates.

## Required Information

Ask for all of these before starting:

- **VEuPathDB project** from [resources/valid-projects.json](resources/valid-projects.json)
- **Assembly GenBank accession** including version (e.g. `GCA_000988875.2`)
- **Proposed organism abbreviation** (e.g. `afumAf293`). If unknown, derive it
  and confirm with the curator. Convention: `<g><sp><Strain>`: genus initial plus the first three letters of the species,
  lowercase, then the strain with `.` replaced by `-` and spaces by `_`
  (*Plasmodium falciparum* 3D7 is `pfal3D7`; *Botrytis cinerea* B05.10 is
  `bcinB05-10`). Letters, digits, `.`, `_` and `-` are allowed, starting with a
  letter or digit. Off-convention is a warning now, and Phase 2 stops on it.
- **Rebuild branch** (`rebuildRR`) to check the organism against. Always ask the
  curator; never guess it.

The **target build** is asked for at publish (Step 6), not here.

## Workflow

### Step 0: Start the Proposal

```bash
node scripts/start-proposal.js <ASSEMBLY_ACCESSION> --type genome-assembly [--force-update]
```

Checks that VEuPathDatasets is on a clean, current `master` with no
`proposal/<ASSEMBLY_ACCESSION>` branch here or on origin, then creates that
branch. Prints `{"mode":"new",...}` or `{"mode":"update",...}`. A proposal already
on master whose manifest records no ticket is a hard stop, because its status
cannot be checked; `--force-update` overrides that and treats it as proposed.
Ask the curator before using it. A genome accession never gets a sibling id,
so the printed `proposalId` is always `<ASSEMBLY_ACCESSION>`.

**Detailed instructions:** [Step 0 - Start Proposal](resources/step-0-start-proposal.md)

### Step 1: Fetch Assembly Metadata from NCBI

```bash
curl -X GET "https://api.ncbi.nlm.nih.gov/datasets/v2/genome/accession/<ASSEMBLY_ACCESSION>/dataset_report" \
  -H "Accept: application/json" > .curation/tmp/<ASSEMBLY_ACCESSION>_dataset_report.json
```

**Detailed instructions:** [Step 1 - Fetch NCBI Metadata](resources/step-1-fetch-ncbi.md)

### Step 2: Fetch BioProject and Taxonomy

```bash
node scripts/fetch-bioproject.js <BIOPROJECT_ACCESSION>
node scripts/fetch-taxonomy.js <NCBI_TAXON_ID>
```

The taxon id is `reports[0].organism.tax_id` in the assembly report.
Outputs: `.curation/tmp/<BIOPROJECT>_bioproject.json` and
`.curation/tmp/<NCBI_TAXON_ID>_taxonomy.json`.

**Detailed instructions:** [Step 2 - Fetch BioProject](resources/step-2-fetch-bioproject.md)

### Step 3: Fetch PubMed Data

```bash
node scripts/fetch-pubmed.js <ASSEMBLY_ACCESSION>
```

Output: `.curation/tmp/<ASSEMBLY_ACCESSION>_pubmed.json`.

**Detailed instructions:** [Step 3 - Fetch PubMed](resources/step-3-fetch-pubmed.md)

### Step 4: Curate Contacts

Search and, if needed, add contacts in
`Model/lib/xml/datasetPresenters/contacts/allContacts.xml`.
New contacts are committed with the proposal. Note the primary and additional
contact IDs.

**Detailed instructions:** [Step 4 - Curate Contacts](resources/step-4-curate-contacts.md)

### Step 5: Write the Proposal and Preview

Ask the curator where the annotation comes from, offering the report's answer
as the default (`annotation_info` present → GenBank):

- **GenBank**: nothing to set.
- **A separate file from the provider** (GFF absent from GenBank): the data
  loading team needs to know where the annotation came from, and only the
  curator can judge that. Ask the curator for each of these as an open
  question, with no default answer:

  | Ask for | Overrides key | Required |
  |---|---|---|
  | Structural annotation source: who made the gene models (e.g. `JGI`, a lab) | `provider` | yes |
  | Structural annotation version (e.g. `v1`, a year, a date) | `version` | yes |
  | Functional annotation source: who assigned product names, GO terms, EC numbers | `functionalProvider` | yes |
  | Functional annotation version | `functionalVersion` | yes |
  | Note (e.g. the Zenodo or Figshare URL the files came from, or anything worth adding) | `note` | no |

  Never fill these in from GenBank or from the other answers. A provider GFF
  is often made by a different group than the assembly's submitter, sometimes
  years after the assembly was released, and the functional annotation may
  come from yet another source or version than the structural one. If it
  helps the curator, you may mention the assembly's submitter
  (`assembly_info.submitter`) and release date (`assembly_info.release_date`)
  as background, saying they describe the assembly, not necessarily the GFF.
  Record only what the curator gives; if they don't know an answer, stop and
  have them find out from the data provider.

  Also ask for the files: for each, its public download URL (and checksum, when
  the site lists one) if it has one, else its file name. Put the answers in the
  overrides as `annotation` and the files as `staging` (see Step 5 details).
  Tell the curator that files listed by name must be in
  `yew:/veupath/dataStaging/<PROPOSAL>/` before verification; files listed by
  URL are downloaded then. This skill does not check or upload them. Before writing the proposal, show
  the curator the answers exactly as they will be recorded and have them
  confirm.
- **None**: set `"annotation": { "source": "none" }`.

```bash
node scripts/write-proposal.js \
  --accession <ASSEMBLY_ACCESSION> --type genome-assembly --project <PROJECT> \
  --organism <ORGANISM_ABBREV> --rebuild-branch rebuild<RR> \
  --primary-contact <PRIMARY_CONTACT_ID> [--contact <ID> ...] \
  --skill propose-genome-assembly \
  --input .curation/tmp/<ASSEMBLY_ACCESSION>_dataset_report.json \
  --input .curation/tmp/<BIOPROJECT>_bioproject.json \
  --input .curation/tmp/<ASSEMBLY_ACCESSION>_pubmed.json \
  --input .curation/tmp/<NCBI_TAXON_ID>_taxonomy.json

node scripts/render-proposal.js Proposals/<ASSEMBLY_ACCESSION>
```

`write-proposal.js` derives `curated/presenter.json` and `curated/organism.json`,
the structured records Phase 2 renders from. It also creates `curated/datasets.json`,
empty until preprocessing fills it; a re-write keeps preprocessing's entries and
the constants in `organism.json`. It refuses to write the proposal while a required field
is empty. Show the curator the rendered XML. To change text (description,
summary, PubMed IDs), write `.curation/tmp/overrides.json` and re-run
`write-proposal.js` with `--overrides .curation/tmp/overrides.json`.
An overridden `displayName` is plain text with no HTML tags (no `<i>`); the
script refuses one that has them.
Relay every `Warning:` line to the curator verbatim.
Each run replaces `Proposals/<ASSEMBLY_ACCESSION>/` wholesale, so every
`--input` must be passed again. Never edit the rendered XML or files inside the
proposal directory.

The species, strain and NCBI taxon id come from the assembly report. The strain
falls back to the report's isolate, with a warning. Correct any of them with
`"organism": { "species", "strain", "ncbiTaxonId" }` in the overrides file.
The organism is checked against `origin/rebuild<RR>` and pending genome
proposals against `origin/master`. An abbreviation that already exists in any
project, or whose taxon and strain are already loaded or proposed, is a hard
stop: the organism is redundant or the abbreviation is wrong. Ask the curator
which. A warning that the species is an OrthoMCL core organism means the genome
can load only in a build with a full rebuild: settle the target build with the
data loading team before Step 6.

**Detailed instructions:** [Step 5 - Write Proposal](resources/step-5-write-proposal.md)

### Step 6: Publish

```bash
node scripts/publish-proposal.js <ASSEMBLY_ACCESSION> --build <NN>
```

`--build` becomes the ticket's `Build NN` milestone. It is needed only when
publish creates the ticket; to move a proposal to another build later, change
the milestone on GitHub. When updating a proposal that already has a ticket,
omit `--build` (or pass the build its milestone already has).

Commits the proposal and `allContacts.xml`, pushes, opens a PR against
`master`, creates the ticket (or comments on the existing one), records the
ticket in the manifest and amends. Prints the PR and ticket URLs. If it fails,
re-run the same command: publish resumes rather than duplicating anything.

**Detailed instructions:** [Step 6 - Publish](resources/step-6-publish.md)

## Merging the proposal PR

If asked to merge a proposal PR, run `node scripts/merge-proposal.js
<accession>`, never `gh pr merge`: it merges and moves the ticket from
`Initial draft` to `Proposed`. A person merging in the GitHub UI moves the
card by hand. See [Step 6](resources/step-6-publish.md#merging-the-proposal-pr).

## Next Steps

1. The curator reviews and merges the pull request (the ticket goes from
   `Initial draft` to `Proposed`); the data loading team verifies it later.
2. When the data loading team starts the build named by the ticket's
   milestone, `load-proposals` renders the presenter and closes out the proposal.

## Resources

- [Proposal Workflow](resources/proposal-workflow.md)
- [Step 0 - Start Proposal](resources/step-0-start-proposal.md)
- [Step 1 - Fetch NCBI Metadata](resources/step-1-fetch-ncbi.md)
- [Step 2 - Fetch BioProject](resources/step-2-fetch-bioproject.md)
- [Step 3 - Fetch PubMed](resources/step-3-fetch-pubmed.md)
- [Step 4 - Curate Contacts](resources/step-4-curate-contacts.md)
- [Step 5 - Write Proposal](resources/step-5-write-proposal.md)
- [Step 6 - Publish](resources/step-6-publish.md)
- [Editing Large XML Files](resources/editing-large-xml.md)
- [Valid VEuPathDB Projects](resources/valid-projects.json)

## Scripts

- `scripts/fetch-bioproject.js` - BioProject metadata from NCBI
- `scripts/fetch-taxonomy.js` - NCBI Taxonomy report: rank, species and lineage
- `scripts/fetch-pubmed.js` - PubMed records linked to the assembly
- `scripts/start-proposal.js`, `scripts/write-proposal.js`, `scripts/publish-proposal.js` - proposal lifecycle (synced from shared/)
- `scripts/render-proposal.js` - preview the presenter XML (synced from shared/)
- `scripts/check-workspace.js` - Confirms the VEuPathDatasets checkout and prepares `.curation/` (synced from shared/)
