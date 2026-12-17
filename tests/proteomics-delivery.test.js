import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import * as proteomics from '../shared/scripts/dataset-types/proteomics.js';
import { preprocessedFiles, stagingProblems, stagedCopies } from '../shared/scripts/dataset-types/proteomics/delivery.js';
import { proteomicsProposal, proteomicsWorkArea, STAGING, TMT, PEP } from './proteomics-work-area.js';

const sha = (b) => createHash('sha256').update(b).digest('hex');
const location = (entry) => ({ entry, label: `${entry.datasetClass} ${entry.name}`, organism: 'acasNeff2021', relative: `AmoebaDB/acasNeff2021/x/${entry.name}/v/final` });

async function setup() {
  const { proposalDir } = proteomicsProposal();
  const workArea = await proteomicsWorkArea();
  const report = { preprocess: { convert: sha(readFileSync(join(workArea, 'convert.json'))) } };
  return { proposalDir, workArea, report };
}
const strip = (list, workArea) => list.map((f) => ({ ...f, from: f.from.slice(workArea.length + 1) }));

test('preprocessedFiles gives a quant entry its final/ files, its workspace files and convert.json', async () => {
  const { proposalDir, workArea, report } = await setup();
  const r = preprocessedFiles(proposalDir, location(TMT), { workArea, report, cache: {} });
  assert.deepEqual(r.problems, []);
  const dir = 'quantitativeMassSpecProfiles__Stefely_Encystation_TMT';
  assert.deepEqual(strip(r.files, workArea), [
    { path: 'Stefely_Encystation_TMT.tab', from: `final/${dir}/Stefely_Encystation_TMT.tab` },
    { path: 'analysisConfig.xml', from: `final/${dir}/analysisConfig.xml` }
  ]);
  assert.deepEqual(strip(r.workspace, workArea), [
    { path: 'convert.json', from: 'convert.json' },
    { path: 'mapping.json', from: `workspace/${dir}/mapping.json` },
    { path: 'tmt.tab.tsv', from: `workspace/${dir}/tmt.tab.tsv` }
  ]);
  assert.deepEqual(r.fromProvider ?? [], []);
  assert.equal(r.provenance.convert, report.preprocess.convert);
  assert.equal(r.provenance.input, STAGING[0].sha256);
});

test('preprocessedFiles gives a peptide entry one tab per sample and its props', async () => {
  const { proposalDir, workArea, report } = await setup();
  const r = preprocessedFiles(proposalDir, location(PEP), { workArea, report, cache: {} });
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.files.map((f) => f.path), ['TMT_peptides.tab']);
  assert.deepEqual(r.workspace.map((f) => f.path), ['TMT_peptides.props', 'convert.json', 'mapping.json', 'peptides.tab.tsv']);
  assert.equal(r.provenance.apiCommonData, 'acd5ha');
});

test('preprocessedFiles refuses without a report, or with one that validated another convert.json', async () => {
  const { proposalDir, workArea } = await setup();
  assert.deepEqual(preprocessedFiles(proposalDir, location(TMT), { workArea, report: null, cache: {} }).problems, ['the verification report records no conversion; validate again']);
  const stale = { preprocess: { convert: 'b'.repeat(64) } };
  const r = preprocessedFiles(proposalDir, location(TMT), { workArea, report: stale, cache: {} });
  assert.deepEqual(r.problems, ['the work area changed since validation; validate again']);
  assert.deepEqual(r.files, []);
});

test('preprocessedFiles refuses an entry whose convert recorded an error, even under a matching report', async () => {
  const { proposalDir, workArea } = await setup();
  const path = join(workArea, 'convert.json');
  const record = JSON.parse(readFileSync(path, 'utf-8'));
  record.entries['quantitativeMassSpecProfiles/Stefely_Encystation_TMT'].findings.push({ check: 'no-rows', severity: 'error', count: 0, message: 'no rows', sample: [] });
  writeFileSync(path, JSON.stringify(record));
  const report = { preprocess: { convert: sha(readFileSync(path)) } };
  const r = preprocessedFiles(proposalDir, location(TMT), { workArea, report, cache: {} });
  assert.deepEqual(r.problems, ['quantitativeMassSpecProfiles/Stefely_Encystation_TMT did not convert: no-rows (0): no rows']);
  assert.deepEqual(r.files, []);
  assert.deepEqual(preprocessedFiles(proposalDir, location(PEP), { workArea, report, cache: {} }).problems, []);
});

test('preprocessedFiles refuses a final/ file changed since convert', async () => {
  const { proposalDir, workArea, report } = await setup();
  writeFileSync(join(workArea, 'final/quantitativeMassSpecProfiles__Stefely_Encystation_TMT/Stefely_Encystation_TMT.tab'), 'ID\tT0\tT8\tT24\n');
  const r = preprocessedFiles(proposalDir, location(TMT), { workArea, report, cache: {} });
  assert.match(r.problems.join('\n'), /Stefely_Encystation_TMT\.tab changed since convert/);
  assert.deepEqual(r.files, []);
});

test('stagedCopies offers input/ as the staged files, so fromProvider gets them from the work area', async () => {
  const { workArea } = await setup();
  assert.deepEqual(stagedCopies(workArea), STAGING.map((s) => ({ ...s, from: join(workArea, 'input', s.path) })));
});

test('stagingProblems: a proteomics proposal stages its supplements, each with a sha256', () => {
  const { proposalDir, manifest } = proteomicsProposal();
  assert.deepEqual(stagingProblems(proposalDir), []);
  const write = (staging) => writeFileSync(join(proposalDir, 'manifest.json'), JSON.stringify({ ...manifest, staging }));
  write([{ path: 'tmt.tab' }]);
  assert.deepEqual(stagingProblems(proposalDir), ['manifest "staging" records no sha256 for tmt.tab, so the staged file cannot be checked']);
  write([]);
  assert.deepEqual(stagingProblems(proposalDir), ['manifest "staging" lists no files; a proteomics proposal stages its supplementary files']);
});

test('the type module loads its delivery hooks lazily', async () => {
  assert.equal(proteomics.preprocessedFiles, undefined);
  const hooks = await proteomics.deliveryHooks();
  assert.equal(hooks.preprocessedFiles, preprocessedFiles);
  assert.equal(hooks.stagedCopies, stagedCopies);
  assert.equal(hooks.stagingProblems, stagingProblems);
});
