---
name: verify-proteomics
description: Data loading team - verify a merged proteomics proposal (quantitative mass spec profiles and/or mass spec peptides) before it loads. Claims it, fetches the staged supplement into the proposal's work area (proteomics.js fetch), describes every sheet with value ranges, logged guesses and boilerplate-description flags (inventory), confirms each entry's mapping with the data loader (map; quant proposed, peptide written by hand), converts each entry to its final/ files, running the build's MassSpecTransform for peptides (convert), runs validate-proposal against the rebuild branch (conversion findings, quant and peptide shapes, ApiCommonData's analysisConfig parser, reference strain), prepares the manual delivery with prepare-delivery, reviews it with the user, then mark-ready or request-revision
---

# Verify a Proteomics Proposal

Follow [the verification procedure](resources/verify-procedure.md) step by
step. This page adds what is specific to proteomics: preprocessing turns the
paper's supplement (a workbook or delimited file staged on dataStaging) into
each entry's `final/` files, with every choice confirmed by the data loader
and recorded.

A proposal holds every proteomics entry of one study, each one of:

- **Quant** (`quantitativeMassSpecProfiles`): one gene x sample `.tab` and an
  `analysisConfig.xml`.
- **Peptides** (`massSpecPreprocessedNoOrfs`): one `MassSpecTransform`
  output per sample, `<sampleId>.tab`.

The entries and their samples are in `curated/samples.json` on
`origin/master`. Verify maps the supplement onto those samples; it never adds
or renames one.

## Workspace

This type's directory under the validation root is `proteomics-validation/`.
Its `env.json` names the ApiCommonData repo and the build that installs it
(peptide conversion runs the build's `bin/parseSimpleMassSpec.pl`, and its
`lib/perl/ApiCommonData/Load/MassSpecTransform.pm` lists the subclasses),
plus `staging` and `manualDelivery` hosts. A build missing either file fails
convert with `massSpecTransform is missing: ...`: a workspace problem for the
data loader, not the curator.

The proposal's work area is
`<root>/proteomics-validation/proposals/<PROPOSAL>/preprocess/`.
`proteomics.js` derives it from `--workspace <root>`; never pass a work area
by hand.

Also ask the data loader for the rebuild branch (`rebuildRR`). fetch,
validate and prepare-delivery need it: the reference-strain check reads the
organisms from it, and validate-proposal reports an error without it.

## Order

1. Claim: `node scripts/start-verification.js <PROPOSAL>`.
2. Preprocess: fetch, inventory, map each entry, convert.
3. Validate with `--against`, prepare the delivery, review and decide, as the
   procedure says.

## Preprocess

### Fetch

```bash
node scripts/proteomics.js fetch <PROPOSAL> --workspace <root> --against origin/rebuildRR
```

Pulls every file the manifest's `staging` lists from `dataStaging/<PROPOSAL>/`
into `input/` (read-only), refusing any whose sha256 differs from the
proposal's, and writes `fetch.json`. A genome proposal on master naming one
of the organisms is reported: validation fails until that genome loads.
Re-fetching clears `inventory.json`; map and convert again after it.

### Inventory

```bash
node scripts/proteomics.js inventory <PROPOSAL> --workspace <root>
```

Describes every sheet of every fetched file (a CSV or TSV is one sheet) and
writes `inventory.json`. Show the user the whole summary:

- Per sheet: rows, the guessed header row (the first of the top 20 rows with
  no numbers and at least half the widest row filled), and per column its
  1-based number, header, value count and, for numeric columns, the range.
- **Logged guesses** after a range are hints from the range alone, never
  answers: `raw` (values over 100, or all integers), `log2?` (10 to 45),
  `log10?` (2 to 14), none otherwise. Ratios and Z-scores often get no guess
  or a wrong one. The paper and the data loader decide.
- **FLAG** lines: a description-like sheet (named like `desc`, `readme`,
  `about`, `info`, `legend`, `notes`) mentions a study size (`10-plex`,
  `16 samples`, `6 channels`) other than the proposal's sample count, and its
  text follows. This is how boilerplate copied from another study shows up
  (as in #242). Read it with the user: wrong text goes back to the curator
  (the summary) or is noted; it never changes the mapping by itself.

### Map

Each entry needs a confirmed mapping in `mapping/<class>__<name>.json`.
**The data loader confirms every choice before `--write`.** Show the evidence,
the sheet's inventory and its first rows; never write a mapping the data
loader has not agreed to, part by part.

#### Quant entries

```bash
node scripts/proteomics.js map <PROPOSAL> --workspace <root> --entry quantitativeMassSpecProfiles/<name>
```

Prints `{ mapping, evidence }`: a guess (the sheet with the most numeric
columns, a text ID column, each sample's column by its label or id in the
header, the shared header words as `measure`, `logged` when every mapped
column got the same guess). Go through each key with the data loader:

| Key | Meaning |
|---|---|
| `file`, `sheet` | Which supplement and tab (a delimited file's sheet is its file name) |
| `headerRow` | 1-based row of the header; data starts on the next row |
| `idColumn` | 1-based column of the gene or protein IDs |
| `level` | `gene`, or `protein-group` with `groupSeparator` (e.g. `;`) to split groups; each member becomes a row. An ID's own row (not split from a group) always wins, wherever it is; an ID only in groups takes its first group's values (`group-values`) |
| `idStrip` | optional regexes removed from each ID (e.g. `"\\.\\d+$"`, `"-p\\d+$"`) |
| `rowFilter` | optional `{ "column": n, "equals": "Pk" }`: keep only rows whose cell equals the text (an organism column, a "reverse/contaminant" flag) |
| `measure` | what the values are: raw intensity, reporter abundance, normalised, Z-score, ratio to a reference channel. One measure per entry; a second measure is a second entry |
| `logged` | `no`, `log2` or `log10`; always confirmed against the paper, never taken from the guess |
| `samples` | `[{ "sampleId", "column" }]`, exactly the entry's samples in `samples.json`, each a 1-based column |

Values are written as they are, not transformed; `logged` becomes the
analysisConfig's `isLogged`. **Blank cells are fine**: a blank value loads as
NA. A row blank in every mapped column is left out (`no-values` warning).

Save the confirmed mapping (the printed `mapping` object, edited) to a file in
the scratch directory and write it:

```bash
node scripts/proteomics.js map <PROPOSAL> --workspace <root> --entry quantitativeMassSpecProfiles/<name> --write --from <mapping.json>
```

`--write` refuses a mapping whose samples differ from the entry's, or naming
a file fetch did not pull, and records the input's sha256.

#### Peptide entries

map proposes nothing for peptides: write the mapping by hand with the data
loader, then `--write --from` it as above (`--entry
massSpecPreprocessedNoOrfs/<name>`). Its shape, columns **1-based** (convert
writes them 0-based for MassSpecTransform):

```json
{
  "file": "<staged file>",
  "sheet": "<tab name>",
  "class": "ApiCommonData::Load::MassSpecTransform",
  "skipLines": 0,
  "headerRegex": "^Sequence\\t",
  "delimiter": "\t",
  "proteinIdColumn": 3,
  "peptideSequenceColumn": 1,
  "geneSourceIdColumn": 4,
  "peptideIonScoreColumn": 6,
  "trimPeptideRegex": "^\\w\\.|\\.\\w$",
  "samples": [
    { "sampleId": "<id>", "peptideSpectrumColumn": 7 },
    { "sampleId": "<id>", "peptideSpectrumColumn": 8 }
  ]
}
```

- `class`: `ApiCommonData::Load::MassSpecTransform` or one of its subclasses
  declared in the build's `MassSpecTransform.pm` (list them with
  `grep -n '^package' <build>/lib/perl/ApiCommonData/Load/MassSpecTransform.pm`).
  Pick the one whose reading of rows fits the sheet (modification symbols,
  protein groups, trimming); read the subclass with the data loader.
- `skipLines` and `headerRegex`: the sheet is extracted to TSV and every
  remaining line is read as data. Skip any title rows with `skipLines`, and
  give a `headerRegex` matching the header line, or the header is read as a
  protein. With no `headerRegex` none is matched.
- `delimiter`: always a tab.
- `proteinIdColumn`, `peptideSequenceColumn` required;
  `geneSourceIdColumn`, `peptideIonScoreColumn`, `trimPeptideRegex` optional.
- `samples`: **one sample per `peptideSpectrumColumn`**, exactly the entry's
  samples. Each becomes its own `<sampleId>.tab`. A sheet with one spectrum
  count column is one sample; per-sample spectrum columns (as #242 tab B) are
  one sample each.

**A sheet no subclass can read needs a new MassSpecTransform subclass**: a
Perl change in ApiCommonData, outside this skill. convert stops with
`... needs a new MassSpecTransform subclass in ApiCommonData`. Never write
Perl or edit the build. Stop, tell the data loader what the sheet needs, and
either request a revision (the curator drops or replaces the entry) or hold
the proposal at `Preprocessing` until the subclass is in the build, then
validate against a refreshed build (`--refresh`).

### Convert

```bash
node scripts/proteomics.js convert <PROPOSAL> --workspace <root> [--entry <class>/<name>]
```

Converts every entry (or one) by its mapping into `final/<class>__<name>/`,
with the extracted sheet, mapping and props in `workspace/<class>__<name>/`,
and records it in `convert.json`. Quant needs no tools; peptides run
`parseSimpleMassSpec.pl` once per sample. It refuses a mapping confirmed
against another fetch (`map` again). It prints each finding and the counts
(quant: IDs and rows filtered out; peptides: proteins per sample and the
ApiCommonData sha), and exits 1 on an error. Explain each finding:

- `no-rows` (error): the tab has no data rows; check the sheet, header row,
  ID column and row filter.
- `duplicate-id` (warning): IDs with more than one row of their own after
  stripping; the first kept. Many suggest the wrong ID column or `idStrip`.
- `group-values` (warning): IDs with no row of their own, carrying the
  values of the first protein group naming them. Confirm with the data
  loader that group values are acceptable for them.
- `no-values` (warning): rows blank in every mapped column, left out.
- `na-blanked` (info): the count of NA-like cells (`NA`, `NaN`, `#N/A`,
  `Inf`, `-Inf`, any case) written as blanks, which load as NA.
- `no-proteins` (error): MassSpecTransform wrote no proteins for a sample;
  check class, `skipLines`, `headerRegex` and columns.
- `cells-flattened` (info): cells with tabs or newlines had them replaced by
  spaces in the extracted TSV.

A changed mapping means `map --write` again, then convert again.

## Validate

```bash
node scripts/validate-proposal.js --workspace <root> --against origin/rebuildRR <PROPOSAL>
```

The validators: `converted` (every entry converted from the current fetch
and mapping, with its findings carried), `quantShape` (each quant tab has
`ID` then exactly the entry's samples, unique non-empty IDs, numeric or blank
values), `peptideShape` (one `<sampleId>.tab` per sample, each with a
protein, nothing else), `analysisConfig` (ApiCommonData's parser reads one
`QuantitativeProteomicsAnalysis` step for the entry's tab, with `isLogged`
as mapped), and `referenceStrain` (each organism is its species' reference
strain on the rebuild branch, or in a pending genome proposal's record).
Without `--against` the reference-strain check is an error.

## Review with the user

- The inventory flags and any description text that does not fit the study.
- Each mapping: sheet, IDs and level, row filter, measure, logged and base,
  sample columns; for peptides the class and the header handling.
- Every convert finding, with its samples, and the counts against the sheet's
  rows (a quant tab far smaller than the sheet means a filter or ID problem).
- A few rows of each `final/` tab beside the same rows of the sheet.

## Prepare the delivery

```bash
node scripts/prepare-delivery.js --workspace <root> --against origin/rebuildRR <PROPOSAL>
```

Per entry, `final/` holds the quant `.tab` and `analysisConfig.xml`, or one
peptide `.tab` per sample; `workspace/` beside it the extracted sheet, the
mapping, the props files and `convert.json`: the recipe that, rerun against
`fromProvider/`, reproduces `final/`. Every entry's `fromProvider/` holds
all of the proposal's staged supplements, copied from `input/`, not only
the one it was converted from. prepare-delivery refuses a work area
changed since validation, or an entry whose convert recorded an error.
`delivery.json` records the conversion's, input's and mapping's sha256s and,
for peptides, the ApiCommonData sha.

## After mark-ready

mark-ready removes `proposals/<PROPOSAL>/`, the work area with it.

## Retrofitting #242, #243 and #306

VEuPathDB/VEuPathDatasets#242, #243 and #306 were hand-curated before these
skills; their draft PRs (#244, #307) wrote presenters straight onto
`rebuild02`. Once the curator has re-proposed them with propose-proteomics
(`MSV000101814` for #242 and #243 together, attached to #242; #306 attached
to #306) and the proposal PR is merged, verify them here like any proposal:

- Take the preprocessing decisions in the tickets' comments as the starting
  point for each mapping, but confirm each again with the data loader; the
  recorded mapping replaces the comments.
- #242: the description tab's text belongs to another study (inventory
  flags it); tab B is the peptide entry, one sample per spectrum column.
- #306: the paper and repository named the wrong species; check the
  organism in `samples.json` is the one the curator confirmed.
- Close #244 and #307 in favour of the load PR load-proposals opens; never
  merge them.

## Rules

- Never write a mapping without the data loader confirming each choice.
- Never take a logged guess as the answer.
- Never write or edit Perl, or edit the build; a new subclass is a stop.
- Never validate without `--against origin/rebuildRR`.
- Never edit `input/`, `final/` or `convert.json` by hand.
