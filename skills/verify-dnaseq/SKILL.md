---
name: verify-dnaseq
description: Data loading team - verify a merged DNA-seq (isolate WGS) proposal before it loads. Claims it, splits a proposal over 100 samples into numbered entries by pull request (amend-proposal, publish-proposal, merge-proposal), runs validate-proposal (short-read platform, WGS strategy and at least 100 Mb per sample from the SRA snapshot, sample labels and runs across samplesheet, annotations and STF, the dataset entry's rules, study-wrangler STF validation, optional build fitness) with the validation workspace the data loader names, posts the report on the ticket, reviews warnings, ploidy and presenter text with the user, prepares the manual delivery with prepare-delivery (settling organisms, writing final/, fromProvider/ and the STF corpus files), then mark-ready or request-revision
---

# Verify a DNA-seq Proposal

Follow [the verification procedure](resources/verify-procedure.md) step by
step. This page adds what is specific to DNA-seq. The automated parts are
`validate-proposal.js` and `prepare-delivery.js`; the judgment part is yours
and the user's.

## Workspace

This type's directory under the validation root is `dnaseq-validation/`.

## Split a large proposal

A proposal over 100 curated samples loads as k = ceil(n / 100) datasets
`<base>_1` … `<base>_k` of balanced size. Validate refuses it until it is
split. Amend it by pull request, as verify-genome does:

```bash
node scripts/start-proposal.js <ACCESSION> --type dnaseq
node scripts/amend-proposal.js <PROPOSAL>
node scripts/publish-proposal.js <PROPOSAL>
node scripts/merge-proposal.js <PROPOSAL>
```

start-proposal must report `update` mode. If it refuses because
`proposal/<PROPOSAL>` still exists (merged branches are kept), confirm with
the user that its pull request merged, then run the delete commands it prints.

DNA-seq amends need no `--workspace`. amend-proposal writes the numbered
entries to `curated/datasets.json` and which samples each holds to
`curated/dataset-samples.json`; an old-shape proposal (`curated/dataset.json`)
is converted to `datasets.json` on the way. It prints `Split of <base>: k
datasets`, each entry with its sample count, then the diff against master: review them with the user before
publishing, and merge only when the user says the pull request was reviewed.
A re-run recomputes the split from the current samples (or rejoins a proposal
that fell to 100 or fewer); an unchanged proposal gives no diff. A revision
whose one entry is named as master's `<base>_<i>` is refused: the curator
re-runs write-proposal with `"name": "<base>"`.

## Validate

The validators check, from the proposal's SRA snapshot, that every curated
run is short-read (Illumina; MGI/DNBSEQ and Ion Torrent warn), its strategy is
WGS (Targeted-Capture and other strategies warn), and each curated sample has
at least 100 Mb of bases. They then check sample labels and runs across the
samplesheet, annotations and STF, the dataset entry's rules (`ploidy` stays
`$$ploidy$$`), and study-wrangler STF validation.

Long-read (Nanopore, PacBio) or unknown platforms, depth below the floor and
consistency errors go back to the curator.

## Prepare the delivery

Besides `final/`, `fromProvider/` and `workspace/`, the delivery holds the
per-organism STF corpus files. prepare-delivery needs a due date on the
ticket's `Build NN` milestone: it picks the STF release month. DNA-seq has no
preprocessing work area; preprocess in `workspace/`. A split proposal gets one
dataset per entry, each with its own samples' samplesheet, and one STF corpus
per organism under `<org>_<base>_dnaseqExperiment_RSRC`.

## Review with the user

- Every warning in the report (the text says what can go wrong). A
  Targeted-Capture warning means host reads may dominate and the pipeline may
  drop samples under its on-target fraction: confirm the curator meant it.
- SRA runs still resolve (the validators read a proposal-time snapshot).
- Sample annotations read sensibly.
- A split: the entries and their sample counts (amend-proposal's output). At
  load they share one presenter, `<org>_<base>_(.*)_dnaseqExperiment_RSRC`.
- Ploidy: the organism file on the rebuild branch defines a `ploidy`
  constant, or the loader will pass `--ploidy <abbrev>=<N>` at load. Note
  which in the mark-ready note.
- The curator's notes on the ticket.
- Presenter text: `Proposals/<PROPOSAL>/curated/presenter.json` on
  `origin/master` (display name, summary, description, contacts).

Then decide, as the procedure says.

## Rules

- The shared procedure says never push. The one exception: the split's
  publish-proposal and merge-proposal push only `proposal/<PROPOSAL>`.
