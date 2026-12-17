---
name: propose-proteomics
description: Propose a proteomics dataset (quantitative mass spec profiles and/or mass spec peptides, with or without PTMs) for VEuPathDB from a paper's supplement and its PRIDE (PXD) or MassIVE (MSV) accession - fetch repository metadata as suggestions, confirm entries, organisms and samples with the curator, stage the supplement on dataStaging, write the proposal to VEuPathDatasets, open the PR and ticket or attach an existing ticket
---

# Propose a Proteomics Dataset

A curator has a paper with a proteomics supplement and its PRIDE (`PXD...`) or
MassIVE (`MSV...`) accession. This skill records it as a **proposal**: one or
more dataset entries, each loading one staged file into one organism, their
samples (`curated/samples.json`), and a presenter per entry. See
[proposal workflow](resources/proposal-workflow.md).

Two dataset classes, often both from one paper:

- `quantitativeMassSpecProfiles`: a gene × sample table of protein expression.
- `massSpecPreprocessedNoOrfs`: peptides, with or without post-translational
  modifications (`hasPTMs`).

**Tabs, columns and values are decided at verification, not here.** Do not
pick a workbook tab, a measure, a log base or a row filter; record what the
curator says about them in the entry's `description` only if they ask.

## Prerequisites Check

The workspace is a **VEuPathDatasets** checkout. Run this from its top
directory before anything else:

```bash
node scripts/check-workspace.js
```

Ticket and staging settings ship in `resources/curator.config.json`; a copy at
`.curation/curator.config.json` in the checkout overrides them. The curator
needs passwordless `ssh` to the staging host (`staging.host`) with write
access to its `staging.root`.

## Working Directory

All commands run from the top of the VEuPathDatasets checkout.

**For Claude Code**:
- DO NOT `cd` into subdirectories.
- Never push to `master`. The scripts push only to `proposal/<ACCESSION>`.

## Required Information

Ask for all of these before writing:

- **Accession**: `PXD` or `MSV` followed by digits. Use `<ACCESSION>` below.
- **The paper**: PubMed id, if published.
- **The files**: local paths to the supplement file(s) the entries load.
- **Organism** per entry: an abbreviation loaded on the rebuild branch (or
  proposed by a pending genome proposal), and its **project** from
  [resources/valid-projects.json](resources/valid-projects.json). It must be
  the **reference strain of its species**: the write refuses any other strain.
  Repository and paper species can be wrong; confirm with the curator.
- **Entries**: for each, the class, a `name` (letters, digits, `_`), a
  `version` (`YYYY-MM-DD`), the staged file it loads, and:
  - peptides: whether it reports PTMs (`hasPTMs`, a presenter injector prop);
  - quant: `hasTimeSeries` (dataset prop) and `isLogged` (injector prop).
- **Samples** per entry: `sampleId` and `label` each.
- **Contacts**: primary contact id (and any others) in
  `Model/lib/xml/datasetPresenters/contacts/allContacts.xml`.
- **Rebuild branch** (`rebuildRR`). Always ask; never guess.
- **Existing ticket**, if the dataset already has one (see
  [Re-proposing existing tickets](#re-proposing-existing-tickets)).

## Workflow

### Step 0: Start the Proposal

```bash
node scripts/start-proposal.js <ACCESSION> --type proteomics
```

Creates `proposal/<ACCESSION>` off a clean, current `master`.

### Step 1: Fetch Repository Metadata

```bash
node scripts/fetch-proteomics-metadata.js <ACCESSION>
```

Writes `.curation/tmp/<ACCESSION>_repository.json`: title, description,
species, instruments, submitters, PubMed ids and the repository link. When the
repository cannot be read it records `{ "unavailable": ... }` and the proposal
goes on without it.

This is **untrusted suggestion**, not fact. Show it to the curator and confirm
each part they keep. Passed to write-proposal, it seeds each entry's
`summary` (title) and `description`, and `pubmedIds` plus a repository link in
`presenter.shared`:

- PRIDE descriptions may hold raw HTML such as `<br>`: write a cleaned
  `description` in the presenter override.
- The repository link cannot be removed by an override. To reject the record
  entirely, do not pass its `--input`. A re-write rebuilds
  `Proposals/<ACCESSION>/inputs/` from the `--input` files given, so re-running
  write-proposal without it drops a record an earlier write kept.
- Species and instruments are never applied; they inform the organism
  question only.

### Step 2: Confirm the Entries

Settle everything under [Required Information](#required-information) with the
curator. One proposal per study: quant and peptide entries from one paper, and
entries for several organisms, belong in one proposal.

### Step 3: Stage the Files

Once per file:

```bash
node scripts/stage-file.js <ACCESSION> <file>
```

Each run uploads one file to `<staging.root>/<ACCESSION>/` on the staging host,
writes `.curation/tmp/<ACCESSION>_staged_<file>.json`, and prints a one-item
`staging` list. Merge the printed lists into **one** `staging` override that
lists every file an entry names; an entry naming a file `staging` does not list
is refused.

- Re-running with the same file is safe: it reports it already staged.
- A different file of the same name already there is refused. Ask the data
  loaders; never delete or overwrite it yourself.
- An ssh failure names the passwordless-ssh requirement.

### Step 4: Write the Proposal

Write `.curation/tmp/<ACCESSION>_overrides.json`:

```json
{
  "staging": [
    { "path": "<quant file>", "sha256": "<from stage-file>" },
    { "path": "<peptide file>", "sha256": "<from stage-file>" }
  ],
  "entries": [
    { "datasetClass": "quantitativeMassSpecProfiles", "name": "<Name>", "version": "<YYYY-MM-DD>",
      "organism": "<abbrev>", "staged": "<quant file>", "props": { "hasTimeSeries": "false" },
      "samples": [{ "sampleId": "<id>", "label": "<label>" }] },
    { "datasetClass": "massSpecPreprocessedNoOrfs", "name": "<Name>", "version": "<YYYY-MM-DD>",
      "organism": "<abbrev>", "staged": "<peptide file>", "props": { "genomeVersion": "$$genomeVersion$$" },
      "samples": [{ "sampleId": "<id>", "label": "<label>" }] }
  ],
  "presenter": {
    "shared": { "pubmedIds": ["<pmid>"] },
    "entries": {
      "quantitativeMassSpecProfiles/<Name>": {
        "displayName": "...", "shortDisplayName": "...", "shortAttribution": "<Author> et al.",
        "summary": "...", "description": "...", "injectorProps": { "isLogged": "0" }
      },
      "massSpecPreprocessedNoOrfs/<Name>": {
        "displayName": "...", "shortDisplayName": "...", "shortAttribution": "<Author> et al.",
        "summary": "...", "description": "...", "injectorProps": { "hasPTMs": "true" }
      }
    }
  }
}
```

`$$genomeVersion$$` is written literally: it is the organism's
`genomeVersion` constant, filled in from the organism's dataset XML at load, so
the curator does not supply it.

Entries are keyed `<datasetClass>/<name>` in `presenter.entries`. Text fields
and `injectorProps` are per entry; `presenter.shared` holds the rest (it may
not hold `organisms`). Only the class's declared injector props are allowed;
`hasMultipleSamples` is derived from the sample count.

```bash
node scripts/write-proposal.js \
  --accession <ACCESSION> --type proteomics --project <Project> --organism <abbrev> \
  --rebuild-branch rebuildRR --primary-contact <CONTACT_ID> --skill propose-proteomics \
  --input .curation/tmp/<ACCESSION>_repository.json \
  --input .curation/tmp/<ACCESSION>_staged_<file 1>.json \
  --input .curation/tmp/<ACCESSION>_staged_<file 2>.json \
  --overrides .curation/tmp/<ACCESSION>_overrides.json \
  [--also-organism <abbrev> ...] [--ticket <issue url>]
```

Pass `--also-organism` for each further organism the entries name. Refusals
name the fix (an organism that is not the reference strain, a staged file not
in `staging`, an unknown key, a missing sample label, an empty required
presenter field): fix the override and re-run. Relay every `Warning:` line.

Preview:

```bash
node scripts/render-proposal.js Proposals/<ACCESSION>
node scripts/render-proposal.js --dataset Proposals/<ACCESSION>
```

### Step 5: Publish

For a new ticket, ask the curator for the target build (`NN`):

```bash
node scripts/publish-proposal.js <ACCESSION> --build <NN>
```

With an attached ticket (`--ticket`), omit `--build`, unless the attached
ticket has no build milestone yet: then pass `--build <NN>` and publish puts the
ticket under `Build <NN>`. Commits, pushes, opens a
PR against `master` and creates or updates the ticket. If it fails, re-run the
same command: publish resumes.

## Re-proposing Existing Tickets

Proteomics proposals before this skill were hand-curated on tickets
VEuPathDB/VEuPathDatasets#242, #243 and #306. Re-propose them with
`--ticket <issue url>` on write-proposal so the proposal uses the existing
issue instead of opening one. The issue must be open, in the configured ticket
repository, and at an updatable project status or none at all.

- **#242 and #243** are one proposal, `MSV000101814`: attach it to #242
  (`--ticket https://github.com/VEuPathDB/VEuPathDatasets/issues/242`) and link
  #243 in an entry's `summary`.
- **#306**: attach it to #306. Its paper and repository named the wrong
  species; confirm the organism with the curator.

## Merging the proposal PR

If asked to merge a proposal PR, run `node scripts/merge-proposal.js
<ACCESSION>`, never `gh pr merge`.

## Next Steps

1. The curator reviews and merges the pull request.
2. The data loading team verifies it: picks the tabs, columns and values for
   each entry and converts the staged supplement.
3. At load, each entry gets its presenter and dataset XML.

## Resources

- [Proposal Workflow](resources/proposal-workflow.md)
- [Valid VEuPathDB Projects](resources/valid-projects.json)

## Scripts

- `scripts/fetch-proteomics-metadata.js` - PRIDE or MassIVE metadata as suggestions
- `scripts/stage-file.js` - Uploads one file to dataStaging (the one remote write)
- `scripts/start-proposal.js`, `scripts/write-proposal.js`, `scripts/publish-proposal.js`, `scripts/merge-proposal.js` - proposal lifecycle
- `scripts/render-proposal.js` - preview presenters (default) and dataset entries (`--dataset`)
- `scripts/check-workspace.js` - Confirms the VEuPathDatasets checkout and prepares `.curation/`
