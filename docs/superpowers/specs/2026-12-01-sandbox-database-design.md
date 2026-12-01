# Sandbox databases for trial loads

## Why

verify-genome's trial ISF load writes into one long-lived shared database
(UniDB_shu_m) and cleans up with GUS Undo. The data loader passes `--image`
and `--gusConfig` by hand on every call. Sharing a database means trials from
different proposals can collide (the leftover-database and source_id
preflights exist for that reason), a failed Undo leaves rows behind for the next
trial, and the loader carries per-run plumbing that belongs to the workspace.

Instead, each proposal gets its own sandbox: a copy of a named template database,
created by the skill, loaded into freely, and dropped when the proposal leaves
verification. The trial runner spec (2026-11-05) already expected this: "Later,
each proposal gets its own copy of the seed. Only the mounted gus.config changes."

## Goals

- The trial image, the gus.config and the template database name live in the
  validation workspace's `env.json`, not on the command line.
- `trial` creates the proposal's sandbox from the template when it needs one and
  loads into it. The skill has permission to write to the sandbox. It writes to
  nothing else.
- The sandbox outlives `trial`, so the loader can inspect it during review. It
  is dropped by mark-ready and request-revision.
- Sandboxes left by abandoned verifications can be listed and dropped.
- The sandbox module does not depend on dataset type, so other types' build
  fitness checks can reuse it later.

## Non-goals

- No sandboxes for any type other than genome-assembly in this change.
- No new template, and no change to how the template is built or seeded.
- No automatic sweep at build start (rejected: a copy of UniDB per abandoned
  proposal, dropped without anyone deciding to).
- The ISF performance work (profiling, a single-pass design) is out of scope.

## Anti-goals

- Neither the skill nor Claude ever reads, prints or logs the gus.config
  contents, including the password. Code copies the file and rewrites one field;
  no output, error message or record includes the contents.
- Never write to, drop or alter the template, or any database other than a
  sandbox this module named.
- No silent reuse of a stale sandbox: a finished trial that is re-run starts from
  a fresh copy.

## Constraints

- Postgres `CREATE DATABASE <s> TEMPLATE <t>` fails while any other session is
  connected to `<t>`. The template must sit idle. The error must say so and name
  the template.
- The create and drop connect to the `postgres` maintenance database, not to the
  template (a connection to the template would block the copy itself) and not to
  the sandbox (a database cannot be dropped while you are connected to it).
- The gus.config login is the `gus_w` role, which has CREATEDB. A
  non-superuser can clone only a database it owns or one with
  `datistemplate = true`. John has set `IS_TEMPLATE true` on
  `unidb_rebuild02_isftest`. Before creating a sandbox, the module checks
  `pg_database.datistemplate` for the template. If the flag is off, it refuses
  and names the fix (`ALTER DATABASE <t> IS_TEMPLATE true`, run by someone with
  the rights). It never sets the flag itself.
- Credentials never leave the container (same rule as `selectRows`). The host
  needs no Postgres client.
- Postgres identifiers are at most 63 bytes. Proposal ids contain `.` and
  mixed case.
- Shared code is copied into every skill whose closure reaches it (CLAUDE.md,
  "Shared Code and Skill Size"). Only skills whose type declares a sandbox may
  carry the sandbox module. `node bin/skill-closure.js` must report 0
  unresolved and 0 unreachable.

## Approaches considered

1. **Sandbox inside the trial runner** (`genome/trial/sandbox.js`). This is the
   smallest change, but it assumes only genome verification will ever load a
   database.
2. **A sandbox module that does not depend on dataset type, used by the trial**
   (chosen). `lib/sandbox-db.js` holds create, drop, list and the gus.config
   rewrite. It reads a `sandbox` block from each type's `env.json` and is
   reached through the type module, so only skills whose type uses it carry it.
   It costs about the same as option 1, keeps one place that knows what
   sandboxes exist, and lets other types' build fitness checks use a database
   later without a second implementation.
3. **A separate `sandbox.js create|drop` command the loader runs by hand**, with
   `trial` taking the sandbox's name. This is the loosest coupling, but it
   brings back the manual steps this change removes, and leaks depend on people
   remembering.

John picked option 2.

## Design

### env.json

The type directory's `env.json` (schema v2, `lib/validation-env.js`) gains an
optional block. It is additive, so `schemaVersion` stays 2:

```json
"sandbox": {
  "image": "gus_isf:local",
  "gusConfig": "/absolute/path/to/template.gus.config",
  "template": "unidb_rebuild02_isftest"
}
```

- `image`: the gus_isf base image (what `--image` is today).
- `gusConfig`: an absolute path. A gus.config whose login (`gus_w`) can create
  and drop databases and whose `dbiDsn` names the template's server. The
  database named in its dsn is ignored and replaced.
- `template`: the database to copy.

Validation checks the shape (strings, an absolute path, a plain identifier for
`template`). It never opens the gus.config.

### Naming

`<user>_sbx_<id>_<hash>`:

- `<user>`: the login name of whoever runs the skill (`os.userInfo().username`).
- `<id>`: the proposal id.
- `<hash>`: the first 8 hex characters of sha256 of the raw proposal id.

`<user>` and `<id>` are each cleaned the same way:

- lowercased;
- every character outside `[a-z0-9]` replaced by `_`;
- runs of `_` collapsed to one;
- leading and trailing `_` trimmed.

An empty cleaned user, or one that starts with a digit, gets a `u` prefix.

The name may be lowercase and readable, but it is not trusted:

- **Collisions.** Cleaning can map two ids to the same text (`GCA_1.2` and
  `GCA_1_2`). The hash keeps them apart, so it is always appended, not only
  on truncation.
- **Length.** When the name would exceed 63 bytes, `<id>` is cut, never the
  prefix or the hash.
- **Quoting.** The name is checked against `^[a-z][a-z0-9_]{0,62}$` before
  use, and is still double-quoted in SQL.

The database comment (`COMMENT ON DATABASE`) records the raw proposal id, the
creating user and the creation time. A listing uses it to map each sandbox back
to its proposal without relying on the name.

Each sandbox's name is recorded in the trial record. Disposal drops the name the
record holds, so mark-ready run by a different loader drops the right database
and doesn't recompute the name from its own user. The module drops a database
only when:

- its name has the form `<something>_sbx_<...>_<8 hex>`, and
- its comment's proposal id matches the proposal being disposed.

Orphan listing shows the caller's own sandboxes by default. A flag shows every
user's.

### Sandbox gus.config

`proposals/<id>/sandbox/gus.config`, mode 600. The code copies the template
gus.config and replaces only the `dbname=` value inside the `dbiDsn` line. If
it finds no `dbiDsn` line or no `dbname=` in it, it refuses with a message that
names the file and the missing key, never the file's contents. Every GUS step of
the trial mounts this file, exactly as it mounts `--gusConfig` today.

### Create, drop, list

These run inside the base image through a small script mounted at run time,
following the `selectRows` pattern. The script reads the mounted gus.config,
connects to `postgres` with the same host, port and credentials, and runs one of:

- `CREATE DATABASE "<s>" TEMPLATE "<t>"` followed by `COMMENT ON DATABASE`
- `DROP DATABASE IF EXISTS "<s>"`; when a session is still connected, it reports
  the sessions instead of terminating them
- `SELECT datname, comment, creation time FROM pg_database WHERE datname has
  the prefix`

The module's API (names left to the builder):

- `ensureSandbox({ root, datasetType, proposalId, fresh })` returns
  `{ database, gusConfig, created }`. With `fresh`, it drops any existing
  sandbox and recreates it.
- `dropSandbox({ root, datasetType, proposalId })` returns the dropped name, or
  null when there was none.
- `listSandboxes({ root, datasetType })` returns each sandbox with its proposal
  id and whether `proposals/<id>/` still exists.

### Trial

- `trial` no longer takes `--image` or `--gusConfig`. It takes `--workspace`
  and the proposal id (or derives them from `--workDir`, which is always
  `proposals/<id>/preprocess`), and reads the `sandbox` block.
- **First run, or re-run after a trial finished:** call `ensureSandbox` with
  `fresh`. The trial record's `database` is the sandbox name.
- **Resume after an interruption:** reuse the sandbox the record names. If it is
  gone, refuse and tell the loader to run trial without resume.
- `--undo` becomes "drop the sandbox and clear the trial record". GUS Undo is no
  longer run for trials. The undo plan code can go if nothing else uses it (the
  builder checks).
- The preflights that guarded the shared database (leftover trial databases,
  existing releases, source_id collisions) still run. On a fresh copy of a clean
  template they should pass, so a failure there means the template is dirty. The
  messages should say so.
- The model image is currently tagged by database name
  (`modelTag(database, fingerprint)`). That would rebuild GUS::Model for every
  sandbox. Tag by template name and fingerprint instead, so every sandbox of
  one template shares one model image.
- The trial record stores `sandbox: { database, template, createdAt }`. The
  creation time also goes in the database comment, since `pg_database` has no
  such column.
- A failed or stale trial that is re-run starts from a fresh copy (builder's
  call).
- **Old records.** No genome trial is in flight in UniDB_shu_m (John,
  2026-12-01), so the GUS Undo path, the undo plan and the old flags are
  deleted outright, with no legacy path. Trial records written before this
  change (no `sandbox`) are refused, with a message to delete `trial.json` and
  run trial again.
- **Trial-record validator** (`dataset-types/genome-assembly/preprocess.js`,
  "records"). Today it requires `trial.undone || trial.kept`. Under this design
  it accepts a passed trial whose record names a sandbox. Whether the sandbox
  still exists does not matter to validation.
- **Delivery provenance** records the sandbox name and the template name in
  place of the shared database's name.

### Who runs the trial

Claude runs `trial` and `trial --undo`. The sandbox is the only database they
write to, and the skill created it. SKILL.md's "Never run `trial`" rule and the
hand-off where the loader runs the trial are replaced: Claude runs it, then
reports QA findings and the ID prompts as before. The rule that Claude never
reads gus.config or credentials stays, and so does the rule that Claude writes
to no database other than a sandbox the skill created (`<user>_sbx_…`).

### Disposal

- The genome-assembly type module exposes a disposal hook that calls
  `dropSandbox`. mark-ready and request-revision reach it through
  `loadDatasetType`, so skills whose type has no sandbox never carry
  `lib/sandbox-db.js`.
- mark-ready drops the sandbox as part of disposing `proposals/<id>/`, before
  the workspace directory is removed. A failed drop is reported the same way as
  a failed workspace removal (`disposeError`): the ticket is already ready, so
  the message gives the database name to drop by hand.
- request-revision drops the sandbox but, as today, leaves `proposals/<id>/`
  alone. The worktrees may hold fixes, but a sandbox does not: the revised
  proposal gets a new trial.
- request-revision gains `--workspace`. It is required for types whose meta
  declares a sandbox, and refused before any ticket change when missing, the
  same as mark-ready. A failed drop after the ticket changed is a warning that
  names the database to drop by hand. (Claude's call: the only way to find the
  sandbox without guessing the root.)

### Orphans

`check-workspace.js` (or a new `sandbox.js list|drop <proposal id>`; the builder
picks whichever fits the existing CLI) lists sandboxes under the template's
server and flags any whose `proposals/<id>/` no longer exists. Dropping one is
an explicit command that names the proposal id.

### Skill text

verify-genome's SKILL.md drops `--image` and `--gusConfig` from the trial
commands, says Claude runs the trial and that it creates the sandbox, and says
that mark-ready and request-revision (now with `--workspace`) drop it. The env.json documentation gains the
`sandbox` block.

## Open, for the builder

- The exact CLI shape for listing orphans (above).
- Whether the create/drop script is Perl (DBI, like `selectRows`) or a `psql`
  call inside the image. Either way it reads the mounted gus.config, and its
  output never includes credentials.
- Test seams: `exec` is injected throughout. Use fakes for docker; no real
  database in unit tests.
- Version bump: a breaking CLI change to `trial`, so it is a major version.
