import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { dropTrial, runTrial } from '../shared/scripts/genome/commands/trial.js';
import { sandboxName } from '../shared/scripts/lib/sandbox-db.js';
import { parseTsv, SERVICE_FILE_MOUNT } from '../shared/scripts/genome/trial/gus.js';
import { modelTag, schemaFingerprint } from '../shared/scripts/genome/trial/model-image.js';
import { PipelineError, sha256, sha256File } from '../shared/scripts/genome/workdir.js';
import {
  ACCESSION, ACD_COMMIT, FAKE_PASSWORD, FAKE_TEMPLATE_ID, FAKE_TEMPLATE_REF, fakeClock, fakeDocker, gaLog, IMAGE, IMAGE_ID, INSPECT_BASE, ORGANELLE, PLUGIN,
  PRIMARY, RELEASE, SANDBOX, SANDBOX_USER, sandboxLabels, SELECTS, START, TAXON_ID, TEMPLATE, TRANSCRIPT_IDS_TEXT, trialBuild, trialDb, trialWorkDir, USER
} from './genome-trial-helpers.js';

const trialRun = (ctx, docker, options = {}) =>
  runTrial({
    workDir: ctx.workDir, taxonId: TAXON_ID, exec: docker.exec, now: fakeClock(), user: USER, sandboxUser: SANDBOX_USER, newPassword: () => FAKE_PASSWORD,
    sleep: () => {}, ...options
  });
const drop = (ctx, docker, options = {}) => dropTrial({ workDir: ctx.workDir, exec: docker.exec, ...options });
const trial = async (ctx, docker, options = {}) => (await trialRun(ctx, docker, options)).record;
const readRecord = (workDir) => JSON.parse(readFileSync(join(workDir, 'trial/trial.json'), 'utf-8'));
const FORWARD = [
  `externalDatabase:${PRIMARY}`, `externalDatabaseRls:${PRIMARY}`, `sequences:${PRIMARY}`,
  `externalDatabase:${ORGANELLE}`, `externalDatabaseRls:${ORGANELLE}`, `sequences:${ORGANELLE}`,
  `isfPrint:${PRIMARY}`, `isfSet:${PRIMARY}`
];
const FINGERPRINT = schemaFingerprint(parseTsv(SELECTS.schemaFingerprint), parseTsv(SELECTS.schemaColumns));
const RESUME = 'fix the cause, then run trial again; it resumes in the same sandbox';
const FRESH = 'run trial again; it starts from a fresh sandbox';
const isPrint = (call) => call.directive === 'PRINT_TRANSCRIPT_IDS';
const killed = () => Object.assign(new Error('killed'), { signal: 'SIGKILL' });
const logOf = (call, key) => join(call.host, 'trial/logs', `${key}.log`);
const RECREATED = ['run', 'rm', 'run'];
const editRecord = (workDir, edit) => writeFileSync(join(workDir, 'trial/trial.json'), JSON.stringify(edit(readRecord(workDir))));
const printFailsOnce = () => fakeDocker({ ga: (call, state) => (isPrint(call) && !state.printFailed ? (state.printFailed = true, { exitCode: 255 }) : undefined) });

test('trial loads sequences for every partition, runs both ISF passes where there are features, and records each step', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker();
  const record = await trial(ctx, docker);
  assert.deepEqual(docker.gaCalls().map((c) => c.plugin), [
    PLUGIN.externalDatabase, PLUGIN.externalDatabaseRls, PLUGIN.sequences, PLUGIN.externalDatabase, PLUGIN.externalDatabaseRls, PLUGIN.sequences,
    PLUGIN.isf, PLUGIN.isf
  ]);
  const forward = record.steps.slice(0, FORWARD.length);
  assert.deepEqual(forward.map((s) => s.key), FORWARD);
  assert.deepEqual(forward.map((s) => s.algInvocationId), [7319, 7320, 7321, 7322, 7323, 7324, 7325, 7326]);
  assert.deepEqual(forward[0], {
    key: `externalDatabase:${PRIMARY}`, kind: 'externalDatabase', plugin: PLUGIN.externalDatabase, partition: PRIMARY, commit: true,
    status: 'done', exitCode: 0, algInvocationId: 7319, container: `curator-trial-${process.pid}-externalDatabase_${PRIMARY}`,
    log: `trial/logs/externalDatabase:${PRIMARY}.log`,
    startedAt: '2026-11-05T10:23:46.000Z', seconds: 1
  });
  assert.equal(forward[6].commit, false);
  assert.match(readFileSync(join(ctx.workDir, forward[2].log), 'utf-8'), /\tAlgInvocationId\t7321\n/);
  assert.equal(readFileSync(join(ctx.workDir, `final/${PRIMARY}/transcriptInfoAndIds`), 'utf-8'), TRANSCRIPT_IDS_TEXT);
  assert.deepEqual(record.image, {
    name: IMAGE, digest: IMAGE_ID, apiCommonDataCommit: ACD_COMMIT, modelTag: modelTag(TEMPLATE, FINGERPRINT), schemaFingerprint: FINGERPRINT
  });
  assert.equal(record.schemaVersion, 4);
  assert.ok(!('database' in record));
  assert.equal(record.release, RELEASE);
  assert.equal(record.startedAt, START.toISOString());
  assert.equal(record.taxonId, TAXON_ID);
  assert.deepEqual(record.trialDatabases, { [PRIMARY]: trialDb(PRIMARY), [ORGANELLE]: trialDb(ORGANELLE) });
  assert.equal(record.genomeBuild.sha256, sha256File(join(ctx.workDir, 'genome-build.json')));
  assert.ok(!('kept' in record) && !('undone' in record));
  assert.deepEqual(Object.keys(record.profile), [`isfPrint:${PRIMARY}`, `isfSet:${PRIMARY}`]);
  assert.equal(record.profile[`isfPrint:${PRIMARY}`].source, 'pg_stat_statements');
  assert.equal(record.profile[`isfPrint:${PRIMARY}`].secondsPerGene, 0.5);
  assert.deepEqual(readRecord(ctx.workDir), record);
  assert.equal(existsSync(join(ctx.workDir, 'trial/.lock')), false);
});

test('fresh trial creates a sandbox container and loads into it through its files', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker();
  const { record, restarted, connect } = await trialRun(ctx, docker);
  const order = docker.calls.flatMap((c) => (c.sandbox && c.args[0] === 'run' ? ['run'] : c.command?.[0] === 'ga' ? ['ga'] : []));
  assert.deepEqual(order, ['run', ...FORWARD.map(() => 'ga')]);
  assert.deepEqual(docker.sandboxActions(), ['run']);
  const gaArgs = docker.calls.filter((c) => c.command?.[0] === 'ga').map((c) => c.args);
  assert.ok(gaArgs.every((a) => a.some((m) => m === `type=bind,src=${ctx.files.gusConfig},dst=/opt/veupathdb/gus_home/config/gus.config,readonly`)));
  assert.ok(gaArgs.every((a) => a.some((m) => m === `type=bind,src=${ctx.files.serviceFile},dst=${SERVICE_FILE_MOUNT},readonly`)));
  assert.ok(ctx.files.serviceFile.endsWith(`proposals/${ACCESSION}/sandbox/pg_service.conf`));
  assert.match(readFileSync(ctx.files.gusConfig, 'utf-8'), new RegExp(`^dbiDsn=dbi:Pg:service=${SANDBOX}$`, 'm'));
  assert.deepEqual(record.sandbox, {
    container: SANDBOX, host: hostname(), database: TEMPLATE, templateImage: FAKE_TEMPLATE_ID, templateImageRef: FAKE_TEMPLATE_REF, createdAt: START.toISOString()
  });
  assert.equal(record.result, 'passed');
  assert.equal(restarted, null);
  assert.deepEqual(connect, { container: SANDBOX, login: 'isf_login', database: TEMPLATE });
  const labels = docker.containers[SANDBOX].labels;
  assert.deepEqual([labels['org.veupathdb.curator.proposalId'], labels['org.veupathdb.curator.user']], [ACCESSION, SANDBOX_USER]);
  assert.equal(docker.containers[SANDBOX].status, 'running');
  assert.ok(docker.gaCalls().every((c) => c.plugin !== PLUGIN.undo && c.plugin !== PLUGIN.isfUndo));
});

test('the model image is tagged by the template image\'s labelled database', async () => {
  const docker = fakeDocker();
  const record = await trial(trialWorkDir(), docker);
  assert.ok(record.image.modelTag.startsWith(`gus_isf-model:${TEMPLATE}-`), record.image.modelTag);
  const commit = docker.calls.find((c) => c.args[0] === 'commit');
  assert.equal(commit.args.at(-1), record.image.modelTag);
});

test('ISF run 1 finds its postprocessing directory made, and run 2 finds transcriptInfoAndIds already in final/', async () => {
  const ctx = trialWorkDir();
  const seen = {};
  const docker = fakeDocker({
    ga: (call) => {
      if (call.directive === 'PRINT_TRANSCRIPT_IDS') seen.printDir = existsSync(join(call.host, 'trial', PRIMARY));
      if (call.directive === 'SET_TRANSCRIPT_IDS') {
        seen.infoBeforeSet = existsSync(join(call.host, `final/${PRIMARY}/transcriptInfoAndIds`));
        seen.setDir = existsSync(join(call.host, `final/${PRIMARY}`));
      }
      return undefined;
    }
  });
  await trial(ctx, docker);
  assert.deepEqual(seen, { printDir: true, infoBeforeSet: true, setDir: true });
});

test('each attempt is saved as running before ga starts, and a clean run leaves none running', async () => {
  const ctx = trialWorkDir();
  const sawRunning = [];
  const docker = fakeDocker({
    ga: (call) => {
      const last = readRecord(call.host).steps.at(-1);
      sawRunning.push([last.status, last.algInvocationId, last.exitCode]);
      return undefined;
    }
  });
  const record = await trial(ctx, docker);
  assert.equal(sawRunning.length, 8);
  assert.ok(sawRunning.every((s) => s[0] === 'running' && s[1] === null && s[2] === null));
  assert.ok(record.steps.every((s) => s.status === 'done'));
});

test('a failed PRINT run leaves its partial transcriptIds uncopied; the rerun resumes at that step', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker({
    ga: (call, state) => {
      if (!isPrint(call) || state.printFailed) return undefined;
      state.printFailed = true;
      return { exitCode: 255, writes: { [`/work/trial/${PRIMARY}/transcriptIds`]: 'TST_0010\tATG\t1\t100,400\tTST_0010_mRNA\n' } };
    }
  });
  await assert.rejects(trial(ctx, docker), (e) => e instanceof PipelineError
    && e.file === join(ctx.workDir, `trial/logs/isfPrint:${PRIMARY}.log`)
    && /^isfPrint:primary_chromosome \(GUS::Supported::Plugin::InsertSequenceFeatures\) exited 255; last lines of its log:\n[\s\S]*ERROR:\ndied/.test(e.problem)
    && e.next === RESUME);
  assert.equal(existsSync(join(ctx.workDir, `final/${PRIMARY}/transcriptInfoAndIds`)), false);
  assert.deepEqual(readRecord(ctx.workDir).steps.at(-1).status, 'failed');
  assert.equal(docker.gaCalls().length, 7);
  assert.equal(existsSync(join(ctx.workDir, 'trial/.lock')), false);
  const record = await trial(ctx, docker);
  assert.equal(docker.gaCalls().length, 9);
  assert.equal(readFileSync(join(ctx.workDir, `final/${PRIMARY}/transcriptInfoAndIds`), 'utf-8'), TRANSCRIPT_IDS_TEXT);
  assert.equal(record.steps.filter((s) => s.key === `isfPrint:${PRIMARY}`).length, 2);
});

test('a committing ga that exits 0 without an AlgInvocationId may have committed: the rerun starts from a fresh sandbox', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker({ ga: (call, state) => (call.plugin === PLUGIN.externalDatabase && !state.lost ? (state.lost = true, { id: null }) : undefined) });
  await assert.rejects(trial(ctx, docker), (e) => /^externalDatabase:primary_chromosome \(GUS::Supported::Plugin::InsertExternalDatabase\) logged no AlgInvocationId/.test(e.problem)
    && e.next === FRESH);
  assert.deepEqual(readRecord(ctx.workDir).steps.map((s) => [s.status, s.exitCode, s.algInvocationId]), [['failed', 0, null]]);
  const { record, restarted } = await trialRun(ctx, docker);
  assert.equal(restarted, `externalDatabase:${PRIMARY} failed after loading rows (AlgInvocationId not logged)`);
  assert.deepEqual(docker.sandboxActions(), RECREATED);
  assert.deepEqual(record.steps.map((s) => s.key), [...FORWARD, 'qa']);
  assert.equal(record.result, 'passed');
});

test('a ga killed by a signal fails with the log tail, and a committing step says the rerun starts from a fresh sandbox', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker({
    ga: (call) => {
      if (call.plugin !== PLUGIN.sequences) return undefined;
      appendFileSync(logOf(call, `sequences:${PRIMARY}`), 'loading sequence 12 of 40\n');
      throw killed();
    }
  });
  await assert.rejects(trial(ctx, docker), (e) => e instanceof PipelineError && e.file === join(ctx.workDir, `trial/logs/sequences:${PRIMARY}.log`)
    && /^sequences:primary_chromosome \(GUS::Supported::Plugin::LoadFastaSequences\) could not be run: SIGKILL; last lines of its log:\nloading sequence 12 of 40/.test(e.problem)
    && e.next === FRESH);
  const noCommit = trialWorkDir();
  const printKilled = fakeDocker({ ga: (call) => { if (isPrint(call)) throw killed(); return undefined; } });
  await assert.rejects(trial(noCommit, printKilled), (e) => e.next === RESUME);
});

test('when Docker never started, the attempt is failed with no ID, so the rerun resumes in the same sandbox', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker({
    ga: (call, state) => {
      if (state.tried) return undefined;
      state.tried = true;
      throw Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' });
    }
  });
  await assert.rejects(trial(ctx, docker), (e) => e instanceof PipelineError && e.problem === 'is not on PATH');
  assert.deepEqual(readRecord(ctx.workDir).steps.map((s) => [s.key, s.status, s.algInvocationId]), [[`externalDatabase:${PRIMARY}`, 'failed', null]]);
  const { record, restarted } = await trialRun(ctx, docker);
  assert.equal(restarted, null);
  assert.deepEqual(docker.sandboxActions(), ['run']);
  assert.deepEqual(record.steps.slice(0, 2).map((s) => [s.key, s.status]), [[`externalDatabase:${PRIMARY}`, 'failed'], [`externalDatabase:${PRIMARY}`, 'done']]);
});

test('a stale transcriptInfoAndIds from an earlier trial is removed before ISF run 1 and never used', async () => {
  const ctx = trialWorkDir();
  const stale = join(ctx.workDir, `final/${PRIMARY}/transcriptInfoAndIds`);
  writeFileSync(stale, 'STALE\tAAA\t1\t1,2\tOLD_mRNA\n');
  let during = null;
  const docker = fakeDocker({
    ga: (call, state) => {
      if (!isPrint(call) || state.once) return undefined;
      state.once = true;
      during = existsSync(stale);
      return { exitCode: 255 };
    }
  });
  await assert.rejects(trial(ctx, docker), /isfPrint:primary_chromosome .* exited 255/);
  assert.equal(during, false);
  assert.equal(existsSync(stale), false);
  await trial(ctx, docker);
  assert.equal(readFileSync(stale, 'utf-8'), TRANSCRIPT_IDS_TEXT);
  assert.deepEqual(readdirSync(join(ctx.workDir, `final/${PRIMARY}`)).filter((f) => f.includes('.tmp-')), []);
});

test('a PRINT run that exits 0 but whose copy fails is not done, and the rerun runs it again', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker({ ga: (call, state) => (isPrint(call) && !state.once ? (state.once = true, { writes: { [`/work/trial/${PRIMARY}/transcriptIds`]: '' } }) : undefined) });
  await assert.rejects(trial(ctx, docker), (e) => /is missing or empty after a successful PRINT_TRANSCRIPT_IDS run/.test(e.problem));
  const last = readRecord(ctx.workDir).steps.at(-1);
  assert.deepEqual([last.key, last.status, last.exitCode], [`isfPrint:${PRIMARY}`, 'failed', 0]);
  const record = await trial(ctx, docker);
  assert.deepEqual(record.steps.filter((s) => s.key === `isfPrint:${PRIMARY}`).map((s) => s.status), ['failed', 'done']);
  assert.equal(readFileSync(join(ctx.workDir, `final/${PRIMARY}/transcriptInfoAndIds`), 'utf-8'), TRANSCRIPT_IDS_TEXT);
});

test('a resumed trial whose transcriptInfoAndIds is empty reruns ISF run 1 even though it is recorded done', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker({ ga: (call, state) => (call.directive === 'SET_TRANSCRIPT_IDS' && !state.once ? (state.once = true, { exitCode: 255, id: null }) : undefined) });
  await assert.rejects(trial(ctx, docker), /isfSet/);
  writeFileSync(join(ctx.workDir, `final/${PRIMARY}/transcriptInfoAndIds`), '');
  await trial(ctx, docker);
  assert.deepEqual(docker.gaCalls().slice(8).map((c) => c.args[c.args.indexOf('--postprocessingDirective') + 1]), ['PRINT_TRANSCRIPT_IDS', 'SET_TRANSCRIPT_IDS']);
});

const broken = (stderr) => () => { throw Object.assign(new Error('failed'), { status: 1, stdout: '', stderr }); };

test('profiling never aborts a trial: a failing statements snapshot falls back to table statistics', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker({ selects: { statements: broken('permission denied for pg_stat_statements') } });
  const record = await trial(ctx, docker);
  assert.equal(record.profile[`isfPrint:${PRIMARY}`].source, 'pg_stat_user_tables');
  assert.equal(record.profile[`isfPrint:${PRIMARY}`].scope, 'database');
  assert.match(record.profile[`isfSet:${PRIMARY}`].fallback, /permission denied for pg_stat_statements/);
  assert.ok(record.findings.some((f) => f.check === 'isfProfile' && /\(pg_stat_user_tables; pg_stat_statements failed: .*permission denied/.test(f.message)));
  assert.ok(record.steps.every((s) => s.status === 'done'));
});

test('the statements snapshot names the schema the extension lives in', async () => {
  const docker = fakeDocker({ selects: { profileSource: 'schema\nmonitoring\n' } });
  await trial(trialWorkDir(), docker);
  assert.match(docker.calls.find((c) => c.input?.startsWith('-- trial:statements')).input, /FROM "monitoring"\.pg_stat_statements/);
});

test('profiling never aborts a trial: when both snapshots fail the error is recorded and the trial continues', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker({ selects: { statements: broken('boom statements'), tables: broken('boom tables') } });
  const record = await trial(ctx, docker);
  const entry = record.profile[`isfSet:${PRIMARY}`];
  assert.equal(entry.scope, 'database');
  assert.match(entry.error, /boom tables/);
  assert.equal(entry.secondsPerGene, 0.5);
  assert.ok(record.steps.every((s) => s.status === 'done'));
  assert.equal(record.steps.at(-1).key, 'qa');
  assert.ok(record.findings.some((f) => f.check === 'isfProfile' && /profiling unavailable: .*boom tables/.test(f.message)));
});

test('a failing profile probe falls back too', async () => {
  const docker = fakeDocker({ selects: { profileSource: broken('no such relation') } });
  const record = await trial(trialWorkDir(), docker);
  assert.equal(record.profile[`isfPrint:${PRIMARY}`].source, 'pg_stat_user_tables');
  assert.match(record.profile[`isfPrint:${PRIMARY}`].fallback, /no such relation/);
});

test('no query ever resets pg_stat_statements', async () => {
  const docker = fakeDocker();
  await trial(trialWorkDir(), docker);
  assert.ok(docker.calls.length > 0);
  assert.ok(docker.calls.every((c) => !(c.input ?? '').includes('pg_stat_statements_reset')));
});

test('committed failure starts fresh: a committed step that failed after its invocation existed is not resumed', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker({ ga: (call, state) => (call.plugin === PLUGIN.sequences && !state.failed ? (state.failed = true, { exitCode: 255 }) : undefined) });
  await assert.rejects(trial(ctx, docker), (e) => e.next === FRESH);
  const { record, restarted } = await trialRun(ctx, docker);
  assert.match(restarted, /failed after loading rows/);
  assert.equal(restarted, `sequences:${PRIMARY} failed after loading rows (AlgInvocationId 7321)`);
  assert.deepEqual(docker.sandboxActions(), RECREATED);
  assert.deepEqual(docker.gaCalls().slice(3).map((c) => c.plugin), [
    PLUGIN.externalDatabase, PLUGIN.externalDatabaseRls, PLUGIN.sequences, PLUGIN.externalDatabase, PLUGIN.externalDatabaseRls, PLUGIN.sequences,
    PLUGIN.isf, PLUGIN.isf
  ]);
  assert.deepEqual(record.steps.map((s) => s.key), [...FORWARD, 'qa']);
});

test('a run killed before its result was saved is recovered from its log: the running committing step is a committed failure', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker({
    ga: (call, state) => {
      if (call.plugin !== PLUGIN.sequences || state.killed) return undefined;
      state.killed = true;
      appendFileSync(logOf(call, `sequences:${PRIMARY}`), gaLog(7321, call.plugin));
      throw killed();
    }
  });
  await assert.rejects(trial(ctx, docker), (e) => e instanceof PipelineError && /could not be run: SIGKILL/.test(e.problem));
  assert.deepEqual(readRecord(ctx.workDir).steps.at(-1).status, 'running');
  assert.equal(existsSync(join(ctx.workDir, 'trial/.lock')), false);
  const { restarted } = await trialRun(ctx, docker);
  assert.equal(restarted, `sequences:${PRIMARY} failed after loading rows (AlgInvocationId 7321)`);
  assert.deepEqual(docker.sandboxActions(), RECREATED);
});

test('a running committing step whose log has no AlgInvocationId still starts fresh', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker({ ga: (call, state) => (call.plugin === PLUGIN.externalDatabase && !state.killed ? (() => { state.killed = true; throw killed(); })() : undefined) });
  await assert.rejects(trial(ctx, docker), /could not be run/);
  const { restarted } = await trialRun(ctx, docker);
  assert.equal(restarted, `externalDatabase:${PRIMARY} failed after loading rows (AlgInvocationId not logged)`);
});

test('a running step that never commits is interrupted, not refused: the rerun runs it again', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker({
    ga: (call, state) => {
      if (!isPrint(call) || state.killed) return undefined;
      state.killed = true;
      throw killed();
    }
  });
  await assert.rejects(trial(ctx, docker), /could not be run/);
  assert.equal(readRecord(ctx.workDir).steps.at(-1).status, 'running');
  const record = await trial(ctx, docker);
  const prints = record.steps.filter((s) => s.key === `isfPrint:${PRIMARY}`);
  assert.deepEqual(prints.map((s) => s.status), ['failed', 'done']);
});

test('a missing transcriptInfoAndIds before ISF run 2 has run reruns ISF run 1', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker({
    ga: (call, state) => {
      if (call.directive !== 'SET_TRANSCRIPT_IDS' || state.setFailed) return undefined;
      state.setFailed = true;
      return { exitCode: 255, id: null };
    }
  });
  await assert.rejects(trial(ctx, docker), /isfSet:primary_chromosome .* exited 255/);
  rmSync(join(ctx.workDir, `final/${PRIMARY}/transcriptInfoAndIds`));
  await trial(ctx, docker);
  assert.deepEqual(docker.gaCalls().slice(8).map((c) => c.args[c.args.indexOf('--postprocessingDirective') + 1]), ['PRINT_TRANSCRIPT_IDS', 'SET_TRANSCRIPT_IDS']);
});

test('a trial started for older D output or another taxon starts fresh', async () => {
  const ctx = trialWorkDir();
  const docker = printFailsOnce();
  await assert.rejects(trial(ctx, docker), /exited 255/);
  const { restarted, record } = await trialRun(ctx, docker, { taxonId: 6035 });
  assert.equal(restarted, `trial ran with --taxonId ${TAXON_ID}`);
  assert.equal(record.taxonId, 6035);
  const stale = trialWorkDir();
  const again = printFailsOnce();
  await assert.rejects(trial(stale, again), /exited 255/);
  appendFileSync(join(stale.workDir, `final/${ORGANELLE}/genome.fasta`), 'ACGT\n');
  assert.equal((await trialRun(stale, again)).restarted, 'trial is for an older build');
  assert.deepEqual(again.sandboxActions(), RECREATED);
});

test('trial refuses a sandbox that answers as another database, and runs no ga', async () => {
  const ctx = trialWorkDir();
  const other = fakeDocker({ selects: { database: 'name\nother_db\n' } });
  await assert.rejects(trial(ctx, other), (e) => e instanceof PipelineError && e.problem === `names database other_db, not the sandbox database ${TEMPLATE}`);
  assert.deepEqual(other.gaCalls(), []);
});

test('image changed starts fresh', async () => {
  const ctx = trialWorkDir();
  const docker = printFailsOnce();
  await assert.rejects(trial(ctx, docker), /exited 255/);
  docker.state.images[IMAGE] = INSPECT_BASE.replace(IMAGE_ID, 'sha256:0000000000000000');
  const { record, restarted } = await trialRun(ctx, docker);
  assert.match(restarted, /image/);
  assert.equal(restarted, `image ${IMAGE} is sha256:0000000000000000, not ${IMAGE_ID} the trial started with`);
  assert.equal(record.image.digest, 'sha256:0000000000000000');
  assert.deepEqual(docker.sandboxActions(), RECREATED);
});

test('resume reuses a running sandbox container and its files', async () => {
  const ctx = trialWorkDir();
  const docker = printFailsOnce();
  await assert.rejects(trial(ctx, docker), /exited 255/);
  const { record, restarted, connect } = await trialRun(ctx, docker);
  assert.equal(restarted, null);
  assert.deepEqual(docker.sandboxActions(), ['run']);
  assert.equal(docker.gaCalls().length, 9);
  assert.deepEqual(record.steps.filter((s) => s.key === `isfPrint:${PRIMARY}`).map((s) => s.status), ['failed', 'done']);
  assert.equal(record.result, 'passed');
  assert.deepEqual(connect, { container: SANDBOX, login: 'isf_login', database: TEMPLATE });
});

test('resume starts an exited sandbox container and rewrites the port it now publishes', async () => {
  const ctx = trialWorkDir();
  const docker = printFailsOnce();
  await assert.rejects(trial(ctx, docker), /exited 255/);
  docker.containers[SANDBOX].status = 'exited';
  const { restarted, connect } = await trialRun(ctx, docker);
  assert.equal(restarted, null);
  assert.deepEqual(docker.sandboxActions(), ['run', 'start']);
  assert.equal(docker.containers[SANDBOX].status, 'running');
  assert.match(readFileSync(ctx.files.serviceFile, 'utf-8'), new RegExp(`^port=${docker.containers[SANDBOX].port}$`, 'm'));
  assert.deepEqual(connect, { container: SANDBOX, login: 'isf_login', database: TEMPLATE, started: { was: 'exited', port: docker.containers[SANDBOX].port } });
});

test('resume reuses a sandbox container another user created for this proposal', async () => {
  const ctx = trialWorkDir();
  const docker = printFailsOnce();
  await assert.rejects(trial(ctx, docker), /exited 255/);
  docker.containers[SANDBOX].labels['org.veupathdb.curator.user'] = 'someone';
  const { record, restarted } = await trialRun(ctx, docker, { sandboxUser: 'loader2' });
  assert.equal(restarted, null);
  assert.deepEqual(docker.sandboxActions(), ['run']);
  assert.equal(record.sandbox.container, SANDBOX);
  assert.equal(record.result, 'passed');
});

test('resume with the sandbox container gone starts fresh', async () => {
  const ctx = trialWorkDir();
  const docker = printFailsOnce();
  await assert.rejects(trial(ctx, docker), /exited 255/);
  delete docker.containers[SANDBOX];
  const { record, restarted } = await trialRun(ctx, docker);
  assert.equal(restarted, `sandbox ${SANDBOX} no longer exists`);
  assert.deepEqual(docker.sandboxActions(), ['run', 'run']);
  assert.deepEqual(record.steps.map((s) => s.key), [...FORWARD, 'qa']);
  assert.ok(SANDBOX in docker.containers);
});

test('resume with gus.config gone starts fresh: its password cannot be recovered', async () => {
  const ctx = trialWorkDir();
  const docker = printFailsOnce();
  await assert.rejects(trial(ctx, docker), /exited 255/);
  rmSync(ctx.files.gusConfig);
  const { record, restarted } = await trialRun(ctx, docker);
  assert.equal(restarted, `${ctx.files.gusConfig} is missing; the sandbox password cannot be recovered`);
  assert.deepEqual(docker.sandboxActions(), RECREATED);
  assert.equal(record.result, 'passed');
  assert.ok(existsSync(ctx.files.gusConfig));
});

test('resume with the service file gone regenerates it and keeps the sandbox and gus.config', async () => {
  const ctx = trialWorkDir();
  const docker = printFailsOnce();
  await assert.rejects(trial(ctx, docker), /exited 255/);
  const gusConfig = readFileSync(ctx.files.gusConfig, 'utf-8');
  rmSync(ctx.files.serviceFile);
  const { record, restarted } = await trialRun(ctx, docker);
  assert.equal(restarted, null);
  assert.deepEqual(docker.sandboxActions(), ['run']);
  assert.equal(record.result, 'passed');
  assert.match(readFileSync(ctx.files.serviceFile, 'utf-8'), new RegExp(`^port=${docker.containers[SANDBOX].port}$`, 'm'));
  assert.equal(readFileSync(ctx.files.gusConfig, 'utf-8'), gusConfig);
});

test('a refused preflight runs no ga, but its record names the container so trial --undo removes it', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker({ selects: { taxon: 'taxon_id\tgenetic_code_id\tcodes\n' } });
  await assert.rejects(trial(ctx, docker), /has no sres\.taxon row for NCBI taxon 284813/);
  assert.deepEqual(docker.gaCalls(), []);
  const saved = readRecord(ctx.workDir);
  assert.deepEqual([saved.sandbox.container, saved.steps, saved.result], [SANDBOX, [], 'incomplete']);
  assert.deepEqual(await drop(ctx, docker), { dropped: SANDBOX });
  assert.ok(!(SANDBOX in docker.containers));
  assert.equal(existsSync(ctx.files.dir), false);
});

test('a record with no steps yet starts from a fresh container', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker({ selects: { taxon: (sql, state) => (state.taxonLoaded ? SELECTS.taxon : (state.taxonLoaded = true, 'taxon_id\tgenetic_code_id\tcodes\n')) } });
  await assert.rejects(trial(ctx, docker), /has no sres\.taxon row/);
  const { record, restarted } = await trialRun(ctx, docker);
  assert.equal(restarted, `no step ran in ${SANDBOX}; starting from a fresh container`);
  assert.deepEqual(docker.sandboxActions(), RECREATED);
  assert.equal(record.result, 'passed');
});

test('a preflight refused for a dirty template image passes once the image is clean, in a fresh container', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker({ selects: { leftoverDatabases: (sql, state) => (state.cleaned ? 'name\n' : `name\n${trialDb(PRIMARY)}\n`) } });
  const dirty = (e) => e.message.includes(`template image ${FAKE_TEMPLATE_REF} is not clean`) && e.next.includes('"sandbox.templateImage"');
  await assert.rejects(trial(ctx, docker), dirty);
  await assert.rejects(trial(ctx, docker), dirty);
  docker.state.cleaned = true;
  const { record, restarted } = await trialRun(ctx, docker);
  assert.equal(restarted, `no step ran in ${SANDBOX}; starting from a fresh container`);
  assert.deepEqual(docker.sandboxActions(), [...RECREATED, 'rm', 'run']);
  assert.equal(docker.queries().filter((q) => q === 'leftoverDatabases').length, 3);
  assert.equal(record.result, 'passed');
});

test('a restart by a user whose name cannot make a sandbox name is refused as a trial error', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker();
  await trial(ctx, docker);
  await assert.rejects(trialRun(ctx, docker, { sandboxUser: 'a'.repeat(60) }), (e) => e instanceof PipelineError && /60 characters/.test(e.problem));
});

test('a sandbox container created again under the same name since the trial loaded is not resumed', async () => {
  const ctx = trialWorkDir();
  const docker = printFailsOnce();
  await assert.rejects(trial(ctx, docker), /exited 255/);
  docker.containers[SANDBOX].labels['org.veupathdb.curator.createdAt'] = '2026-11-05T11:00:00.000Z';
  const { record, restarted } = await trialRun(ctx, docker);
  assert.equal(restarted, `sandbox ${SANDBOX} was created again at 2026-11-05T11:00:00.000Z; the trial loaded into the one created at ${START.toISOString()}`);
  assert.deepEqual(docker.sandboxActions(), RECREATED);
  assert.deepEqual(record.steps.map((s) => s.key), [...FORWARD, 'qa']);
});

test('a restart by another user removes the earlier container of this proposal before creating its own', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker();
  await trial(ctx, docker);
  const { record, restarted } = await trialRun(ctx, docker, { sandboxUser: 'loader2' });
  assert.equal(restarted, `trial already finished; removed the earlier sandbox ${SANDBOX}`);
  assert.deepEqual(docker.sandboxActions(), RECREATED);
  assert.ok(!(SANDBOX in docker.containers));
  assert.equal(record.sandbox.container, sandboxName('loader2', ACCESSION));
  assert.ok(record.sandbox.container in docker.containers);
});

test('a changed template image digest starts fresh', async () => {
  const ctx = trialWorkDir();
  const docker = printFailsOnce();
  await assert.rejects(trial(ctx, docker), /exited 255/);
  const rebuilt = `sha256:${'cd'.repeat(32)}`;
  docker.template.inspect = { ...docker.template.inspect, Id: rebuilt };
  const { record, restarted } = await trialRun(ctx, docker);
  assert.equal(restarted, `template image changed from ${FAKE_TEMPLATE_ID} to ${rebuilt}`);
  assert.equal(record.sandbox.templateImage, rebuilt);
  assert.equal(docker.containers[SANDBOX].labels['org.veupathdb.curator.templateImage'], rebuilt);
  assert.deepEqual(docker.sandboxActions(), RECREATED);
});

test('restart reasons keep their order: template image before host, host before no steps', async () => {
  const ctx = trialWorkDir();
  const docker = printFailsOnce();
  await assert.rejects(trial(ctx, docker), /exited 255/);
  editRecord(ctx.workDir, (r) => ({ ...r, sandbox: { ...r.sandbox, host: 'otherhost', templateImage: 'sha256:old' } }));
  assert.equal((await trialRun(ctx, docker)).restarted, `template image changed from sha256:old to ${FAKE_TEMPLATE_ID}`);
  const noSteps = trialWorkDir();
  const refused = fakeDocker({ selects: { taxon: (sql, state) => (state.taxonLoaded ? SELECTS.taxon : (state.taxonLoaded = true, 'taxon_id\tgenetic_code_id\tcodes\n')) } });
  await assert.rejects(trial(noSteps, refused), /has no sres\.taxon row/);
  editRecord(noSteps.workDir, (r) => ({ ...r, sandbox: { ...r.sandbox, host: 'otherhost' } }));
  assert.equal((await trialRun(noSteps, refused)).restarted, `sandbox ${SANDBOX} is on host otherhost, not this one; it stays there until removed on otherhost (sandbox.js list, or docker rm -f -v ${SANDBOX})`);
});

test('a sandbox recorded on another host starts fresh here, and leaves a container of that name on this host alone', async () => {
  const ctx = trialWorkDir();
  const docker = printFailsOnce();
  await assert.rejects(trialRun(ctx, docker, { sandboxUser: 'someone' }), /exited 255/);
  const theirs = sandboxName('someone', ACCESSION);
  editRecord(ctx.workDir, (r) => ({ ...r, sandbox: { ...r.sandbox, host: 'otherhost' } }));
  const { record, restarted } = await trialRun(ctx, docker);
  assert.equal(restarted, `sandbox ${theirs} is on host otherhost, not this one; it stays there until removed on otherhost (sandbox.js list, or docker rm -f -v ${theirs})`);
  assert.ok(theirs in docker.containers);
  assert.equal(record.sandbox.container, SANDBOX);
  assert.equal(record.sandbox.host, hostname());
  assert.deepEqual(docker.sandboxActions(), ['run', 'run']);
});

test('a leftover trial database in a fresh sandbox says the template is not clean, before any ga', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker({ selects: { leftoverDatabases: `name\n${trialDb(PRIMARY)}\n` } });
  await assert.rejects(trial(ctx, docker), (e) => e.problem.startsWith(`already has trial database ${trialDb(PRIMARY)}`)
    && e.message.includes(`template image ${FAKE_TEMPLATE_REF} is not clean`));
  assert.deepEqual(docker.gaCalls(), []);
});

test('sequence IDs another load holds refuse a fresh trial before any ga; the lookup uses every partition FASTA', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker({ selects: { takenSourceIds: 'source_id\tname\nCM000003.1\tother_RSRC\n' } });
  await assert.rejects(trial(ctx, docker), (e) => e.problem.startsWith("already has 1 of this genome's 2 sequence IDs (CM000003.1) in other_RSRC"));
  assert.deepEqual(docker.gaCalls(), []);
  assert.match(docker.calls.find((c) => c.input?.startsWith('-- trial:takenSourceIds')).input, /IN \('CM000001\.1', 'CM000003\.1'\)/);
});

test('QA runs scoped to the trial release and records only info findings for a clean load', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker();
  const record = await trial(ctx, docker);
  assert.equal(record.steps.at(-1).key, 'qa');
  assert.equal(record.steps.at(-1).status, 'done');
  assert.deepEqual(record.findings.map((f) => [f.check, f.severity]), [['isfTime', 'info'], ['isfProfile', 'info'], ['isfTime', 'info'], ['isfProfile', 'info']]);
  assert.equal(record.findings[0].message, `isfPrint:${PRIMARY}: 1 s wall, 0.032 s in the database over 3 statements, 0.5 s per gene`);
  const genes = docker.calls.find((c) => c.input?.startsWith('-- trial:genes')).input;
  assert.match(genes, /IN \(501\)$/);
  assert.match(docker.calls.filter((c) => c.input?.startsWith('-- trial:releases')).at(-1).input,
    new RegExp(`IN \\('${trialDb(PRIMARY)}', '${trialDb(ORGANELLE)}'\\)`));
  assert.match(docker.calls.find((c) => c.input?.startsWith('-- trial:counts')).input, /IN \(501, 502\)/);
  assert.deepEqual(readRecord(ctx.workDir), record);
});

test('a gene missing from the database is an error finding, and a validation.log line a warning', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker({
    selects: { genes: 'release_id\tsource_id\n501\tTST_0010\n' },
    ga: (call) => (call.directive === 'SET_TRANSCRIPT_IDS'
      ? { writes: { [`/work/trial/${PRIMARY}/isfSet.validation.log`]: 'Feature tRNA rna-TST_0030 has no product\n' } } : undefined)
  });
  const record = await trial(ctx, docker);
  const problems = record.findings.filter((f) => f.severity !== 'info').map((f) => [f.check, f.severity, f.sample]);
  assert.deepEqual(problems, [['geneCount', 'error', ['TST_0030']], ['validationLog', 'warning', ['Feature tRNA rna-TST_0030 has no product']]]);
});

test('finished trial re-run starts fresh', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker();
  await trial(ctx, docker);
  const asked = docker.queries().filter((q) => q === 'genes').length;
  const { record, restarted } = await trialRun(ctx, docker, { now: fakeClock(new Date('2026-11-06T08:00:00.000Z')) });
  assert.equal(restarted, 'trial already finished');
  assert.deepEqual(docker.sandboxActions(), RECREATED);
  assert.equal(record.release, '20261106T080000');
  assert.equal(record.sandbox.createdAt, '2026-11-06T08:00:00.000Z');
  assert.equal(docker.queries().filter((q) => q === 'genes').length, asked * 2);
  assert.equal(docker.gaCalls().length, FORWARD.length * 2);
});

test('trial/.lock keeps a second run out, names itself, and is removed when the run ends', async () => {
  const ctx = trialWorkDir();
  const lock = join(ctx.workDir, 'trial/.lock');
  let held;
  await trial(ctx, fakeDocker({
    ga: (call, state) => {
      if (!state.read) held = JSON.parse(readFileSync(lock, 'utf-8'));
      state.read = true;
      return undefined;
    }
  }));
  assert.equal(held.pid, process.pid);
  assert.equal(typeof held.startedAt, 'string');
  assert.equal(existsSync(lock), false);

  const other = trialWorkDir();
  const otherLock = join(other.workDir, 'trial/.lock');
  mkdirSync(join(other.workDir, 'trial'), { recursive: true });
  writeFileSync(otherLock, JSON.stringify({ pid: process.pid, startedAt: '2026-11-05T09:00:00.000Z' }));
  const docker = fakeDocker();
  await assert.rejects(trial(other, docker), (e) => e instanceof PipelineError && e.file === otherLock
    && e.problem === `is held by trial process ${process.pid}, started 2026-11-05T09:00:00.000Z`
    && e.next === `wait for process ${process.pid} to end; once it is gone, delete this lock file`);
  assert.equal(existsSync(otherLock), true);
  assert.deepEqual(docker.calls, []);
});

test('a lock whose process is gone is called stale and named, but not deleted', async () => {
  const ctx = trialWorkDir();
  const lock = join(ctx.workDir, 'trial/.lock');
  const gone = spawnSync('true').pid;
  mkdirSync(join(ctx.workDir, 'trial'), { recursive: true });
  writeFileSync(lock, JSON.stringify({ pid: gone, startedAt: '2026-11-05T09:00:00.000Z' }));
  await assert.rejects(trial(ctx, fakeDocker()), (e) => e.file === lock
    && e.problem === `is stale: trial process ${gone}, started 2026-11-05T09:00:00.000Z, and that process is gone` && e.next === `delete ${lock}, then run trial again`);
  assert.equal(existsSync(lock), true);
});

test('a release does not remove a lock that another process now holds', async () => {
  const ctx = trialWorkDir();
  const lock = join(ctx.workDir, 'trial/.lock');
  await trial(ctx, fakeDocker({ ga: (call, state) => (state.swapped ? undefined : (state.swapped = true, writeFileSync(lock, JSON.stringify({ pid: 1, startedAt: 'x' })), undefined)) }));
  assert.equal(existsSync(lock), true);
});

test('a final GFF missing for a partition with features, or a missing FASTA, is refused offline, before the lock', async () => {
  for (const edit of [(part) => { part.final.gff = null; }, (part) => { part.final.fasta = null; }]) {
    const build = trialBuild();
    edit(build.partitions[0]);
    const ctx = trialWorkDir(build);
    const docker = fakeDocker();
    await assert.rejects(trial(ctx, docker), (e) => e instanceof PipelineError && /no final (GFF|FASTA)/.test(e.problem));
    assert.deepEqual(docker.calls, []);
    assert.equal(existsSync(join(ctx.workDir, 'trial')), false);
  }
});

test('dropTrial removes the recorded container, trial.json and the sandbox files', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker();
  await trial(ctx, docker);
  assert.ok(existsSync(ctx.files.serviceFile) && existsSync(ctx.files.gusConfig));
  assert.deepEqual(await drop(ctx, docker), { dropped: SANDBOX });
  assert.deepEqual(docker.sandboxActions(), ['run', 'rm']);
  assert.ok(docker.calls.some((c) => c.args.join(' ') === `rm -f -v ${SANDBOX}`));
  assert.ok(!(SANDBOX in docker.containers));
  assert.equal(existsSync(join(ctx.workDir, 'trial/trial.json')), false);
  assert.equal(existsSync(ctx.files.dir), false);
  assert.equal(existsSync(join(ctx.workDir, 'trial/.lock')), false);
  assert.ok(docker.gaCalls().every((c) => c.plugin !== PLUGIN.undo && c.plugin !== PLUGIN.isfUndo));
});

test('dropTrial removes the container the record names, even one another user created', async () => {
  const ctx = trialWorkDir();
  await trial(ctx, fakeDocker());
  const other = fakeDocker({ containers: { [SANDBOX]: { labels: sandboxLabels(ACCESSION, 'someone') } } });
  assert.deepEqual(await drop(ctx, other), { dropped: SANDBOX });
  assert.deepEqual(other.sandboxActions(), ['rm']);
  assert.ok(!(SANDBOX in other.containers));
});

test('dropTrial of a container already gone says so and still forgets the trial', async () => {
  const ctx = trialWorkDir();
  await trial(ctx, fakeDocker());
  const docker = fakeDocker();
  assert.deepEqual(await drop(ctx, docker), { dropped: SANDBOX, absent: true });
  assert.deepEqual(docker.sandboxActions(), []);
  assert.equal(existsSync(join(ctx.workDir, 'trial/trial.json')), false);
});

test('dropTrial refuses a sandbox recorded on another host and removes nothing', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker();
  await trial(ctx, docker);
  editRecord(ctx.workDir, (r) => ({ ...r, sandbox: { ...r.sandbox, host: 'otherhost' } }));
  await assert.rejects(drop(ctx, docker), (e) => e instanceof PipelineError && e.problem === `sandbox ${SANDBOX} is on host otherhost`
    && e.next === 'run trial --undo on otherhost, or drop it there with sandbox.js drop');
  assert.deepEqual(docker.sandboxActions(), ['run']);
  assert.ok(existsSync(join(ctx.workDir, 'trial/trial.json')) && existsSync(ctx.files.serviceFile));
});

test('dropTrial of a schema 3 record drops nothing, names the server sandbox, and forgets the trial', async () => {
  const ctx = trialWorkDir();
  const server = 'curator_sbx_gca_000000001_1_0a1b2c3d';
  mkdirSync(join(ctx.workDir, 'trial'), { recursive: true });
  writeFileSync(join(ctx.workDir, 'trial/trial.json'), JSON.stringify({
    schemaVersion: 3, sandbox: { database: server, template: 'unidb_rebuild02_isftest', createdAt: START.toISOString() }, database: server, steps: []
  }));
  mkdirSync(ctx.files.dir, { recursive: true });
  writeFileSync(ctx.files.gusConfig, 'dbiDsn=dbi:Pg:dbname=x\n');
  const docker = fakeDocker();
  assert.deepEqual(await drop(ctx, docker), { legacy: server });
  assert.deepEqual(docker.calls, []);
  assert.equal(existsSync(join(ctx.workDir, 'trial/trial.json')), false);
  assert.equal(existsSync(ctx.files.dir), false);
});

const writeSchema3 = (ctx, fields) => {
  mkdirSync(join(ctx.workDir, 'trial'), { recursive: true });
  writeFileSync(join(ctx.workDir, 'trial/trial.json'), JSON.stringify({ schemaVersion: 3, steps: [], ...fields }));
};

test('dropTrial of a schema 3 record that names no server sandbox still forgets the trial', async () => {
  const ctx = trialWorkDir();
  writeSchema3(ctx, { sandbox: {} });
  const docker = fakeDocker();
  assert.deepEqual(await drop(ctx, docker), { legacy: null });
  assert.deepEqual(docker.calls, []);
  assert.equal(existsSync(join(ctx.workDir, 'trial/trial.json')), false);
});

test('dropTrial of a schema 3 record refuses while one of its ISF containers is still running', async () => {
  const ctx = trialWorkDir();
  const name = containerOf(`sequences:${PRIMARY}`);
  writeSchema3(ctx, { sandbox: { database: 'old_sbx' }, steps: [{ key: `sequences:${PRIMARY}`, status: 'running', container: name }] });
  const busy = fakeDocker({ running: [name] });
  await assert.rejects(drop(ctx, busy), (e) => e instanceof PipelineError && e.problem === `container ${name} of this trial is still running`);
  assert.ok(existsSync(join(ctx.workDir, 'trial/trial.json')));
});

test('dropTrial with no record drops nothing', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker();
  assert.deepEqual(await drop(ctx, docker), { dropped: null });
  assert.deepEqual(docker.calls, []);
  assert.equal(existsSync(join(ctx.workDir, 'trial')), false);
});

test('dropTrial refuses a trial.json from before sandboxes, naming what to do', async () => {
  const ctx = trialWorkDir();
  mkdirSync(join(ctx.workDir, 'trial'), { recursive: true });
  writeFileSync(join(ctx.workDir, 'trial/trial.json'), JSON.stringify({ schemaVersion: 2, undone: true }));
  const docker = fakeDocker();
  await assert.rejects(drop(ctx, docker), (e) => e instanceof PipelineError && e.next === 'delete trial/trial.json and run trial again');
  assert.deepEqual(docker.calls, []);
});

test('dropTrial takes trial/.lock and refuses while another run holds it', async () => {
  const ctx = trialWorkDir();
  await trial(ctx, fakeDocker());
  const lock = join(ctx.workDir, 'trial/.lock');
  writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: '2026-11-05T09:00:00.000Z' }));
  const docker = fakeDocker();
  await assert.rejects(drop(ctx, docker), (e) => e instanceof PipelineError && e.file === lock && e.problem.includes(`process ${process.pid}`));
  assert.deepEqual(docker.calls, []);
  assert.equal(existsSync(lock), true);
});

test('trial refuses a work directory outside a validation workspace before any docker call', async () => {
  const docker = fakeDocker();
  const outside = { workDir: join(trialWorkDir().root, 'elsewhere') };
  await assert.rejects(trial(outside, docker), (e) => e instanceof PipelineError && /is not a proposal work area/.test(e.problem));
  await assert.rejects(drop(outside, docker), (e) => e instanceof PipelineError && /is not a proposal work area/.test(e.problem));
  assert.deepEqual(docker.calls, []);
});

test('trial needs an env.json sandbox block', async () => {
  const ctx = trialWorkDir();
  writeFileSync(join(ctx.typeDir, 'env.json'), JSON.stringify({ schemaVersion: 2, repos: {}, executables: {} }));
  const docker = fakeDocker();
  await assert.rejects(trial(ctx, docker), (e) => e instanceof PipelineError && /has no "sandbox" block/.test(e.problem));
  assert.deepEqual(docker.calls, []);
});

const containerOf = (key) => `curator-trial-${process.pid}-${key.replace(/[^A-Za-z0-9_.-]/g, '_')}`;
const sigintHandler = () => process.listeners('SIGINT').at(-1);

test('every ga runs in a named container, and the name is recorded on its attempt', async () => {
  const containers = [];
  const record = await trial(trialWorkDir(), fakeDocker({ ga: (call) => { containers.push(call.container); return undefined; } }));
  assert.deepEqual(containers, FORWARD.map(containerOf));
  assert.deepEqual(record.steps.slice(0, FORWARD.length).map((s) => s.container), containers);
});

test('Ctrl-C during a step removes its container, leaves the attempt running, releases the lock and carries exit code 130', async () => {
  const ctx = trialWorkDir();
  const before = process.listenerCount('SIGINT');
  const docker = fakeDocker({ ga: (call) => { if (call.plugin === PLUGIN.sequences) sigintHandler()(); return undefined; } });
  await assert.rejects(trial(ctx, docker), (e) => e instanceof PipelineError && e.exitCode === 130
    && /^sequences:primary_chromosome \(.*\) was interrupted by SIGINT; its container was removed$/.test(e.problem) && e.next === FRESH);
  assert.ok(docker.calls.some((c) => c.args.join(' ') === `rm -f ${containerOf(`sequences:${PRIMARY}`)}`));
  const saved = readRecord(ctx.workDir);
  assert.equal(saved.steps.at(-1).status, 'running');
  assert.equal(saved.result, 'incomplete');
  assert.equal(docker.gaCalls().length, 3);
  assert.equal(existsSync(join(ctx.workDir, 'trial/.lock')), false);
  assert.equal(process.listenerCount('SIGINT'), before);
});

test('a rerun or --undo refuses while a container of this trial is still running, and names it', async () => {
  const ctx = trialWorkDir();
  const killedRun = fakeDocker({ ga: (call) => { if (call.plugin === PLUGIN.sequences) throw killed(); return undefined; } });
  await assert.rejects(trial(ctx, killedRun), /could not be run/);
  const name = containerOf(`sequences:${PRIMARY}`);
  for (const attempt of [(d) => trial(ctx, d), (d) => drop(ctx, d)]) {
    const busy = fakeDocker({ running: [name, 'curator-trial-1-other'] });
    await assert.rejects(attempt(busy), (e) => e instanceof PipelineError && e.problem === `container ${name} of this trial is still running` && e.next === `wait for it, or docker rm -f ${name}`);
    assert.deepEqual(busy.gaCalls(), []);
    assert.deepEqual(busy.sandboxActions(), []);
    assert.equal(existsSync(join(ctx.workDir, 'trial/.lock')), false);
  }
  const free = fakeDocker({ running: ['curator-trial-1-other'] });
  assert.match((await trialRun(ctx, free)).restarted, /failed after loading rows/);
});

test('trial.json records the sha256 of transcriptInfoAndIds per partition, and a derived result', async () => {
  const ctx = trialWorkDir();
  const record = await trial(ctx, fakeDocker());
  assert.deepEqual(record.outputs, { [PRIMARY]: { transcriptInfoAndIds: sha256File(join(ctx.workDir, `final/${PRIMARY}/transcriptInfoAndIds`)) } });
  assert.equal(record.outputs[PRIMARY].transcriptInfoAndIds, sha256(TRANSCRIPT_IDS_TEXT));
  assert.equal(record.result, 'passed');
  assert.equal(readRecord(ctx.workDir).result, 'passed');
  const failing = await trial(trialWorkDir(), fakeDocker({ selects: { genes: 'release_id\tsource_id\n501\tTST_0010\n' } }));
  assert.equal(failing.result, 'failed');
  const stopped = trialWorkDir();
  await assert.rejects(trial(stopped, fakeDocker({ ga: (call) => (isPrint(call) ? { exitCode: 255 } : undefined) })), /exited 255/);
  assert.equal(readRecord(stopped.workDir).result, 'failed');
});

test('trial records counts', async () => {
  const ctx = trialWorkDir();
  await trial(ctx, fakeDocker());
  const { counts } = readRecord(ctx.workDir);
  assert.deepEqual(counts[PRIMARY].structure, { genesByType: { protein_coding_gene: 1, ncRNA_gene: 1 }, transcripts: 2, proteins: 1, exons: 3 });
  assert.deepEqual(counts[PRIMARY].sequences, { count: 1, totalLength: 4 });
  assert.deepEqual(counts[ORGANELLE].sequences, { count: 1, totalLength: 4 });
});

test('post-load checks run over annotated partitions only, and their error findings fail the trial', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker({ selects: { duplicateSourceId: 'release_id\ttable_name\tsource_id\n501\tdots.genefeature\tTST_0010\n' } });
  const record = await trial(ctx, docker);
  assert.match(docker.calls.find((c) => c.input?.startsWith('-- trial:noCodingExon')).input, /IN \(501\)/);
  assert.deepEqual(record.findings.filter((f) => f.severity !== 'info').map((f) => [f.check, f.severity, f.sample]),
    [['duplicateSourceId', 'error', ['TST_0010']]]);
  assert.equal(record.result, 'failed');
});

test('a failing post-load query is a warning and the trial still passes', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker({ selects: { internalUtr: broken('ERROR:  column afe.coding_start does not exist') } });
  const record = await trial(ctx, docker);
  const failed = record.findings.filter((f) => f.check === 'postLoadCheckFailed');
  assert.deepEqual(failed.map((f) => [f.severity, f.sample]), [['warning', ['internalUtr']]]);
  assert.match(failed[0].message, /^internalUtr: .*coding_start does not exist/);
  assert.ok(docker.queries().includes('overlappingGenes'));
  assert.equal(record.result, 'passed');
});

test('a failing counts query leaves counts out with an info finding', async () => {
  const ctx = trialWorkDir();
  const record = await trial(ctx, fakeDocker({ selects: { counts: broken('ERROR:  relation dots.repeats does not exist') } }));
  assert.equal('counts' in readRecord(ctx.workDir), false);
  const unavailable = record.findings.filter((f) => f.check === 'trialCountsUnavailable');
  assert.deepEqual(unavailable.map((f) => f.severity), ['info']);
  assert.match(unavailable[0].message, /relation dots\.repeats does not exist/);
  assert.doesNotMatch(unavailable[0].message, /\n/);
  assert.equal(record.result, 'passed');
});

test('a failed PRINT rerun drops the recorded output until the copy succeeds again', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker({ ga: (call, state) => (isPrint(call) && !state.once ? (state.once = true, { exitCode: 255 }) : undefined) });
  await assert.rejects(trial(ctx, docker), /exited 255/);
  assert.deepEqual(readRecord(ctx.workDir).outputs, {});
  assert.equal((await trial(ctx, docker)).outputs[PRIMARY].transcriptInfoAndIds, sha256(TRANSCRIPT_IDS_TEXT));
});
