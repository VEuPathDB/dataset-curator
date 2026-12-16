import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { libraryProblems, platformClass, depthProblems, platformFindings } from '../shared/scripts/lib/library-checks.js';
import { DATASET_TYPE_META } from '../shared/scripts/dataset-types/meta.js';

const run = (over) => ({
  run_accession: 'SRR1', sample_accession: 'SAMN1', library_source: 'GENOMIC', library_strategy: 'WGS',
  library_selection: 'RANDOM', library_layout: 'PAIRED', instrument_platform: 'ILLUMINA',
  instrument_model: 'Illumina NovaSeq 6000', read_count: '5000000', base_count: '1500000000', ...over
});

test('a clean WGS run has no problems', () => {
  assert.deepEqual(libraryProblems([run()]), { errors: [], projectErrors: [], runErrors: [], warnings: [] });
});

test('no runs, zero reads and non-GENOMIC sources are hard stops', () => {
  assert.deepEqual(libraryProblems([]).projectErrors, ['No runs: the BioProject has no reads in SRA']);
  const zero = libraryProblems([run({ read_count: '0' }), run({ run_accession: 'SRR2', base_count: '' })]);
  assert.deepEqual(zero.runErrors, ['SRR1: read_count is 0 or missing', 'SRR2: base_count is 0 or missing']);
  assert.deepEqual(zero.projectErrors, []);
  assert.deepEqual(zero.errors, zero.runErrors);
  const rna = libraryProblems([run({ library_source: 'TRANSCRIPTOMIC' }), run({ run_accession: 'SRR2' })]);
  assert.deepEqual(rna.runErrors, ['SRR1: library_source is TRANSCRIPTOMIC, not GENOMIC']);
  assert.deepEqual(rna.projectErrors, []);
});

test('a BioProject with no GENOMIC run at all is a project-level stop', () => {
  const r = libraryProblems([run({ library_source: 'TRANSCRIPTOMIC' })]);
  assert.deepEqual(r.projectErrors, ['No GENOMIC runs: the BioProject has no DNA sequencing']);
  assert.deepEqual(r.errors, ['No GENOMIC runs: the BioProject has no DNA sequencing', 'SRR1: library_source is TRANSCRIPTOMIC, not GENOMIC']);
});

test('given the used runs, per-run errors, warnings and depth cover only those runs', () => {
  const runs = [
    run({ run_accession: 'SRR1', sample_accession: 'SAMN1', read_count: '600000', base_count: '180000000' }),
    run({ run_accession: 'SRR2', sample_accession: 'SAMN1', read_count: '600000', base_count: '180000000' }),
    run({ run_accession: 'SRR3', sample_accession: 'SAMN2', library_source: 'TRANSCRIPTOMIC', library_strategy: 'RNA-Seq', read_count: '0' })
  ];
  assert.deepEqual(libraryProblems(runs, { used: new Set(['SRR1', 'SRR2']) }), { errors: [], projectErrors: [], runErrors: [], warnings: [] });
  assert.deepEqual(libraryProblems(runs, { used: new Set(['SRR1']), minSampleBases: 2e8 }).warnings, ['SAMN1 has 180 Mb in SRR1; at least 200 Mb are needed']);
  assert.equal(libraryProblems(runs).runErrors.length, 2);
});

test('PRJNA1086165-shaped runs give every warning and no hard stop', () => {
  const shaped = [
    run({ run_accession: 'SRR28314583', sample_accession: 'SAMN40370510', library_strategy: 'WXS', library_selection: 'PolyA', library_layout: 'SINGLE', read_count: '40230', base_count: '64924939' }),
    run({ run_accession: 'SRR28314585', sample_accession: 'SAMN40370508', library_selection: 'PolyA', library_layout: 'SINGLE', read_count: '4935', base_count: '42393258' })
  ];
  const { errors, warnings } = libraryProblems(shaped, { minSampleBases: 1e8 });
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, [
    'SRR28314583: library_strategy is WXS, not WGS',
    'SRR28314583: library_selection PolyA is an RNA selection',
    'SRR28314583: mean read length 1614 bp is implausible for Illumina NovaSeq 6000 (over 300)',
    'SRR28314585: library_selection PolyA is an RNA selection',
    'SRR28314585: mean read length 8590 bp is implausible for Illumina NovaSeq 6000 (over 300)',
    'SAMN40370510 has 64 Mb in SRR28314583; at least 100 Mb are needed',
    'SAMN40370508 has 42 Mb in SRR28314585; at least 100 Mb are needed'
  ]);
});

test('RT-PCR and inverse rRNA selections are RNA selections', () => {
  for (const sel of ['RT-PCR', 'Inverse rRNA', 'Inverse rRNA selection']) {
    assert.deepEqual(libraryProblems([run({ library_selection: sel })]).warnings, [`SRR1: library_selection ${sel} is an RNA selection`]);
  }
});

test('a long-read run is a per-run error naming the pipeline', () => {
  const nanopore = run({ instrument_platform: 'OXFORD_NANOPORE', instrument_model: 'MinION', read_count: '40000', base_count: '400000000' });
  assert.deepEqual(libraryProblems([nanopore], { pipeline: 'dnaseq-nextflow', minSampleBases: 1e8 }).runErrors, [
    'SRR1: OXFORD_NANOPORE is not a short-read platform dnaseq-nextflow handles'
  ]);
});

test('platformClass sorts runs into the classes our pipelines treat differently', () => {
  assert.equal(platformClass({ instrument_platform: undefined, instrument_model: 'Illumina MiSeq' }), 'illumina');
  assert.equal(platformClass({ instrument_platform: 'OXFORD_NANOPORE' }), 'longRead');
  assert.equal(platformClass({ instrument_platform: 'PACBIO_SMRT' }), 'longRead');
  assert.equal(platformClass({ instrument_platform: 'DNBSEQ' }), 'mgi');
  assert.equal(platformClass({ instrument_platform: 'ION_TORRENT' }), 'ionTorrent');
  assert.equal(platformClass({ instrument_platform: 'LS454' }), 'other');
  assert.equal(platformClass({}), 'other');
});

test('depthProblems totals each sample\'s bases against the floor', () => {
  const samples = new Map([['s1', new Set(['SRR1', 'SRR2'])]]);
  const two = (a, b) => [run({ base_count: a }), run({ run_accession: 'SRR2', base_count: b })];
  assert.deepEqual(depthProblems(two('40000000', '50000000'), samples, { minSampleBases: 1e8 }), ['s1 has 90 Mb in SRR1, SRR2; at least 100 Mb are needed']);
  assert.deepEqual(depthProblems(two('60000000', '50000000'), samples, { minSampleBases: 1e8 }), []);
  assert.deepEqual(depthProblems(two('60000000', ''), samples, { minSampleBases: 1e8 }), ['s1: no base_count for SRR2']);
  assert.deepEqual(depthProblems([run()], samples, { minSampleBases: 1e8 }), ['s1: SRR2 not in the SRA metadata']);
});

test('depthProblems names a sample with no runs', () => {
  assert.deepEqual(depthProblems([run()], new Map([['s1', new Set()]]), { minSampleBases: 1e8 }), ['s1: no runs']);
});

test('platformFindings errors on long-read and missing platforms, adding the long-read hint only to long reads', () => {
  const findings = platformFindings([
    run({ instrument_platform: 'PACBIO_SMRT', instrument_model: 'Sequel II' }),
    run({ run_accession: 'SRR2', instrument_platform: undefined, instrument_model: undefined })
  ], { pipeline: 'p-nextflow', longReadHint: '; use long-read-nextflow' });
  assert.deepEqual(findings, [
    { severity: 'error', message: 'PACBIO_SMRT (SRR1) is not a short-read platform p-nextflow handles; use long-read-nextflow' },
    { severity: 'error', message: '(missing) (SRR2) is not a short-read platform p-nextflow handles' }
  ]);
});

test('platformFindings lists three runs of a group, then how many more', () => {
  const runs = [1, 2, 3, 4, 5].map((n) => run({ run_accession: `SRR${n}`, instrument_platform: 'LS454', instrument_model: 'GS FLX' }));
  assert.deepEqual(platformFindings(runs, { pipeline: 'p-nextflow' }).map((f) => f.message), [
    'LS454 (SRR1, SRR2, SRR3 and 2 more) is not a short-read platform p-nextflow handles'
  ]);
});

test('platformFindings warns for Ion Torrent naming the pipeline, unless warningText overrides it', () => {
  const ion = [run({ instrument_platform: 'ION_TORRENT', instrument_model: 'Ion S5' })];
  assert.deepEqual(platformFindings(ion, { pipeline: 'p-nextflow' }), [
    { severity: 'warning', message: 'ION_TORRENT (SRR1): p-nextflow clips only Illumina adapters, so this platform\'s adapters stay in the reads' }
  ]);
  assert.deepEqual(platformFindings(ion, { pipeline: 'p-nextflow', warningText: { ionTorrent: 'custom text' } }), [
    { severity: 'warning', message: 'ION_TORRENT (SRR1): custom text' }
  ]);
});

test('depthProblems rounds the total down, so just under the floor never prints as the floor', () => {
  const samples = new Map([['s1', new Set(['SRR1'])]]);
  assert.deepEqual(depthProblems([run({ base_count: '99600000' })], samples, { minSampleBases: 1e8 }), ['s1 has 99 Mb in SRR1; at least 100 Mb are needed']);
});

test('an MGI run is a warning that the pipeline clips only Illumina adapters', () => {
  const { errors, warnings } = libraryProblems([run({ instrument_platform: 'DNBSEQ', instrument_model: 'DNBSEQ-G400' })]);
  assert.deepEqual(errors, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /DNBSEQ \(SRR1\)/);
  assert.match(warnings[0], /clips only Illumina adapters/);
});

test('libraryProblems warns on a sample under the base floor', () => {
  const runs = [run({ base_count: '40000000' }), run({ run_accession: 'SRR2', base_count: '50000000' })];
  assert.deepEqual(libraryProblems(runs, { minSampleBases: 1e8 }).warnings, ['SAMN1 has 90 Mb in SRR1, SRR2; at least 100 Mb are needed']);
  assert.deepEqual(libraryProblems(runs).warnings, []);
});

test('dnaseq and chipseq carry their base floors', () => {
  assert.equal(DATASET_TYPE_META.dnaseq.library.minSampleBases, 100_000_000);
  assert.equal(DATASET_TYPE_META.chipseq.library.minSampleBases, 50_000_000);
});

test('paired-end read length is per mate', () => {
  assert.deepEqual(libraryProblems([run({ read_count: '5000000', base_count: '2500000000' })]).warnings, []);
});

function checkLibrary(t, runs, extraArgs = []) {
  const cwd = mkdtempSync(join(tmpdir(), 'check-library-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, '.curation/tmp'), { recursive: true });
  writeFileSync(join(cwd, '.curation/tmp/PRJNA1_sra_metadata.json'), JSON.stringify({ runs }));
  return spawnSync(process.execPath, [new URL('../shared/scripts/check-library.js', import.meta.url).pathname, 'PRJNA1', ...extraArgs], { cwd, encoding: 'utf-8' });
}

test('check-library exits 0 when clean, 3 for per-run errors only and 1 for a project-level stop', (t) => {
  assert.equal(checkLibrary(t, [run()]).status, 0);
  const perRun = checkLibrary(t, [run(), run({ run_accession: 'SRR2', read_count: '0' })]);
  assert.equal(perRun.status, 3);
  assert.match(perRun.stderr, /^Error: SRR2: read_count is 0 or missing \(drop this run from the sample annotations, or stop\)$/m);
  const project = checkLibrary(t, [run({ library_source: 'TRANSCRIPTOMIC' })]);
  assert.equal(project.status, 1);
  assert.match(project.stderr, /^Error: No GENOMIC runs: the BioProject has no DNA sequencing$/m);
});

test('strategies replace the WGS expectation, and the warning names them all', () => {
  assert.deepEqual(libraryProblems([run({ library_strategy: 'ChIP-Seq' })], { strategies: ['ChIP-Seq', 'WGS'] }).warnings, []);
  assert.deepEqual(libraryProblems([run({ library_strategy: 'RNA-Seq' })], { strategies: ['ChIP-Seq', 'WGS'] }).warnings, [
    'SRR1: library_strategy is RNA-Seq, not ChIP-Seq or WGS'
  ]);
});

test('check-library --type resolves the dataset type\'s strategies', (t) => {
  const r = checkLibrary(t, [run({ library_strategy: 'ChIP-Seq' })], ['--type', 'dnaseq']);
  assert.equal(r.status, 0);
  assert.match(r.stderr, /library_strategy is ChIP-Seq, not WGS/);
});

test('check-library --type chipseq accepts ChIP-Seq without warning', (t) => {
  const r = checkLibrary(t, [run({ library_strategy: 'ChIP-Seq' })], ['--type', 'chipseq']);
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.stderr, /Warning:/);
});

test('check-library --type chipseq names the ChIP-seq pipeline for a long-read run', (t) => {
  const r = checkLibrary(t, [run({ instrument_platform: 'PACBIO_SMRT', instrument_model: 'Sequel II' })], ['--type', 'chipseq']);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /^Error: SRR1: PACBIO_SMRT is not a short-read platform bowtie-mapping-nextflow handles \(drop this run/m);
});

test('check-library --type rejects an unknown dataset type', (t) => {
  const r = checkLibrary(t, [run()], ['--type', 'nosuch']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Usage: node check-library\.js/);
});

test('check-library takes --type=<type> too', (t) => {
  const r = checkLibrary(t, [run({ library_strategy: 'ChIP-Seq' })], ['--type=chipseq']);
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.stderr, /Warning:/);
});

test('check-library usage lists only the types with library strategies', (t) => {
  const r = checkLibrary(t, [run()], ['--type', 'bulk-rnaseq']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^Usage: node check-library\.js <accession> \[--type chipseq\|dnaseq\]$/m);
});
