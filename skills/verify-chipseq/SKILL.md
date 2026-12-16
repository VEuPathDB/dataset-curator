---
name: verify-chipseq
description: Data loading team - verify a merged ChIP-seq proposal (histone modification, TF binding, MNase, FAIRE or DNase) before it loads. Claims it, runs validate-proposal (short-read platform, assay strategy and at least 50 Mb per sample from the SRA snapshot, sample labels, runs and input pairing across samplesheet, annotations and STF, the dataset entry's experimentType and derived props, study-wrangler STF validation, optional build fitness) with the validation workspace the data loader names, posts the report on the ticket, reviews warnings, input pairing and presenter text with the user, prepares the manual delivery with prepare-delivery (settling organisms, writing final/, fromProvider/ and the STF corpus files), then mark-ready or request-revision
---

# Verify a ChIP-seq Proposal

Follow [the verification procedure](resources/verify-procedure.md) step by
step. This page adds what is specific to ChIP-seq. The automated parts are
`validate-proposal.js` and `prepare-delivery.js`; the judgment part is yours
and the user's.

## Workspace

This type's directory under the validation root is `chipseq-validation/`.

## Validate

The validators check, from the proposal's SRA snapshot, that every curated
run is short-read (Illumina; MGI/DNBSEQ and Ion Torrent warn), its strategy is
one this type handles (others warn), and each curated sample has at least
50 Mb of bases. They then check sample labels, runs and input pairing across
the samplesheet, annotations and STF, the dataset entry's `experimentType`
and derived props, and study-wrangler STF validation.

The ChIP warnings in the report: an input no ChIP sample uses; a ChIP sample
without an input (for `histonemod`, no peaks are called for it); a run whose
strategy doesn't match `experimentType` (only inputs' runs may be `WGS`).
Per-sample depth is not a warning here: the library validator reports it as
an error.

Long-read (Nanopore, PacBio) or unknown platforms, depth below the floor and
consistency errors go back to the curator.

## Prepare the delivery

Besides `final/`, `fromProvider/` and `workspace/`, the delivery holds the
per-organism STF corpus files. prepare-delivery needs a due date on the
ticket's `Build NN` milestone: it picks the STF release month. ChIP-seq has no
preprocessing work area; preprocess in `workspace/`.

## Review with the user

- Every warning in the report (the text says what can go wrong).
- SRA runs still resolve (the validators read a proposal-time snapshot).
- Sample annotations read sensibly.
- Input pairing: each ChIP sample's input is the control the study meant.
- `experimentType` is right for the assay: `histonemod` (histone marks),
  `tfbinding` (a transcription factor), or `mnase`, `faire`, `dnase` for
  chromatin accessibility. Peaks are called only for `histonemod`, so a
  histone study set to anything else loses its peaks.
- The curator's notes on the ticket.
- Presenter text: `Proposals/<PROPOSAL>/curated/presenter.json` on
  `origin/master` (display name, summary, description, contacts).

Then decide, as the procedure says.
