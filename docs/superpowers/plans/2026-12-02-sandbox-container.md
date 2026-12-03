# Sandbox Containers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace per-proposal server sandbox databases with per-proposal containers started from a baked, secret-free template image.

**Architecture:** `lib/sandbox-db.js` becomes a container module: create, connect (start or resume), remove and list labelled containers through `docker`, with all admin SQL run via `docker exec … psql -U postgres` over local trust. A per-sandbox secret lives only in `proposals/<id>/sandbox/pg_service.conf`. gus.config points at `dbi:Pg:service=<container>` with an empty password. The trial runner, disposal, the `sandbox.js` CLI and provenance switch from database and template names to container, host and template-image digest. The template image is built by a skill-local script that restores from a filtered, reviewed TOC.

**Tech Stack:** Node.js (stdlib only, ESM), `node:test`, Docker CLI, Postgres 18.4 (`postgres:18.4` image), Perl GUS image `gus_isf`.

**Spec:** `docs/superpowers/specs/2026-12-02-sandbox-container-design.md`

## Global Constraints

- No npm dependencies in skills; Node stdlib only.
- Edit shared code in `shared/`, then `yarn sync-shared` (the worktree has no husky hook). Never hand-edit copies in `skills/`.
- After each task that touches `shared/` or `sharedFiles`: `node bin/sync-shared.js --check` and `node bin/skill-closure.js` report 0 unresolved, 0 unreachable.
- Secret: the password never appears in `exec` arguments, `-e` values, stdin (only the SCRAM verifier does), printed lines, records, logs or any file but `pg_service.conf`.
- Never publish on `0.0.0.0`: always `-p 127.0.0.1::5432`.
- Never remove a container unless its name passes `isSandboxName` and its label `org.veupathdb.curator.proposalId` equals the proposal being disposed.
- Every `docker run` the runner issues uses `--pull never`.
- Removal is `docker rm -f -v` (the official image's `VOLUME` leaves an anonymous volume otherwise).
- `trial.json` schema 4; older records are refused with a `Next:` naming the server database to drop by hand.
- Error style: `PipelineError('trial', <file or thing>, <problem>, <next step>)` in the trial; plain `Error` with `{ problem, hint }` in `sandbox-db.js`, as today.
- Comments: only where the code is not self-describing; 1–3 lines; no example values that go stale.
- Version: 6.0.0 in `package.json` and `.claude-plugin/plugin.json`.
- Tests: run the task's test file plus files that import what changed (`yarn test:one tests/<file>.test.js`); full `yarn test` at Tasks 6 and 10.

## Review Focus

1. **A same-named container that is not ours** (no sandbox label, or another proposal's) must make create fail with a message naming the container, and never be removed. Test in Task 3.
2. **A container restarted since the last run** (after a reboot it is `exited`, then gets a new port). Resume starts it, waits until it is ready, rewrites `port=` only and keeps the password. Test in Task 3 (`connectSandbox`).
3. **`docker port` output with more than one line** (IPv4 and IPv6, or an unexpected bind). Only the `127.0.0.1:<port>` line counts; anything else bound fails instead of being used. Test in Task 3.
4. **The image's database never becomes ready** (wrong `PGDATA`, so the server is empty or crash-looping). The readiness wait times out with the container's last 20 log lines and `Next:`, and the container is removed so no orphan is left. Test in Task 3.
5. **Trial interrupted between create and the first record save.** `trial.json` is saved right after `ensureSandbox`, so `--undo` and disposal find the container. Test in Task 5 (a preflight refusal still leaves a record naming the container).

---

## File Structure

| File | Responsibility |
|---|---|
| `shared/scripts/lib/scram.js` (new) | `scramSha256Verifier`: Postgres's SCRAM-SHA-256 verifier string |
| `shared/scripts/lib/sandbox-files.js` (new) | the `proposals/<id>/sandbox/` paths; service file and gus.config text; atomic mode-600 writes; port rewrite |
| `shared/scripts/lib/sandbox-db.js` (rewrite) | container lifecycle, template-image labels, env.json `sandbox` block |
| `shared/scripts/lib/validation-env.js` | the new `sandbox` shape |
| `shared/scripts/lib/tools/sandboxAdmin.pl` (delete) | — |
| `shared/scripts/genome/trial/gus.js` | `dockerRunArgs` mounts the service file and sets `PGSERVICEFILE` |
| `shared/scripts/genome/trial/model-image.js` | the model build mounts the service file too |
| `shared/scripts/genome/trial/record.js` | schema 4 and the `sandbox` shape |
| `shared/scripts/genome/commands/trial.js` | create, resume and restart against containers; host; `dropTrial` |
| `shared/scripts/genome/genome-pipeline.js` | the `Sandbox:` and `Connect:` lines |
| `shared/scripts/genome/trial/qa.js` | profile totals (`statements`, `dbSeconds`) |
| `shared/scripts/dataset-types/sandboxes.js` | disposal by container and host; legacy records |
| `shared/scripts/sandbox.js` | `list` with state, `drop` by label |
| `shared/scripts/dataset-types/genome-assembly/delivery.js` | provenance `templateImage` |
| `skills/verify-genome/scripts/isf-template/*` (new, skill-local) | Dockerfile, `buildIsfTemplateImage.bash`, `restore-filter.json`, `filterRestoreList.js` |
| `tests/sandbox-docker-fake.js` (new) | the Docker stand-in for container commands, shared by the trial and sandbox tests |

---

### Task 1: SCRAM verifier and sandbox files

**Files:**
- Create: `shared/scripts/lib/scram.js`, `shared/scripts/lib/sandbox-files.js`
- Modify: `package.json` (`sharedFiles`: both, for `verify-genome` and `load-proposals`)
- Test: `tests/scram.test.js`, `tests/sandbox-files.test.js`

**Interfaces:**
- Produces:
  - `scramSha256Verifier(password: string, { salt?: Buffer (16 random bytes), iterations = 4096 }) -> string`, formatted `SCRAM-SHA-256$<iterations>:<salt b64>$<StoredKey b64>:<ServerKey b64>`.
  - `sandboxFiles(typeDir, proposalId) -> { dir, serviceFile, gusConfig }`, under `<typeDir>/proposals/<id>/sandbox/`.
  - `serviceFileText({ service, port, database, login, password }) -> string`: `[<service>]\nhost=127.0.0.1\nport=<port>\ndbname=<database>\nuser=<login>\npassword=<password>\n`.
  - `withServicePort(text: string, port: number) -> string`: replaces only the `port=` line. Throws when there is not exactly one.
  - `sandboxGusConfigText({ service, login, gusUser, project }) -> string`, with keys `dbVendor=Postgres`, `dbiDsn=dbi:Pg:service=<service>`, `databaseLogin`, `databasePassword=` (empty), `userName`, `group=dontcare`, `project`, `perl=/usr/bin/perl`, `coreSchemaName=core`. (Later: `md5sum=/usr/bin/md5sum` added, and `group` comes from the template's `core.usergroup`, passed in by `ensureSandbox`.)
  - `writePrivateFile(path, text)`: mode 600, temporary name then rename, makes the directory.
  - `removeSandboxFiles(typeDir, proposalId)`: `rm -rf` of `dir`.

- [ ] **Step 1: Write the failing tests**

`tests/scram.test.js`, checked against the RFC 7677 §3 exchange:

```js
test('verifier reproduces the RFC 7677 server signature', () => {
  const salt = Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64');
  const v = scramSha256Verifier('pencil', { salt, iterations: 4096 });
  const [, rest] = v.split('$4096:');
  const [saltB64, keys] = rest.split('$');
  assert.equal(saltB64, 'W22ZaJ0SNY7soEsUEjb6gQ==');
  const serverKey = Buffer.from(keys.split(':')[1], 'base64');
  const authMessage = 'n=user,r=rOprNGfwEbeRWgbNEkqO,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,'
    + 's=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096,c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0';
  assert.equal(createHmac('sha256', serverKey).update(authMessage).digest('base64'), '6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=');
});
test('verifier never contains the password and uses a fresh salt by default', ...);
```

`tests/sandbox-files.test.js`: `serviceFileText` matches the exact text above. `withServicePort` changes only the port and keeps `password=`, and throws on zero or two `port=` lines. The gus.config has `databasePassword=` with nothing after it and `dbiDsn=dbi:Pg:service=<s>`. `writePrivateFile` leaves mode `0o600` and no `.tmp-*` file. `removeSandboxFiles` deletes the directory and does not throw when it is absent.

- [ ] **Step 2: Run and confirm they fail** (`yarn test:one tests/scram.test.js tests/sandbox-files.test.js`: module not found)
- [ ] **Step 3: Implement.** SaltedPassword = `pbkdf2Sync(password, salt, iterations, 32, 'sha256')`; ClientKey = HMAC(SaltedPassword, "Client Key"); StoredKey = SHA256(ClientKey); ServerKey = HMAC(SaltedPassword, "Server Key").
- [ ] **Step 4: Run, confirm they pass**
- [ ] **Step 5: `yarn sync-shared`, closure check, commit** (`Sandbox files and SCRAM verifier`)

---

### Task 2: env.json `sandbox` block and template-image labels

**Files:**
- Modify: `shared/scripts/lib/validation-env.js:45-49`, `shared/scripts/lib/sandbox-db.js` (`openSandboxEnv`, new `templateImageInfo`)
- Test: `tests/validation-env.test.js`, `tests/sandbox-db.test.js` (replace its server-mode cases)

**Interfaces:**
- Produces:
  - `openSandboxEnv({ root, datasetType }) -> { typeDir, sandbox: { image, templateImage } }`.
  - `templateImageInfo(ref, { exec }) -> { id, database, login, gusUser, project }`, from `docker image inspect`. It reads the labels `org.veupathdb.isf-template.{database,login,gusUser,project}`.
  - `TEMPLATE_LABEL = 'org.veupathdb.isf-template.'` (exported).

- [ ] **Step 1: Failing tests**
  - validation-env: `{ image, templateImage }` is valid. A block with `gusConfig`, `template` or `role` returns `'"sandbox" changed: it is now { "image", "templateImage" }; remove "gusConfig", "template" and "role"'`. A missing or empty `templateImage` returns `'"sandbox" must be { "image", "templateImage" }'`.
  - `templateImageInfo`:
    - a missing image throws `Docker image <ref> not found; build it with scripts/isf-template/buildIsfTemplateImage.bash, or fix "sandbox.templateImage" in env.json`;
    - each missing label throws `Docker image <ref> has no label org.veupathdb.isf-template.<name>; rebuild it with scripts/isf-template/buildIsfTemplateImage.bash`;
    - a login of `gus_r` or `gus_w` throws.
- [ ] **Step 2: Run, confirm failure**
- [ ] **Step 3: Implement** both. `openSandboxEnv`'s missing-block message names `{ "image", "templateImage" }`.
- [ ] **Step 4: Run, confirm pass**
- [ ] **Step 5: Commit** (`env.json sandbox names a template image`)

---

### Task 3: Container lifecycle in `sandbox-db.js`

**Files:**
- Modify: `shared/scripts/lib/sandbox-db.js` (delete `sandboxGusConfigText`, `writeSandboxGusConfig`, `sandboxGusConfigPath`, `runAdmin`, `checkTemplate`, `SANDBOX_ADMIN_*`; keep `sandboxName` and `isSandboxName` unchanged)
- Delete: `shared/scripts/lib/tools/sandboxAdmin.pl`, `tests/sandbox-admin-pl.test.js`; its `sharedFiles` entry
- Create: `tests/sandbox-docker-fake.js`
- Test: `tests/sandbox-db.test.js`

**Interfaces:**
- Consumes: Task 1 (files, verifier) and Task 2 (`templateImageInfo`).
- Produces:
  - `SANDBOX_LABEL = 'org.veupathdb.curator.'` with keys `sandbox`, `proposalId`, `user`, `createdAt`, `templateImage`.
  - `ensureSandbox({ typeDir, sandbox, proposalId, user, host, exec, now, newPassword, sleep, readyTimeoutMs = 120000 }) -> { container, host, database, templateImage, templateImageRef, createdAt, files: { serviceFile, gusConfig }, port, login }`. It always makes a fresh container: it removes this proposal's same-named container first, and refuses one that is not this proposal's.
  - `connectSandbox({ typeDir, proposalId, container, exec, sleep, readyTimeoutMs }) -> { port, files } | { missing: 'container' | 'serviceFile' }`. It starts an `exited` container, waits until it is ready, and rewrites the port.
  - `dropSandbox({ container, proposalId, exec }) -> 'removed' | 'absent'`.
  - `listSandboxes({ user, allUsers = false, exec }) -> [{ container, proposalId, user, createdAt, templateImage, state }]`, where `state` is Docker's `State.Status`.
  - `fakeContainers()` in `tests/sandbox-docker-fake.js`: `{ exec, calls, state }`, where `state.containers` maps names to `{ labels, status, port, database, roles }`. It handles `run -d`, `exec [-i]`, `port`, `ps -a -q --filter`, `inspect`, `start`, `rm -f -v`, `image inspect` and `logs --tail`.

Docker commands, exactly:
- create: `docker run -d --pull never --name <c> --label <k>=<v>… -p 127.0.0.1::5432 --shm-size 1g <templateImage id>`;
- ready: `docker exec <c> pg_isready -U postgres -d <database>`, polled every 1 s through `sleep(ms)` until `readyTimeoutMs`;
- password: `docker exec -i <c> psql -X -q -v ON_ERROR_STOP=1 -U postgres -d postgres`, with stdin `SET pg_stat_statements.track_utility = off;\nALTER ROLE "<login>" PASSWORD '<verifier>';\n`;
- extension: `docker exec <c> psql -X -q -v ON_ERROR_STOP=1 -U postgres -d <database> -c 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements'`;
- port: `docker port <c> 5432/tcp`; the one line must be `127.0.0.1:<n>`;
- list: `docker ps -a -q --filter label=org.veupathdb.curator.sandbox=1`, then `docker inspect <ids…>`.

`newPassword` defaults to `() => randomBytes(24).toString('base64url')`. `sleep` defaults to a synchronous `Atomics.wait` sleep.

- [ ] **Step 1: Failing tests** (fake from `tests/sandbox-docker-fake.js`):
  - create: the run args hold every label, `127.0.0.1::5432`, no `-e`, no `-v` and no `--mount`. A ready wait follows. The ALTER ROLE stdin holds a `SCRAM-SHA-256$4096:` verifier and not the password. Service file and gus.config are written. The return has `port` from `docker port`.
  - readiness timeout (Review Focus 4): the error holds the last log lines, and `rm -f -v` is called.
  - a same-named container without our labels, or with another proposal's id, is refused (`container <c> exists and is not this proposal's sandbox; remove or rename it`) and not removed (Review Focus 1).
  - `connectSandbox`: running → port read; `exited` → `start`, ready, new port written, password line unchanged (Review Focus 2); no container → `{ missing: 'container' }`; no service file → `{ missing: 'serviceFile' }`.
  - `docker port` printing `0.0.0.0:5000` or two lines → refused (Review Focus 3).
  - `dropSandbox`: a non-sandbox name throws before any docker call; a label mismatch throws; absent → `'absent'`; otherwise `'removed'` via `rm -f -v`.
  - `listSandboxes`: filters by user unless `allUsers`; maps labels and state.
- [ ] **Step 2: Run, confirm failure**
- [ ] **Step 3: Implement** in `sandbox-db.js`. Docker failures map to errors: `ENOENT` → `docker is not on PATH`; other failures → `<action> of sandbox <c> failed: <failureOutput>`. Stderr is never echoed for the password command: its failure message is fixed text, `setting the sandbox login's password failed`.
- [ ] **Step 4: Run, confirm pass**
- [ ] **Step 5: Sync, closure, commit** (`Sandboxes are containers from the template image`)

---

### Task 4: GUS containers reach the sandbox through the service file

**Files:**
- Modify: `shared/scripts/genome/trial/gus.js` (`dockerRunArgs`), `shared/scripts/genome/trial/model-image.js` (`ensureModelImage` run args), `tests/genome-trial-helpers.js` (`assertRunShape`)
- Test: `tests/genome-trial-gus.test.js`, `tests/genome-trial-model-image.test.js`

**Interfaces:**
- Produces:
  - `SERVICE_FILE_MOUNT = '/opt/curator/pg_service.conf'` (exported from `gus.js`).
  - The run context gains `serviceFile` (an absolute host path). `dockerRunArgs` throws if it is missing. It adds `--mount <serviceFile → SERVICE_FILE_MOUNT, readonly>` and `-e PGSERVICEFILE=/opt/curator/pg_service.conf`.
  - `ensureModelImage` passes the same mount and `-e`.

- [ ] **Step 1: Failing tests.** The run args contain the read-only service mount and `PGSERVICEFILE=/opt/curator/pg_service.conf`. A context without `serviceFile` throws `run context has no serviceFile`. `assertRunShape` rejects a GUS run without the service mount.
- [ ] **Step 2: Run, confirm failure**
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run, confirm pass** (the trial tests will fail until Task 5; run only these files)
- [ ] **Step 5: Commit** (`GUS runs connect through the sandbox service file`)

---

### Task 5: Trial against sandbox containers

**Files:**
- Modify: `shared/scripts/genome/trial/record.js` (`TRIAL_SCHEMA_VERSION = 4`, `missingField.sandbox`, older-schema `Next:`), `shared/scripts/genome/commands/trial.js`, `shared/scripts/genome/genome-pipeline.js` (`trialLines`, `--undo` output)
- Modify: `tests/genome-trial-helpers.js` (`trialWorkDir` writes `{ image, templateImage }`; `fakeDocker` delegates container commands to `fakeContainers`; the `database` select answers the container's database, read from the run's mounted service file), `tests/genome-work-area.js` (schema 4 record)
- Test: `tests/genome-trial.test.js`, `tests/genome-trial-record.test.js`, `tests/genome-trial-preflight.test.js`, `tests/genome-pipeline-cli.test.js`

**Interfaces:**
- Consumes: Task 3 (`ensureSandbox`, `connectSandbox`, `dropSandbox`, `listSandboxes`, `templateImageInfo`, `sandboxFiles`, `removeSandboxFiles`) and Task 4 (`serviceFile` in the context).
- Produces:
  - `trial.json` `sandbox: { container, host, database, templateImage, templateImageRef, createdAt }`. There is no top-level `database` and no `template`.
  - `runTrial(options)` gains `host = os.hostname()` and passes through `newPassword` and `sleep` for tests. It returns `{ record, restarted, connect: { container, serviceFile } }`.
  - `dropTrial({ workDir, exec, host })` returns one of:
    - `{ dropped: <container> }`;
    - `{ dropped: null }` (no record);
    - `{ legacy: <database> }` (schema 3: removes `trial.json` and `sandbox/`, drops nothing).

  It throws `PipelineError` when the record's host differs, with problem `sandbox <c> is on host <h>` and next `run trial --undo on <h>, or drop it there with sandbox.js drop`.

`restartReason` order (exact reasons):
1. `trial already finished`
2. stale (unchanged)
3. committed failure (unchanged)
4. `image <image> is <id>, not <digest> the trial started with`
5. `template image changed from <old id> to <new id>`
6. `sandbox <c> is on host <h>, not this one`
7. `no step ran in <c>; starting from a fresh container`
8. `sandbox <c> no longer exists`
9. `sandbox <c> was created again at <t>; the trial loaded into the one created at <t0>`
10. `<serviceFile> is missing; the sandbox password cannot be recovered`

Reasons 8 and 10 come from `connectSandbox`'s `missing` and the listing's `createdAt`. On a restart, this host's previous container for this proposal is removed whichever user made it; `Restarted:` gets `; removed the earlier sandbox <c>`. The preflight "not clean" messages name the template image ref and point at `"sandbox.templateImage"`. `useModelImage` uses `record.sandbox.database`.

genome-pipeline output after a trial:

```
Sandbox: <container> (<templateImageRef>, <first 12 hex of the id after sha256:>)
Connect: PGSERVICEFILE=<serviceFile> psql "service=<container>"
```

`--undo` prints `Removed sandbox <c>; removed <trial.json>`, or for legacy `Server sandbox <db> was not dropped: drop it by hand; removed <trial.json>`.

- [ ] **Step 1: Rewrite the sandbox-facing tests** in `genome-trial.test.js`, keeping every unrelated test:
  - fresh trial creates a container and loads into it;
  - the model image is tagged by the labelled database;
  - resume reuses a running container;
  - resume starts an exited one;
  - resume of another user's container;
  - container gone → restart;
  - service file gone → restart;
  - recreated `createdAt` → restart;
  - template image digest changed → restart, `Restarted: template image changed from … to …`;
  - another host → restart, and a container on this host is not removed;
  - a restart by another user removes the earlier container;
  - a refused preflight leaves a record naming the container, and `--undo` removes it (Review Focus 5);
  - lock held, lock stale, and an ISF container still running block rerun and `--undo` (unchanged messages);
  - `dropTrial`: removes the container, `trial.json` and `sandbox/`; on another host it throws with that next step; a schema-3 record → `{ legacy }`;
  - the CLI prints the `Sandbox:` and `Connect:` lines, and no line contains the fake password.

  Delete the tests for `IS_TEMPLATE`, `sandbox.role` and CREATEDB.
- [ ] **Step 2: Run, confirm failure**
- [ ] **Step 3: Implement** `record.js`, then `trial.js` (`startOrResume`, `restartReason`, the earlier-container removal, `dropTrial`, `contextOf` with `serviceFile`), then `genome-pipeline.js`.
- [ ] **Step 4: Run the four test files, confirm pass**
- [ ] **Step 5: Sync, closure, commit** (`Trial loads into a sandbox container (trial.json schema 4)`)

---

### Task 6: Profile totals from pg_stat_statements

**Files:**
- Modify: `shared/scripts/genome/trial/qa.js` (`profileDiff`, `profileFindings`)
- Test: `tests/genome-trial-qa.test.js`, `tests/genome-trial.test.js` (the profile assertions)

**Interfaces:**
- Produces: for `source === 'pg_stat_statements'`, `profileDiff` also returns `statements` (the sum of `calls` over all changed rows) and `dbSeconds` (the sum of `total_exec_time` / 1000, rounded to 3 decimals). The `isfTime` finding text becomes `<key>: <seconds> s wall, <dbSeconds> s in the database over <statements> statements, <secondsPerGene> s per gene`. Under the tables fallback it stays `<key>: <seconds> s, <spg> s per gene`.

- [ ] **Step 1: Failing test.** With `statementsAt(1)` before and `statementsAt(2)` after (fixture rows of 2 and 1 calls, and 1.5 and 30 ms per k), `statements === 3` and `dbSeconds === 0.032`. The totals include rows beyond the top 10: test with 12 changed rows.
- [ ] **Step 2: Run, confirm failure**
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run, confirm pass, then the full `yarn test`** (checkpoint)
- [ ] **Step 5: Commit** (`Trial profile records statement count and database time`)

---

### Task 7: Disposal, `sandbox.js`, provenance

**Files:**
- Modify: `shared/scripts/dataset-types/sandboxes.js`, `shared/scripts/sandbox.js`, `shared/scripts/lib/verification-ops.js:41-57` (message text only), `shared/scripts/dataset-types/genome-assembly/delivery.js:71`
- Test: `tests/proposal-ops.test.js` (the sandbox disposal cases near line 2029), `tests/sandbox-cli.test.js`, `tests/lazy-dataset-types.test.js`, the delivery provenance test (`grep -l provenance tests`)

**Interfaces:**
- Consumes: Task 3 (`dropSandbox`, `listSandboxes`) and Task 1 (`removeSandboxFiles`).
- Produces:
  - `sandboxDisposal({ root, proposalId, exec, host = os.hostname() })`. `drop(datasetType)` resolves to:
    - `{ container, result: 'removed' | 'absent' }`;
    - `{ container, host, result: 'elsewhere' }`;
    - `{ database, result: 'legacy' }`;
    - `'unrecorded'` or `'noWorkspace'` (unchanged).

    `removed`, `absent` and `legacy` also run `removeSandboxFiles`. Disposal no longer reads env.json.
  - `recorded(datasetType)` returns the container name, or the legacy database.
  - `describeSandboxDrop`:
    - removed → line `Removed sandbox: <c>`;
    - absent → line `Sandbox <c> was already gone`;
    - elsewhere → note `sandbox <c> is on host <h>; drop it there with sandbox.js drop`;
    - legacy → note `server sandbox <db> was not dropped: drop it by hand`.
  - `sandbox.js list` prints `container, proposalId, user, createdAt, status, state` tab-separated, and needs only `--workspace` and `--type` to find `typeDir`. `drop` prints `Removed: <c>` or `Already absent: <c>`.
  - Delivery provenance `{ …, database, templateImage, release, generator }`. The `template` key is removed.

- [ ] **Step 1: Failing tests:**
  - request-revision removes the container and `sandbox/` but keeps `proposals/<id>/`;
  - mark-ready removes the container;
  - another host → note, nothing removed;
  - a legacy record → note;
  - orphan list and drop against `fakeContainers`;
  - `dropOrphan` refuses while `proposals/<id>/` exists (unchanged);
  - provenance holds `templateImage` equal to the record's id.
- [ ] **Step 2: Run, confirm failure**
- [ ] **Step 3: Implement**
- [ ] **Step 4: Run, confirm pass**
- [ ] **Step 5: Sync, closure, commit** (`Disposal and sandbox.js handle containers`)

---

### Task 8: Secret containment

**Files:**
- Test: `tests/sandbox-secret.test.js` (new)

**Interfaces:**
- Consumes: `runTrial`, `dropTrial` and the CLI's line builder (`trialLines`; export it from `genome-pipeline.js` if it is not exported), with `newPassword: () => 'S3cretForContainmentTest0000000x'`.

- [ ] **Step 1: Write the test.** Run a fresh trial, a resume, a restart (template digest changed) and `--undo` against the fakes, then assert that the password string appears in none of:
  - any `calls[].args`, any `-e` value, or any `calls[].input`;
  - any printed line;
  - any file under `root` except `proposals/<id>/sandbox/pg_service.conf`, checked before `--undo` removes it;
  - `trial.json`, step logs or `delivery.json` (a `prepare-delivery` provenance object built from the record).

  The ALTER ROLE input matches `/PASSWORD 'SCRAM-SHA-256\$4096:/`.
- [ ] **Step 2: Run.** Expected: PASS. If it fails, the leak is a bug in Task 3 or 5: fix it there and keep the test.
- [ ] **Step 3: Commit** (`Test that the sandbox password stays in its service file`)

---

### Task 9: Template image build

**Files (skill-local, not in `sharedFiles`):**
- Create: `skills/verify-genome/scripts/isf-template/Dockerfile`, `buildIsfTemplateImage.bash`, `restore-filter.json`, `filterRestoreList.js`
- Create: `skills/verify-genome/closure-roots.json` (`["scripts/isf-template/Dockerfile", "scripts/isf-template/buildIsfTemplateImage.bash"]`)
- Modify: `.gitattributes` (`skills/verify-genome/scripts/isf-template/** -linguist-generated`)
- Test: `tests/isf-template-filter.test.js`, plus a fixture `tests/fixtures/isf-template/toc-sample.list` (≤60 lines trimmed from a real `pg_restore -l`, with no data)

**Interfaces:**
- Produces, in `filterRestoreList.js`:
  - `parseTocLine(line) -> { id, type, schema, tag, owner } | null` (comments and blank lines → null). The format is `<id>; <oid> <oid> <TYPE…> <schema|-> <tag…> <owner>`. `TYPE` is matched longest-first from `['FOREIGN DATA WRAPPER', 'FOREIGN TABLE', 'USER MAPPING', 'TABLE DATA', 'SEQUENCE SET', 'DEFAULT ACL', …single words]`.
  - `filterToc(listText, config) -> { kept: string, excluded: [{ line, reason }], unmatched: [rule] }`. A rule is `{ type, schema, name, reason }`; `schema` and `name` are globs (`*`) on `schema` and `tag`.
  - `rolesNamed(sqlText) -> [{ role, statement }]`, from `OWNER TO`, `GRANT … TO`, `REVOKE … FROM` and `ALTER DEFAULT PRIVILEGES FOR ROLE`; quotes are stripped and `PUBLIC` dropped.
  - `disallowedRoles(sqlText, config) -> [{ role, statement }]`.
  - The CLI:
    - `node filterRestoreList.js filter <toc> <config>`: the kept list on stdout; exit 1 listing unmatched rules;
    - `node filterRestoreList.js roles <sql> <config>`: exit 1 listing each disallowed role with its statement;
    - `node filterRestoreList.js build-args <config>`: two lines, `ROLES=<space-separated>` and `NON_EMPTY=<space-separated>`.

`restore-filter.json`:

```json
{
  "exclude": [
    { "type": "SERVER", "schema": "-", "name": "reflow_manager", "reason": "foreign data wrapper; ISF does not use it" },
    { "type": "USER MAPPING", "schema": "*", "name": "*", "reason": "names personal roles not in the image, and could carry passwords; never shipped" },
    { "type": "FOREIGN TABLE", "schema": "apidb", "name": "workflow*", "reason": "depends on the reflow_manager server" },
    { "type": "ACL", "schema": "apidb", "name": "* workflow*", "reason": "grants on the excluded foreign tables" },
    { "type": "TABLE DATA", "schema": "chebi", "name": "*", "reason": "2.9 GB the trial does not touch; the schema stays" }
  ],
  "roles": { "owners": ["mnural", "apidbtuning", "gus_r", "gus_w"], "grantees": ["gus_r", "gus_w", "apidbtuning"] },
  "nonEmpty": ["sres.taxon", "sres.ontologyterm", "sres.ontologyrelationship", "sres.geneticcode",
    "core.userinfo", "core.groupinfo", "core.projectinfo", "core.usergroup", "core.userproject", "core.databaseinfo", "core.tableinfo"]
}
```

Confirm each rule's `type`, `schema` and `name` against the real listing first (Step 1). Adjust the rules to the listing, never the reverse.

Build script, `buildIsfTemplateImage.bash [--refresh] <source host> <source port> <source db> <login role>`:
- Image `postgres:18.4`; tags `isf-template:<source db>-<dumped date>` and `isf-template:latest`.
- Dump: `docker run --rm --network host --user <uid:gid>` with `-v <dump.partial>:/out` and `pg_dump -h -p -d -Fd -j 4 -f /out/dump`. It forwards:
  - `-e PGUSER`, `-e PGPASSWORD`, `-e PGSERVICE`, each only when set, and by name only;
  - `PGPASSFILE` (or `~/.pgpass` if it exists) and `PGSERVICEFILE`, as read-only mounts plus `-e PGPASSFILE=/pgpass` / `-e PGSERVICEFILE=/pg_service.conf`.
- TOC: `pg_restore -l /dump` in the same image → `toc.list`. Then `node filterRestoreList.js filter` → `<context>/filtered.list`.
- Roles: `pg_restore -L filtered.list --schema-only -f - /dump` → `node filterRestoreList.js roles`. Stop on exit 1.
- `docker build` with `--build-arg TEMPLATE_DB LOGIN_ROLE GUS_USER PROJECT ROLES NON_EMPTY`. There is no secret. It refuses `LOGIN_ROLE` of `gus_r` or `gus_w`.

Dockerfile changes from the prototype:
- `USER root`: `mkdir /pgdata && chown postgres:postgres /pgdata`, then `USER postgres`;
- roles from `ROLES`; the login role `LOGIN CREATEDB IN ROLE gus_r, gus_w` with no password;
- `pg_restore --exit-on-error -j 8 -L /filtered.list`;
- then `vacuumdb --freeze --analyze` and `IS_TEMPLATE`;
- checks that fail the build:
  - `SELECT count(*) FROM pg_authid WHERE rolpassword IS NOT NULL` must be 0;
  - each `NON_EMPTY` table must have a row (`SELECT EXISTS (SELECT 1 FROM <t>)`), with each empty table named;
- `LABEL org.veupathdb.isf-template.{database,login,gusUser,project}`.

- [ ] **Step 1: Make the fixture.** Run `pg_restore -l` inside `postgres:18.4` over the existing dump (`~/dataset-validation-workspace/annotated-genome-validation/local-template/dump*`). Keep only lines of the types the rules name, plus a few kept TABLE and TABLE DATA lines, with personal role names in USER MAPPING lines replaced by `someone`. Ask John before committing if a line holds anything that looks personal.
- [ ] **Step 2: Failing tests:**
  - each rule excludes the fixture lines it should;
  - the chebi `TABLE` is kept and the chebi `TABLE DATA` excluded;
  - a rule matching nothing is reported;
  - `rolesNamed` on `ALTER TABLE x OWNER TO "mnural";\nGRANT SELECT ON TABLE x TO gus_r, alice;\nREVOKE ALL ON TABLE x FROM PUBLIC;` → mnural, gus_r, alice;
  - `disallowedRoles` reports alice with her statement;
  - `build-args` output.
- [ ] **Step 3: Run, confirm failure**
- [ ] **Step 4: Implement** `filterRestoreList.js`, then write `restore-filter.json`, the Dockerfile and the build script.
- [ ] **Step 5: Run the tests, `bash -n buildIsfTemplateImage.bash`, `node bin/skill-closure.js verify-genome` (0 unreachable), `yarn test:one tests/gitattributes.test.js`**
- [ ] **Step 6: Commit** (`Template image: filtered restore, no secrets`)

---

### Task 10: Docs, version, full check

**Files:**
- Modify: `skills/verify-genome/SKILL.md` (env.json block, trial section, `Connect:`, image build, never read `pg_service.conf`), `shared/resources/verify-procedure.md`, `skills/load-proposals/SKILL.md` (wording on dropping sandboxes), `docs/development.md` (only if it describes server sandboxes), `package.json` and `.claude-plugin/plugin.json` → `6.0.0`

- [ ] **Step 1: Edit the docs.** Remove every mention of `gusConfig`, `template` (as a database), `role`, `IS_TEMPLATE` and `CREATE DATABASE`. Then `grep -rn "sandbox.role\|IS_TEMPLATE\|sandboxAdmin\|\"template\"" shared skills docs/development.md` → no hits outside `docs/superpowers/`.
- [ ] **Step 2: `yarn sync-shared && node bin/sync-shared.js --check && node bin/skill-closure.js && yarn test`.** All pass, 0 unresolved, 0 unreachable.
- [ ] **Step 3: Commit** (`Sandbox containers (6.0.0)`)

---

### Task 11: Real build and trial; measurements for the PR

Run by hand with John. Claude does not read `pg_service.conf`, gus.config or `.pgpass`.

- [ ] **Step 1:** John builds the image with `buildIsfTemplateImage.bash` (credentials from his environment). Check `docker image inspect isf-template:latest`: the four labels are present.
- [ ] **Step 2:** Point env.json `sandbox` at `{ "image": "gus_isf:local", "templateImage": "isf-template:latest" }`. Drop the in-progress server sandbox by hand (John) and delete its `trial.json`.
- [ ] **Step 3:** Run `trial` on the in-progress genome (Bash, `run_in_background`). Record the wall time from `trial.json`'s steps, and the per-step `statements` and `dbSeconds`.
- [ ] **Step 4:** Measure: `docker ps -a --size --filter label=org.veupathdb.curator.sandbox=1` and `docker system df -v`. Report the container's writable size against the image's size. This proves or disproves the 1–3 GB estimate.
- [ ] **Step 5:** Containment by hand:
  - `grep -rlF` the password through a tiny script John runs, which reads it from `sandbox/gus.config` (option A, 2026-12-03) without printing it. Name the script `checkSandboxPasswordLeaksFromGusConfig.bash`, written with Write and shown to John. It greps the work area (excluding `gus.config`), `docker inspect <c>`, `docker logs <c>` and the `pg_stat_statements` query texts for the password.
  - Check `docker exec <c> psql -U postgres -tAc "SELECT count(*) FROM pg_authid WHERE rolpassword IS NOT NULL"` is 1 (the login, set by trial).
- [ ] **Step 6:** Push the branch and open the PR, with the disk and containment numbers in the body.
