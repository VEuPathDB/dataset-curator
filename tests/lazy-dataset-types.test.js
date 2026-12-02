import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { loadLazy } from '../shared/scripts/dataset-types/lazy.js';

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
const IMAGE_JSON = JSON.stringify([{ Id: 'sha256:1', Config: { Env: ['GUS_HOME=/gus'], Labels: {} } }]);

function genomeWorkspace(trial) {
  const root = mkdtempSync(join(tmpdir(), 'sbx-reg-'));
  const typeDir = join(root, 'annotated-genome-validation');
  mkdirSync(join(typeDir, 'proposals', 'P', 'preprocess', 'trial'), { recursive: true });
  writeFileSync(join(typeDir, 'template.gus.config'), 'dbiDsn=dbi:Pg:dbname=t\n');
  writeFileSync(join(typeDir, 'env.json'), JSON.stringify({ schemaVersion: 2, repos: {}, executables: {}, sandbox: { image: 'img:1', gusConfig: join(typeDir, 'template.gus.config'), template: 't' } }));
  if (trial) writeFileSync(join(typeDir, 'proposals', 'P', 'preprocess', 'trial', 'trial.json'), JSON.stringify(trial));
  return root;
}

test('a type without a sandbox neither applies nor loads sandbox-db', async () => {
  const { sandboxDisposal } = await import('../shared/scripts/dataset-types/sandboxes.js');
  const calls = [];
  const disposal = sandboxDisposal({ root: '/nowhere', proposalId: 'P', exec: (...a) => calls.push(a) });
  assert.equal(disposal.applies('bulk-rnaseq'), false);
  assert.equal(disposal.recorded('bulk-rnaseq'), null);
  assert.equal(await disposal.drop('bulk-rnaseq'), null);
  assert.deepEqual(calls, []);
});

test('recorded reads the sandbox database from trial.json, null without a record or sandbox', async () => {
  const { sandboxDisposal } = await import('../shared/scripts/dataset-types/sandboxes.js');
  const withRecord = sandboxDisposal({ root: genomeWorkspace({ sandbox: { database: SANDBOX_DB } }), proposalId: 'P' });
  assert.equal(withRecord.applies('genome-assembly'), true);
  assert.equal(withRecord.recorded('genome-assembly'), SANDBOX_DB);
  assert.equal(sandboxDisposal({ root: genomeWorkspace(null), proposalId: 'P' }).recorded('genome-assembly'), null);
  assert.equal(sandboxDisposal({ root: genomeWorkspace({}), proposalId: 'P' }).recorded('genome-assembly'), null);
});

test('drop calls sandboxAdmin drop for the recorded database and says whether it was there', async () => {
  const { sandboxDisposal } = await import('../shared/scripts/dataset-types/sandboxes.js');
  for (const result of ['dropped', 'absent']) {
    const calls = [];
    const exec = (cmd, args) => { calls.push(args); return args[0] === 'image' ? IMAGE_JSON : `${result}\n`; };
    const disposal = sandboxDisposal({ root: genomeWorkspace({ sandbox: { database: SANDBOX_DB } }), proposalId: 'P', exec });
    assert.deepEqual(await disposal.drop('genome-assembly'), { database: SANDBOX_DB, result });
    assert.deepEqual(calls.at(-1).slice(-3), ['drop', SANDBOX_DB, 'P']);
  }
});

test('drop with nothing recorded names the record it looked for and runs nothing', async () => {
  const { sandboxDisposal } = await import('../shared/scripts/dataset-types/sandboxes.js');
  const calls = [];
  const disposal = sandboxDisposal({ root: genomeWorkspace(null), proposalId: 'P', exec: (...a) => calls.push(a) });
  assert.deepEqual(await disposal.drop('genome-assembly'), { database: null, result: 'unrecorded', recordPath: disposal.recordPath('genome-assembly') });
  assert.deepEqual(calls, []);
});

test('drop refuses while a trial holds trial/.lock, and runs nothing', async () => {
  const { sandboxDisposal } = await import('../shared/scripts/dataset-types/sandboxes.js');
  for (const trial of [{ sandbox: { database: SANDBOX_DB } }, null]) {
    const root = genomeWorkspace(trial);
    writeFileSync(join(root, 'annotated-genome-validation', 'proposals', 'P', 'preprocess', 'trial', '.lock'), '{}');
    const calls = [];
    const disposal = sandboxDisposal({ root, proposalId: 'P', exec: (...a) => calls.push(a) });
    await assert.rejects(disposal.drop('genome-assembly'), { message: 'a trial is running for P (trial/.lock); wait for it or remove a stale lock' });
    assert.deepEqual(calls, []);
  }
});

test('drop refuses a sandbox.gusConfig that is not a file before running anything', async () => {
  const { sandboxDisposal } = await import('../shared/scripts/dataset-types/sandboxes.js');
  const root = genomeWorkspace({ sandbox: { database: SANDBOX_DB } });
  rmSync(join(root, 'annotated-genome-validation', 'template.gus.config'));
  const calls = [];
  const disposal = sandboxDisposal({ root, proposalId: 'P', exec: (...a) => calls.push(a) });
  await assert.rejects(disposal.drop('genome-assembly'), /env\.json: "sandbox\.gusConfig" names .* which is not a file/);
  assert.deepEqual(calls, []);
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
  assert.deepEqual(describeSandboxDrop({ database: SANDBOX_DB, result: 'dropped' }), { line: `Dropped sandbox: ${SANDBOX_DB}` });
  assert.deepEqual(describeSandboxDrop({ database: SANDBOX_DB, result: 'absent' }), { line: `Sandbox ${SANDBOX_DB} was already gone` });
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
