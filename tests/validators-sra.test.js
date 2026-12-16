import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { sraLibraryValidator } from '../shared/scripts/dataset-types/_validators/sra-library.js';
import { sraConsistencyValidator } from '../shared/scripts/dataset-types/_validators/sra-consistency.js';
import * as dnaseq from '../shared/scripts/dataset-types/dnaseq.js';
import { loadManifest } from '../shared/scripts/dataset-types/_common.js';
import { validatorsFor, hasValidators } from '../shared/scripts/dataset-types/validators.js';
import { stageSraProposal, stageDnaseqWithSamples, convertToDatasetsJson, fixtures } from './helpers.js';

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

test('sra library: a chipseq sample under the 50 Mb floor is a depth error', async (t) => {
  const dir = stageSraProposal(t, 'chipseq');
  editSra(dir, (runs) => { run(runs, 'SRR24').base_count = '20000000'; run(runs, 'SRR25').base_count = '20000000'; });
  assert.ok(errors(await runCheck('chipseq', dir)).includes('BF_K125ac_ChIP has 40 Mb in SRR24, SRR25; at least 50 Mb are needed'));
});

test('sra library: a snapshot with runs, none of them curated, names each missing run and not "No runs"', async (t) => {
  const dir = stageSraProposal(t, 'dnaseq');
  editSra(dir, (runs) => { for (const r of runs) r.run_accession = `ERR${r.run_accession}`; });
  const found = errors(await runCheck('dnaseq', dir));
  assert.ok(found.length > 0);
  assert.ok(found.every((m) => /not in the SRA metadata/.test(m)), found.join('\n'));
});

test('sra validators: dnaseq and chipseq run library, consistency, stf', async () => {
  for (const type of ['dnaseq', 'chipseq']) {
    assert.deepEqual((await validatorsFor(type)).map((v) => v.name), ['library', 'consistency', 'stf'], type);
    assert.equal(hasValidators(type), true, type);
  }
});

test('dnaseq library: Targeted-Capture runs are one warning', async (t) => {
  const dir = stageSraProposal(t, 'dnaseq');
  editSra(dir, (runs) => { for (const r of runs) r.library_strategy = 'Targeted-Capture'; });
  const [library] = await validatorsFor('dnaseq');
  const findings = (await library.run({ proposalDir: dir, manifest: loadManifest(dir) })).filter((f) => /Targeted-Capture libraries/.test(f.message));
  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, 'warning');
  assert.match(findings[0].message, /^SRR1\d(, SRR1\d)*( and \d+ more)?: Targeted-Capture libraries; host reads may dominate, and ngs-samples-nextflow may drop samples under its on-target fraction$/);
});

const git = { fileExistsOnRef: () => true, showFile: () => readFileSync(join(fixtures, 'classes.xml'), 'utf-8') };
const consistencyOf = async (type) => (await validatorsFor(type)).find((v) => v.name === 'consistency');
const checkConsistency = async (type, dir, ctx = { git }) => (await consistencyOf(type)).run({ proposalDir: dir, manifest: loadManifest(dir), ...ctx });
const ofSeverity = (findings, severity) => findings.filter((f) => f.severity === severity).map((f) => f.message);
const editJson = (path, edit) => {
  const json = JSON.parse(readFileSync(path, 'utf-8'));
  edit(json);
  writeFileSync(path, JSON.stringify(json, null, 2));
};

test('dnaseq verify: a Targeted-Capture run gets only the grouped strategy warning', async (t) => {
  const dir = stageSraProposal(t, 'dnaseq');
  editSra(dir, (runs) => { run(runs, 'SRR11').library_strategy = 'Targeted-Capture'; });
  const [library] = await validatorsFor('dnaseq');
  const warnings = ofSeverity(await library.run({ proposalDir: dir, manifest: loadManifest(dir) }), 'warning');
  assert.deepEqual(warnings.filter((m) => /Targeted-Capture/.test(m)), [
    'SRR11: Targeted-Capture libraries; host reads may dominate, and ngs-samples-nextflow may drop samples under its on-target fraction'
  ]);
});

test('chipseq verify: an off-list strategy is warned once, by consistency', async (t) => {
  const dir = stageSraProposal(t, 'chipseq', { dataset: { props: { experimentType: 'histonemod' } } });
  editSra(dir, (runs) => { run(runs, 'SRR22').library_strategy = 'OTHER'; });
  const findings = [];
  for (const v of await validatorsFor('chipseq')) if (v.name !== 'stf') findings.push(...await v.run({ proposalDir: dir, manifest: loadManifest(dir), git }));
  assert.deepEqual(ofSeverity(findings, 'warning').filter((m) => /library_strategy/.test(m)), [
    'SRR22: library_strategy OTHER, but experimentType histonemod expects ChIP-Seq'
  ]);
});

test('sra consistency: depth is not repeated as a warning', async (t) => {
  const dir = stageSraProposal(t, 'chipseq');
  editSra(dir, (runs) => { run(runs, 'SRR24').base_count = '20000000'; run(runs, 'SRR25').base_count = '20000000'; });
  assert.deepEqual(ofSeverity(await checkConsistency('chipseq', dir), 'warning'), []);
  const dna = stageSraProposal(t, 'dnaseq');
  editSra(dna, (runs) => { run(runs, 'SRR13').base_count = '90000000'; });
  assert.deepEqual(ofSeverity(await checkConsistency('dnaseq', dna), 'warning'), []);
});

test('sra consistency: the staged fixtures, old and converted shapes, have no errors', async (t) => {
  for (const type of ['dnaseq', 'chipseq']) {
    const dir = stageSraProposal(t, type);
    assert.deepEqual(ofSeverity(await checkConsistency(type, dir), 'error'), [], `${type} staged`);
    convertToDatasetsJson(dir);
    assert.deepEqual(ofSeverity(await checkConsistency(type, dir), 'error'), [], `${type} converted`);
  }
});

test('sra consistency: a samplesheet input that disagrees with the annotations is an error', async (t) => {
  const dir = stageSraProposal(t, 'chipseq');
  const sheet = join(dir, 'curated', 'tfakST1', 'samplesheet.csv');
  const lines = readFileSync(sheet, 'utf-8').split('\n');
  writeFileSync(sheet, lines.map((l) => (l.startsWith('BF_H3_ChIP,') ? l.replace('BF_H3_Input', 'BF_K125ac_Input') : l)).join('\n'));
  const found = await checkConsistency('chipseq', dir);
  assert.ok(ofSeverity(found, 'error').some((m) => /has input/.test(m)), JSON.stringify(found));
  assert.ok(found.every((f) => f.validator === 'consistency'));
});

test('sra consistency: curatedWarnings are warnings', async (t) => {
  const dir = stageSraProposal(t, 'chipseq', { edit: (a) => { delete a.samples.find((s) => s.sampleId === 'BF_H3_ChIP').input; } });
  const found = await checkConsistency('chipseq', dir);
  assert.deepEqual(ofSeverity(found, 'error'), []);
  assert.ok(ofSeverity(found, 'warning').includes('input BF_H3_Input is not the input of any ChIP sample'));
});

test('sra consistency: mixed layouts in the used runs are one error, not a throw', async (t) => {
  const dir = stageSraProposal(t, 'chipseq');
  editSra(dir, (runs) => { for (const r of runs) r.library_layout = r.run_accession === 'SRR21' ? 'SINGLE' : 'PAIRED'; });
  const found = ofSeverity(await checkConsistency('chipseq', dir), 'error');
  assert.equal(found.filter((m) => /mix library layouts/.test(m)).length, 1, found.join('\n'));
});

test('sra consistency: entry rules run only with git in the context', async (t) => {
  const dir = stageSraProposal(t, 'dnaseq');
  editJson(join(dir, 'curated', 'dataset.json'), (d) => { d.props.ploidy = '2'; });
  assert.deepEqual(ofSeverity(await checkConsistency('dnaseq', dir, {}), 'error'), []);
  assert.ok(ofSeverity(await checkConsistency('dnaseq', dir), 'error').includes('props.ploidy must be $$ploidy$$'));
});

test('sra consistency: a throw on one entry is its error, and later entries are still checked', async (t) => {
  const dir = stageSraProposal(t, 'dnaseq');
  convertToDatasetsJson(dir);
  editJson(join(dir, 'curated', 'datasets.json'), (d) => { d.datasets.push({ ...d.datasets[0], name: `${d.datasets[0].name}_second` }); });
  const seen = [];
  const entryProblems = (proposalDir, manifest, entry) => {
    seen.push(entry.name);
    if (seen.length === 1) throw new Error('first entry exploded');
    return [`${entry.name} checked`];
  };
  const validator = sraConsistencyValidator({ ...dnaseq, entryProblems });
  const found = ofSeverity(await validator.run({ proposalDir: dir, manifest: loadManifest(dir), git }), 'error');
  assert.equal(seen.length, 2);
  assert.deepEqual(found, ['first entry exploded', `${seen[1]} checked`]);
});

test('sra library: extra findings are stamped with the library validator name', async (t) => {
  const extra = (runs) => [{ severity: 'warning', message: `${runs.length} runs` }];
  const findings = await runCheck('chipseq', stageSraProposal(t, 'chipseq'), { extra });
  assert.deepEqual(findings.at(-1), { validator: 'library', severity: 'warning', message: '5 runs' });
});

const amendInPlace = (dir) => {
  const { entries, files } = dnaseq.preprocessedAmendment({ proposalDir: dir, manifest: loadManifest(dir) });
  writeFileSync(join(dir, 'curated', 'datasets.json'), JSON.stringify({ schemaVersion: 2, datasets: entries }, null, 2) + '\n');
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, 'curated', name), text);
};

test('dnaseq consistency: an unsplit proposal over 100 samples is one error asking for the split', async (t) => {
  const dir = stageDnaseqWithSamples(t, 123);
  convertToDatasetsJson(dir);
  const found = ofSeverity(await checkConsistency('dnaseq', dir), 'error');
  assert.equal(found.length, 1, found.join('\n'));
  assert.match(found[0], /split with amend-proposal\.js/);
});

test('dnaseq consistency without git (the load path): an unsplit proposal over 100 samples is the same one error', async (t) => {
  const dir = stageDnaseqWithSamples(t, 123);
  convertToDatasetsJson(dir);
  const found = ofSeverity(await checkConsistency('dnaseq', dir, {}), 'error');
  assert.equal(found.length, 1, found.join('\n'));
  assert.match(found[0], /split with amend-proposal\.js/);
});

test('dnaseq consistency: the amended split has no errors; a sample moved in the record is one error naming it', async (t) => {
  const dir = stageDnaseqWithSamples(t, 123);
  convertToDatasetsJson(dir);
  amendInPlace(dir);
  assert.deepEqual(ofSeverity(await checkConsistency('dnaseq', dir), 'error'), []);
  editJson(join(dir, 'curated', 'dataset-samples.json'), (r) => {
    const [first, second] = Object.values(r.datasets);
    second.unshift(first.pop());
  });
  const found = ofSeverity(await checkConsistency('dnaseq', dir), 'error');
  assert.equal(found.length, 1, found.join('\n'));
  assert.match(found[0], /isolate_X62 is in Doe_isolates_2025_2, not Doe_isolates_2025_1/);
});
