# Sandbox Databases Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Each genome proposal's trial ISF load runs in its own sandbox database, a copy of a named template. The skill creates the sandbox, and mark-ready or request-revision drops it.

**Architecture:** A module `lib/sandbox-db.js`, which does not depend on dataset type, names sandboxes, writes their gus.config, and creates, drops and lists them. It runs a mounted Perl script inside the gus_isf image, which connects to the `postgres` maintenance database. The trial runner gets its image, gus.config and template from the `sandbox` block in `env.json`, and loads into the sandbox instead of a shared database. GUS Undo goes away. mark-ready and request-revision reach the drop through a lazy registry (`dataset-types/sandboxes.js`), so only skills whose type declares a sandbox carry the module.

**Tech Stack:** Node.js ESM (node:test), Perl DBI inside the gus_isf Docker image, Postgres.

**Spec:** `docs/superpowers/specs/2026-12-01-sandbox-database-design.md`

## Global Constraints

- Never print, log, or put into an error message or record any gus.config contents. Code reads the file only to copy it and rewrite `dbname=` in `dbiDsn`.
- Never write to, drop or alter the template, or any database whose name is not `<user>_sbx_<id>_<8 hex>` with a matching comment proposal id.
- Sandbox name: `<user>_sbx_<id>_<hash>`. Clean `<user>` and `<id>` like this: lowercase, `[^a-z0-9]`→`_`, collapse `_` runs, trim `_`. A user that is empty or starts with a digit gets a `u` prefix. `<hash>` = first 8 hex of sha256(raw proposal id), always appended. If the name is over 63 bytes, cut `<id>` only. The final name must match `^[a-z][a-z0-9_]{0,62}$` and is double-quoted in SQL.
- Before creating a sandbox, check `pg_database.datistemplate` for the template. Refuse when it is false, naming `ALTER DATABASE <t> IS_TEMPLATE true`. Never set it.
- Create and drop connect to `postgres`, never to the template or the sandbox.
- `env.json` stays `schemaVersion: 2`. The `sandbox` block is optional: `{ image, gusConfig (absolute), template }`.
- `trial.json` goes to `schemaVersion: 3`. Older records are refused with "delete trial/trial.json and run trial again".
- Unit tests inject `exec`. No real docker or database in tests.
- Shared files: list `lib/sandbox-db.js` and `lib/tools/sandboxAdmin.pl` for `verify-genome` and `load-proposals` only. `node bin/sync-shared.js --check` and `node bin/skill-closure.js` must report 0 unresolved and 0 unreachable. Keep `.gitattributes` in step.
- Version 5.0.0, in `package.json` and `.claude-plugin/plugin.json`: the `trial` and request-revision CLIs change in ways that break existing callers.
- Code comments: only where code is not self-describing, 2–3 lines max.

## Review Focus

1. **The template has an open session** (someone in psql on `unidb_rebuild02_isftest`). Expected: create fails with a message that names the template and says to close its sessions, not a raw DBI dump. Test in Task 3.
2. **A gus.config with no `dbiDsn`, a commented-out `dbiDsn`, or a `dbiDsn` without `dbname=`.** Expected: refuse, naming the file and the missing key, with no contents in the message. Test in Task 2.
3. **Docker or DBI failure output containing the password** (a sentinel password in the fake config; exec throws with stderr). Expected: no thrown message contains the sentinel. Test in Task 3.
4. **The sandbox was dropped by hand, then trial resumes an incomplete record.** Expected: start fresh, with `restarted` saying why, not a crash in the middle of a step. Test in Task 5.
5. **mark-ready run by a different OS user than the one who ran the trial.** Expected: drops the name recorded in trial.json, not a name recomputed from the current user. Test in Task 7.

---

### Task 1: env.json `sandbox` block and the type flag

**Files:**
- Modify: `shared/scripts/lib/validation-env.js` (`envProblem`)
- Modify: `shared/scripts/dataset-types/meta.js` (`DATASET_TYPE_META['genome-assembly']`)
- Test: `tests/validation-env.test.js`, `tests/dataset-types.test.js`

**Interfaces:**
- Produces: a valid env may carry `sandbox: { image: string, gusConfig: absolute string, template: string }`. `DATASET_TYPE_META['genome-assembly'].sandbox === true`. `hasSandbox(name): boolean` is exported from `meta.js`.

- [ ] **Step 1: Write failing tests** in `tests/validation-env.test.js`:
  - `sandbox block accepted`: env with `sandbox: { image: 'gus_isf:local', gusConfig: '/x/gus.config', template: 'unidb_rebuild02_isftest' }` → `readEnvJson` returns `{ values }`.
  - `sandbox gusConfig must be absolute`: `gusConfig: 'gus.config'` → error contains `"sandbox" must be { "image", "gusConfig": "<absolute path>", "template" }`.
  - `sandbox template must be an identifier`: `template: 'uni db; drop'` → same error.
  - `sandbox missing image`: same error.

  In `tests/dataset-types.test.js`: `hasSandbox('genome-assembly') === true`, `hasSandbox('bulk-rnaseq') === false`, `hasSandbox('nope') === false`.
- [ ] **Step 2: Run** `yarn test:one tests/validation-env.test.js tests/dataset-types.test.js`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** In `envProblem`, when `v.sandbox !== undefined`, require an object with non-empty string `image`, absolute `gusConfig`, and `template` matching `^[A-Za-z_][A-Za-z0-9_]{0,62}$`. Otherwise return the error string above. Add `sandbox: true` to the genome-assembly meta entry and `hasSandbox = (name) => isDatasetTypeName(name) && DATASET_TYPE_META[name].sandbox === true`.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "env.json sandbox block; genome-assembly declares a sandbox"`

---

### Task 2: Sandbox naming and the sandbox gus.config

**Files:**
- Create: `shared/scripts/lib/sandbox-db.js`
- Test: `tests/sandbox-db.test.js`

**Interfaces:**
- Produces:
  - `sandboxName(user: string, proposalId: string): string`
  - `isSandboxName(name: string): boolean` matches `^[a-z][a-z0-9_]*_sbx_[a-z0-9_]*_[0-9a-f]{8}$` and length ≤ 63
  - `sandboxGusConfigText(templateText: string, database: string, sourcePath: string): string` throws `Error` naming `sourcePath` and the missing key, never the text
  - `sandboxGusConfigPath(typeDir: string, proposalId: string): string` = `<typeDir>/proposals/<id>/sandbox/gus.config`
  - `writeSandboxGusConfig(sourcePath, destPath, database): void` writes with mode 0o600 (temp + rename)

- [ ] **Step 1: Write failing tests** in `tests/sandbox-db.test.js`:
  - `sandboxName('jbrestel', 'GCA_000091225.2') === 'jbrestel_sbx_gca_000091225_2_c63a2779'`
  - collision: `sandboxName('j', 'GCA_1.2') === 'j_sbx_gca_1_2_fe3385a9'` and `sandboxName('j', 'GCA_1_2') === 'j_sbx_gca_1_2_2c1bff1c'`
  - user cleaning: `sandboxName('J.Doe--x', 'A')` starts with `'j_doe_x_sbx_a_'`. `sandboxName('9bob', 'A')` starts with `'u9bob_sbx_'`. `sandboxName('', 'A')` starts with `'u_sbx_'`.
  - length: `sandboxName('jbrestel', 'x'.repeat(100))` has length 63, starts with `'jbrestel_sbx_'`, ends with `_` + the 8-hex hash of the raw id.
  - every result satisfies `isSandboxName`. `isSandboxName('unidb_rebuild02_isftest') === false`.
  - `sandboxGusConfigText`. Input `'dbVendor=Postgres\ndbiDsn=dbi:Pg:dbname=unidb_rebuild02_isftest;host=localhost;port=5432\ndatabasePassword=SENTINEL\n'` with `'jbrestel_sbx_a_x'` → the same text with only `dbname=jbrestel_sbx_a_x`.
  - refusals, each thrown message containing the source path and `dbiDsn`/`dbname`, and **not** `SENTINEL`:
    - no `dbiDsn` line;
    - only `#dbiDsn=...`;
    - `dbiDsn=dbi:Pg:host=localhost`;
    - two uncommented `dbiDsn` lines.
  - `writeSandboxGusConfig` creates the file with mode `0o600` (`statSync(p).mode & 0o777`).
- [ ] **Step 2: Run** `yarn test:one tests/sandbox-db.test.js`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** in `shared/scripts/lib/sandbox-db.js`. Match `dbiDsn` lines with `^\s*dbiDsn\s*=`, and replace with `/(dbname=)[^;]*/`.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "sandbox-db: names and sandbox gus.config"`

---

### Task 3: Create, drop and list through the image

**Files:**
- Create: `shared/scripts/lib/tools/sandboxAdmin.pl`
- Modify: `shared/scripts/lib/sandbox-db.js`
- Test: `tests/sandbox-db.test.js`, `tests/sandbox-admin-pl.test.js` (pure Perl subs, skipped when `perl` is absent, following `tests/genome-trial-select-rows.test.js`)

**Interfaces:**
- Consumes: Task 2 functions. `bindMount` and `inspectImage` from `shared/scripts/genome/trial/gus.js` (both skills that carry sandbox-db already carry gus.js).
- Produces:
  - `SANDBOX_ADMIN_SCRIPT` (host path) and `SANDBOX_ADMIN_MOUNT = '/opt/curator/sandboxAdmin.pl'`
  - `openSandboxEnv({ root, datasetType }): { typeDir, sandbox }` throws naming the env.json path when there is no `sandbox` block
  - `ensureSandbox({ typeDir, sandbox, proposalId, fresh, user = os.userInfo().username, exec, now }): { database, gusConfig, template, createdAt, created: boolean }`
  - `dropSandbox({ sandbox, database, proposalId, exec }): 'dropped' | 'absent'`
  - `listSandboxes({ sandbox, user, allUsers = false, exec }): Array<{ database, proposalId, user, createdAt }>`
- Script protocol: `perl sandboxAdmin.pl <action> ...`. It reads `$GUS_HOME/config/gus.config` through `GUS::Supported::GusConfig`, connects with `dbname=postgres` substituted into the DSN, and uses `AutoCommit => 1`. Output is TSV on stdout. On failure it dies with one line, `sandboxAdmin: <reason>`, and never echoes the DSN or the config.
  - `istemplate <t>` prints `t`, `f` or `missing`.
  - `create <name> <template> <commentJson>` runs `CREATE DATABASE <q name> TEMPLATE <q template>`, then `COMMENT ON DATABASE`. If the template has other sessions (`pg_stat_activity`), it dies with `template <t> has N open session(s)`.
  - `drop <name> <proposalId>` prints `absent` or `dropped`. It dies when the comment JSON's `proposalId` differs, or when sessions are connected (`N session(s) connected to <name>`).
  - `list` prints `name\tcomment` for every database whose comment JSON has `"curator":"sandbox"`.
  - Names are re-checked against the `isSandboxName` regex in Perl before any DDL.
- Comment JSON: `{"curator":"sandbox","proposalId":...,"user":...,"createdAt":...}`.

- [ ] **Step 1: Write failing tests** in `tests/sandbox-db.test.js`, with a fake `exec` that records calls and replies by action:
  - `ensureSandbox fresh` creates the sandbox:
    - calls run in order: `docker image inspect`, `istemplate`, `drop` (a fresh sandbox drops any old one first), `create`;
    - every `docker run` arg list contains `--pull never`, `--network host`, a read-only mount of `sandbox.gusConfig` at `<GUS_HOME>/config/gus.config`, and the admin script mount;
    - it returns `database === sandboxName(user, id)`;
    - `gusConfig` is written under `proposals/<id>/sandbox/`.
  - `ensureSandbox` when `istemplate` prints `f`: it throws a message containing `IS_TEMPLATE true` and the template name, and makes no `create` call.
  - `ensureSandbox` when `istemplate` prints `missing`: it throws, naming the template.
  - `ensureSandbox not fresh, already listed`: no `create` call, and `created === false`.
  - `create fails with open sessions`: the exec error stderr is `sandboxAdmin: template unidb_rebuild02_isftest has 1 open session(s)`. The thrown message contains that line and `close its sessions`.
  - `failure never leaks`: the fake gus.config holds `SENTINEL`; exec throws with stderr `DBI connect(dbname=postgres;host=h) failed: SENTINEL`. The thrown message does not contain `SENTINEL`. Pass through only lines that start with `sandboxAdmin:`; otherwise report `the database refused the connection; check the sandbox gus.config's server and login`.
  - `dropSandbox` returns `'absent'` / `'dropped'` from stdout. It refuses `isSandboxName === false` names before any exec.
  - `listSandboxes` parses the comment JSON. Without `allUsers` it keeps only `user` matches.

  In `tests/sandbox-admin-pl.test.js`, run `perl -e 'require ".../sandboxAdmin.pl"; ...'`:
  - `checkName` accepts `jbrestel_sbx_a_c63a2779` and dies on `unidb_rebuild02_isftest`;
  - `maintenanceDsn('dbi:Pg:dbname=x;host=h')` returns `dbi:Pg:dbname=postgres;host=h`.
- [ ] **Step 2: Run** `yarn test:one tests/sandbox-db.test.js tests/sandbox-admin-pl.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** `sandboxAdmin.pl` (subs `checkName`, `maintenanceDsn`, `main` guarded by `unless caller`, like `selectRows.pl`) and the three functions. Docker args:

  `run --rm --pull never --network host -u <uid:gid> -e HOME=/tmp --mount <gus.config ro> --mount <script ro> <image> perl /opt/curator/sandboxAdmin.pl <action> ...`

  `GUS_HOME` comes from `inspectImage(sandbox.image)`.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "sandbox-db: create, drop and list through sandboxAdmin.pl"`

---

### Task 4: Lazy sandbox registry and shared-file wiring

**Files:**
- Create: `shared/scripts/dataset-types/sandboxes.js`
- Modify: root `package.json` `sharedFiles` (add `scripts/lib/sandbox-db.js` and `scripts/lib/tools/sandboxAdmin.pl` for `["verify-genome","load-proposals"]`; add `scripts/dataset-types/sandboxes.js` for every skill that carries `scripts/lib/verification-ops.js`), `.gitattributes`
- Test: `tests/lazy-dataset-types.test.js`

**Interfaces:**
- Consumes: `hasSandbox` (Task 1); `openSandboxEnv`, `dropSandbox` (Task 3); `workAreaOf` from `lib/validation-workspace.js`; `readTrialRecord` from `genome/trial/record.js` is **not** imported (type-agnostic). The drop reads `trial/trial.json` as plain JSON for `sandbox.database`.
- Produces: `sandboxDisposal({ root, proposalId, exec }): { applies(datasetType): boolean, recorded(datasetType): string | null, drop(datasetType): string | null }`.
  - `applies` = `hasSandbox`.
  - `recorded` reads `<workArea>/trial/trial.json`'s `sandbox.database`, or null when there is no record or no sandbox.
  - `drop` loads `../lib/sandbox-db.js` through `loadLazy` (literal path) and drops `recorded`. It returns the name, or null when nothing is recorded.

- [ ] **Step 1: Write failing tests**:
  - `applies('bulk-rnaseq') === false`, and `drop('bulk-rnaseq')` returns null without importing sandbox-db.
  - A temp workspace with `annotated-genome-validation/env.json` carrying a sandbox block, and `proposals/P/preprocess/trial/trial.json` `{ sandbox: { database: 'j_sbx_p_xxxxxxxx' } }` → `recorded('genome-assembly') === 'j_sbx_p_xxxxxxxx'`. `drop` calls the injected exec with action `drop j_sbx_p_xxxxxxxx P`.
- [ ] **Step 2: Run** `yarn test:one tests/lazy-dataset-types.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** `sandboxes.js`, then update `sharedFiles` and `.gitattributes`.
- [ ] **Step 4: Run** `yarn test:one tests/lazy-dataset-types.test.js`, `yarn sync-shared`, `node bin/sync-shared.js --check`, `node bin/skill-closure.js`. Expected: PASS, then "0 unresolved, 0 unreachable".
- [ ] **Step 5: Commit** `git commit -m "Lazy sandbox registry; carry sandbox-db only where a type has one"`

---

### Task 5: Trial runs in the sandbox (record v3, no GUS Undo)

**Files:**
- Modify: `shared/scripts/genome/commands/trial.js`, `shared/scripts/genome/trial/record.js`, `shared/scripts/genome/trial/steps.js` (delete `undoPlan`), `shared/scripts/genome/trial/qa.js` (delete `leftoversSql`, `invocationRowsSql`, `invocationRowFindings`), `shared/scripts/genome/trial/model-image.js`, `shared/scripts/genome/genome-pipeline.js`, `shared/scripts/lib/validation-workspace.js`
- Test: `tests/genome-trial.test.js`, `tests/genome-trial-record.test.js`, `tests/genome-trial-steps.test.js`, `tests/genome-trial-qa.test.js`, `tests/genome-trial-model-image.test.js`, `tests/genome-trial-preflight.test.js`, `tests/genome-pipeline-cli.test.js`, `tests/genome-trial-helpers.js`, `tests/validation-workspace.test.js`

**Interfaces:**
- Consumes: `openSandboxEnv`, `ensureSandbox`, `dropSandbox`, `listSandboxes` (Task 3).
- Produces:
  - `workAreaContext(workDir): { root, typeDir, proposalId }` in `validation-workspace.js`. It is the inverse of `workAreaOf`, and throws unless `workDir` is `<root>/<validationWorkspace>/proposals/<id>/preprocess`.
  - `TRIAL_SCHEMA_VERSION = 3`. A record has `sandbox: { database, template, createdAt }`, and `database === sandbox.database`. `kept` and `undone` are removed.
  - `runTrial({ workDir, taxonId, exec, now, user, sandboxUser }): { record, restarted: string | null }`
  - `dropTrial({ workDir, exec }): { dropped: string | null }`
  - `modelTag(template, fingerprint)`: same function, now called with the template name.
  - CLI: `trial --workDir <dir> --taxonId <id>` and `trial --workDir <dir> --undo`. `--image`, `--gusConfig` and `--keep` are rejected with the usage text.

- [ ] **Step 1: Write failing tests**. Update `genome-trial-helpers.js`: `trialWorkDir` builds `<root>/annotated-genome-validation/proposals/<id>/preprocess`, with an `env.json` sandbox block and a template gus.config. The fake exec answers the `sandboxAdmin.pl` actions. Tests:
  - `fresh trial creates the sandbox and loads into it`:
    - exec order: `istemplate`, `drop`, `create`, then the ga steps;
    - every ga docker run mounts `proposals/<id>/sandbox/gus.config`;
    - the record has `sandbox.database === sandboxName(...)`, `sandbox.template === 'unidb_rebuild02_isftest'` and `result === 'passed'`;
    - no `Undo` or `InsertSequenceFeaturesUndo` plugin is ever called;
    - the sandbox is not dropped at the end.
  - `model image tagged by template`: the tag starts with `gus_isf-model:unidb_rebuild02_isftest-`.
  - `resume reuses the sandbox`: an incomplete v3 record whose sandbox `listSandboxes` reports → no `create`, steps continue, `restarted === null`.
  - `resume with sandbox gone starts fresh` (Review Focus 4): an incomplete record whose sandbox is not listed → `create` is called, and `restarted` matches `/sandbox .* no longer exists/`.
  - `committed failure starts fresh`: a record whose last ISF attempt failed with an AlgInvocationId → `create` is called, and `restarted` matches `/failed after loading rows/`.
  - `finished trial re-run starts fresh`: a passed record → `create` is called, and `restarted` matches `/already finished/`.
  - `image changed starts fresh`: the record's `image.digest` differs → fresh, and `restarted` matches `/image/`.
  - `v2 record refused`: `readTrialRecord` on `schemaVersion: 2` throws with `delete trial/trial.json and run trial again`.
  - `dropTrial`:
    - drops `record.sandbox.database` and removes `trial/trial.json` and `proposals/<id>/sandbox/gus.config`;
    - returns `{ dropped: name }`;
    - with no record, it returns `{ dropped: null }`.
  - `workAreaContext`: round-trips `workAreaOf(typeDir, 'P')`, and throws on `/tmp/x`.
  - CLI: `trial --image x` and `trial --keep` exit non-zero with the usage text.
  - preflight: a leftover trial database in a fresh sandbox → the message contains `template unidb_rebuild02_isftest is not clean`.

  Delete the tests for `undoPlan`, `leftoversSql`, `invocationRowsSql`, `invocationRowFindings`, `runTrialUndo`, `--keep`.
- [ ] **Step 2: Run** `yarn test:one tests/genome-trial*.test.js tests/genome-pipeline-cli.test.js tests/validation-workspace.test.js`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** In `startOrResume`, resume only when all of these hold:
  - the record is incomplete;
  - it is not stale (`staleProblem`);
  - it has no `committedFailure`;
  - the image digest is unchanged;
  - its sandbox is listed.

  Otherwise call `ensureSandbox({ fresh: true })`, start a new record, and set `restarted` to the reason (null when there was no previous record).

  Replace every `UNDO_FIRST` / `RESUME_OR_UNDO` next-step with "run trial again; it starts from a fresh sandbox". `currentDatabase` checks against `sandbox.database`.

  The CLI prints `Sandbox: <name> (from <template>)` and `Restarted: <reason>` when one was given. It no longer prints the kept/undone lines.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "trial loads into a per-proposal sandbox; drop GUS Undo (trial.json v3)"`

---

### Task 6: Validator and delivery provenance

**Files:**
- Modify: `shared/scripts/dataset-types/genome-assembly/preprocess.js` (`preprocessedProblems`), `shared/scripts/dataset-types/genome-assembly/delivery.js:72`
- Test: `tests/genome-validators.test.js`, `tests/genome-delivery.test.js`, `tests/preprocessed.test.js`

**Interfaces:**
- Consumes: record v3 (Task 5).
- Produces: provenance `{ ..., database: trial.sandbox.database, template: trial.sandbox.template, release, generator }`.

- [ ] **Step 1: Write failing tests**:
  - A passed v3 record with `sandbox` → no problem about undone or kept.
  - A record missing `sandbox` → the problem `trial/trial.json names no sandbox; run genome-pipeline.js trial again`.
  - Delivery provenance includes `template: 'unidb_rebuild02_isftest'` and `database` equal to the sandbox name.

  Update fixtures that set `undone: true` / `kept: true` to the v3 shape.
- [ ] **Step 2: Run** `yarn test:one tests/genome-validators.test.js tests/genome-delivery.test.js tests/preprocessed.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.** Replace the `undone || kept` check, and add `template` to the provenance.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "Validator and provenance read the trial's sandbox"`

---

### Task 7: mark-ready and request-revision drop the sandbox

**Files:**
- Modify: `shared/scripts/lib/verification-ops.js` (`markReady`, `requestRevision`), `shared/scripts/mark-ready.js`, `shared/scripts/request-revision.js`
- Test: `tests/verification-ops.test.js` (or the existing file covering `markReady` / `requestRevision`; find it with `grep -l markReady tests/*.test.js`)

**Interfaces:**
- Consumes: `sandboxDisposal` (Task 4).
- Produces:
  - `markReady({ ..., sandbox })` returns `{ ..., droppedSandbox: string | null }`.
  - When the drop fails, `disposeError` names the database and `genome-pipeline.js trial --workDir <work> --undo`, and the workspace is **not** removed, so the record survives.
  - `requestRevision({ ..., sandbox })` returns `{ ..., droppedSandbox, dropError }`.
  - request-revision usage: `node request-revision.js [--workspace <root>] <proposal> "<reason>"`.

- [ ] **Step 1: Write failing tests**:
  - `markReady` drops the sandbox before disposing the workspace (order is asserted through the fakes).
  - `markReady` drop failure: the ticket is still `ready`, `disposeError` contains the database name, and `dispose` is not called.
  - Review Focus 5: the trial.json records `alice_sbx_p_xxxxxxxx`, the process runs as a different user, and the drop targets `alice_sbx_p_xxxxxxxx`.
  - `requestRevision` for a genome proposal on master without `sandbox` throws `--workspace is required for genome-assembly` before any ticket call.
  - `requestRevision` with a sandbox: the ticket is set to `revision`, then the drop happens.
  - `requestRevision` drop failure: it resolves with `dropError` (warning), and the ticket is still `revision`.
  - `requestRevision` for a bulk-rnaseq proposal needs no `--workspace`.
- [ ] **Step 2: Run** the test file. Expected: FAIL.
- [ ] **Step 3: Implement.** The CLIs build `sandboxDisposal({ root: values.workspace, proposalId })` when `--workspace` is given. They print `Dropped sandbox: <name>`, and any `dropError` as `Warning:`.
- [ ] **Step 4: Run** the test file. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "mark-ready and request-revision drop the proposal's sandbox"`

---

### Task 8: Orphan listing CLI

**Files:**
- Create: `shared/scripts/sandbox.js` (sharedFiles: `["verify-genome","load-proposals"]`)
- Test: `tests/sandbox-cli.test.js`

**Interfaces:**
- Consumes: `openSandboxEnv`, `listSandboxes`, `dropSandbox`, `workAreaOf`.
- Produces:
  - `node sandbox.js --workspace <root> --type <datasetType> list [--all-users]` prints `name\tproposalId\tuser\tcreatedAt\tworkspace|orphan`.
  - `node sandbox.js --workspace <root> --type <datasetType> drop <proposalId>` drops the listed sandbox whose comment matches the proposal id, and refuses when `proposals/<id>/` still exists (use mark-ready, request-revision or `trial --undo`).
  - Export `listWithStatus(...)` and `dropOrphan(...)` for tests.

- [ ] **Step 1: Write failing tests**:
  - a listed sandbox whose `proposals/<id>/` is missing → `orphan`;
  - present → `workspace`;
  - `drop` on a proposal whose workspace exists throws `proposals/<id>/ still exists`;
  - `drop` on an orphan calls the `drop <name> <id>` action;
  - `--all-users` is passed through.
- [ ] **Step 2: Run** `yarn test:one tests/sandbox-cli.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement**, then `yarn sync-shared`.
- [ ] **Step 4: Run** the tests, `node bin/sync-shared.js --check` and `node bin/skill-closure.js`. Expected: PASS, then 0 unresolved and 0 unreachable.
- [ ] **Step 5: Commit** `git commit -m "sandbox.js: list and drop orphaned sandboxes"`

---

### Task 9: Skill text, docs, version

**Files:**
- Modify: `skills/verify-genome/SKILL.md`. Change these:
  - the description: "the data loader runs the trial ISF load" becomes "runs the trial ISF load in a sandbox copy of the template";
  - lines 67–91, the trial section: Claude runs `trial --workDir <work> --taxonId <id>`, which creates the sandbox, and `--undo` drops it;
  - line 145, provenance;
  - line 158: replace "Never run `trial`" with "Never write to any database other than the proposal's sandbox; never read the gus.config";
  - the mark-ready and request-revision commands gain `--workspace`;
  - the env.json section gains the `sandbox` block.
- Modify: `shared/resources/verify-procedure.md` (env.json `sandbox` block; request-revision `--workspace`), `docs/development.md:520-600` (trial CLI, sandbox lifecycle, model image tagged by template, `sandbox.js`), `package.json` and `.claude-plugin/plugin.json` version `5.0.0`
- Test: `tests/skill-imports.test.js`, full suite

- [ ] **Step 1: Edit** the files above. Then `grep -rn -- "--gusConfig\|--image\|--keep\|trial --undo is needed" skills shared docs/development.md`. Expected: no hits outside `docs/superpowers/`.
- [ ] **Step 2: Run** `yarn sync-shared`, `node bin/sync-shared.js --check`, `node bin/skill-closure.js`, `yarn test`. Expected: all pass, then 0 unresolved and 0 unreachable.
- [ ] **Step 3: Commit** `git commit -m "verify-genome runs trials in sandboxes (5.0.0)"`

---

### Acceptance (John present)

- [ ] Set the `sandbox` block in `annotated-genome-validation/env.json`.
- [ ] Run `trial` on the proposal that stopped before trial. Confirm:
  - a `jbrestel_sbx_…` database appears;
  - QA passes;
  - `sandbox.js list` shows it as `workspace`.
- [ ] Run `request-revision` or `mark-ready` with `--workspace`, and confirm the database is gone.
