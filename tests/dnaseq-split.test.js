import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { createGit } from '../shared/scripts/lib/git-ops.js';
import { namePatternClash, usesNamePattern } from '../shared/scripts/lib/dataset-file.js';
import { buildFitness } from '../shared/scripts/lib/build-fitness.js';
import { amendProposal } from '../shared/scripts/lib/amend-ops.js';
import { prepareDelivery } from '../shared/scripts/lib/delivery-ops.js';
import { formatReportComment, formatDeliveryComment } from '../shared/scripts/lib/validation.js';
import { checkLoadPreconditions, loadProposal } from '../shared/scripts/lib/load-ops.js';
import { writeProposal } from '../shared/scripts/lib/proposal-ops.js';
import * as dnaseq from '../shared/scripts/dataset-types/dnaseq.js';
import { SAMPLES_FILENAME, splitSamples, planSplit, readSplit, splitProblems } from '../shared/scripts/dataset-types/dnaseq/split.js';
import { loadManifest, datasetsOf, entryTypeErrors, assertValidEntries } from '../shared/scripts/dataset-types/_common.js';
import { DATASET_TYPE_META } from '../shared/scripts/dataset-types/meta.js';
import { stageSraProposal, stageDnaseqWithSamples, convertToDatasetsJson, sraClassDef, initRepo, stubTicket, stubGh, validationRoot } from './helpers.js';

const ids = (n) => Array.from({ length: n }, (_, i) => `s${i + 1}`);
const sizes = (chunks) => chunks.map((c) => c.length);
const BASE = 'Doe_isolates_2025';
const ACCESSION = 'PRJNA000010';
const TICKET = { system: 'github', id: '43', url: 'https://r/issues/43' };
const git = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf-8' });
const classOf = () => sraClassDef('dnaseq');

const curatedIds = (dir) => JSON.parse(readFileSync(join(dir, 'curated', 'PRJNA000010_sample_annotations.json'), 'utf-8')).samples.map((s) => s.sampleId);
const writeRecord = (dir, record) => writeFileSync(join(dir, 'curated', SAMPLES_FILENAME), JSON.stringify(record, null, 2) + '\n');
const writeEntries = (dir, names) => {
  const path = join(dir, 'curated', 'datasets.json');
  const [entry] = JSON.parse(readFileSync(path, 'utf-8')).datasets;
  writeFileSync(path, JSON.stringify({ schemaVersion: 2, datasets: names.map((name) => ({ ...entry, name })) }, null, 2) + '\n');
};

/** 123 samples, amended as amend-proposal will: the record and BASE_1, BASE_2. */
function stageSplit(t) {
  const dir = stageDnaseqWithSamples(t, 123);
  convertToDatasetsJson(dir);
  const plan = planSplit(BASE, curatedIds(dir), 100);
  writeRecord(dir, { schemaVersion: 1, ...plan });
  writeEntries(dir, Object.keys(plan.datasets));
  return dir;
}

test('dnaseq allows at most 100 samples per dataset', () => {
  assert.equal(DATASET_TYPE_META.dnaseq.maxSamplesPerDataset, 100);
});

test('splitSamples balances chunks, earlier chunks taking the extra sample, in order', () => {
  assert.deepEqual(sizes(splitSamples(ids(100), 100)), [100]);
  assert.deepEqual(sizes(splitSamples(ids(101), 100)), [51, 50]);
  assert.deepEqual(sizes(splitSamples(ids(123), 100)), [62, 61]);
  assert.deepEqual(sizes(splitSamples(ids(250), 100)), [84, 83, 83]);
  assert.deepEqual(splitSamples(ids(250), 100).flat(), ids(250));
});

test('planSplit is null unsplit and names the chunks <base>_<i>', () => {
  assert.equal(planSplit('b', ids(100), 100), null);
  const plan = planSplit('b', ids(123), 100);
  assert.equal(plan.base, 'b');
  assert.deepEqual(Object.keys(plan.datasets), ['b_1', 'b_2']);
  assert.deepEqual(plan.datasets.b_1, ids(62));
  assert.deepEqual(plan.datasets.b_2, ids(123).slice(62));
});

test('readSplit is null without the record and refuses a bad one', (t) => {
  const dir = stageSraProposal(t, 'dnaseq');
  assert.equal(readSplit(dir), null);
  writeRecord(dir, { schemaVersion: 2, base: 'b', datasets: {} });
  assert.throws(() => readSplit(dir), /schemaVersion/);
  writeRecord(dir, { schemaVersion: 1, base: 'b', datasets: { b_1: 'x' } });
  assert.throws(() => readSplit(dir), /dataset-samples\.json/);
});

test('splitProblems: nothing for a small unsplit proposal; an unsplit one over the limit must be split', (t) => {
  const small = stageSraProposal(t, 'dnaseq');
  assert.deepEqual(splitProblems(small, loadManifest(small)), []);
  const big = stageDnaseqWithSamples(t, 123);
  assert.deepEqual(splitProblems(big, loadManifest(big)), ['123 samples exceed 100: split with amend-proposal.js before validating']);
});

test('splitProblems accepts a split that follows the rule', (t) => {
  const dir = stageSplit(t);
  assert.deepEqual(splitProblems(dir, loadManifest(dir)), []);
});

test('splitProblems names a sample the record puts in the wrong entry', (t) => {
  const dir = stageSplit(t);
  const record = readSplit(dir);
  const moved = record.datasets[`${BASE}_1`].shift();
  record.datasets[`${BASE}_2`].push(moved);
  writeRecord(dir, { schemaVersion: 1, ...record });
  const problems = splitProblems(dir, loadManifest(dir));
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], new RegExp(`${moved} is in ${BASE}_2, not ${BASE}_1`));
});

test('splitProblems names a sample in no entry or in two', (t) => {
  const dir = stageSplit(t);
  const record = readSplit(dir);
  const dropped = record.datasets[`${BASE}_2`].pop();
  record.datasets[`${BASE}_2`].push(record.datasets[`${BASE}_1`][0]);
  writeRecord(dir, { schemaVersion: 1, ...record });
  const problems = splitProblems(dir, loadManifest(dir)).join('\n');
  assert.match(problems, new RegExp(`${dropped} is in no entry`));
  assert.match(problems, /isolate_A is in more than one entry/);
});

test('splitProblems names an entry the record has and datasets.json lacks', (t) => {
  const dir = stageSplit(t);
  writeEntries(dir, [`${BASE}_1`]);
  const problems = splitProblems(dir, loadManifest(dir));
  assert.ok(problems.some((p) => p.includes(`${BASE}_2`)), problems.join('\n'));
});

test('entryTypeErrors accepts the split entries and refuses a split the rule does not give', (t) => {
  const dir = stageSplit(t);
  const manifest = loadManifest(dir);
  const check = () => entryTypeErrors(datasetsOf(dir, manifest), { manifest, datasetType: dnaseq, classOf, proposalDir: dir });
  assert.deepEqual(check(), []);
  assert.equal(assertValidEntries(dir, manifest, dnaseq, { classOf }).length, 2);
  writeEntries(dir, [`${BASE}_1`, `${BASE}_2`, `${BASE}_3`]);
  assert.match(check().join('\n'), new RegExp(`${BASE}_1, ${BASE}_2$`, 'm'));
});

test('an unsplit dnaseq proposal keeps the single-entry rule, whatever its sample count', (t) => {
  const dir = stageDnaseqWithSamples(t, 123);
  convertToDatasetsJson(dir);
  const m = loadManifest(dir);
  assert.deepEqual(entryTypeErrors(datasetsOf(dir, m), { manifest: m, datasetType: dnaseq, classOf, proposalDir: dir }), []);
  assert.deepEqual(dnaseq.expectedEntryNames(dir, m), [BASE]);
  writeEntries(dir, [BASE, `${BASE}_second`]);
  assert.deepEqual(entryTypeErrors(datasetsOf(dir, m), { manifest: m, datasetType: dnaseq, classOf, proposalDir: dir }),
    ['dnaseq proposals hold exactly one dataset entry; this one has 2']);
});

test('a split proposal names its presenter and base entry from the record base', (t) => {
  const dir = stageSplit(t);
  const m = loadManifest(dir);
  assert.deepEqual(dnaseq.expectedEntryNames(dir, m), [`${BASE}_1`, `${BASE}_2`]);
  assert.equal(dnaseq.baseEntryOf(dir, m).name, BASE);
  assert.deepEqual(dnaseq.presenterNames(dir), [`tfakST1_${BASE}_(.*)_dnaseqExperiment_RSRC`]);
  assert.ok(dnaseq.renderPresenter(dir, { build: '02' }).startsWith(`  <datasetPresenter name="tfakST1_${BASE}_(.*)_dnaseqExperiment_RSRC"
                    projectName="FungiDB"
                    datasetNamePattern="tfakST1_${BASE}_%_dnaseqExperiment_RSRC">
`));
  assert.equal(dnaseq.ownNamePattern(dir), `tfakST1_${BASE}_%_dnaseqExperiment_RSRC`);
});

test('an unsplit proposal has no name pattern of its own', (t) => {
  const dir = stageSraProposal(t, 'dnaseq');
  assert.equal(dnaseq.ownNamePattern(dir), null);
  assert.doesNotMatch(dnaseq.renderPresenter(dir, { build: '02' }), /datasetNamePattern/);
});

test('splitProblems names a chunk entry that does not copy the first', (t) => {
  const dir = stageSplit(t);
  const path = join(dir, 'curated', 'datasets.json');
  const record = JSON.parse(readFileSync(path, 'utf-8'));
  record.datasets[1] = { ...record.datasets[1], version: '2099-01-01', props: { ...record.datasets[1].props, fromSRA: 'false' } };
  writeFileSync(path, JSON.stringify(record, null, 2) + '\n');
  assert.deepEqual(splitProblems(dir, loadManifest(dir)), [
    `${BASE}_2 differs from ${BASE}_1 in version, props; every split entry copies the first; re-run amend-proposal.js (at verify), or request a revision (at load)`
  ]);
});

test('stageDnaseqWithSamples refuses fewer samples than its fixture holds', (t) => {
  assert.throws(() => stageDnaseqWithSamples(t, 1), /at least 2 samples/);
});

/** A dnaseq proposal of n samples merged on master and checked out on its proposal branch. */
function amendable(t, n, { oldShape = false } = {}) {
  const { repo, root } = initRepo('dnaseq-amend-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(repo, 'Proposals', ACCESSION);
  const staged = stageDnaseqWithSamples(t, n);
  if (!oldShape) convertToDatasetsJson(staged);
  cpSync(staged, dir, { recursive: true });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', `merge ${ACCESSION}`);
  git(repo, 'push', '-q');
  git(repo, 'checkout', '-q', '-b', `proposal/${ACCESSION}`);
  return { repo, dir, amend: () => amendProposal({ git: createGit(repo), repoPath: repo, workspace: undefined, proposalId: ACCESSION }) };
}
const entryNames = (dir) => JSON.parse(readFileSync(join(dir, 'curated', 'datasets.json'), 'utf-8')).datasets.map((e) => e.name);

test('amendProposal splits a 123-sample dnaseq proposal by the rule, needing no work area, and a re-run changes nothing', async (t) => {
  const s = amendable(t, 123);
  const result = await s.amend();
  const plan = planSplit(BASE, curatedIds(s.dir), 100);
  assert.deepEqual(entryNames(s.dir), [`${BASE}_1`, `${BASE}_2`]);
  assert.deepEqual(result.entries.map((e) => e.name), [`${BASE}_1`, `${BASE}_2`]);
  assert.deepEqual(JSON.parse(readFileSync(join(s.dir, 'curated', SAMPLES_FILENAME), 'utf-8')), { schemaVersion: 1, ...plan });
  assert.equal(existsSync(join(s.dir, 'curated', 'organism.json')), false);
  assert.match(result.diff, /dataset-samples\.json/);
  assert.deepEqual(splitProblems(s.dir, loadManifest(s.dir)), []);

  git(s.repo, 'add', '-A');
  git(s.repo, 'commit', '-q', '-m', 'amend');
  await s.amend();
  assert.equal(git(s.repo, 'status', '--porcelain'), '');
});

test('amend-proposal.js prints each split entry with its sample count; an unsplit entry without one', (t) => {
  const script = fileURLToPath(new URL('../shared/scripts/amend-proposal.js', import.meta.url));
  const run = (repo) => spawnSync('node', [script, ACCESSION], { cwd: repo, encoding: 'utf-8' });
  const split = run(amendable(t, 123).repo);
  assert.equal(split.status, 0, split.stderr);
  assert.match(split.stdout, new RegExp(`^Dataset: dnaseqExperiment ${BASE}_1 \\S+ \\(62 samples\\)$`, 'm'));
  assert.match(split.stdout, new RegExp(`^Dataset: dnaseqExperiment ${BASE}_2 \\S+ \\(61 samples\\)$`, 'm'));

  const unsplit = run(amendable(t, 100).repo);
  assert.equal(unsplit.status, 0, unsplit.stderr);
  assert.match(unsplit.stdout, new RegExp(`^Dataset: dnaseqExperiment ${BASE} \\S+$`, 'm'));
  assert.doesNotMatch(unsplit.stdout, /samples\)/);
});

test('a split proposal that drops to 100 samples re-amends to its one base entry and loses the record', async (t) => {
  const s = amendable(t, 123);
  await s.amend();
  git(s.repo, 'commit', '-q', '-m', 'amend');
  const path = join(s.dir, 'curated', 'PRJNA000010_sample_annotations.json');
  const a = JSON.parse(readFileSync(path, 'utf-8'));
  writeFileSync(path, JSON.stringify({ ...a, samples: a.samples.slice(0, 100) }, null, 2));
  const result = await s.amend();
  assert.deepEqual(entryNames(s.dir), [BASE]);
  assert.deepEqual(result.entries.map((e) => e.name), [BASE]);
  assert.equal(existsSync(join(s.dir, 'curated', SAMPLES_FILENAME)), false);
  assert.match(git(s.repo, 'status', '--porcelain'), new RegExp(`^D  Proposals/${ACCESSION}/curated/${SAMPLES_FILENAME}$`, 'm'));
});

/** The amended split of `amendable(t, 123)` merged on master, then revised as write-proposal leaves it: one entry named `name`, no record. */
async function revisedAfterSplit(t, name) {
  const s = amendable(t, 123);
  await s.amend();
  git(s.repo, 'commit', '-q', '-m', 'amend');
  git(s.repo, 'push', '-q', 'origin', `proposal/${ACCESSION}:master`);
  git(s.repo, 'fetch', '-q');
  writeEntries(s.dir, [name]);
  rmSync(join(s.dir, 'curated', SAMPLES_FILENAME));
  git(s.repo, 'add', '-A');
  git(s.repo, 'commit', '-q', '-m', 'revise');
  return s;
}

test('re-amending a revision named as a numbered entry of the split on master is refused, naming the base', async (t) => {
  const s = await revisedAfterSplit(t, `${BASE}_1`);
  await assert.rejects(s.amend(), new RegExp(`${BASE}_1 is a numbered entry of the split of ${BASE} on master; re-run write-proposal\\.js with "name": "${BASE}"`));
  assert.equal(git(s.repo, 'status', '--porcelain'), '');
  assert.deepEqual(entryNames(s.dir), [`${BASE}_1`]);
});

test('re-amending a revision named as the base of the split on master splits it again', async (t) => {
  const s = await revisedAfterSplit(t, BASE);
  await s.amend();
  assert.deepEqual(entryNames(s.dir), [`${BASE}_1`, `${BASE}_2`]);
});

test('amend-proposal.js names the split base before its entries', (t) => {
  const script = fileURLToPath(new URL('../shared/scripts/amend-proposal.js', import.meta.url));
  const r = spawnSync('node', [script, ACCESSION], { cwd: amendable(t, 123).repo, encoding: 'utf-8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`^Split of ${BASE}: 2 datasets\nDataset: dnaseqExperiment ${BASE}_1 `, 'm'));
});

test('write-proposal on a split proposal, from its curated inputs, leaves the unsplit shape', async (t) => {
  const s = amendable(t, 123);
  await s.amend();
  git(s.repo, 'commit', '-q', '-m', 'amend');
  git(s.repo, 'push', '-q', 'origin', `proposal/${ACCESSION}:master`, 'master:rebuild02');
  const tmp = mkdtempSync(join(tmpdir(), 'dnaseq-revise-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const copy = (rel) => { const to = join(tmp, rel.split('/').pop()); cpSync(join(s.dir, rel), to); return to; };
  const overrides = join(tmp, 'overrides.json');
  writeFileSync(overrides, JSON.stringify({ name: BASE, version: '2025-03-01', presenter: { shortDisplayName: 'Doe isolates', shortAttribution: 'Doe et al.' } }));
  const { datasets } = await writeProposal({
    git: createGit(s.repo), repoPath: s.repo, rebuildBranch: 'rebuild02', curator: 'someone@apidb.org', warn: () => {}, curatedEdits: 'replace',
    manifestInput: { accession: ACCESSION, datasetType: 'dnaseq', project: 'FungiDB', organism: 'tfakST1', contacts: { primary: 'jane.doe', additional: [] }, skill: { name: 'propose-dnaseq', version: '2.3.0' } },
    inputs: [`inputs/${ACCESSION}_sra_metadata.json`, `inputs/${ACCESSION}_released_organism.json`].map(copy),
    curated: [copy(`curated/${ACCESSION}_sample_annotations.json`)], overrides
  });
  assert.deepEqual(datasets.map((e) => e.name), [BASE]);
  assert.deepEqual(entryNames(s.dir), [BASE]);
  assert.equal(existsSync(join(s.dir, 'curated', SAMPLES_FILENAME)), false);
});

test('an unsplit proposal of 100 samples amends to itself', async (t) => {
  const s = amendable(t, 100);
  await s.amend();
  assert.equal(git(s.repo, 'status', '--porcelain'), '');
});

test('amendProposal refuses entries that are neither the base nor its numbered chunks, writing nothing', async (t) => {
  const s = amendable(t, 123);
  await s.amend();
  writeEntries(s.dir, [`${BASE}_1`, 'other']);
  git(s.repo, 'add', '-A');
  git(s.repo, 'commit', '-q', '-m', 'hand edit');
  await assert.rejects(s.amend(), /curated\/datasets\.json holds other, .*Doe_isolates_2025/);
  assert.equal(git(s.repo, 'status', '--porcelain'), '');
});

test('amendProposal refuses split entries that disagree rather than pick one', async (t) => {
  const s = amendable(t, 123);
  await s.amend();
  const path = join(s.dir, 'curated', 'datasets.json');
  const record = JSON.parse(readFileSync(path, 'utf-8'));
  record.datasets[1].version = '2099-01-01';
  writeFileSync(path, JSON.stringify(record, null, 2) + '\n');
  await assert.rejects(s.amend(), new RegExp(`${BASE}_2 differs from ${BASE}_1 in version`));
});

/** The legacy shape: manifest datasetClass, name and version, and curated/dataset.json. */
const assertMigrated = (s, names) => {
  assert.deepEqual(entryNames(s.dir), names);
  assert.equal(existsSync(join(s.dir, 'curated', 'dataset.json')), false);
  const m = loadManifest(s.dir);
  for (const k of ['datasetClass', 'name', 'version']) assert.equal(k in m, false, k);
  assert.equal(assertValidEntries(s.dir, m, dnaseq, { classOf }).length, names.length);
};

test('an old-shape 123-sample proposal amends to datasets.json split by the rule, dropping dataset.json and the manifest identity', async (t) => {
  const s = amendable(t, 123, { oldShape: true });
  assert.equal(existsSync(join(s.dir, 'curated', 'dataset.json')), true);
  const result = await s.amend();
  assertMigrated(s, [`${BASE}_1`, `${BASE}_2`]);
  assert.match(result.diff, /manifest\.json/);
  const status = git(s.repo, 'status', '--porcelain');
  assert.match(status, new RegExp(`^D  Proposals/${ACCESSION}/curated/dataset\\.json$`, 'm'));
  assert.match(status, new RegExp(`^M  Proposals/${ACCESSION}/manifest\\.json$`, 'm'));
});

test('an old-shape proposal of 100 samples amends to datasets.json with its one entry', async (t) => {
  const s = amendable(t, 100, { oldShape: true });
  await s.amend();
  assertMigrated(s, [BASE]);
  assert.equal(existsSync(join(s.dir, 'curated', SAMPLES_FILENAME)), false);
});

test('entryTypeErrors: split entries in any order pass; a stale record or a bad one reads as a split problem', (t) => {
  const dir = stageSplit(t);
  const manifest = loadManifest(dir);
  const check = () => entryTypeErrors(datasetsOf(dir, manifest), { manifest, datasetType: dnaseq, classOf, proposalDir: dir });
  writeEntries(dir, [`${BASE}_2`, `${BASE}_1`]);
  assert.deepEqual(check(), []);

  const record = readSplit(dir);
  const kept = curatedIds(dir).slice(0, 100);
  const annotations = join(dir, 'curated', 'PRJNA000010_sample_annotations.json');
  const a = JSON.parse(readFileSync(annotations, 'utf-8'));
  writeFileSync(annotations, JSON.stringify({ ...a, samples: a.samples.filter((s) => kept.includes(s.sampleId)) }, null, 2));
  assert.deepEqual(check(), [`dnaseq entries ${BASE}_2, ${BASE}_1 do not match the sample split; re-run amend-proposal.js (at verify), or request a revision (at load); it writes ${BASE}`]);

  writeRecord(dir, { ...record, schemaVersion: 9 });
  assert.match(check()[0], /^dnaseq sample split: curated\/dataset-samples\.json must have schemaVersion 1/);
});

const sheetRows = (text) => text.trim().split('\n').slice(1);
const sheetSamples = (text) => new Set(sheetRows(text).map((l) => l.split(',')[0]));
const annotated = (text) => JSON.parse(text).samples.map((s) => s.sampleId);
const entryNamed = (dir, name) => datasetsOf(dir, loadManifest(dir)).find((e) => e.name === name);

test('renderArtifacts gives each split entry only its samples, a sample with two runs whole in one entry', (t) => {
  const dir = stageSplit(t);
  const record = readSplit(dir);
  const curatedSheet = readFileSync(join(dir, 'curated', 'tfakST1', 'samplesheet.csv'), 'utf-8');
  const [one, two] = [`${BASE}_1`, `${BASE}_2`].map((name) => dnaseq.renderArtifacts(dir, 'tfakST1', entryNamed(dir, name)).files);
  for (const [files, name] of [[one, `${BASE}_1`], [two, `${BASE}_2`]]) {
    assert.deepEqual(sheetSamples(files['samplesheet.csv']), new Set(record.datasets[name]));
    assert.deepEqual(annotated(files['sampleAnnotations.json']), record.datasets[name]);
    assert.equal(files['samplesheet.csv'].split('\n')[0], curatedSheet.split('\n')[0]);
  }
  assert.deepEqual([...sheetRows(one['samplesheet.csv']), ...sheetRows(two['samplesheet.csv'])].sort(), sheetRows(curatedSheet).sort());
  assert.deepEqual(sheetRows(one['samplesheet.csv']).filter((l) => l.startsWith('isolate_A,')), ['isolate_A,SRR11,', 'isolate_A,SRR12,']);
  assert.throws(() => dnaseq.renderArtifacts(dir, 'tfakST1', { ...entryNamed(dir, `${BASE}_1`), name: 'other' }), /other/);
});

test('renderArtifacts for an unsplit proposal is the curated files, as before', (t) => {
  const dir = stageDnaseqWithSamples(t, 123);
  convertToDatasetsJson(dir);
  const { files } = dnaseq.renderArtifacts(dir, 'tfakST1', entryNamed(dir, BASE));
  assert.deepEqual(files, {
    'samplesheet.csv': readFileSync(join(dir, 'curated', 'tfakST1', 'samplesheet.csv'), 'utf-8'),
    'sampleAnnotations.json': readFileSync(join(dir, 'curated', 'PRJNA000010_sample_annotations.json'), 'utf-8')
  });
  assert.deepEqual(dnaseq.renderArtifacts(dir, 'tfakST1'), { files });
});

test('corpusDatasetName is the unsplit dataset name, split or not', (t) => {
  assert.equal(dnaseq.corpusDatasetName(stageSplit(t), 'tfakST1'), `tfakST1_${BASE}_dnaseqExperiment_RSRC`);
  const unsplit = stageSraProposal(t, 'dnaseq');
  assert.equal(dnaseq.corpusDatasetName(unsplit, 'tfakST1'), `tfakST1_${BASE}_dnaseqExperiment_RSRC`);
});

/** The split proposal merged on master with a ticket and a passing report, and a dnaseq validation root whose hosts are local dirs. */
function deliverable(t) {
  const { repo, root: repoRoot } = initRepo('dnaseq-delivery-');
  const hosts = mkdtempSync(join(tmpdir(), 'hosts-'));
  const { root } = validationRoot({});
  t.after(() => [repoRoot, hosts, root].forEach((d) => rmSync(d, { recursive: true, force: true })));
  git(repo, 'push', '-q', 'origin', 'HEAD:rebuild02');
  const dir = join(repo, 'Proposals', ACCESSION);
  cpSync(stageSplit(t), dir, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8'));
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ ...manifest, ticket: TICKET }, null, 2) + '\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', `merge ${ACCESSION}`);
  git(repo, 'push', '-q');
  const g = createGit(repo, { exec: stubGh().exec });
  g.fetch();
  mkdirSync(join(hosts, 'manualDelivery', dnaseq.corpus.root), { recursive: true });
  const typeDir = join(root, DATASET_TYPE_META.dnaseq.validationWorkspace);
  mkdirSync(typeDir);
  writeFileSync(join(typeDir, 'env.json'), JSON.stringify({ schemaVersion: 2, repos: {}, executables: {}, build: [], staging: { host: 'local', root: join(hosts, 'dataStaging') }, manualDelivery: { host: 'local', root: join(hosts, 'manualDelivery') } }));
  const report = { schemaVersion: 1, accession: ACCESSION, datasetType: 'dnaseq', proposalTree: g.objectId('origin/master', `Proposals/${ACCESSION}`), against: null, workspace: '/ws', tools: {}, findings: [], verdict: 'pass' };
  const ticket = stubTicket({ status: 'verifying', existingComments: [formatReportComment(report)] });
  return { dir, prepare: () => prepareDelivery({ git: g, ticket, workspace: root, against: 'origin/rebuild02', proposalId: ACCESSION, remoteOf: (host) => (host === 'local' ? { host: null } : { host }) }) };
}

test('prepareDelivery: each split entry its own samplesheet, one corpus for the proposal under the unsplit name', async (t) => {
  const s = deliverable(t);
  const record = readSplit(s.dir);
  const { dir, record: delivered } = await s.prepare();
  const paths = delivered.files.map((f) => f.path);
  const corpusDirs = paths.filter((f) => f.startsWith(dnaseq.corpus.root)).map((f) => dirname(f));
  assert.deepEqual([...new Set(corpusDirs)], [`${dnaseq.corpus.root}/2026-10/incoming/tfakST1_${BASE}_dnaseqExperiment_RSRC/tfakST1`]);
  for (const name of Object.keys(record.datasets)) {
    const [sheet] = paths.filter((f) => f.includes(`/${name}/`) && f.endsWith('final/samplesheet.csv'));
    assert.ok(sheet, `${name} has a samplesheet`);
    assert.deepEqual(sheetSamples(readFileSync(join(dir, sheet), 'utf-8')), new Set(record.datasets[name]));
  }
});

test('render-proposal --artifacts previews each split entry with its own samples and one source', (t) => {
  const { repo, root } = initRepo('dnaseq-artifacts-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(repo, 'Proposals', ACCESSION);
  cpSync(stageSplit(t), dir, { recursive: true });
  const record = readSplit(dir);
  const out = join(root, 'preview');
  const cli = new URL('../shared/scripts/render-proposal.js', import.meta.url).pathname;
  const r = spawnSync('node', [cli, '--artifacts', out, dir], { encoding: 'utf-8' });
  assert.equal(r.status, 0, r.stderr);
  for (const name of Object.keys(record.datasets)) {
    const [line] = r.stdout.split('\n').filter((l) => l.includes(`/${name}/`));
    assert.ok(line, `${name} in\n${r.stdout}`);
    assert.deepEqual(sheetSamples(readFileSync(join(line.split(' → ')[0], 'samplesheet.csv'), 'utf-8')), new Set(record.datasets[name]));
  }
  assert.equal(r.stdout.match(/^Reads: /gm).length, 1);
});

const ORGANISM_FILE = 'Datasets/lib/xml/datasets/FungiDB/tfakST1.xml';
const PATTERN = `tfakST1_${BASE}_%_dnaseqExperiment_RSRC`;

/** origin/rebuild02 whose tfakST1 file holds a dnaseqExperiment named `name`. */
function rebuildWithDnaseq(t, name) {
  const { repo, root } = initRepo('dnaseq-clash-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(repo, ORGANISM_FILE);
  const dataset = `  <dataset class="dnaseqExperiment">\n    <prop name="name">${name}</prop>\n  </dataset>\n</datasets>`;
  writeFileSync(file, readFileSync(file, 'utf-8').replace('</datasets>', dataset));
  git(repo, 'commit', '-q', '-am', name);
  git(repo, 'push', '-q', 'origin', 'HEAD:rebuild02');
  git(repo, 'fetch', '-q');
  return createGit(repo);
}

const clashOf = (g, pattern) => namePatternClash(g, 'origin/rebuild02', dnaseq, { className: 'dnaseqExperiment', name: `${BASE}_1`, organisms: ['tfakST1'], pattern });

test('dnaseq claims datasets by its own split pattern, not a multi-organism namePatternFor', () => {
  assert.equal(dnaseq.namePatternFor, undefined);
  assert.equal(usesNamePattern(dnaseq), true);
});

test('namePatternClash: a split pattern that would match a dataset already in the organism file is a clash', (t) => {
  const g = rebuildWithDnaseq(t, `${BASE}_x`);
  assert.equal(clashOf(g, PATTERN),
    `${ORGANISM_FILE} on origin/rebuild02 already has a dnaseqExperiment named "${BASE}_x", which this proposal's datasetNamePattern "${PATTERN}" would also match`);
  assert.equal(clashOf(g, undefined), null);
  assert.equal(clashOf(rebuildWithDnaseq(t, 'Other_isolates_2020'), PATTERN), null);
});

test('buildFitness refuses, once, a split proposal whose pattern would match a dataset already in the organism file', async (t) => {
  const g = rebuildWithDnaseq(t, `${BASE}_x`);
  const dir = stageSplit(t);
  const findings = await buildFitness({ git: g, manifest: loadManifest(dir), proposalDir: dir, against: 'origin/rebuild02' });
  const clashes = findings.filter((f) => f.message.includes(`datasetNamePattern "${PATTERN}"`));
  assert.deepEqual(clashes.map((f) => f.severity), ['error']);
});

test('renderArtifacts for a split proposal refuses to guess the entry', (t) => {
  assert.throws(() => dnaseq.renderArtifacts(stageSplit(t), 'tfakST1'), /split proposal.*names no entry/);
});

/** The split proposal merged on master, ready to load into rebuild02, whose tfakST1 file holds `existing` when given. */
function loadable(t, existing) {
  const { repo, root } = initRepo('dnaseq-load-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(repo, 'Model/lib/xml/datasetPresenters/FungiDB.xml'), '<?xml version="1.0"?>\n<datasetPresenters>\n</datasetPresenters>\n');
  if (existing) {
    const file = join(repo, ORGANISM_FILE);
    writeFileSync(file, readFileSync(file, 'utf-8').replace('</datasets>', `  <dataset class="dnaseqExperiment">\n    <prop name="name">${existing}</prop>\n  </dataset>\n</datasets>`));
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'rebuild');
  git(repo, 'push', '-q', 'origin', 'HEAD:rebuild02');
  const dir = join(repo, 'Proposals', ACCESSION);
  cpSync(stageSplit(t), dir, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8'));
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ ...manifest, ticket: TICKET }, null, 2) + '\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', `merge ${ACCESSION}`);
  git(repo, 'push', '-q');
  git(repo, 'checkout', '-q', '-b', 'rebuild02', 'origin/rebuild02');
  const proposalTree = git(repo, 'rev-parse', `origin/master:Proposals/${ACCESSION}`).trim();
  const record = { proposalTree, against: 'origin/rebuild02', settlement: [{ proposed: 'tfakST1', abbrev: 'tfakST1' }], build: '02', release: '2026-10', corpusStep: 'ssh yew true', handoff: 'Copy' };
  const ticket = stubTicket({ status: 'ready', existingComments: [formatDeliveryComment(record, 'e'.repeat(64))] });
  const args = { ticket, repoPath: repo, rebuildBranch: 'rebuild02', validate: async () => [], proposalId: ACCESSION, organismConstants: { tfakST1: { ploidy: '1' } } };
  return { repo, args };
}

test('a split dnaseq load is refused before any branch when its pattern would match a dataset in the organism file', async (t) => {
  const { repo, args } = loadable(t, `${BASE}_x`);
  const g = createGit(repo);
  await assert.rejects(
    checkLoadPreconditions({ git: g, ...args }),
    (e) => e.message.startsWith(`${ORGANISM_FILE} on HEAD already has a dnaseqExperiment named "${BASE}_x", which this proposal's datasetNamePattern "${PATTERN}" would also match.`));
  assert.equal(g.branchExists(`load/${ACCESSION}`), false);
});

test('a split dnaseq proposal loads one pattern presenter and its numbered entries', async (t) => {
  const { repo, args } = loadable(t);
  const result = await loadProposal({ git: createGit(repo, { exec: stubGh().exec }), ...args });
  assert.deepEqual(result.presenterNames, [`tfakST1_${BASE}_(.*)_dnaseqExperiment_RSRC`]);
  const presenters = readFileSync(join(repo, 'Model/lib/xml/datasetPresenters/FungiDB.xml'), 'utf-8');
  assert.match(presenters, new RegExp(`datasetNamePattern="${PATTERN}"`));
  const names = [...readFileSync(join(repo, ORGANISM_FILE), 'utf-8').matchAll(/<prop name="name">([^<]*)<\/prop>/g)].map((m) => m[1]);
  assert.deepEqual(names.filter((n) => n.startsWith(BASE)), [`${BASE}_1`, `${BASE}_2`]);
});
