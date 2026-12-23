# Step 5: Write the Proposal and Preview

## What write-proposal.js does

1. Finds the VEuPathDatasets checkout it is run from.
2. Reads contact IDs from `allContacts.xml` and validates the primary and
   additional contacts exist. Unknown IDs fail here, before anything is written.
3. Builds the proposal in a staging directory: `inputs/`, `curated/` and
   `manifest.json`. Input files keep their names.
4. Derives `curated/presenter.json` from the inputs, applies the curator's
   `--overrides`, and checks that every required field is filled. For this
   dataset type the required fields are: `displayName`, `summary` and `description`.
   `shortDisplayName` is the organism abbreviation. `shortAttribution` is
   `Surname et al. YEAR` from the first of `pubmedIds`, else `Submitter, YEAR`.
   `displayName` is plain text: never put HTML tags in it (no `<i>` around species names, no `<br>`); the script refuses one that has them. `summary` and `description` may use HTML.
5. Does a trial render, and only then replaces `Proposals/<accession>/`. If
   any check fails, the existing proposal is left untouched.
6. Records the curator's git `user.email` and the plugin version.

`--rebuild-branch <rebuildNN>` is required. Ask the curator for it; never guess.
Organisms are checked against `origin/<rebuildNN>` and pending genome proposals
against `origin/master`; errors name `origin/rebuildNN`. Relay every `Warning:`
line to the curator verbatim.

## The organism

`--organism` is the *proposed* abbreviation. Convention: `<g><sp><Strain>`: genus initial plus the first three letters of the species,
lowercase, then the strain with `.` replaced by `-` and spaces by `_`
(*Plasmodium falciparum* 3D7 is `pfal3D7`; *Botrytis cinerea* B05.10 is
`bcinB05-10`). Letters, digits, `.`, `_` and `-` are allowed, starting with a
letter or digit. Off-convention is a warning now, and Phase 2 stops on it.

The manifest records it in `organisms` (schemaVersion 4):

```json
"organisms": [
  { "proposedOrganismAbbrev": "<abbrev>", "source": "new", "project": "<project>",
    "species": "…", "strain": "…", "ncbiTaxonId": "…" }
]
```

`species`, `strain` and `ncbiTaxonId` come from the assembly report. The strain
falls back to the report's isolate, with a warning. Correct any of them in the
overrides:

```json
{ "organism": { "species": "…", "strain": "…", "ncbiTaxonId": "…" } }
```

An abbreviation that already exists in any project, or whose taxon and strain
are already loaded or proposed, is refused: the organism is redundant or the
abbreviation is wrong. Ask the curator which. Phase 2 settles the final
abbreviation, which may differ from the proposal.

An annotated genome whose species is a core organism in `OrthoMCL.xml` on the
rebuild branch prints a warning, and the proposal is still written. Loading it
replaces the core organism, which only a build with a full rebuild can do. Have
the curator ask the data loading team which build that is before publishing
with `--build` (Step 6).

`presenter.json` is the complete record of the presenter: names, attribution,
summary, description, methodology, PubMed IDs, links and the injector props
chosen for this dataset. Phase 2 renders the XML from it and the manifest
alone. Site-wide injector defaults and the build number are filled in at load
time, so they are not frozen into the proposal.

For a new proposal the manifest has no `ticket` yet; Step 6 adds it. For an update, the ticket recorded on master is carried forward.

## The annotation source

The manifest records where the gene models come from in `annotation`:

```json
{ "source": "genbank" }
{ "source": "none" }
{ "source": "provider", "provider": "JGI", "version": "2024-03",
  "functionalProvider": "Smith lab", "functionalVersion": "v2",
  "note": "Downloaded from https://zenodo.org/records/1234567" }
```

The default comes from the NCBI assembly report: `genbank` if it has
`annotation_info`, else `none`. The curator sets it in the overrides. A
provider annotation must list its files in `staging`, or the manifest is
invalid:

```json
{
  "annotation": {
    "source": "provider", "provider": "JGI", "version": "2024-03",
    "functionalProvider": "Smith lab", "functionalVersion": "v2",
    "note": "Downloaded from https://zenodo.org/records/1234567"
  },
  "staging": [{ "path": "Tfak_ST-1.gff3" }]
}
```

Paths are relative to `yew:/veupath/dataStaging/<PROPOSAL>/`. This skill does
not check or upload the files; preprocessing pulls and checks them.

When a file has a public, stable download URL (a Zenodo or Figshare record, a
journal supplement), list it by URL instead, and it need not go to dataStaging:
preprocessing downloads it. Give the file's own download URL, not a landing
page, and its checksum when the site publishes one:

```json
"staging": [
  { "url": "https://zenodo.org/records/1234567/files/Tfak_ST-1.gff3", "md5": "<md5 the record lists>" },
  { "path": "Tfak_ST-1_proteins.fasta" }
]
```

`path` is filled in from the URL's file name. A `url` entry needs a provider
annotation, and `sha256` and `md5` are optional; the verification refuses a
downloaded file whose checksum differs.

### Provenance of a provider annotation

The data loading team needs to know where a provider annotation came from, and
only the curator can judge that. Ask the curator for each field as an open
question, with no default answer:

| Field | Means | Required |
|---|---|---|
| `provider` | Structural annotation source: who made the gene models | yes |
| `version` | Structural annotation version: `v1`, a year, a date | yes |
| `functionalProvider` | Functional annotation source: who assigned product names, GO terms, EC numbers | yes |
| `functionalVersion` | Functional annotation version | yes |
| `note` | Anything worth adding, such as the Zenodo or Figshare URL the files were downloaded from | no |

Never derive these from the assembly report or from each other. A provider GFF
is often made by a different group than the assembly's submitter, sometimes
years after the assembly was released, and its functional annotation may come
from another source or version than its gene models. The report's
`assembly_info.submitter` and `assembly_info.release_date` may be mentioned to
the curator as background about the assembly, never offered as the answer. If
the curator doesn't know an answer, stop until they have it from the data
provider.

`write-proposal.js` refuses a provider annotation without `functionalProvider`
and `functionalVersion`, and refuses one of them without the other. A manifest
written before 4.2.0 may lack them; re-writing that proposal needs them.

They are recorded in the presenter's history row and listed in the ticket:

```xml
<history buildNumber="NN"
         genomeSource="INSDC" genomeVersion="GCA_…"
         annotationSource="JGI" annotationVersion="2024-03"
         functionalAnnotationSource="Smith lab" functionalAnnotationVersion="v2">Downloaded from https://zenodo.org/records/1234567</history>
```

`genbank` without GenBank annotation in the report is refused. `provider` over
GenBank annotation prints a warning; relay it to the curator. Overriding
`isAnnotatedGenome` directly is refused. A provider annotation and `staging` are
kept on later re-writes unless the overrides change them; `genbank` and `none`
are re-derived from the report each run, so keep an explicit
`"annotation": { "source": "none" }` in the overrides file. Switching away from
a provider annotation leaves its `staging` in place, with a warning; add
`"staging": []` to the overrides to drop it. The ticket label is set only when
the ticket is created, so after switching between `none` and an annotated
source, change the label on the ticket by hand.

| Source | Ticket label | Display name | Injector |
|---|---|---|---|
| `genbank` | genome & annotation | Genome Sequence and Annotation | `AnnotatedGenome` |
| `provider` | genome & annotation | Genome Sequence and Annotation; history names the structural and functional sources and versions, and the note | `AnnotatedGenome` |
| `none` | genome sequence | Genome Sequence | `UnannotatedGenome`, no injector props |

## Preview

```bash
node scripts/render-proposal.js Proposals/<ACCESSION>
```

This runs the same renderer `load-proposals` will run later, on the same
`presenter.json`. What the curator approves here is what loads.

If `presenter.json` sets an injector prop the renderer has no default for, the
preview prints `Warning: injector props not in defaults: ...` on stderr. Treat
it as a typo check: fix the key name in the overrides and re-run.

## Curator edits go in overrides, not XML or presenter.json

If the curator wants different text, or a required field is missing, create
`.curation/tmp/overrides.json` with any of these keys, re-run
`write-proposal.js` adding `--overrides .curation/tmp/overrides.json`,
and preview again:

```json
{
  "presenter": {
    "displayName": "…",
    "shortDisplayName": "…",
    "shortAttribution": "…",
    "summary": "…",
    "description": "…",
    "methodology": "…",
    "pubmedIds": ["12345678"],
    "injectorProps": { "isCurated": "true" }
  }
}
```

Omit keys you do not want to override. These values are plain text, not
pre-escaped XML: write `Doe & Smith`, not `Doe &amp; Smith` - the renderer
escapes it for you. Unknown keys are refused, so a misspelled field name
fails loudly instead of doing nothing. Never edit the rendered XML or
`presenter.json` by hand; `write-proposal.js` rewrites the proposal directory
on every run. It creates `curated/datasets.json`, empty until preprocessing
fills it; a re-write keeps preprocessing's entries and the constants in
`curated/organism.json`.

## The organism record

`curated/organism.json` holds the organism facts Phase 2 renders the
`organism` dataset and the organism file from:

| Field | From |
|---|---|
| `organismFullName` | NCBI scientific name; `<species> <strain>` when the taxon is the species itself |
| `organismNameForFiles`, `strainAbbrev` | species and strain |
| `speciesNcbiTaxonId` | the taxonomy report |
| `hasTemporaryNcbiTaxonId` | `true` when the strain has no taxon of its own; Phase 2 assigns the id |
| `genomeSource`, `genomeVersion` | GenBank or RefSeq; the assembly release date |
| `isAnnotatedGenome`, `taxonFilterForNRProteinsAlignedToGenome` | follows `annotation.source` (not `none`), set through `annotation` rather than the field; the genus |
| `isReferenceStrain`, `referenceStrainOrganismAbbrev` | the species' reference strain in `<Project>.xml` on the rebuild branch, if any |
| `familyRepOrganismAbbrev` | the family representative listing the most specific taxon of the lineage |

`checkedAgainst` names the rebuild branch the last two were decided on; Phase 2
rechecks them. Project defaults (`maxIntronSize`, `isCore`, ...) and anything
named after the abbreviation are left to Phase 2. Correct any field under
`"organism"` in the overrides, e.g. `{ "organism": { "familyRepOrganismAbbrev": "fgraPH-1" } }`.

## Presenter name

`<organismAbbrev>_primary_genome_RSRC`, taken from the manifest. If it collides
with an existing presenter, `load-proposals` will refuse later; check now:

```bash
grep -c 'name="<ORGANISM_ABBREV>_primary_genome_RSRC"' Model/lib/xml/datasetPresenters/<PROJECT>.xml
```
Expected: `0`.
