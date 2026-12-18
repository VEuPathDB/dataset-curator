# Proteomics: dataset type, propose-proteomics, verify-proteomics

## Intent

Proteomics proposals are hand-curated today (VEuPathDatasets #242, #243, #306): the ticket body stands in for a
manifest, presenter and dataset XML are drafted by hand straight against `rebuild02` (#244, #307), and the
preprocessing decisions live in ticket comments. We want proteomics to follow the same propose → verify → load
flow as the other types, so that the decisions are recorded, checked and reproducible.

The work is concentrated in preprocessing: every paper's supplementary workbook is laid out differently, and the
data loader has to decide which tab, which values, which rows and which samples to use. The skills make those
decisions explicit, evidence-backed and confirmed by a human, and record them.

## Scope

Two flavours, both from publication supplements (MassIVE or PRIDE hold the accession; the data comes from the paper):

- **Mass spec peptides** (dataset class `massSpecPreprocessedNoOrfs`), with or without post-translational
  modifications (`hasPTMs`). Shaped by ApiCommonData's `MassSpecTransform`.
- **Quantitative proteomics** (`quantitativeMassSpecProfiles`): a gene × sample tab of protein expression values.

One paper often yields both (#242: TMT quant, TMT peptides, and LFQ quant from one workbook).

## Goals

- `dataset-types/proteomics` type module: the contract for a proteomics proposal.
- `propose-proteomics` skill: writes a proposal to master, opens the PR and ticket.
- `verify-proteomics` skill: turns the staged supplement into `final/`, records how, validates, marks ready.
- `load-proposals` renders proteomics presenters and dataset entries (via the type module).
- #306 (quant) and #242 tab B (peptides, with modifications) pass end to end as acceptance.

## Non-goals

- Sharing anything with bulk RNA-seq or other expression types. Quant proteomics stands alone.
- Running searches or reprocessing raw files. Published results only.
- Checking peptide sequences against proteins, or checking gene IDs (prefixes, resolution rates). Accession
  prefixes often have nothing to do with the organism; ID mapping is the loader's concern.
- Writing new `MassSpecTransform` subclasses (Perl in ApiCommonData).
- Thermal proteome profiling or any other proteomics type without a VEuPathDB dataset class.

## Anti-goals

- Replacing `MassSpecTransform` with a JS reimplementation. Reproducibility comes from rerunning the same script.
- Hand-written manifests becoming the de facto schema (why the type module comes first).
- Silently guessing what a value column means (logged or not, which base, ratio or abundance).

## Decisions

### One proposal per study

A proposal holds every proteomics dataset from one study: any mix of quant and peptide entries in
`curated/datasets.json`, each with its own `datasetClass` and presenter. The existing multi-entry mechanism
(`datasetsOf`, as the DNA-seq split uses) already supports this. Proposal id is the accession (`MSV…`, `PXD…`).

### Organism gate

- `organism-rules.js`: `proteomics: { new: false }` — the organism is in the dataset XML on the rebuild branch, or a
  genome proposal for it is pending.
- The organism must be the **reference strain of its species** (`isReferenceStrain`, via
  `referenceStrainFor()` in `lib/project-organisms.js`). For a pending genome, read the flag from the pending
  proposal's organism record, as the organism cross-check already reads pending organisms.
- A proposal may span organisms (no `max`, as bulk RNA-seq). Each entry names exactly one organism, since workflows
  are organism-specific; the reference-strain check and samples are per entry.
- No other organism checks.

### propose-proteomics

Curator supplies the paper and the MassIVE/PRIDE accession. The skill:

- fetches repository metadata (useful, not trusted: #306's paper and PRIDE both named the wrong species),
- records samples, contacts, paper and accessions,
- chooses the entries (quant and/or peptide; PTMs or not) with the curator,
- stages the supplement on dataStaging under a directory named for the proposal
  (`yew:/veupath/dataStaging/<accession>/`, with sha256),
- writes `Proposals/<id>/`, opens the PR and the ticket, like the other propose skills.

It does not decide tabs, columns or values; that is verify's job.

### verify-proteomics

Follows `verify-functional-update`'s shape. Steps:

1. **claim** the proposal.
2. **fetch** the staged supplement into the work area (`fromProvider/`).
3. **inventory** the workbook: tabs, columns, row counts, value ranges, the description tab (flagging text that
   reads as boilerplate from another study, as in #242).
4. **map**, per entry, proposing each choice with evidence and confirming it with the data loader:
   - *Peptide*: which tab; column numbers for protein ID, peptide sequence, gene ID, spectrum count, ion score;
     skip lines, delimiter, header regex, trim regex; the `MassSpecTransform` subclass; for PTMs, the reported and
     ignored modification symbols.
   - *Quant*: which measure (raw intensity, reporter abundance, normalised, Z-score, ratio to a reference channel);
     logged or not and in which base (inferred from value ranges, always confirmed); protein-group or gene level
     (split groups); row filter (e.g. organism column `Pk` only); which channels/samples to keep and their mapping
     to the proposal's samples.
5. **convert**:
   - *Peptide*: extract the tab to delimited text, run `MassSpecTransform` from the validation workspace's
     ApiCommonData build, output peptide `.tab` files.
   - *Quant*: extract the chosen columns and rows into a gene × sample `.tab`. No `MassSpecTransform`.
6. **validate-proposal**: organism gate, `final/` shapes, sample columns match the proposal's samples, the recipe
   is complete, build fitness (as other types).
7. **prepare-delivery** and review with the user, then **mark-ready** or **request-revision**.

Tooling: `resolveApiCommonData()` (`lib/tools/apicommondata.js`) supplies perl, `lib/perl` and the ApiCommonData sha
from the validation workspace's `env.json`. Add a check that the build contains `MassSpecTransform.pm` and its
driver, so a stale workspace fails with a clear message.

A paper whose layout needs a new `MassSpecTransform` subclass: the skill stops and reports it (a Perl change in
ApiCommonData). It does not write Perl.

### Delivery layout

The existing three directories (`prepare-delivery`, `lib/delivery-ops.js`):

- `fromProvider/` — permanent: the staged supplement and anything from the publication/ticket worth keeping.
- `workspace/` — everything in between and the full recipe: extracted sheets and how they were extracted, the
  confirmed mapping per entry, `MassSpecTransform` settings and subclass, the ApiCommonData sha, quant before and
  after reshaping. Rerunning the recipe against `fromProvider/` reproduces `final/`.
- `final/` — only what the workflow consumes: peptide `.tab` files and the quant profile `.tab`, per entry.

### Samples

- Propose records each entry's samples from the paper as curator-confirmed labels. Verify maps the workbook onto
  that list; it does not add or rename samples.
- Peptide entries have samples too: the massSpec workflow reads every `.tab` in the entry's `final/`, and **each
  peptide file is one sample**. A study may have several.
- How a supplement's peptide table divides into samples (per-sample tabs, per-sample spectrum/intensity columns as
  in #242 tab B, or one sample only) is unverified and varies by paper. It is part of verify's per-entry mapping;
  check it against #242 before fixing the convert step's shape.

### Quant final/ (call made in writing up; check)

One profile set per quant entry: one measure, one gene × sample `.tab`. Values are written as chosen, not
transformed; "logged" is recorded as the presenter's `isLogged` (and the base noted in `workspace/`). A second measure
from the same tab is a second entry.

## Approaches considered

- **A. Type module, then propose, then verify, as stacked PRs, one release (chosen).** The type module is the
  contract both skills and `load-proposals` depend on; landing it first keeps the manifest shape deliberate. Like
  the SRA stack (#71, #72, #76): only the last PR bumps the version.
- **B. Verify first over hand-written manifests.** Unblocks the three live tickets sooner, but hand-written
  manifests would become the schema propose-proteomics later has to match.
- **C. Separate quant and peptide types.** Ruled out by one proposal per study.

## Existing tickets

#242, #243, #306 are re-proposed through `propose-proteomics` as we go, **attached to their existing tickets**:
propose-proteomics takes an existing ticket number and uses it instead of opening one (the other propose skills
lack this path). #242 and #243 share accession MSV000101814, so they become one proposal; it attaches to one
ticket and links the other. Their draft PRs (#244, #307) are closed in favour of normal load PRs.

## Follow-up (outside this work)

Audit the organism gate: confirm "pending" means a genome proposed for the same release, not any open genome
proposal. DNA-seq's `pending: 'refuse'` stays (gene CNV needs orthomcl paralogs).

## Left to the builder

- Module layout inside `dataset-types/proteomics/`, file and function names.
- Curated file shapes (`curated/` JSON) beyond what the decisions above require.
- Workbook reading library (xlsx/xlsm without running macros).
- Presenter and dataset XML property details, taken from `classes.xml` and the drafts in #244/#307.
- Heuristics for inferring logged values and boilerplate descriptions.
