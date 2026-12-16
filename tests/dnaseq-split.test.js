import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as dnaseq from '../shared/scripts/dataset-types/dnaseq.js';
import { SAMPLES_FILENAME, splitSamples, planSplit, readSplit, splitProblems } from '../shared/scripts/dataset-types/dnaseq/split.js';
import { loadManifest, datasetsOf, entryTypeErrors, assertValidEntries } from '../shared/scripts/dataset-types/_common.js';
import { DATASET_TYPE_META } from '../shared/scripts/dataset-types/meta.js';
import { stageSraProposal, stageDnaseqWithSamples, convertToDatasetsJson, sraClassDef } from './helpers.js';

const ids = (n) => Array.from({ length: n }, (_, i) => `s${i + 1}`);
const sizes = (chunks) => chunks.map((c) => c.length);
const BASE = 'Doe_isolates_2025';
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
  assert.deepEqual(dnaseq.presenterNames(dir), [`tfakST1_${BASE}_dnaseqExperiment_RSRC`]);
  assert.match(dnaseq.renderPresenter(dir, { build: '02' }), new RegExp(`<datasetPresenter name="tfakST1_${BASE}_dnaseqExperiment_RSRC"`));
});
