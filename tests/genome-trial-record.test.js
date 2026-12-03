import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generator } from '../shared/scripts/genome/record.js';
import {
  committedFailure, isDone, lastAttempt, legacyDatabase, loadedDigests, newTrialRecord, readTrialRecord, saveTrialRecord, staleProblem, trialPaths,
  trialResult, TRIAL_SCHEMA_VERSION
} from '../shared/scripts/genome/trial/record.js';
import { PipelineError, sha256 } from '../shared/scripts/genome/workdir.js';
import { tempDir } from './genome-helpers.js';
import {
  FAKE_TEMPLATE_ID, FAKE_TEMPLATE_REF, IMAGE, ORGANELLE, ORGANELLE_FASTA, PRIMARY, PRIMARY_CHROMOSOME_MAP, PRIMARY_FASTA, PRIMARY_GFF, RELEASE, SANDBOX,
  START, TAXON_ID, TEMPLATE, trialBuild, trialDb, trialWorkDir
} from './genome-trial-helpers.js';

const LOADED = {
  [PRIMARY]: { gff: sha256(PRIMARY_GFF), fasta: sha256(PRIMARY_FASTA), chromosomeMap: sha256(PRIMARY_CHROMOSOME_MAP) },
  [ORGANELLE]: { gff: null, fasta: sha256(ORGANELLE_FASTA), chromosomeMap: null }
};
const SANDBOX_RECORD = {
  container: SANDBOX, host: 'curator-host', database: TEMPLATE, templateImage: FAKE_TEMPLATE_ID, templateImageRef: FAKE_TEMPLATE_REF, createdAt: START.toISOString()
};
const fresh = () => newTrialRecord({
  genomeBuildSha256: 'b'.repeat(64), loaded: LOADED, release: RELEASE, taxonId: TAXON_ID, startedAt: START.toISOString(), sandbox: SANDBOX_RECORD,
  image: { name: IMAGE, digest: 'sha256:1', apiCommonDataCommit: null, modelTag: null, schemaFingerprint: null },
  trialDatabases: { [PRIMARY]: trialDb(PRIMARY), [ORGANELLE]: trialDb(ORGANELLE) }
});
const attempt = (key, fields) => ({ key, kind: key.split(':')[0], plugin: 'p', partition: PRIMARY, commit: true, status: 'done', exitCode: 0, algInvocationId: 1, log: null, startedAt: null, seconds: 1, ...fields });

test('trialPaths puts trial.json, logs and per-partition files under <workDir>/trial', () => {
  const p = trialPaths('/w');
  assert.equal(p.trialDir, '/w/trial');
  assert.equal(p.trialJson, '/w/trial/trial.json');
  assert.equal(p.logOf(`isfSet:${PRIMARY}`), `/w/trial/logs/isfSet:${PRIMARY}.log`);
  assert.equal(p.partitionDir(PRIMARY), `/w/trial/${PRIMARY}`);
});

test('loadedDigests hashes the final/ files each partition loads, null where it has none', () => {
  const { workDir } = trialWorkDir();
  assert.deepEqual(loadedDigests(trialBuild(), workDir), LOADED);
});

test('a new record names its sandbox and starts with no steps, findings or profile', () => {
  assert.equal(TRIAL_SCHEMA_VERSION, 4);
  assert.deepEqual(fresh(), {
    schemaVersion: TRIAL_SCHEMA_VERSION, generator: generator(), genomeBuild: { sha256: 'b'.repeat(64) }, loaded: LOADED,
    image: { name: IMAGE, digest: 'sha256:1', apiCommonDataCommit: null, modelTag: null, schemaFingerprint: null },
    sandbox: SANDBOX_RECORD, release: RELEASE, taxonId: TAXON_ID,
    trialDatabases: { [PRIMARY]: trialDb(PRIMARY), [ORGANELLE]: trialDb(ORGANELLE) },
    startedAt: START.toISOString(), steps: [], outputs: {}, findings: [], profile: {}, result: 'incomplete'
  });
});

test('saving derives result: passed only with every step done, QA run and no error finding', () => {
  const dir = tempDir('trial-record-');
  const path = join(dir, 'trial', 'trial.json');
  const record = fresh();
  saveTrialRecord(path, record);
  assert.equal(readTrialRecord(path).result, 'incomplete');
  record.steps = [attempt('sequences:p', {})];
  assert.equal(trialResult(record), 'incomplete');
  record.steps.push(attempt('qa', { commit: false }));
  assert.equal(trialResult(record), 'passed');
  saveTrialRecord(path, record);
  assert.equal(readTrialRecord(path).result, 'passed');
  assert.equal(trialResult({ ...record, findings: [{ severity: 'warning' }] }), 'passed');
  assert.equal(trialResult({ ...record, findings: [{ severity: 'error' }] }), 'failed');
  assert.equal(trialResult({ ...record, steps: [...record.steps, attempt('isfSet:p', { status: 'failed' })] }), 'failed');
  assert.equal(trialResult({ ...record, steps: [attempt('sequences:p', { status: 'running' })] }), 'incomplete');
});

test('saveTrialRecord writes atomically and readTrialRecord reads it back; no file reads as null', () => {
  const dir = tempDir('trial-record-');
  const path = join(dir, 'trial', 'trial.json');
  assert.equal(readTrialRecord(path), null);
  const record = fresh();
  saveTrialRecord(path, record);
  assert.deepEqual(readTrialRecord(path), record);
  assert.equal(existsSync(`${path}.part`), false);
});

test('readTrialRecord refuses a newer schemaVersion', () => {
  const dir = tempDir('trial-record-');
  mkdirSync(join(dir, 'trial'));
  const path = join(dir, 'trial', 'trial.json');
  writeFileSync(path, JSON.stringify({ ...fresh(), schemaVersion: 5 }));
  assert.throws(() => readTrialRecord(path), (e) => e instanceof PipelineError && e.problem === 'has schemaVersion 5, not 4');
});

const SERVER_SANDBOX = 'jbrestel_sbx_gca_000000001_1_0a1b2c3d';
const schema3 = () => ({
  ...fresh(), schemaVersion: 3, sandbox: { database: SERVER_SANDBOX, template: 'unidb_rebuild02_isftest', createdAt: START.toISOString() }, database: SERVER_SANDBOX
});

test('a version 3 trial.json, from server sandboxes, is refused: drop the server database it names by hand', () => {
  const dir = tempDir('trial-record-');
  mkdirSync(join(dir, 'trial'));
  const path = join(dir, 'trial', 'trial.json');
  writeFileSync(path, JSON.stringify(schema3()));
  assert.throws(() => readTrialRecord(path), (e) => e instanceof PipelineError && e.problem === 'has schemaVersion 3: written by an older trial'
    && e.next === `drop the server database ${SERVER_SANDBOX} by hand, then delete trial/trial.json and run trial again`);
});

test('legacyDatabase names the server sandbox of a version 3 record, and nothing for any other record', () => {
  const dir = tempDir('trial-record-');
  mkdirSync(join(dir, 'trial'));
  const path = join(dir, 'trial', 'trial.json');
  assert.equal(legacyDatabase(path), null);
  writeFileSync(path, JSON.stringify(schema3()));
  assert.equal(legacyDatabase(path), SERVER_SANDBOX);
  for (const record of [fresh(), { ...schema3(), sandbox: {} }, { ...schema3(), schemaVersion: 2 }]) {
    writeFileSync(path, JSON.stringify(record));
    assert.equal(legacyDatabase(path), null);
  }
  writeFileSync(path, '{ not json');
  assert.equal(legacyDatabase(path), null);
});

test('a version 2 trial.json, from before sandboxes, is refused: delete it and run trial again', () => {
  const dir = tempDir('trial-record-');
  mkdirSync(join(dir, 'trial'));
  const path = join(dir, 'trial', 'trial.json');
  for (const schemaVersion of [1, 2]) {
    const { sandbox, ...old } = fresh();
    writeFileSync(path, JSON.stringify({ ...old, schemaVersion, kept: false, undone: true }));
    assert.throws(() => readTrialRecord(path), (e) => e instanceof PipelineError && /written by an older trial/.test(e.problem)
      && e.next === 'delete trial/trial.json and run trial again');
  }
});

test('a trial.json missing steps or another required field is refused: delete it and run trial again', () => {
  const dir = tempDir('trial-record-');
  mkdirSync(join(dir, 'trial'));
  const path = join(dir, 'trial', 'trial.json');
  for (const field of ['steps', 'image', 'sandbox', 'trialDatabases', 'genomeBuild', 'findings', 'outputs']) {
    const { [field]: omitted, ...rest } = fresh();
    writeFileSync(path, JSON.stringify(rest));
    assert.throws(() => readTrialRecord(path),
      (e) => e instanceof PipelineError && e.problem === `is missing or has a malformed ${field}` && e.next === 'delete trial/trial.json and run trial again', field);
  }
  for (const field of Object.keys(SANDBOX_RECORD)) {
    const { [field]: omitted, ...rest } = SANDBOX_RECORD;
    writeFileSync(path, JSON.stringify({ ...fresh(), sandbox: rest }));
    assert.throws(() => readTrialRecord(path), (e) => /malformed sandbox/.test(e.problem), field);
  }
  writeFileSync(path, JSON.stringify({ ...fresh(), steps: [{ kind: 'sequences' }] }));
  assert.throws(() => readTrialRecord(path), (e) => /malformed steps/.test(e.problem));
  writeFileSync(path, JSON.stringify({ ...fresh(), image: { name: 'x', digest: null } }));
  assert.throws(() => readTrialRecord(path), (e) => /malformed image/.test(e.problem));
  writeFileSync(path, '{ not json');
  assert.throws(() => readTrialRecord(path), (e) => e instanceof PipelineError && e.next === 'delete trial/trial.json and run trial again');
});

test('loadedDigests throws a PipelineError naming a final file that is not there', () => {
  const { workDir } = trialWorkDir();
  rmSync(join(workDir, 'final', PRIMARY, 'genome.fasta'));
  assert.throws(() => loadedDigests(trialBuild(), workDir),
    (e) => e instanceof PipelineError && e.file === join(workDir, 'final', PRIMARY, 'genome.fasta') && e.problem === 'is missing');
});

test('staleProblem: D output or the taxon changed since the trial started', () => {
  const record = fresh();
  const now = { genomeBuildSha256: 'b'.repeat(64), loaded: LOADED, taxonId: TAXON_ID };
  assert.equal(staleProblem(record, now), null);
  assert.equal(staleProblem(record, { ...now, genomeBuildSha256: 'c'.repeat(64) }), 'trial is for an older build');
  assert.equal(staleProblem(record, { ...now, loaded: { ...LOADED, [ORGANELLE]: { ...LOADED[ORGANELLE], fasta: 'x' } } }), 'trial is for an older build');
  assert.equal(staleProblem(record, { ...now, taxonId: 6035 }), `trial ran with --taxonId ${TAXON_ID}`);
});

test('the last attempt of a key decides whether it is done', () => {
  const record = { ...fresh(), steps: [attempt('sequences:p', { status: 'failed', algInvocationId: null }), attempt('sequences:p', {})] };
  assert.equal(isDone(record, 'sequences:p'), true);
  assert.equal(lastAttempt(record, 'isfSet:p'), null);
  assert.equal(isDone(record, 'isfSet:p'), false);
});

test('committedFailure finds a committed step whose last attempt failed after logging an invocation', () => {
  const ok = { ...fresh(), steps: [attempt('isfPrint:p', { commit: false, status: 'failed' }), attempt('sequences:p', { status: 'failed', exitCode: 255, algInvocationId: null })] };
  assert.equal(committedFailure(ok), null);
  const lost = { ...fresh(), steps: [attempt('sequences:p', { status: 'failed', exitCode: 0, algInvocationId: null })] };
  assert.equal(committedFailure(lost).key, 'sequences:p');
  const cutOff = { ...fresh(), steps: [attempt('sequences:p', { status: 'running', exitCode: null, algInvocationId: null })] };
  assert.equal(committedFailure(cutOff).key, 'sequences:p');
  const bad = { ...fresh(), steps: [attempt('isfSet:p', { status: 'failed', algInvocationId: 7326 })] };
  assert.equal(committedFailure(bad).algInvocationId, 7326);
  const absentId = attempt('isfSet:p', { status: 'failed', exitCode: 255 });
  delete absentId.algInvocationId;
  assert.equal(committedFailure({ ...fresh(), steps: [absentId] }), null);
});
