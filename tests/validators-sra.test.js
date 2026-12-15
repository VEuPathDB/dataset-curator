import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { sraLibraryValidator } from '../shared/scripts/dataset-types/_validators/sra-library.js';
import { loadManifest } from '../shared/scripts/dataset-types/_common.js';
import { stageSraProposal } from './helpers.js';

const sraPath = (dir) => join(dir, 'inputs', `${loadManifest(dir).accession}_sra_metadata.json`);
const editSra = (dir, edit) => {
  const metadata = JSON.parse(readFileSync(sraPath(dir), 'utf-8'));
  edit(metadata.runs);
  writeFileSync(sraPath(dir), JSON.stringify(metadata, null, 2));
};
const runCheck = (type, dir, opts) => sraLibraryValidator(type, opts).run({ proposalDir: dir, manifest: loadManifest(dir) });
const errors = (findings) => findings.filter((f) => f.severity === 'error').map((f) => f.message);
const run = (runs, id) => runs.find((r) => r.run_accession === id);

test('sra library: the staged dnaseq and chipseq fixtures have no errors', async (t) => {
  for (const type of ['dnaseq', 'chipseq']) {
    const findings = await runCheck(type, stageSraProposal(t, type));
    assert.deepEqual(errors(findings), [], type);
    assert.ok(findings.every((f) => f.validator === 'library'));
  }
});

test('sra library: a long-read run is an error naming the type pipeline', async (t) => {
  const dir = stageSraProposal(t, 'dnaseq');
  editSra(dir, (runs) => { Object.assign(run(runs, 'SRR13'), { instrument_platform: 'OXFORD_NANOPORE', instrument_model: 'MinION' }); });
  assert.ok(errors(await runCheck('dnaseq', dir)).includes('SRR13: OXFORD_NANOPORE is not a short-read platform dnaseq-nextflow handles'));
});

test('sra library: depth per curated sample against the type floor', async (t) => {
  const dnaseq = stageSraProposal(t, 'dnaseq');
  editSra(dnaseq, (runs) => { run(runs, 'SRR11').base_count = '40000000'; run(runs, 'SRR12').base_count = '50000000'; });
  const sample = JSON.parse(readFileSync(join(dnaseq, 'curated', 'PRJNA000010_sample_annotations.json'), 'utf-8')).samples[0].sampleId;
  assert.ok(errors(await runCheck('dnaseq', dnaseq)).includes(`${sample} has 90 Mb in SRR11, SRR12; at least 100 Mb are needed`));

  const chipseq = stageSraProposal(t, 'chipseq');
  editSra(chipseq, (runs) => { run(runs, 'SRR24').base_count = '30000000'; run(runs, 'SRR25').base_count = '30000000'; });
  assert.deepEqual(errors(await runCheck('chipseq', chipseq)).filter((m) => /Mb/.test(m)), []);
});

test('sra library: a curated run missing from the snapshot is an error, not a throw', async (t) => {
  const dir = stageSraProposal(t, 'chipseq');
  editSra(dir, (runs) => runs.splice(runs.indexOf(run(runs, 'SRR25')), 1));
  assert.ok(errors(await runCheck('chipseq', dir)).includes('BF_K125ac_ChIP: SRR25 not in the SRA metadata'));
});

test('sra library: a missing snapshot is the one error', async (t) => {
  const dir = stageSraProposal(t, 'dnaseq');
  rmSync(sraPath(dir));
  assert.deepEqual(await runCheck('dnaseq', dir), [
    { validator: 'library', severity: 'error', message: 'inputs/PRJNA000010_sra_metadata.json is missing, so library type and depth cannot be checked' }
  ]);
});

test('sra library: extra findings are appended as returned', async (t) => {
  const extra = (runs) => [{ validator: 'library', severity: 'warning', message: `${runs.length} runs` }];
  const findings = await runCheck('chipseq', stageSraProposal(t, 'chipseq'), { extra });
  assert.deepEqual(findings.at(-1), { validator: 'library', severity: 'warning', message: '5 runs' });
});
