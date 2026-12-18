# Proteomics Type Module Implementation Plan (PR 1 of 3)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the `proteomics` dataset type: a multi-entry, multi-presenter proposal (quant and peptide entries) that `write-proposal.js`, `render-proposal.js`, build fitness and `load-proposals` handle end to end.

**Architecture:** Two shared-contract extensions come first, each optional so every existing type is untouched: `renderPresenters` (several presenters per proposal) and `deriveEntries` (a non-single-entry type that decides its entries in Phase 1 rather than from preprocessing). Then `dataset-types/proteomics.js` plus `dataset-types/proteomics/` implement the contract, with a reference-strain organism gate.

**Tech Stack:** Node.js ESM, `node:test`, zero dependencies; shared files synced into skills by `bin/sync-shared.js`.

**Spec:** `docs/superpowers/specs/2026-12-16-proteomics-design.md`

**Later plans:** PR 2 `propose-proteomics` skill (including attach-to-existing-ticket); PR 3 `verify-proteomics` (fetch, inventory, map, convert, delivery). Write each after the previous PR merges. Note for PR 3: `quantitativeMassSpecProfiles` unpacks `final/analysisConfig.xml` (classes.xml), so quant `final/` holds that file as well as the profile `.tab`.

## Global Constraints

- Branch `feature/proteomics-type-module` off `main` (or stacked on `feature/proteomics-design`); never commit to `main`. In a fresh worktree run `yarn install` (no husky hook) or `yarn sync-shared` before committing.
- Dataset classes: `quantitativeMassSpecProfiles` (dataset name `${organismAbbrev}_quantitativeMassSpec_${name}_RSRC`, props `name`, `version`, `hasTimeSeries`) and `massSpecPreprocessedNoOrfs` (dataset name `${organismAbbrev}_massSpec_${name}_RSRC`, props `name`, `version`, `genomeVersion`, `fileNameRegex`).
- Injectors: quant `org.apidb.apicommon.model.datasetInjector.QuantitativeProteomicsNonRatio`; peptide `org.apidb.apicommon.model.datasetInjector.ProteinExpressionMassSpec`. Peptide `fileNameRegex` default `\.tab$`; injector prop `hasPTMs` (`'true'`/`'false'`). Quant injector prop `isLogged` (`'0'`/`'1'`). Check the remaining injector props against ApiCommonModel's injector classes and the drafts described in VEuPathDatasets #242/#306.
- Organism rule: `proteomics: { new: false, referenceStrain: true }`. No `max`. Each entry names exactly one organism.
- No gene-ID, accession-prefix or peptide-sequence checks anywhere.
- One proposal per study; proposal id is the accession.
- Load type modules only through `loadDatasetType`; static facts in `meta.js`.
- Tests: run the task's test file plus `tests/import-graph.test.js`; full `yarn test` only at the last task.
- No version bump in this PR (stacked: only PR 3 bumps).

## Review Focus

1. A proposal with only peptide entries, or only quant entries, renders and loads (no assumption both exist) — Task 5 test.
2. Two entries with the same `name` but different classes produce distinct dataset and presenter names, and two entries with the same class and name are refused — Task 4 test.
3. An entry naming an organism not in the manifest's `organisms` is refused with the entry named — Task 4 test.
4. A pending (genome-proposal) organism whose `curated/organism.json` says `isReferenceStrain: "false"` is refused at write; `"true"` passes with the existing pending warning — Task 3 test.
5. Existing single-presenter types are byte-identical in `render-proposal.js` output and load commits after the contract change — Task 1 regression test (`tests/regression-goldens.test.js` must stay green).

---

### Task 1: `renderPresenters` contract extension

**Files:**
- Modify: `shared/scripts/dataset-types/_common.js` (new helper)
- Modify: `shared/scripts/render-proposal.js:57-66`
- Modify: `shared/scripts/lib/proposal-ops.js:521`
- Modify: `shared/scripts/lib/load-ops.js:405-459`
- Modify: `docs/development.md` (Dataset-type contract table: add `renderPresenters` row; amend `presenterNames` "one presenter" wording)
- Test: `tests/render-proposal.test.js`, `tests/load-ops.test.js`

**Interfaces:**
- Produces: `renderedPresenters(datasetType, dir, { build }) -> string[]` in `_common.js`: `datasetType.renderPresenters?.(dir, { build }) ?? [datasetType.renderPresenter(dir, { build })]`; `[]` when `amendsPresenters`.
- Contract: optional `renderPresenters(dir, { build }) -> string[]`, one XML per presenter, in `presenterNames(dir)` order. A type exports `renderPresenter` or `renderPresenters`, not both.

- [ ] **Step 1: Write failing tests** — with a fake type exporting `renderPresenters` returning two presenters `A_RSRC`, `B_RSRC`: `render-proposal.js presenter` prints both separated by a blank line; load inserts both into the presenter file and the commit subject names both (`add A_RSRC B_RSRC to <project>`); a load where `B_RSRC` already exists refuses naming `B_RSRC`. A fake exporting both functions is refused by `renderedPresenters` with `exports both renderPresenter and renderPresenters`.
- [ ] **Step 2: Run** `node --test tests/render-proposal.test.js tests/load-ops.test.js` — expect the new tests to FAIL.
- [ ] **Step 3: Implement** `renderedPresenters` and route the three call sites through it (`load-ops.js:414` resume path, `:455` load path, `proposal-ops.js:521` preview, `render-proposal.js:65`).
- [ ] **Step 4: Run** the two test files plus `tests/regression-goldens.test.js tests/import-graph.test.js` — PASS.
- [ ] **Step 5: Commit** `Type contract: renderPresenters for several presenters per proposal`.

### Task 2: `deriveEntries` contract extension

**Files:**
- Modify: `shared/scripts/lib/proposal-ops.js:243-264` (`entryIdentityFor`) and the caller that writes `curated/datasets.json`
- Modify: `docs/development.md` (contract table row)
- Test: `tests/proposal-ops.test.js`

**Interfaces:**
- Contract: optional `deriveEntries(dir, overrides.entries, classDefs) -> [{ datasetClass, name, version, props, source }]` for a type without `singleEntry` whose entries the curator decides in Phase 1. `classDefs` maps class name to its `classes.xml` definition. Each entry is checked with the existing `entryIdentityErrors` and `assertValidDataset`; `write-proposal.js` writes them to `curated/datasets.json`.
- `overrides.entries`: array of `{ datasetClass, name, version, organism, props }` from `--overrides`. Types without `deriveEntries` refuse an `entries` override (`<type> proposals take no entries override`).
- `name`/`version`/`dataset` overrides stay refused for non-single-entry types.

- [ ] **Step 1: Write failing tests** — a fake type with `deriveEntries` writes two entries to `curated/datasets.json`; an invalid entry name is refused with the existing identity error text; a type without `deriveEntries` given `entries` is refused with the message above; genome and DNA-seq fixtures still write `null` identity (existing tests).
- [ ] **Step 2: Run** `node --test tests/proposal-ops.test.js` — new tests FAIL.
- [ ] **Step 3: Implement** in `proposal-ops.js`.
- [ ] **Step 4: Run** `node --test tests/proposal-ops.test.js tests/import-graph.test.js` — PASS.
- [ ] **Step 5: Commit** `Type contract: deriveEntries for multi-entry types decided at propose`.

### Task 3: Register the type and the reference-strain gate

**Files:**
- Modify: `shared/scripts/dataset-types/meta.js` (`proteomics: { validationWorkspace: 'proteomics-validation', hasValidators: false }`)
- Modify: `shared/scripts/dataset-types/organism-rules.js` (`proteomics: { new: false, referenceStrain: true }`)
- Modify: `shared/scripts/dataset-types/index.js` (loader `proteomics: () => import('./proteomics.js')`)
- Create: `shared/scripts/dataset-types/proteomics.js` (minimal: `datasetClasses`, `validationWorkspace`)
- Modify: `shared/scripts/lib/organisms.js` (`crossCheckOrganisms`)
- Modify: `shared/resources/curator.config.json` (`ticket.github.typeLabels.proteomics: "proteomics"`)
- Modify: `tests/manifest.test.js:72,246` (use `'metabolomics'` as the unknown-type example)
- Test: `tests/organisms.test.js`, `tests/lazy-dataset-types.test.js`, `tests/manifest.test.js`

**Interfaces:**
- `crossCheckOrganisms(m, { index, claims, rebuild, rule, referenceOf })`: when `rule.referenceStrain`, each organism must be its species' reference strain. Loaded organism: `index` entry's `isReferenceStrain` (extend the index reader to carry it from the organism file's `isReferenceStrain` prop if it does not already). Pending organism: `referenceOf(claim) -> 'true' | 'false' | undefined`, which the caller reads from the genome proposal's `curated/organism.json` on the rebuild ref. Error text: `<abbrev> is not the reference strain of its species; proteomics aligns to the reference strain (<reference abbrev or "none found">)`.

- [ ] **Step 1: Write failing tests** — loaded non-reference organism refused; loaded reference passes; pending genome with `isReferenceStrain "false"` refused; pending `"true"` passes with the existing "not loaded" warning; `rule` without `referenceStrain` unchanged; `loadDatasetType('proteomics')` resolves; manifest tests use `metabolomics`.
- [ ] **Step 2: Run** `node --test tests/organisms.test.js tests/lazy-dataset-types.test.js tests/manifest.test.js` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** same plus `tests/import-graph.test.js` — PASS.
- [ ] **Step 5: Commit** `Register proteomics dataset type with a reference-strain gate`.

### Task 4: Curated records and agreement check

**Files:**
- Create: `shared/scripts/dataset-types/proteomics/curated.js`
- Modify: `shared/scripts/dataset-types/proteomics.js`
- Create: `tests/fixtures/proposals/MSV000101814/` (manifest, `curated/datasets.json`, `curated/samples.json`, `curated/presenter.json`) modelled on #242/#243: entries `Stefely_Encystation_TMT` (quant), `Stefely_Encystation_LFQ` (quant), `Stefely_Encystation_TMT_peptides` (peptide, PTMs), organism `acasNeff2021`
- Test: `tests/dataset-types-proteomics.test.js`

**Interfaces:**
- `curated/samples.json`: `{ schemaVersion: 1, entries: { "<datasetClass>/<name>": [{ sampleId, label }] } }`. Every entry has at least one sample; `sampleId` unique within an entry.
- Each entry in `curated/datasets.json` carries `organism` (from `deriveEntries`), which must be one of `organismsOf(manifest)`.
- Exports from `proteomics.js`: `datasetClasses = ['quantitativeMassSpecProfiles', 'massSpecPreprocessedNoOrfs']`, `deriveEntries`, `checkCurated(dir) -> string[]`, `assertCuratedAgree`, `ownRecordFiles = ['samples.json']`, `requiredOrganismConstants = { genomeVersion: /^\S+$/ }` (peptide entries reference it).
- `checkCurated` errors (exact prefixes): `entry <class>/<name>: organism <abbrev> is not in the manifest`; `entry <class>/<name> has no samples in samples.json`; `samples.json names <class>/<name>, which datasets.json does not hold`; `entry <class>/<name> appears twice`.

- [ ] **Step 1: Write failing tests** for each error above, and the fixture passing clean.
- [ ] **Step 2: Run** `node --test tests/dataset-types-proteomics.test.js` — FAIL.
- [ ] **Step 3: Implement** `curated.js` and the exports.
- [ ] **Step 4: Run** the file plus `tests/import-graph.test.js` — PASS.
- [ ] **Step 5: Commit** `proteomics: curated entries and samples`.

### Task 5: Presenters and dataset rendering

**Files:**
- Create: `shared/scripts/dataset-types/proteomics/presenters.js`
- Modify: `shared/scripts/dataset-types/proteomics.js`
- Test: `tests/dataset-types-proteomics.test.js`, `tests/dataset-types.test.js`

**Interfaces:**
- `datasetNameFor(datasetClass, organism, name)`: the two patterns in Global Constraints.
- `curated/presenter.json`: `{ schemaVersion, shared: { contacts/links/pubmedIds/history and other presenter fields }, entries: { "<class>/<name>": { displayName, shortDisplayName, shortAttribution, summary, description, injectorProps } } }`. `derivePresenter(dir, overrides)` produces it with one `entries` key per dataset entry.
- `presenterNames(dir)`: one per entry, `datasetNameFor(...)`, in `datasets.json` order.
- `renderPresenters(dir, { build }) -> string[]`: per entry, `presenterBodyXml` of `shared` merged with that entry's fields, the class's injector, `injectorProps` with defaults (`isLogged: '0'` quant, `hasPTMs: 'false'` peptide).
- `entryProblems(dir, manifest, entry, classDef)`: blank-prop errors; peptide `fileNameRegex` must compile; quant `hasTimeSeries` is `'true'` or `'false'`.
- `requiredFields = ['shortDisplayName', 'shortAttribution']`.

- [ ] **Step 1: Write failing tests** — fixture renders three presenters with the right names and injectors; a peptide-only and a quant-only proposal each render (Review Focus 1); same name across classes gives distinct names (Review Focus 2); `entryProblems` cases; `tests/dataset-types.test.js` round-trip for the fixture.
- [ ] **Step 2: Run** `node --test tests/dataset-types-proteomics.test.js tests/dataset-types.test.js` — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** same plus `tests/import-graph.test.js` — PASS.
- [ ] **Step 5: Commit** `proteomics: presenters and dataset entries`.

### Task 6: Load end to end, shared-file wiring, docs

**Files:**
- Modify: `package.json` `sharedFiles` (proteomics module and `dataset-types/proteomics/**` for `load-proposals` only; propose/verify skills come in PRs 2 and 3)
- Modify: `.gitattributes` if needed
- Modify: `docs/development.md` (Adding a dataset type: note `deriveEntries`/`renderPresenters` for multi-entry, multi-presenter types)
- Test: `tests/load-ops.test.js`, `tests/build-fitness.test.js`

- [ ] **Step 1: Write failing tests** — loading the MSV000101814 fixture onto a fixture rebuild branch inserts three presenters into `AmoebaDB.xml` and three `<dataset>` elements into `acasNeff2021.xml`; build fitness lists the three presenter names.
- [ ] **Step 2: Run** `node --test tests/load-ops.test.js tests/build-fitness.test.js` — FAIL.
- [ ] **Step 3: Implement** whatever the tests expose; wire `sharedFiles`.
- [ ] **Step 4: Run** `node bin/sync-shared.js --check`, `node bin/skill-closure.js` (0 unresolved, 0 unreachable), then full `yarn test` — all PASS.
- [ ] **Step 5: Commit** `proteomics: load wiring` and open the PR (base `main`), noting it is PR 1 of 3 and carries no version bump.
