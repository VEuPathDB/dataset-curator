import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { hostname, tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { loadLazy } from '../shared/scripts/dataset-types/lazy.js';
import { SANDBOX_LABEL, sandboxName } from '../shared/scripts/lib/sandbox-db.js';
import { fakeContainers } from './sandbox-docker-fake.js';

const dir = mkdtempSync(join(tmpdir(), 'lazy-'));
const importer = join(dir, 'loader.mjs');
writeFileSync(importer, 'export const load = (spec) => import(spec);\n');

test('a module this skill does not carry gives a plain "does not include" error', async () => {
  // loader.mjs imports './absent.mjs' itself, as a registry imports a type module
  writeFileSync(importer, "export const load = () => import('./absent.mjs');\n");
  const loader = await import(`${pathToFileURL(importer).href}?absent`);
  await assert.rejects(loadLazy(loader.load, pathToFileURL(importer).href, 'dataset type x'), /This skill does not include dataset type x/);
});

test('a module missing from inside a carried module is a real fault and propagates', async () => {
  writeFileSync(join(dir, 'type.mjs'), "import './gone.mjs';\n");
  writeFileSync(importer, "export const load = () => import('./type.mjs');\n");
  const loader = await import(`${pathToFileURL(importer).href}?nested`);
  await assert.rejects(loadLazy(loader.load, pathToFileURL(importer).href, 'dataset type x'), (e) => e.code === 'ERR_MODULE_NOT_FOUND' && !/does not include/.test(e.message));
});

test('a carried module loads', async () => {
  writeFileSync(join(dir, 'ok.mjs'), 'export const v = 7;\n');
  writeFileSync(importer, "export const load = () => import('./ok.mjs');\n");
  const loader = await import(`${pathToFileURL(importer).href}?ok`);
  assert.equal((await loadLazy(loader.load, pathToFileURL(importer).href, 'dataset type x')).v, 7);
  rmSync(dir, { recursive: true, force: true });
});

const SANDBOX_DB = 'j_sbx_p_0123abcd';
const CONTAINER = sandboxName('j', 'P');
const HOST = 'here';
const containerRecord = (host = HOST) => ({ schemaVersion: 4, sandbox: { container: CONTAINER, host, database: 'unidb_template' } });
const legacyRecord = (sandbox = { database: SANDBOX_DB }) => ({ schemaVersion: 3, sandbox });
const proposalLabels = (proposalId) => ({ [`${SANDBOX_LABEL}sandbox`]: '1', [`${SANDBOX_LABEL}proposalId`]: proposalId });

/** A genome type directory with proposals/P/ (its trial record, if any) and P's sandbox files; no env.json. */
function genomeWorkspace(trial) {
  const root = mkdtempSync(join(tmpdir(), 'sbx-reg-'));
  const typeDir = join(root, 'annotated-genome-validation');
  mkdirSync(join(typeDir, 'proposals', 'P', 'preprocess', 'trial'), { recursive: true });
  mkdirSync(join(typeDir, 'proposals', 'P', 'sandbox'));
  writeFileSync(join(typeDir, 'proposals', 'P', 'sandbox', 'pg_service.conf'), '[x]\n');
  if (trial) writeFileSync(join(typeDir, 'proposals', 'P', 'preprocess', 'trial', 'trial.json'), JSON.stringify(trial));
  return root;
}
const sandboxDirOf = (root) => join(root, 'annotated-genome-validation', 'proposals', 'P', 'sandbox');

test('a type without a sandbox neither applies nor loads sandbox-db', async () => {
  const { sandboxDisposal } = await import('../shared/scripts/dataset-types/sandboxes.js');
  const calls = [];
  const disposal = sandboxDisposal({ root: '/nowhere', proposalId: 'P', exec: (...a) => calls.push(a) });
  assert.equal(disposal.applies('bulk-rnaseq'), false);
  assert.equal(disposal.recorded('bulk-rnaseq'), null);
  assert.equal(await disposal.drop('bulk-rnaseq'), null);
  assert.deepEqual(calls, []);
});

test('recorded names the container trial.json records, or a legacy record\'s database, null without a record or sandbox', async () => {
  const { sandboxDisposal } = await import('../shared/scripts/dataset-types/sandboxes.js');
  const recorded = (trial) => sandboxDisposal({ root: genomeWorkspace(trial), proposalId: 'P', host: HOST }).recorded('genome-assembly');
  assert.equal(sandboxDisposal({ root: genomeWorkspace(containerRecord()), proposalId: 'P' }).applies('genome-assembly'), true);
  assert.equal(recorded(containerRecord()), CONTAINER);
  assert.equal(recorded(containerRecord('elsewhere')), CONTAINER);
  assert.equal(recorded(legacyRecord()), SANDBOX_DB);
  assert.equal(recorded(legacyRecord({})), null);
  assert.equal(recorded(null), null);
  assert.equal(recorded({}), null);
  assert.equal(recorded({ schemaVersion: 4 }), null);
  assert.equal(recorded({ schemaVersion: 4, sandbox: { container: CONTAINER } }), null);
  assert.equal(recorded({ schemaVersion: 4, sandbox: { container: CONTAINER, host: 7 } }), null);
});

test('drop removes the recorded container and the proposal\'s sandbox/ files, and says whether it was there', async () => {
  const { sandboxDisposal } = await import('../shared/scripts/dataset-types/sandboxes.js');
  for (const [containers, result] of [[{ [CONTAINER]: { labels: proposalLabels('P') } }, 'removed'], [{}, 'absent']]) {
    const docker = fakeContainers({ containers });
    const root = genomeWorkspace(containerRecord());
    const disposal = sandboxDisposal({ root, proposalId: 'P', exec: docker.exec, host: HOST });
    assert.deepEqual(await disposal.drop('genome-assembly'), { container: CONTAINER, result });
    assert.deepEqual(Object.keys(docker.state.containers), []);
    assert.equal(existsSync(sandboxDirOf(root)), false);
    assert.ok(existsSync(join(root, 'annotated-genome-validation', 'proposals', 'P', 'preprocess', 'trial', 'trial.json')));
  }
});

test('drop refuses a container labelled for another proposal and keeps the sandbox/ files', async () => {
  const { sandboxDisposal } = await import('../shared/scripts/dataset-types/sandboxes.js');
  const docker = fakeContainers({ containers: { [CONTAINER]: { labels: proposalLabels('Q') } } });
  const root = genomeWorkspace(containerRecord());
  await assert.rejects(sandboxDisposal({ root, proposalId: 'P', exec: docker.exec, host: HOST }).drop('genome-assembly'), /Refusing to remove/);
  assert.deepEqual(Object.keys(docker.state.containers), [CONTAINER]);
  assert.ok(existsSync(sandboxDirOf(root)));
});

test('drop of a sandbox on another host removes nothing and names the host', async () => {
  const { sandboxDisposal } = await import('../shared/scripts/dataset-types/sandboxes.js');
  const docker = fakeContainers({ containers: { [CONTAINER]: { labels: proposalLabels('P') } } });
  const root = genomeWorkspace(containerRecord('other-host'));
  const disposal = sandboxDisposal({ root, proposalId: 'P', exec: docker.exec, host: HOST });
  assert.deepEqual(await disposal.drop('genome-assembly'), { container: CONTAINER, host: 'other-host', result: 'elsewhere' });
  assert.deepEqual(docker.calls, []);
  assert.ok(existsSync(sandboxDirOf(root)));
});

test('drop of a legacy record runs nothing, removes the sandbox/ files and names its server database', async () => {
  const { sandboxDisposal } = await import('../shared/scripts/dataset-types/sandboxes.js');
  for (const [trial, database] of [[legacyRecord(), SANDBOX_DB], [legacyRecord({}), null], [{ schemaVersion: 3 }, null]]) {
    const docker = fakeContainers();
    const root = genomeWorkspace(trial);
    const disposal = sandboxDisposal({ root, proposalId: 'P', exec: docker.exec, host: HOST });
    assert.deepEqual(await disposal.drop('genome-assembly'), { database, result: 'legacy' });
    assert.deepEqual(docker.calls, []);
    assert.equal(existsSync(sandboxDirOf(root)), false);
  }
});

test('drop defaults host to this machine\'s', async () => {
  const { sandboxDisposal } = await import('../shared/scripts/dataset-types/sandboxes.js');
  const docker = fakeContainers({ containers: { [CONTAINER]: { labels: proposalLabels('P') } } });
  const disposal = sandboxDisposal({ root: genomeWorkspace(containerRecord(hostname())), proposalId: 'P', exec: docker.exec });
  assert.deepEqual(await disposal.drop('genome-assembly'), { container: CONTAINER, result: 'removed' });
});

test('drop with nothing recorded, or a container without a host, names the record it looked for and runs nothing', async () => {
  const { sandboxDisposal } = await import('../shared/scripts/dataset-types/sandboxes.js');
  for (const trial of [null, { schemaVersion: 4, sandbox: { container: CONTAINER } }]) {
    const calls = [];
    const disposal = sandboxDisposal({ root: genomeWorkspace(trial), proposalId: 'P', exec: (...a) => calls.push(a) });
    assert.deepEqual(await disposal.drop('genome-assembly'), { database: null, result: 'unrecorded', recordPath: disposal.recordPath('genome-assembly') });
    assert.deepEqual(calls, []);
  }
});

test('drop refuses while a trial holds trial/.lock, and runs nothing', async () => {
  const { sandboxDisposal } = await import('../shared/scripts/dataset-types/sandboxes.js');
  for (const trial of [containerRecord(), null]) {
    const root = genomeWorkspace(trial);
    writeFileSync(join(root, 'annotated-genome-validation', 'proposals', 'P', 'preprocess', 'trial', '.lock'), '{}');
    const calls = [];
    const disposal = sandboxDisposal({ root, proposalId: 'P', exec: (...a) => calls.push(a) });
    await assert.rejects(disposal.drop('genome-assembly'), { message: 'a trial is running for P (trial/.lock); wait for it or remove a stale lock' });
    assert.deepEqual(calls, []);
  }
});

test('assertWorkspace refuses a root without the type directory, for a sandbox type only', async () => {
  const { sandboxDisposal } = await import('../shared/scripts/dataset-types/sandboxes.js');
  const root = genomeWorkspace(null);
  sandboxDisposal({ root, proposalId: 'P' }).assertWorkspace('genome-assembly');
  sandboxDisposal({ root, proposalId: 'Q' }).assertWorkspace('genome-assembly');
  const wrong = mkdtempSync(join(tmpdir(), 'sbx-wrong-'));
  assert.throws(() => sandboxDisposal({ root: wrong, proposalId: 'P' }).assertWorkspace('genome-assembly'),
    { message: `${join(wrong, 'annotated-genome-validation')} does not exist; check --workspace` });
  sandboxDisposal({ root: '/nowhere', proposalId: 'Q' }).assertWorkspace('bulk-rnaseq');
});

test('drop with no proposals/<id>/ says there is no workspace and runs nothing', async () => {
  const { sandboxDisposal } = await import('../shared/scripts/dataset-types/sandboxes.js');
  const root = genomeWorkspace(null);
  const calls = [];
  const disposal = sandboxDisposal({ root, proposalId: 'Q', exec: (...a) => calls.push(a) });
  assert.deepEqual(await disposal.drop('genome-assembly'), { database: null, result: 'noWorkspace', typeDir: join(root, 'annotated-genome-validation'), proposalId: 'Q' });
  assert.deepEqual(calls, []);
});

test('describeSandboxDrop says what happened, honestly', async () => {
  const { describeSandboxDrop } = await import('../shared/scripts/dataset-types/sandboxes.js');
  assert.equal(describeSandboxDrop(null), null);
  assert.deepEqual(describeSandboxDrop({ container: CONTAINER, result: 'removed' }), { line: `Removed sandbox: ${CONTAINER}` });
  assert.deepEqual(describeSandboxDrop({ container: CONTAINER, result: 'absent' }), { line: `Sandbox ${CONTAINER} was already gone` });
  assert.deepEqual(describeSandboxDrop({ container: CONTAINER, host: 'h2', result: 'elsewhere' }),
    { note: `sandbox ${CONTAINER} is on host h2; run trial --undo on h2, or drop it there with sandbox.js drop` });
  assert.deepEqual(describeSandboxDrop({ database: SANDBOX_DB, result: 'legacy' }), { note: `server sandbox ${SANDBOX_DB} was not dropped: drop it by hand` });
  assert.deepEqual(describeSandboxDrop({ database: null, result: 'legacy' }), { note: 'no server sandbox recorded; nothing dropped' });
  assert.deepEqual(describeSandboxDrop({ database: null, result: 'unrecorded', recordPath: '/w/trial/trial.json' }), { note: 'no trial record at /w/trial/trial.json; no sandbox dropped' });
  assert.deepEqual(describeSandboxDrop({ database: null, result: 'noWorkspace', typeDir: '/r/t', proposalId: 'P' }), { note: 'no workspace for P under /r/t; no sandbox to drop' });
});

test('recorded refuses a trial.json that is not a JSON object, naming the file', async () => {
  const { sandboxDisposal } = await import('../shared/scripts/dataset-types/sandboxes.js');
  for (const [text, why] of [['{ not json', /is not valid JSON/], ['null', /is not a trial record/]]) {
    const root = genomeWorkspace(null);
    const file = join(root, 'annotated-genome-validation', 'proposals', 'P', 'preprocess', 'trial', 'trial.json');
    writeFileSync(file, text);
    const disposal = sandboxDisposal({ root, proposalId: 'P' });
    assert.equal(disposal.recordPath('genome-assembly'), file);
    assert.throws(() => disposal.recorded('genome-assembly'), (e) => e.constructor === Error && e.message.startsWith(file) && why.test(e.message));
  }
});

test('workArea and recordPath name the proposal\'s preprocess area and its trial record', async () => {
  const { sandboxDisposal } = await import('../shared/scripts/dataset-types/sandboxes.js');
  const root = genomeWorkspace(null);
  const disposal = sandboxDisposal({ root, proposalId: 'P' });
  const workArea = join(root, 'annotated-genome-validation', 'proposals', 'P', 'preprocess');
  assert.equal(disposal.workArea('genome-assembly'), workArea);
  assert.equal(disposal.recordPath('genome-assembly'), join(workArea, 'trial', 'trial.json'));
});

test('the proteomics dataset type loads', async () => {
  const { loadDatasetType } = await import('../shared/scripts/dataset-types/index.js');
  const type = await loadDatasetType('proteomics');
  assert.equal(type.validationWorkspace, 'proteomics-validation');
  assert.ok(Array.isArray(type.datasetClasses));
});
