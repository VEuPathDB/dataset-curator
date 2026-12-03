# Sandbox containers for trial loads

## Why

The sandbox database design (2026-12-01) gives each proposal its own database,
created with `CREATE DATABASE <user>_sbx_<id>_<hash> TEMPLATE <template>` on the
server named by `sandbox.gusConfig`. Two costs were measured:

1. **Latency.** Over an SSH tunnel (about 20 ms per round trip), ISF runs about
   60k statements per 1,200 genes. Postgres executed for 88 s of about 1,250 s
   wall time, and the ISF backend sat idle in transaction about 90% of the time.
   A 17k-gene genome takes about 5 hours.
2. **Disk.** On ext4, `CREATE DATABASE … TEMPLATE` copies the whole template
   (about 11 GB) for every sandbox. Postgres 18's reflink cloning needs XFS or
   btrfs.

Instead, the template ships as a Docker image, and a sandbox is a container
started from it. A round trip on loopback costs microseconds, and the
container's writable layer holds only the files a trial writes to.

## Goals

- A sandbox is one container started from the template image, with no named
  volume. ISF loads straight into the database baked into the image; there is
  no `CREATE DATABASE` copy.
- `env.json`'s `sandbox` block names a template image, not a template database,
  server gus.config or role.
- `trial` creates or resumes the sandbox container. `trial --undo`,
  `mark-ready`, `request-revision` and `sandbox.js drop` remove it.
  `sandbox.js list` lists sandbox containers and flags orphans.
- The existing lock, resume and `Restarted: <reason>` semantics stay, and so do
  the stale-container and stale-lock messages and their `Next:` steps.
- `trial.json` and `delivery.json` record the template image's digest in place
  of the template database's name.
- When `trial` finishes, it prints how to connect to the kept sandbox.
- `trial.json`'s profile records, per ISF step, the statement count and the
  database time from `pg_stat_statements`.
- The PR reports one real trial's sandbox disk delta. (A wall-time comparison
  with the old mode was dropped: John, 2026-12-02.)

## Non-goals

- ISF itself.
- Trimming the template's tables. That comes later, driven by
  `pg_stat_user_tables` from complete trials.
- Any change to the real build databases.
- Sharing one module across skills instead of copying it (see "Why the module
  is copied").
- Validation or `prepare-delivery` comparing env.json's current image with the
  one `trial.json` records. Only `trial` detects a changed digest (by
  restarting). Validation records the digest as provenance and treats it as it
  treats the template name today. (John, 2026-12-02.)

## Anti-goals

- No secrets in the image: no usable password in an `ARG`, `ENV`, `LABEL`,
  layer or baked password hash. The image must be safe to push to a registry.
  It may predefine roles, but not their passwords.
- The per-sandbox secret lives in exactly one mode-600 file, `gus.config`
  (changed 2026-12-03 after the first real trial: GUS PropertySet rejects an
  empty databasePassword; it was `pg_service.conf`). It never appears
  in `trial.json`, `delivery.json`, validation reports, step logs, error
  messages, `docker run` or `docker exec` arguments, a container's environment
  (`docker inspect`), `pg_stat_statements`, or anything `trial` prints. `trial`
  runs inside Claude sessions, so its output lands in transcripts.
- Container mode never reads or requires the data loader's own gus.config or
  `.pgpass`.
- Never publish on `0.0.0.0`: the login has CREATEDB.
- Never remove a container this module did not label as a sandbox, or one whose
  label names another proposal.
- No silent reuse of a stale sandbox. A finished trial that is re-run starts
  from a fresh container.

## Constraints

- **The image's Dockerfile today bakes a password.** The prototype at
  `~/dataset-validation-workspace/annotated-genome-validation/local-template/`
  (Postgres 18.4, `PGDATA=/pgdata`, the template restored, `VACUUM FREEZE
  ANALYZE`d and `IS_TEMPLATE`, `pg_stat_statements` preloaded, local
  connections trusted) creates its login role with a password from a build
  secret. Its SCRAM hash then sits in `pg_authid` in a layer. That breaks the
  first anti-goal, so the Dockerfile and its build script move into this repo
  and change (see "Template image build").
- **gus.config needs more than a dsn.** GUS reads `userName` and `project` and
  looks them up in the database's `core.userinfo` and `core.projectinfo`. With
  no server gus.config to copy, these must come from somewhere: image labels
  (see Design).
- **GUS connects through a service file, with its password in gus.config.** In
  `gus_isf:local`, DBD::Pg connects with `dbi:Pg:service=<s>` and
  `PGSERVICEFILE` set; the service file names host, port, database and user.
  GUS's `CBIL/Util/PropertySet.pm` dies on an empty `databasePassword`
  ("Cannot find value for property 'databasePassword'"), and a dummy value
  will not do: DBD::Pg hands a non-empty password to libpq, which overrides
  the service file's. So gus.config holds the real password, and the service
  file none. (Changed 2026-12-03 after the first real trial: GUS PropertySet rejects an empty databasePassword.)
- **`pg_stat_statements` records utility statements** (`track_utility`
  defaults to on), and the profile copies query text into `trial.json`. Setting
  a password must therefore not leave the text in it (see Create).
- **Copy-up is per file.** overlayfs (here, the containerd snapshotter) copies
  a whole file into the container's layer the first time it is written.
  Postgres splits each relation into 1 GB segment files. Heap appends touch the
  last segment, but B-tree inserts touch any segment of a large index. The
  disk delta is therefore driven by the number of segments written to, not by
  rows. The 1–3 GB estimate has to be measured.
- **The official image declares a `VOLUME`** (`/var/lib/postgresql` in 18).
  `PGDATA` lives outside it, but `docker run` still makes an anonymous volume
  for it. Removal uses `docker rm -f -v` so these do not pile up.
- **No host Postgres client.** All admin work runs through
  `docker exec <sandbox> psql -U postgres`, which uses local trust: no password
  handled by Node.
- Shared code is copied per skill (CLAUDE.md, "Shared Code and Skill Size").
  `node bin/sync-shared.js --check` and `node bin/skill-closure.js` must pass
  with 0 unresolved and 0 unreachable.

## Why the module is copied

`sync-shared` copies each file in `shared/` into every skill listed for it in
`package.json` `sharedFiles`, so that each skill folder works on its own
(`docs/development.md`, "DRY development, self-contained distribution").
`load-proposals` carries `sandbox-db.js` because its `mark-ready` and
`request-revision` drop sandboxes.

The plugin installs the whole repo (`.claude-plugin/marketplace.json`,
`"source": "./"`), so a skill could import one module from `shared/` instead.
That would reverse the rule for every shared file, and the closure checks along
with it. It is a repo-wide decision and is left out of this change.

## Approaches considered

How the ISF container reaches the sandbox:

1. **A published loopback port** (chosen). The sandbox publishes 5432 on
   `127.0.0.1` at a port Docker picks. The GUS containers keep `--network host`
   and connect to `host=127.0.0.1;port=<N>`. The loader inspects with the same
   address. This is the smallest change: `dockerRunArgs` and the model-image
   build are unchanged. The port can change when the container restarts, so
   every run reads it again (`docker port`) and rewrites gus.config, which
   resume already does.
2. **A Docker network per sandbox.** The address is stable and nothing listens
   on the host. But inspection still needs a published port or `docker exec`,
   and every drop path must remove two resources, so a partial cleanup leaves a
   stray network.
3. **Both.** Approach 2's cleanup plus approach 1's changing port.

John picked approach 1.

Whether to keep server-template mode as a fallback: **no** (Claude's call).
At about 5 hours per genome nobody would pick it. Keeping it doubles the
`sandbox-db` paths and their tests, and git keeps the code if it is ever
wanted back. See "Old records" for the one trial in progress.

## Design

### env.json

```json
"sandbox": {
  "image": "gus_isf:local",
  "templateImage": "isf-template:latest"
}
```

- `image`: the gus_isf base image, unchanged.
- `templateImage`: a local image reference.
- `gusConfig`, `template` and `role` are refused, with a message saying the
  block changed and naming `templateImage`.

The block is still additive within env.json schema v2. Validation checks the
shape only and never runs Docker.

### Template image contract

`trial` inspects `templateImage` and needs these labels:

| Label | Meaning |
|---|---|
| `org.veupathdb.isf-template.database` | the baked database (already set) |
| `org.veupathdb.isf-template.login` | the login role ISF connects as |
| `org.veupathdb.isf-template.gusUser` | gus.config `userName` |
| `org.veupathdb.isf-template.project` | gus.config `project` |

The Dockerfile gains the last three `LABEL`s (from build args). A missing label
is refused, naming the label and the Dockerfile. The image's digest is its
image ID (`docker image inspect … .Id`): a locally built image has no repo
digest.

### Template image build

The Dockerfile and build script move to
`skills/verify-genome/scripts/isf-template/` (local to the skill, un-marked
in `.gitattributes`). They change in these ways:

- The login role is created `LOGIN CREATEDB IN ROLE gus_r, gus_w` with **no
  password**. The `login_password` secret and its mount are gone.
  `pg_hba.conf` keeps `scram-sha-256` for TCP, so the role cannot log in over
  TCP until trial sets a password.
- The build script takes the source server's credentials as libpq does
  (`PGPASSWORD`, `PGPASSFILE` or `~/.pgpass`, `PGSERVICE` or
  `PGSERVICEFILE`). It passes them into the `pg_dump` container by name
  (`-e PGPASSWORD` with no value) or as read-only mounts of the named files,
  never as a value on the command line. Each one is forwarded only when it is
  set or the file exists, so a loader with only `PGPASSWORD` works.
- A check at the end of the build: no role in the image has a password
  (`SELECT count(*) FROM pg_authid WHERE rolpassword IS NOT NULL` is 0). The
  build fails if any does.
- The script stays a script the loader runs, not something `trial` runs.
- The login role is its own role (build arg `LOGIN_ROLE`, recorded in the
  `login` label). It is never `gus_r` or `gus_w` themselves, and the build
  refuses those names. (Claude's call.)
- `PGDATA` (`/pgdata`) is created as root and chowned to `postgres` before
  `USER postgres`. The official image's default data path is a `VOLUME`, so
  data placed there would be thrown away when the container runs.
- `pg_dump` and `pg_restore` come from the same `postgres:<major>.<minor>`
  image as the template, never from the host. This host has 16.15 against a
  18.4 server.

### What the image restores

A full `pg_dump -Fd` of `unidb_rebuild02_isftest` (641 MB on disk, 11 GB
restored) holds entries that must not be restored. The dump stays whole. The
restore uses a filtered table of contents: `pg_restore -l`, then the filter,
then `pg_restore -L <filtered> --exit-on-error`. A partial restore is never
accepted.

**The filter is reviewed configuration.** It is a file in
`isf-template/` (`restore-filter.json`, Claude's name), not greps in a script.
Each rule matches a TOC entry by its type, schema and name (a glob on the
name), and carries a one-line reason. A small Node module in the skill
(`filterRestoreList`) applies it. The build script runs that module on the
host, before `docker build`, and copies the filtered list into the build
context. The module is unit-tested against a sample `pg_restore -l` listing.
It fails if a rule matches nothing, so a renamed object is noticed instead of
silently restored. The rules at the start:

| Exclude | Why |
|---|---|
| `SERVER reflow_manager` | foreign data wrapper; not used by ISF |
| every `USER MAPPING` | they name about 18 personal roles not in the image, and could carry passwords later. They are never restored or shipped |
| `FOREIGN TABLE apidb.workflow*` (5) and their `ACL` entries | they depend on the server above |
| `TABLE DATA chebi.*` | 2.9 GB the trial does not touch. The chebi schema and tables are kept, so constraints and views that refer to them still restore |

**Roles.** The image creates only the roles the remaining entries need: the
owners `mnural`, `apidbtuning`, `gus_r` and `gus_w`; the grantees `gus_r`,
`gus_w` and `apidbtuning`; and the login role. The allowed set lives in the
same configuration file. Before restoring, the build renders the filtered
list's SQL without data (`pg_restore -L <filtered> --schema-only -f -`) and
collects every role named in `OWNER TO`, `GRANT … TO` and `REVOKE … FROM`. The
build fails, naming the role and the entry, if any role is outside the
allowed set (`PUBLIC` excepted). `--exit-on-error` is the backstop.

**Data the trial reads must be present.** After the restore, the build fails
if any table in the configuration's `nonEmpty` list has no rows:
`sres.taxon`, `sres.ontologyterm`, `sres.ontologyrelationship`,
`sres.geneticcode`, `core.userinfo`, `core.groupinfo`, `core.projectinfo`,
`core.usergroup`, `core.userproject`, `core.databaseinfo` and
`core.tableinfo`. The `core` tables are the ones GUS cannot run without:
user, group and project, and the tables linking them, for gus.config's
`userName` and `project` and for every row's ownership; and database and table
info for GUS::Model and the schema fingerprint. Other `core` tables may be empty.
(John, 2026-12-02.) The failure names each empty table.

**Not trimmed yet:** the `dots` data (2 GB, including `dots.aasequenceimp`,
which the trial seq-scans) and `webready` (0.75 GB). These are candidates only
once complete trials on several genomes confirm them through
`pg_stat_user_tables`.

### After the trial

The container is left running so the loader can connect. It is removed only by
the drop paths. A Postgres server with default settings uses little memory
when idle. `sandbox.js list` shows each container's state, so running
sandboxes are visible. (Claude's call.)

### Naming and labels

A container is named `sandboxName(user, proposalId)`, unchanged
(`<user>_sbx_<id>_<hash>`, valid as a Docker name). It carries:

- `org.veupathdb.curator.sandbox=1`
- `org.veupathdb.curator.proposalId=<raw id>`
- `org.veupathdb.curator.user=<user>`
- `org.veupathdb.curator.createdAt=<ISO time>`
- `org.veupathdb.curator.templateImage=<image ID>`

A listing is `docker ps -a --filter label=org.veupathdb.curator.sandbox=1`,
mapped back to proposals by label, not by name. Removal requires both the
sandbox-name form and a `proposalId` label that matches.

### Create

1. Inspect `templateImage` and check its labels.
2. `docker run -d --name <s> --label … -p 127.0.0.1::5432 --shm-size 1g
   <templateImage>`. Server settings, such as `shared_buffers`, are the
   builder's call; they go on the command line, not in the image.
3. Wait until `docker exec <s> pg_isready -U postgres` succeeds, with a timeout.
   A timeout fails with the container's last log lines and a `Next:` step.
4. Set the password. Node generates it with `crypto.randomBytes` and computes
   its SCRAM-SHA-256 verifier itself (PBKDF2, per RFC 5802 and 7677). The
   statement goes on stdin to `docker exec -i <s> psql -U postgres -d postgres`
   (the maintenance database, not the template, so the profile's per-database
   filter would skip it anyway):
   `SET pg_stat_statements.track_utility = off; ALTER ROLE "<login>" PASSWORD
   '<verifier>'`. Only the verifier reaches the server, and it is not stored
   in `pg_stat_statements`.
5. `docker exec <s> psql -U postgres -d <database> -c 'CREATE EXTENSION IF NOT
   EXISTS pg_stat_statements'`.
6. Write the files under `proposals/<id>/sandbox/`:
   - `gus.config` (mode 600, written to a temporary name and renamed): the
     **only** file holding the secret. `dbVendor=Postgres`,
     `dbiDsn=dbi:Pg:service=<s>`, `databaseLogin=<login>`,
     `databasePassword=<password>`, `userName` and `project` from the labels,
     `group` from `core.usergroup` for the labelled user (read through
     `docker exec -i <s> psql -U postgres -d <database> -v u=<gusUser>`, the
     query on stdin; zero or several groups refuse the sandbox and clean up),
     and the other keys of the GUS sample (`perl`, `md5sum` (GusApplication requires it), `coreSchemaName`).
     (`group` changed 2026-12-03 after trial run 3: GUS refuses a group not in `Core.GroupInfo`.)
     The `jdbcDsn` is left out unless a step needs it (the builder checks).
   - `pg_service.conf` (mode 600, written the same way, no secret): one
     section, `[<s>]`, with `host=127.0.0.1`, `port`, `dbname` and `user`.
   (Changed 2026-12-03 after the first real trial: GUS PropertySet rejects an empty databasePassword.)

Every GUS container (ISF, `selectRows`, the model-image build) mounts both
files read-only and gets `-e PGSERVICEFILE=<mount path>`, a path, not a
secret.

When the container is started again, the port can change. Each run rewrites
`port=` in `pg_service.conf` from `docker port`; gus.config is untouched.

### Resume

`restartReason` keeps its order and messages. The template check changes:

- `previous.sandbox.templateImage !== <current image ID>` →
  `template image changed from <old> to <new>`.
- The sandbox no longer exists → `sandbox <s> no longer exists`.
- Its `createdAt` label differs from the record →
  `sandbox <s> was created again at …`, as today.
- It exists but is stopped (after a reboot, say) → `docker start` it, wait
  until it is ready, read the port again and rewrite `pg_service.conf`'s port.
  This is not a restart.
- `gus.config` is missing → restart with the reason `<gus.config path> is
  missing; the sandbox password cannot be recovered`.
- `pg_service.conf` is missing → write it again from the container's name, its
  `org.veupathdb.isf-template.{database,login}` labels (Docker merges the
  image's labels into the container's) and `docker port`. Not a restart; the
  password in gus.config is untouched.
(Changed 2026-12-03 after the first real trial: GUS PropertySet rejects an empty databasePassword.)

`dropEarlierSandbox` (a restart by another user) removes the other user's
container for this proposal, as it drops the database today.

### Remove

`docker rm -f -v <s>`, after the name and label checks. It returns `removed`,
or `absent` when there is no such container. Every path that removes a sandbox
deletes `proposals/<id>/sandbox/` (`pg_service.conf` and `gus.config`):
`trial --undo`, `mark-ready`, `request-revision` (which otherwise leaves
`proposals/<id>/` alone) and `sandbox.js drop` (for an orphan the directory is
usually gone already). The trial lock, the running-ISF-container check and
their messages are unchanged.

### List and orphans

`sandbox.js list` prints one line per container: name, proposal id, user,
created, status (`workspace` or `orphan`, as today) and the container state
(`running` or `exited`). Disk size is not listed (`docker ps --size` is slow).
`sandbox.js drop <proposalId>` keeps its rules.

### trial.json (schema 4)

`sandbox` becomes
`{ container, host, database, templateImage, templateImageRef, createdAt }`, where
`templateImage` is the image ID and `templateImageRef` is the name from
env.json. `template` and the top-level `database` are dropped. The model-image
tag uses the labelled database name, as `template` is used today, so one
GUS::Model image still serves every sandbox of the same schema.

`profile[<step>]` gains totals over all statements, not only the top 10:
`statements` (the sum of `calls`) and `dbSeconds` (the sum of
`total_exec_time` / 1000). The fallback to `pg_stat_user_tables` stays for
when the extension cannot be read. The `isfTime` finding adds the database
time to the wall time.

### Provenance

`delivery.js` provenance replaces `template` with `templateImage` (the
digest). Neither validation nor `prepare-delivery` compares it with env.json.
A changed `trial.json` invalidates the report through its sha256, as today.

### Inspection

After every successful `trial`, it prints:

```
Sandbox: <container> (<templateImageRef>, <short image ID>)
Connect: docker exec -it <container> psql -U <login> -d <database>
```

psql runs inside the container over the local socket, which trusts: no
password, and the line does not depend on the published port. `<login>` is the
template label `org.veupathdb.isf-template.login` (`sandbox.js connect` reads
it from the container's labels). The password and gus.config's contents are
never printed. Claude never reads `gus.config`, `pg_service.conf` or
`.pgpass`. (Changed 2026-12-03 after the first real trial: GUS PropertySet rejects an empty databasePassword.)

### Old records

No trial has finished under server mode, and only one is in progress (John,
2026-12-02), so there is no compatibility path. A `trial.json` with schema 3 is
refused everywhere, as today's code refuses older records ("written by an older
trial"). The `Next:` step says to drop the server database it names by hand,
then delete `trial.json` and run trial again. `mark-ready`, `request-revision`
and `trial --undo` report the same as a note and do not fail.
`sandboxAdmin.pl` and the server-mode code are deleted.

### One machine per sandbox

A sandbox belongs to the machine that ran trial. Whoever revises a proposal
starts over with a fresh sandbox on their own machine (John, 2026-12-02).
`trial.json` records `sandbox.host` (`os.hostname()`). When the recorded host
is not this one:

- `trial` restarts, with `Restarted: sandbox <s> is on host <h>, not this one; it stays there until removed on <h> (sandbox.js list, or docker rm -f -v <s>)`;
- `mark-ready`, `request-revision` and `trial --undo` remove nothing. They
  report `sandbox <s> is on host <h>; run trial --undo on <h>, or drop it there with sandbox.js drop`
  instead of "already gone".

### Skill text

verify-genome's SKILL.md and verify-procedure.md: the env.json block, how to
build the template image (the Dockerfile, its labels and the credential
variables the build script forwards), the inspection line, and that Claude
never reads `gus.config` (it holds the password) or `pg_service.conf`. load-proposals' text, wherever
it mentions dropping sandboxes.

## Testing

Unit tests with a faked `exec`, extending `tests/genome-trial-helpers.js`, with
no real Docker:

- create: run arguments (labels, loopback port, no `-v` volume), readiness
  wait and timeout, password on stdin, the generated gus.config and
  connection.json;
- resume: running, stopped (started again), missing (restart), gus.config
  missing (restart) and pg_service.conf missing (written again);
- a changed template-image digest forcing a restart with its reason;
- undo and removal: label and name checks, refusal on a foreign proposal id,
  `absent`;
- orphan listing and `sandbox.js drop`;
- a sandbox recorded on another host (restart; disposal reports where it is);
- the restore filter: each rule against a sample `pg_restore -l` listing, a rule that matches nothing, and a role outside the allowed set;
- the trial lock (held, stale) and a still-running ISF container blocking
  resume and undo;
- missing image labels, the old env.json keys, a schema-3 record during
  disposal;
- profile totals;
- **secret containment.** The fake exec records every argument list, stdin
  and environment. After a fake trial, undo and resume, the test asserts the
  generated password (fixed by an injected random source) appears in none of
  them except the verifier's stdin. It also greps every file under the work
  area except `gus.config` (asserting `pg_service.conf` holds no password),
  and every printed line. The SCRAM verifier is checked against a known RFC
  7677 test vector. (Changed 2026-12-03 after the first real trial: GUS PropertySet rejects an empty databasePassword.)

Checked by hand on the real trial, and reported in the PR: grep the work area
(excluding `gus.config`), `docker inspect <s>`, and
`SELECT query FROM pg_stat_statements` for the password; build the image and
confirm `pg_authid` holds no password.

Measured by hand for the PR (the image must be built first): `docker system df
-v` (or `docker ps -a --size`) on the sandbox container after one complete
trial.

## Left to the builder

- The exact `postgres` server flags.
- The full key list of the generated gus.config.
- Function names and module split inside `lib/sandbox-db.js`.
- Version bump: `trial.json` schema and env.json keys change, so it is a major
  version (6.0.0).
