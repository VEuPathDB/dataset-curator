# Genome Delivery Provenance Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** prepare-delivery puts an annotated genome's original NCBI files in `fromProvider/` and the pipeline's intermediate files, decision files, records and a `commands.md` in `workspace/`.

**Architecture:** A type's `preprocessedFiles` hook gains `fromProvider` and `workspace` lists beside `files`. `collectPreprocessed` checks them; `writeDeliveryTree` copies provider files into the home `fromProvider/` through `.next`, and updates kept `workspace/` directories in place before `.next` is built, tracking what it wrote in `delivery.json` so re-runs replace and remove only their own files.

**Tech Stack:** Node.js ESM, `node:test`, no new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-09-genome-delivery-provenance-design.md`

## Global Constraints

- Work on branch `genome-delivery-provenance`; never commit to `main`.
- Edit `shared/scripts/...` only; copies under `skills/` come from `yarn sync-shared` (a fresh worktree has no husky hook: run it by hand before committing).
- After any change to `shared/` or `sharedFiles`: `node bin/sync-shared.js --check` and `node bin/skill-closure.js` report 0 unresolved, 0 unreachable.
- No large committed fixtures; tests build small work areas in temp dirs (`tests/genome-work-area.js`).
- Run the task's test file plus files that import what it changed; run the full suite (`yarn test`) at the end (Task 6).
- `DELIVERY_SCHEMA_VERSION` becomes 2; a version 1 `delivery.json` is still read as the previous record, with no `workspace` list.
- `delivery.json` `files` keeps excluding everything under `workspace/`; workspace files go in a separate `workspace: [{ path, sha256 }]` with delivery-relative paths.
- Refusal messages follow the existing style: what, why, and the next step.
- The handoff (`deliveryHandoff`) does not change: server-side stale files are out of scope.
- No version bump: the protein translations plan, which runs first on this branch, bumps to 6.3.0 and this work ships in it.

## Review Focus

1. A person edits a pipeline-written file in `workspace/` (e.g. annotates `ids.tsv`), then re-runs: expect a refusal naming the file, nothing changed. Test in Task 2.
2. Re-run after a crash that left new workspace content under the old `delivery.json`: expect success with no refusal. Test in Task 2.
3. A person's own file sits at a path the pipeline now writes, with different content: expect a refusal naming it. Test in Task 2.
4. An entry is dropped between runs, leaving a workspace with only the previous run's unedited files: expect them removed and the directory gone; with an extra person file, the existing "holds preprocessing output" refusal. Test in Task 2.
5. NCBI file in `fetch/` changed or missing since fetch: expect a problem naming it and "run fetch again", not a silent copy. Test in Task 3.

---

### Task 1: `collectPreprocessed` accepts `fromProvider` and `workspace`

**Files:**
- Modify: `shared/scripts/lib/preprocessed.js`
- Test: `tests/preprocessed.test.js`

**Interfaces:**
- Produces: `collectPreprocessed(...)` returns `{ sources, fromProvider, workspace, provenance }`:
  - `fromProvider: { [homeRelativePath]: realSource }` (relative to the home `fromProvider/`).
  - `workspace: { [deliveryPath]: { from: realSource } | { text: string } }`, where `deliveryPath = join(dirname(location.relative), 'workspace', path)`.
- The hook may return `fromProvider: [{ path, from }]` and `workspace: [{ path, from } | { path, text }]`; both default `[]`.

- [ ] **Step 1: Write the failing tests** in `tests/preprocessed.test.js`, with a stub type as the existing tests use:
  - `collectPreprocessed maps fromProvider and workspace files`: two locations; the first returns `fromProvider: [{ path: 'a.gz', from }]`, `workspace: [{ path: 'x/build.gff3', from }, { path: 'commands.md', text: 'c' }]`; the second returns the same `fromProvider` entry. Assert `fromProvider` deep-equals `{ 'a.gz': realpath }` and `workspace` has `'<dir1>/workspace/x/build.gff3': { from: realpath }` and `'<dir1>/workspace/commands.md': { text: 'c' }`.
  - `a fromProvider path given with two different sources is refused`: message matches `/a\.gz is given two different sources/`.
  - `bad workspace and fromProvider paths and sources are refused`: `'../x'`, absolute path, source outside the work area, a directory source, and `{ path }` with neither `from` nor `text`, each under the entry label (same messages as for `files`; the last matches `/needs `from` or `text`/`).
  - `a workspace path given twice in one location is refused`: `/delivered twice/`.
- [ ] **Step 2: Run** `yarn test:one tests/preprocessed.test.js`; expected FAIL on the new tests.
- [ ] **Step 3: Implement** in `preprocessed.js`: extract the existing path and source checks into one helper applied to `files`, `fromProvider` and `workspace` entries; the `.text` form skips the source checks. Existing return keys unchanged.
- [ ] **Step 4: Run** `yarn test:one tests/preprocessed.test.js tests/genome-delivery.test.js tests/functional-update-validators.test.js`; expected PASS.
- [ ] **Step 5: Commit** `Collect fromProvider and workspace files from a type's preprocessing hook`.

### Task 2: `writeDeliveryTree` places provider files and keeps a tracked workspace

**Files:**
- Modify: `shared/scripts/lib/delivery.js`
- Test: `tests/delivery.test.js`

**Interfaces:**
- Consumes: Task 1's `fromProvider` and `workspace` map shapes.
- Produces:
  - `writeDeliveryTree({ dir, finals, files, sources, provided = {}, workspace = {}, proposalDir, proposalId, stagingDir, record })`: `provided` is Task 1's `fromProvider` map.
  - `assertDeliverable({ dir, finals, workspace = {} })`.
  - `DELIVERY_SCHEMA_VERSION = 2`.
  - The returned record adds `workspace: [{ path, sha256 }]`, sorted by path.

Rules (from the spec):
- **Provided files.** They are copied (`COPYFILE_FICLONE`) into `join(next, home, path)`. A path whose first segment is `proposalId`, or that exists in `stagingDir`, is refused before writing, with the message `fromProvider/<path> would collide with ...`. Provided files are listed in `files` with the rest.
- **What `assertDeliverable` checks.** It reads the previous `<dir>/delivery.json`; a missing or version-1 record counts as `workspace: []`. Call the previous record's entries `prev` and the new entries `next`.
  - It refuses a path in `next` that exists on disk with content different from what is being written, unless the content equals its `prev` sha256 (the previous run's own file). Message: `<abs path> was edited or added by hand; move it out of workspace/ or remove it, then re-run`.
  - It refuses a path in `prev` that is not in `next`, exists, and whose content differs from `prev` (same message).
  - A file whose content equals what is about to be written is always accepted.
  - The existing abandoned-workspace check first ignores the `prev` files whose content is unchanged and counts the directory empty if nothing else is left.
- **Steps, in order, after the checks:**
  1. In each workspace that exists in the live tree: write `next` files by `<file>.part` then rename; remove `prev` files not in `next`; remove directories left empty that held only removed files.
  2. In an abandoned workspace: remove the unchanged `prev` files and the directory, if empty.
  3. Build `.next`, creating workspaces that don't exist yet and filling them there.
  4. Swap as today.

- [ ] **Step 1: Write the failing tests** in `tests/delivery.test.js`:
  - `provided files go into the home fromProvider and are listed in files`
  - `a provided path colliding with the proposal copy or a staging file is refused before anything is written`
  - `workspace files are written, recorded apart from files, and the schemaVersion is 2`: `record.workspace` has each path with its sha256; `record.files` has no `/workspace/` path.
  - `a re-run replaces the previous run's workspace files and removes those it no longer writes, keeping a person's file`
  - `an edited pipeline file in workspace/ is refused, naming it, and nothing changes`: `delivery.json` and the file are unchanged, and there is no `.next`.
  - `a person's file at a path the pipeline now writes is refused unless its content is what would be written`
  - `after a crash that wrote new workspace content under the old record, a re-run succeeds`: simulate by writing the new content into the workspace by hand, then re-run with the old `delivery.json`.
  - `a workspace no longer used, holding only the previous run's unchanged files, is removed`
  - `a workspace no longer used, holding a person's file, is refused as before`: the existing message.
  - `a version 1 delivery.json is read as having written no workspace files`
- [ ] **Step 2: Run** `yarn test:one tests/delivery.test.js`; expected FAIL on the new tests only.
- [ ] **Step 3: Implement** the rules above in `delivery.js`. Keep `assertDeliverable`'s existing leftover `.next`/`.old` refusal and the "holds preprocessing output" message as they are.
- [ ] **Step 4: Run** `yarn test:one tests/delivery.test.js tests/delivery-ops.test.js tests/validation-workspace.test.js`; expected PASS.
- [ ] **Step 5: Commit** `Place provider files and keep a tracked workspace in the delivery tree`.

### Task 3: Genome hook names provider and workspace files

**Files:**
- Modify: `shared/scripts/dataset-types/genome-assembly/delivery.js`
- Modify: `tests/genome-work-area.js`: write `fetch/<name>` with content equal to its role (fetch.json already records `sha(role)`), plus `survey.json`, `recipe.json` (`ids: 'ids.tsv'`), `ids.tsv`, `build/normalized.gff3` and `build/build.json`. On request, it also writes `fetch/<name>_protein.faa.gz` and records it as `fetch.json` `files.protein`; otherwise `files.protein` is null, or, on request, absent (a `fetch.json` older than the protein file). Give `genome-build.json` the matching `recipe`, `ids`, `partitionsTsv: null`, `normalized`, `builtAt`, `finalizedAt`, `inputs` and `apiCommonData.preprocessGFF3: { sha256, override: false }`. `build.json` is `genome-build.json` without `finalizedAt`, with the build-time `apiCommonData`.
- Test: `tests/genome-delivery.test.js`

**Interfaces:**
- Consumes: Task 1's hook return shape; the `readPreprocessed` records (`fetch`, `genomeBuild`, `trial`, `functional`); `workPaths`, `partitionName`; `sha256File` from `lib/file-hash.js`.
- Produces: `preprocessedFiles` returns `fromProvider` and `workspace`. For now the `commands.md` text comes from `commandsText(records)` in a new `shared/scripts/dataset-types/genome-assembly/commands.js`. In this task it is a stub returning `''`; Task 4 fills it.

What goes where:
- **Every sequence and features location:** `fromProvider` gets `fetch.files.{gff,fasta,report}.name` from `fetch/<name>`, and `fetch.files.protein.name` too when `fetch.files.protein` is set (neither absent nor null). A file that is missing, or whose content differs from `fetch.json`'s sha256, is a shared problem: `fetch/<name> does not match fetch/fetch.json; run genome-pipeline.js fetch again`.
- **The `fasta_primary_genome_sequence` location's workspace:**
  - `fetch.json`, `survey.json` (if present), `recipe.json`
  - `recipe.ids` and `recipe.partitions` under their basenames, when set
  - `normalized.gff3`, `build.json`, `genome-build.json`, `trial.json`
  - `commands.md` as text
- **Each features location's workspace:** `<partitionName>/genome.gff3` from `build/<partitionName>/genome.gff3`.
- **Functional locations:** `commands.md` only.
- **Shared problems**, each ending `; re-run genome-pipeline.js build, finalize and trial, then validate again`:
  - `recipe.json`, the ids file, the partitions file or `build/normalized.gff3` differs from the sha256 `genome-build.json` records for it;
  - `build/build.json`'s `builtAt` differs from `genome-build.json`'s.

- [ ] **Step 1: Write the failing tests** in `tests/genome-delivery.test.js`:
  - `the genome hook delivers the NCBI files to fromProvider and the pipeline files to the primary sequence workspace`: assert the exact `fromProvider` keys (the three names from `FETCH_URLS`) and the exact set of `workspace` keys under `${G}/chromosome_GenBank_fasta/2024-03-05/workspace/`.
  - `the genome hook delivers the protein file to fromProvider when fetch found one`: with the fixture's protein file, four `fromProvider` keys, the fourth `<name>_protein.faa.gz`; with `files.protein` null, three; with no `protein` key in `fetch.json` (an old record), three and no problem.
  - `each features entry's workspace gets its partition's build GFF3, and functional entries get commands.md`
  - `an NCBI file changed since fetch is refused, naming it`
  - `an ids file, recipe or normalized GFF3 changed since build is refused`
  - `a build.json from a later build than genome-build.json is refused`
  - The existing first test still passes (`sources` unchanged).
- [ ] **Step 2: Run** `yarn test:one tests/genome-delivery.test.js`; expected FAIL on the new tests.
- [ ] **Step 3: Implement** in `delivery.js`, computing the shared lists once per delivery in `checkedRecords`' cache.
- [ ] **Step 4: Run** `yarn test:one tests/delivery-ops.test.js tests/build-fitness.test.js tests/amend-ops.test.js tests/genome-delivery.test.js tests/genome-amendment.test.js tests/genome-organism-file.test.js tests/genome-validators.test.js tests/genome-preprocess.test.js tests/load-ops.test.js tests/validation-ops.test.js` (every importer of `genome-work-area.js`, plus delivery-ops); expected PASS.
- [ ] **Step 5: Commit** `Deliver NCBI files and pipeline files for annotated genomes`.

### Task 4: `commands.md`

**Files:**
- Modify: `shared/scripts/dataset-types/genome-assembly/commands.js`
- Test: `tests/genome-commands.test.js` (create)

**Interfaces:**
- Produces: `commandsText({ fetch, genomeBuild, trial, functional }) -> string`.

Content, from the records, in this order:
1. A header line saying it was reconstructed from the pipeline records in the work area, not a log of typed commands.
2. The generator name and version.
3. One section per step (`fetch`, `survey`, `build`, `finalize`, `trial`, `functional`), each with:
   - the `node genome-pipeline.js <step> --workDir <work area>` line;
   - for `fetch`: the accession argument;
   - for `build` and `finalize`: `--apiCommonData <checkout>`;
   - the recorded time, if there is one (`fetchedAt`, `builtAt`, `finalizedAt`, `startedAt`);
   - the facts recorded for that step:
     - fetch: each file's URL and sha256;
     - build: the recipe, ids and partitions files and their sha256;
     - finalize: the ApiCommonData commit, whether it was dirty, the preprocessGFF3 sha256 and whether it was overridden;
     - trial: the template image, database and release;
     - functional: its source and the dataset files.

- [ ] **Step 1: Write the failing test** `commandsText names each step in order with its recorded facts`, using `readPreprocessed(genomeWorkArea())`:
  - the `fetch`, `build`, `finalize`, `trial` and `functional` lines appear in that order;
  - the text contains `GCA_000001.1`, `c0ffee`, `SANDBOX.templateImage` and each `FETCH_URLS` value;
  - the first line matches `/reconstructed/`.
- [ ] **Step 2: Run** `yarn test:one tests/genome-commands.test.js`; expected FAIL.
- [ ] **Step 3: Implement** `commandsText` as Markdown.
- [ ] **Step 4: Run** `yarn test:one tests/genome-commands.test.js tests/genome-delivery.test.js`; expected PASS.
- [ ] **Step 5: Commit** `Write commands.md from the genome pipeline records`.

### Task 5: Wire into `prepareDelivery`, share, document

**Files:**
- Modify: `shared/scripts/lib/delivery-ops.js`
- Modify: `package.json` (`sharedFiles`: list `scripts/dataset-types/genome-assembly/commands.js` for every skill that lists `genome-assembly/delivery.js`)
- Modify: `shared/resources/verify-procedure.md` ("Prepare the delivery")
- Modify: `skills/verify-genome/SKILL.md` (where it describes the delivery)
- Modify: `docs/development.md` (`prepare-delivery.js` row)
- Test: `tests/delivery-ops.test.js`

**Interfaces:**
- Consumes: Task 1's `pre.fromProvider` and `pre.workspace`; Task 2's `writeDeliveryTree` and `assertDeliverable` signatures.

Steps:
- [ ] **Step 1: Write the failing test** `prepareDelivery delivers a genome's NCBI files to fromProvider and pipeline files to workspace/`. Follow the existing genome happy-path test (around line 362) and assert:
  - the three NCBI files are under the home `fromProvider/`;
  - `commands.md` and `genome-build.json` are in the primary sequence entry's `workspace/`;
  - `record.workspace` lists them;
  - `record.schemaVersion === 2`.
- [ ] **Step 2: Write the failing test** `prepareDelivery refuses an edited workspace file before pulling staging`. Run once, edit the delivered `workspace/ids.tsv`, re-run, and expect a rejection matching `/ids\.tsv was edited or added by hand/`. The staging cache dir must not exist.
- [ ] **Step 3: Run** `yarn test:one tests/delivery-ops.test.js`; expected FAIL.
- [ ] **Step 4: Implement** the wiring:
  - after `collectPreprocessed`, call `assertDeliverable({ dir, finals, workspace: pre?.workspace ?? {} })` before the staging pull;
  - pass `provided: pre?.fromProvider ?? {}` and `workspace: pre?.workspace ?? {}` to `writeDeliveryTree`.
- [ ] **Step 5: Run** `yarn test:one tests/delivery-ops.test.js`; expected PASS.
- [ ] **Step 6: Update the docs.**
  - In `verify-procedure.md`, `fromProvider/` gets the provider's original files, and `workspace/` gets the pipeline's files plus `commands.md`.
  - A re-run replaces and removes only the pipeline's own workspace files, and refuses if one was edited.
  - Files removed locally may remain on the server after an earlier rsync.
  - Mirror this in the `verify-genome` SKILL.md and the `development.md` row.
- [ ] **Step 7: Run** `yarn sync-shared`, `node bin/sync-shared.js --check`, `node bin/skill-closure.js`; expected clean, 0 unresolved, 0 unreachable.
- [ ] **Step 8: Commit** `Deliver provenance files from prepare-delivery`.

### Task 6: Full check

- [ ] **Step 1: Run** `yarn test`; expected all pass.
- [ ] **Step 2: Run** `node bin/sync-shared.js --check && node bin/skill-closure.js`; expected clean.
