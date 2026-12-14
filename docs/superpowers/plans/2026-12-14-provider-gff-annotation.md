# Plan: provider GFF annotation in verify-genome

Spec: `docs/superpowers/specs/2026-12-14-provider-gff-annotation-design.md`.
Code lives in `shared/scripts/` (synced into skills by `bin/sync-shared.js`).
First case: GCA_025948275.1 (MAKER GFF, GottschalkLab 2026-12-04).

Each task ends with its tests green (`yarn test`), `node bin/sync-shared.js --check`
and `node bin/skill-closure.js`.

## Tasks

1. **fetch: provider GFF and provenance.** `--providerGff`, `--providerSource`,
   `--providerProtein`, `--providerChecksums` on `genome-pipeline.js fetch`.
   The gff role records `origin: "provider"`, `source`, `url: null`; the
   record gets `annotationSource`. NCBI's GFF is not needed; when present,
   the record notes `ncbiGffIgnored`. The file is adopted in `fetch/` or
   copied in; a re-run with another sha256 refuses. `host:path` is refused.
   `verifyFetch`, `inputsOf` and `commands.js` read the new fields.
2. **Survey the real GFF.** Run fetch, survey and build on GCA_025948275.1.
   What it trips on sets tasks 3–5.
3. **Structure.** `providerDefault` ID policy; `unifyCdsIds` transform and its
   `cdsIdPerSegment` check; `idPrefixPresent` info; `gtfInput` error;
   `mapSeqids` (`reportSequenceName`) with its checks.
4. **Functional.** The source from `annotationOf()` (provider), not the
   accession; `functionalAttributes` in `recipe.json` (keys and level);
   `Ontology_term` through the GO class (aspect from OBO, `IEA`);
   `noFunctionalValues`; `gbProteinId` skipped without `protein_id`.
5. **Proposal side.** `amendment.js` accepts `provider`; entry sources use
   `files.gff.source` when there is no URL; validator
   `annotationSourceAgrees`; prepare-delivery checks the staged sha256 and
   `fromProvider/` takes the provider GFF.
6. **Skill text and version.** verify-genome `SKILL.md` (preprocess prompt for
   the GFF path, source and provider; the ask-before-revision step), the
   `docs/development.md` rows, a 6.5.0 bump.
7. **End to end on GCA_025948275.1.** Trial, functional, report, amendment
   PR (after the manifest gets its `annotation` block), validate and
   prepare-delivery.
