import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { readPreprocessed, preprocessedProblems } from '../shared/scripts/dataset-types/genome-assembly/preprocess.js';
import { genomeWorkArea, editJson, ACCESSION, FETCH_URLS } from './genome-work-area.js';

const shaOf = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const RERUN_TRIAL = 'run scripts/genome/genome-pipeline.js trial again';
const reportOlderThan = (file) => `report/genome-report.json is older than ${file}; run scripts/genome/genome-pipeline.js report again`;

test('readPreprocessed reads the five records and the sha256 of the four a delivery depends on', () => {
  const workArea = genomeWorkArea();
  const records = readPreprocessed(workArea);
  assert.equal(records.genomeBuild.accession, ACCESSION);
  assert.equal(records.trial.result, 'passed');
  assert.equal(records.functional.datasets.length, 4);
  assert.equal(records.fetch.files.gff.url, FETCH_URLS.gff);
  assert.deepEqual(records.sha256, {
    genomeBuild: shaOf(join(workArea, 'genome-build.json')),
    trial: shaOf(join(workArea, 'trial/trial.json')),
    functional: shaOf(join(workArea, 'functional.json')),
    report: shaOf(join(workArea, 'report/genome-report.json'))
  });
});

test('readPreprocessed refuses a missing record, naming the file and the step that writes it', () => {
  for (const [file, message] of [
    ['genome-build.json', /genome-build\.json: is missing\nNext: run finalize first/],
    ['trial/trial.json', /trial\/trial\.json: is missing\nNext: run scripts\/genome\/genome-pipeline\.js trial/],
    ['functional.json', /functional\.json: is missing\nNext: run functional/],
    ['fetch/fetch.json', /fetch\/fetch\.json: is missing\nNext: run scripts\/genome\/genome-pipeline\.js fetch/],
    ['report/genome-report.json', /genome-report\.json: is missing\nNext: run scripts\/genome\/genome-pipeline\.js report$/]
  ]) {
    const workArea = genomeWorkArea();
    rmSync(join(workArea, file));
    assert.throws(() => readPreprocessed(workArea), message, file);
  }
});

test('readPreprocessed refuses an unknown schema version and an incomplete fetch record', () => {
  for (const [file, message] of [
    ['genome-build.json', /has schemaVersion 9, not 1/],
    ['trial/trial.json', /has schemaVersion 9, not 4/],
    ['functional.json', /has schemaVersion 9, not 1/]
  ]) {
    const workArea = genomeWorkArea();
    editJson(join(workArea, file), (r) => ({ ...r, schemaVersion: 9 }));
    assert.throws(() => readPreprocessed(workArea), message, file);
  }
  const workArea = genomeWorkArea();
  editJson(join(workArea, 'fetch/fetch.json'), (r) => ({ ...r, files: { gff: r.files.gff } }));
  assert.throws(() => readPreprocessed(workArea), /fetch\.json: is incomplete: it needs files\.gff, files\.fasta and files\.report with their url/);
});

const problemsOf = (workArea) => preprocessedProblems(readPreprocessed(workArea), workArea);

test('a fresh work area has no problems', () => {
  assert.deepEqual(problemsOf(genomeWorkArea()), []);
});

test('a trial record that names no sandbox is a problem', () => {
  const workArea = genomeWorkArea();
  const records = readPreprocessed(workArea);
  const { sandbox, ...bare } = records.trial;
  assert.deepEqual(preprocessedProblems({ ...records, trial: bare }, workArea), ['trial/trial.json names no sandbox; run scripts/genome/genome-pipeline.js trial again']);
});

test('a trial that did not pass, or ran on another build, is a problem', () => {
  assert.deepEqual(problemsOf(genomeWorkArea({ trial: { result: 'failed' } })), [`trial/trial.json: the trial result is "failed", not "passed"; ${RERUN_TRIAL}`]);
  assert.deepEqual(problemsOf(genomeWorkArea({ trial: { genomeBuild: { sha256: 'old' } } })), [`trial/trial.json is for an older genome-build.json; ${RERUN_TRIAL}`]);
});

test('a final file the trial did not load, or a transcriptInfoAndIds it did not produce, is a problem', () => {
  const edited = genomeWorkArea();
  appendFileSync(join(edited, 'final/primary_chromosome/genome.gff'), '#\n');
  appendFileSync(join(edited, 'final/secondary_contig/transcriptInfoAndIds'), 'x\n');
  assert.deepEqual(problemsOf(edited), [
    `final/primary_chromosome/genome.gff is not the file the trial loaded; ${RERUN_TRIAL}`,
    `final/secondary_contig/transcriptInfoAndIds is not the file the trial produced; ${RERUN_TRIAL}`
  ]);
  assert.deepEqual(problemsOf(genomeWorkArea({ trial: { outputs: {} } })), [
    `trial/trial.json records no transcriptInfoAndIds for primary_chromosome; ${RERUN_TRIAL}`,
    `trial/trial.json records no transcriptInfoAndIds for secondary_contig; ${RERUN_TRIAL}`
  ]);
});

test('a final file that is gone is refused when reading, and is a problem, not a crash, if it goes after', () => {
  const workArea = genomeWorkArea();
  const records = readPreprocessed(workArea);
  rmSync(join(workArea, 'final/primary_chromosome/genome.fasta'));
  assert.throws(() => readPreprocessed(workArea), /genome\.fasta: is missing or empty\nNext: run finalize again/);
  assert.deepEqual(preprocessedProblems(records, workArea), [`final/primary_chromosome/genome.fasta is not the file the trial loaded; ${RERUN_TRIAL}`]);
});

test('a partition with no GFF, here the organelle, needs only its FASTA to be what the trial loaded', () => {
  assert.deepEqual(problemsOf(genomeWorkArea()), []);
  const workArea = genomeWorkArea();
  editJson(join(workArea, 'trial/trial.json'), (t) => ({ ...t, loaded: { ...t.loaded, organelle_mitochondrion: { gff: null, fasta: 'old', chromosomeMap: null } } }));
  assert.deepEqual(problemsOf(workArea), [`final/organelle_mitochondrion/genome.fasta is not the file the trial loaded; ${RERUN_TRIAL}`, reportOlderThan('trial/trial.json')]);
});

test('a trial that recorded nothing for a partition reports each of its final files', () => {
  const workArea = genomeWorkArea();
  editJson(join(workArea, 'trial/trial.json'), (t) => {
    const { secondary_contig, ...loaded } = t.loaded;
    return { ...t, loaded };
  });
  assert.deepEqual(problemsOf(workArea), [
    `final/secondary_contig/genome.gff is not the file the trial loaded; ${RERUN_TRIAL}`,
    `final/secondary_contig/genome.fasta is not the file the trial loaded; ${RERUN_TRIAL}`,
    reportOlderThan('trial/trial.json')
  ]);
});

test('readPreprocessed refuses a record that changed while it was being read', () => {
  for (const file of ['genome-build.json', 'trial/trial.json', 'functional.json', 'report/genome-report.json']) {
    const workArea = genomeWorkArea();
    assert.throws(() => readPreprocessed(workArea, { afterHashing: () => appendFileSync(join(workArea, file), '\n') }),
      new RegExp(`${file.replace('.', '\\.')}: changed while it was being read\nNext: run the verification again`), file);
  }
});

test('a stale functional.json is a problem', () => {
  const edited = genomeWorkArea();
  appendFileSync(join(edited, 'final/function/productNames/GenBank/products.txt'), 'x\ty\t1\n');
  assert.deepEqual(problemsOf(edited), ['final/function/productNames/GenBank/products.txt does not match functional.json; run scripts/genome/genome-pipeline.js functional again']);
  const older = genomeWorkArea();
  editJson(join(older, 'functional.json'), (r) => ({ ...r, genomeBuild: { sha256: 'old' } }));
  assert.deepEqual(problemsOf(older), ['functional.json is for an older genome-build.json; run scripts/genome/genome-pipeline.js functional again', reportOlderThan('functional.json')]);
});
