# Genome Protein Translations Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fetch NCBI's `<assembly>_protein.faa.gz` when it exists. A recipe transform, `addTranslations`, writes each matched protein onto its transcript row as `translation=`, so ISF loads the provider's proteins.

**Architecture:**
- Fetch gains an optional `protein` role, and `loadInputs` reads it into `inputs.proteins`.
- Transforms gain a third `context` argument and may return `findings`, which `planBuild` merges into its own.
- `addTranslations` matches proteins to transcripts and reports problems as findings, so survey's preview keeps every other finding.

**Tech Stack:** Node.js ESM, `node:test`, no new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-09-genome-protein-translations-design.md`

## Global Constraints

- **Branch:** `genome-delivery-provenance` (shared with the provenance plan). This plan runs first; never commit to `main`.
- **Edit `shared/` only:** change `shared/scripts/genome/...`, then run `yarn sync-shared` before committing (a fresh worktree has no husky hook).
- **Checks after any `shared/` or `sharedFiles` change:** `node bin/sync-shared.js --check` and `node bin/skill-closure.js` report 0 unresolved and 0 unreachable.
- **No large committed fixtures:** tests use small synthetic GFF and FASTA in temp dirs (`tests/genome-helpers.js`).
- **Tests per task:** run that task's test file plus the files that import what it changed. The full suite (`yarn test`) runs in Task 5.
- **Findings shape:** findings use `finding(group, check, severity, ids, message, fix)` from `genome/checks.js` with group `proteins`, at most 20 sample IDs (`SAMPLE`), and the full count.
- **Fetch and FASTA errors:** these are `PipelineError`s in the "file: problem / Next:" style.
- **Version:** bump to 6.3.0 in `package.json` and `.claude-plugin/plugin.json`, once, in this plan. The provenance plan's bump step is then a no-op (Task 5 edits it).

## Review Focus

1. **`fetch.json` from before this change:** a re-run of fetch adds `files.protein`, leaving `fetchedAt` and the other entries unchanged. Survey and build on the old record warn to run fetch again rather than crash. Tested in Tasks 1 and 4.
2. **A pseudogene whose gene got an mRNA from `addMrnaToGeneCds`** (the gene is `pseudo=true` and its CDS has no `protein_id`): it is skipped, with no finding. Tested in Task 3.
3. **`stripAttributes` listed before `addTranslations` in `recipe.json`, removing `protein_id`:** `transformProblems` refuses that order, naming both. Tested in Task 3.
4. **A protein FASTA with a header ID repeated:** fetch-level error, naming the IDs. Tested in Task 2.
5. **Translation text with characters needing GFF3 escaping** (`*` is fine; `;`, `=`, `,` and `%` are not expected but must not corrupt the row): set through the same encoding `setRawAttr`/`encode` uses. Tested in Task 3.

---

### Task 1: Fetch the protein file when NCBI has it

**Files:**
- Modify: `shared/scripts/genome/commands/fetch.js`
- Modify: `shared/scripts/genome/commands/inputs.js` (`inputsOf` skips a null role)
- Test: `tests/genome-fetch.test.js`

**Interfaces:**
- Produces:
  - `fetch.json` `files.protein: { name, url, sha256 } | null`.
  - `verifyFetch(workDir, command)` returns `paths.protein: string | null`.
  - A record without a `protein` key is read as not fetched: `paths.protein` is null and `verifyFetch` also returns `proteinUnknown: true`. Task 4 turns that into a survey and build warning, `fetch.json predates the protein file; run fetch again to look for one`.

- [ ] **Step 1: Write the failing tests** in `tests/genome-fetch.test.js`. The existing stub `fetchBytes` returns `null` for unknown URLs; give it a `_protein.faa.gz` body where a test needs one.
  - `fetch downloads protein.faa.gz when NCBI has it and records it`: `record.files.protein.name === '<assembly>_protein.faa.gz'`, with its sha256.
  - `an assembly without protein.faa.gz records protein as null and fetch succeeds`.
  - `a protein file that is empty or not gzip is refused`.
  - `a re-run on a fetch.json without a protein key adds it, keeping fetchedAt and the other files`.
  - `verifyFetch on a fetch.json without a protein key gives no protein path and proteinUnknown`.
  - `inputsOf leaves out a null protein`.
- [ ] **Step 2: Run** `yarn test:one tests/genome-fetch.test.js`. Expect FAIL on the new tests.
- [ ] **Step 3: Implement.**
  - Add `protein: '_protein.faa.gz'` to `FILES`. It is optional: a 404 gives null, but the GFF rule still applies to `gff`.
  - On a re-run, merge new roles into `previous` instead of keeping it whole; existing roles still get the drift check.
  - `recordProblems` accepts `protein: null`.
- [ ] **Step 4: Run** `yarn test:one tests/genome-fetch.test.js tests/genome-survey.test.js tests/genome-build.test.js tests/genome-golden.test.js tests/genome-pipeline-cli.test.js`. Expect PASS; update those tests' fetch stubs or fixtures where they now need a `protein` key.
- [ ] **Step 5: Commit:** `Fetch NCBI's protein FASTA when the assembly has one`.

### Task 2: Read the proteins into inputs

**Files:**
- Modify: `shared/scripts/genome/fasta.js`
- Modify: `shared/scripts/genome/commands/inputs.js`
- Test: `tests/genome-fasta.test.js`, `tests/genome-build.test.js`

**Interfaces:**
- Consumes: `paths.protein` from Task 1.
- Produces:
  - `readFastaSequences(path) -> Promise<{ sequences: Map<string, string>, duplicates: string[] }>` in `fasta.js`. The key is the first word of the header; the value is the residues with whitespace removed. Reads `.gz` like `readFastaIndex`.
  - `loadInputs` returns `inputs.proteins: Map | null`.

- [ ] **Step 1: Write the failing tests.**
  - `readFastaSequences keys by the first header word and joins wrapped lines`: two records over wrapped lines, gzipped; values have no whitespace, and a trailing `*` is kept.
  - `readFastaSequences reports repeated IDs`.
  - In `genome-build.test.js`: `a protein FASTA with repeated IDs stops the build naming them`. Expect a `PipelineError` on the protein path, matching `/duplicate protein IDs: P1/`.
- [ ] **Step 2: Run** `yarn test:one tests/genome-fasta.test.js tests/genome-build.test.js`. Expect FAIL.
- [ ] **Step 3: Implement** `readFastaSequences`, then call it in `loadInputs` when `paths.protein` is set. Wrap read errors through `readInput`, and send duplicates to the same "take it up with the provider" next step as the genome FASTA.
- [ ] **Step 4: Run** the same tests. Expect PASS.
- [ ] **Step 5: Commit:** `Read the provider's proteins into the build inputs`.

### Task 3: The `addTranslations` transform

**Files:**
- Create: `shared/scripts/genome/transforms/add-translations.js`
- Modify: `shared/scripts/genome/transforms/index.js`
- Modify: `shared/scripts/genome/plan-build.js`
- Modify: `package.json` `sharedFiles`: add `scripts/genome/transforms/add-translations.js` for every skill listing `scripts/genome/transforms/strip-attributes.js`
- Test: `tests/genome-transforms.test.js`

**Interfaces:**
- Consumes: `inputs.proteins` (Task 2); `policy.inputIdOf` from `applyIdPolicy`.
- Produces:
  - `addTranslations(graph, args, { proteins, inputIdOf }) -> { graph, changes, findings, via: { proteinId: number, transcriptId: number } }`.
  - `TRANSFORMS.addTranslations = { kind: 'attributes', run, argProblems: noArgs, handFixCodes: [] }`, placed in `CANONICAL_ORDER` just before `stripAttributes`.
  - `runTransforms(graph, steps, context = {})` passes `context` to each `run`, returns `findings` (concatenated from every step), and adds `via` to that step's entry in `results` when the transform gives one.
  - `planBuild({ ..., proteins = null })` builds the context and appends `run.findings` to `findings`.
  - `transformProblems` refuses `stripAttributes` before `addTranslations` in a recipe: `transforms[i] addTranslations: must come before stripAttributes, which may remove protein_id`.

Matching rules (spec, "The transform"):
- **Skip, with no finding:**
  - transcripts without CDS children;
  - pseudo transcripts: `pseudo=true` on the transcript, its gene, or any of its CDSs; a gene of type `pseudogene`; or a transcript of type `pseudogenic_transcript`;
  - transcripts with no `protein_id` and no protein keyed by `inputIdOf(transcript ID)`.
- **Match:**
  - exactly one CDS `protein_id` in `proteins` matches;
  - otherwise the input transcript ID matches, if the transcript has at most one `protein_id` and no other transcript claimed that key;
  - transcripts a transform created have no input ID and match only by `protein_id`.
- **Unmatched:** a CDS `protein_id` that `proteins` lacks, with no fallback match, gives finding `unmatchedProtein` (error). Next step: `check protein.faa against the GFF's protein_id values and transcript IDs; take it up with the provider`.
- **`unclaimedProtein` (warning):** protein IDs that no transcript took.
- **`sharedProteinId` (warning):** a `protein_id` matched by more than one transcript.
- **No proteins:** with `proteins` null, throw `Error('no protein file was fetched; remove addTranslations from recipe.json')`.

- [ ] **Step 1: Write the failing tests** in `tests/genome-transforms.test.js`. Build small GFF text with `gffText`/`gffLine`, and settle IDs with `applyIdPolicy` as `settled()` does.
  - `addTranslations sets translation on each transcript from its CDS protein_id`: the `translation` value equals the protein text exactly; `via.proteinId === n`.
  - `addTranslations falls back to the input transcript ID only one-to-one`: a transcript with no `protein_id` and a protein keyed by its input ID matches. A second transcript claiming the same key gets no translation and an `unmatchedProtein`. A renamed transcript still matches by its input ID.
  - `addTranslations skips pseudo transcripts and transcripts with no mapping, without findings`. Cover: `pseudo=true` on a CDS, on the gene, and on a `pseudogene` gene after `addMrnaToGeneCds`; plus a tRNA.
  - `a CDS protein_id missing from the proteins is an unmatchedProtein error`.
  - `proteins no transcript took are an unclaimedProtein warning`.
  - `a protein_id shared by two transcripts is a sharedProteinId warning and both get it`.
  - `a translation value round-trips through serializeGff unchanged`.
  - `addTranslations without proteins throws telling the curator to remove it`.
  - `transformProblems refuses stripAttributes before addTranslations`.
  - `CANONICAL_ORDER puts addTranslations right before stripAttributes`.
  - `runTransforms passes context and collects findings from every step`.
- [ ] **Step 2: Run** `yarn test:one tests/genome-transforms.test.js`. Expect FAIL.
- [ ] **Step 3: Implement** `add-translations.js`. Use `indexGraph`'s `childrenOf`, `levelOf`, `getValues` and `setRawAttr` with `encode`. Then make the `index.js` and `plan-build.js` changes.
- [ ] **Step 4: Run** `yarn test:one tests/genome-transforms.test.js tests/genome-build.test.js tests/genome-survey.test.js tests/genome-checks.test.js tests/genome-golden.test.js`. Expect PASS.
- [ ] **Step 5: Run** `yarn sync-shared && node bin/sync-shared.js --check && node bin/skill-closure.js`. Expect clean.
- [ ] **Step 6: Commit:** `Add the addTranslations recipe transform`.

### Task 4: Survey suggests it; build warns when a protein file goes unused

**Files:**
- Modify: `shared/scripts/genome/commands/survey.js`
- Modify: `shared/scripts/genome/commands/build.js`
- Test: `tests/genome-survey.test.js`, `tests/genome-build.test.js`

**Interfaces:**
- Consumes: `planBuild({ proteins })` (Task 3); `inputs.proteins` (Task 2).

- [ ] **Step 1: Write the failing tests.**
  - `survey suggests addTranslations, before any stripAttributes, when a protein file was fetched`.
  - `survey's suggested findings include unmatchedProtein and unclaimedProtein from the preview, beside the others`.
  - `survey suggests no addTranslations without a protein file`.
  - `build with addTranslations writes translation= on transcript rows of build/<partition>/genome.gff3 and records via in build.json transforms`.
  - `build stops on an unmatchedProtein error`: matches the existing "the result still has errors" message.
  - `build warns when a protein file was fetched but recipe.json has no addTranslations`: `build.json` `warnings` includes `a protein file was fetched but the recipe does not add translations; ISF will compute them`.
  - `survey and build on a fetch.json that predates the protein file warn to run fetch again`.
- [ ] **Step 2: Run** `yarn test:one tests/genome-survey.test.js tests/genome-build.test.js`. Expect FAIL.
- [ ] **Step 3: Implement.**
  - In `survey.js`, add `{ name: 'addTranslations' }` to the previewed transforms and to `suggestedRecipe.transforms` in canonical position when `inputs.proteins`, and pass `proteins` to `planBuild`.
  - In `build.js`, pass `proteins` to `planBuild` and append the warning to `run.warnings`.
- [ ] **Step 4: Run** the same tests plus `tests/genome-golden.test.js tests/genome-finalize.test.js`. Expect PASS.
- [ ] **Step 5: Commit:** `Suggest addTranslations in survey and warn when a protein file goes unused`.

### Task 5: Docs, provenance plan, version, full check

**Files:**
- Modify: `skills/verify-genome/SKILL.md`, where it describes the suggested recipe and transforms: `addTranslations` and the three findings. If this text comes from `shared/resources`, edit it there and sync.
- Modify: `docs/development.md`, beside the existing `stripAttributes` note (around line 531): `addTranslations` reads `protein_id`, so it comes first.
- Modify: `docs/superpowers/plans/2026-12-09-genome-delivery-provenance.md`:
  - Task 3: `fromProvider` gets `fetch.files.protein` too, when it isn't null. The test asserts four files when the fixture has a protein file and three when it doesn't, and the fixture writes `fetch/<name>_protein.faa.gz`.
  - Task 5: drop the version bump.
- Modify: `package.json` and `.claude-plugin/plugin.json`: version 6.3.0.

- [ ] **Step 1: Make the edits above.**
- [ ] **Step 2: Run** `yarn sync-shared && node bin/sync-shared.js --check && node bin/skill-closure.js`. Expect clean.
- [ ] **Step 3: Run** `yarn test`. Expect all pass.
- [ ] **Step 4: Commit:** `Document addTranslations; fold the protein file into the provenance plan (6.3.0)`.
