import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync, chmodSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { runFetch, runInventory, formatInventory, loggedGuess, descriptionMentions, proposeMapping, writeMapping, runQuantConvert, entrySamples, runPeptideConvert } from '../shared/scripts/dataset-types/proteomics/commands.js';
import { quantTab } from '../shared/scripts/dataset-types/proteomics/quant.js';
import { workbook } from './xlsx-helpers.js';
import { createToolResolver } from '../shared/scripts/lib/validation-env.js';
import { needsValidationRoot, realValidationTools } from './helpers.js';

const sha = (b) => createHash('sha256').update(b).digest('hex');
const CHANNELS = Array.from({ length: 10 }, (_, i) => `Abundance F${i + 1}`);
const s9Row = (acc, org, base) => [acc, org, `${acc} protein`, ...CHANNELS.map((_, i) => base * (i + 1))];

const BOOK = workbook([
  { name: 'Description', rows: [['Proteins quantified by TMT 16-plex in 16 samples of P. falciparum blood stages.']] },
  {
    name: 'S9', rows: [
      ['Supplementary Table S9'],
      ['Accession', 'Organism', 'Description', ...CHANNELS],
      s9Row('PKNH_0101', 'Pk', 15000),
      s9Row('PKNH_0102', 'Pk', 2000),
      s9Row('P12345', 'Hs', 900),
      ['PKNH_0103', 'Pk', 'no quant']
    ]
  },
  { name: 'S10 log2', rows: [['Gene', 'Ratio'], ['PKNH_0101', 18.5], ['PKNH_0102', 29.25]] }
]);
const TAB_B = 'Sequence\tModifications\tProtein\tSpectra\n'
  + 'PEPTmIDEK\tm4(Oxidation)\tPF3D7_0101\t3\n'
  + 'sAMPLEr\ts1(Phospho); r7(Methyl)\tPF3D7_0102\t12\n';

function staged() {
  const root = mkdtempSync(join(tmpdir(), 'pr-work-'));
  const stagingPath = join(root, 'staging', 'PXD1');
  mkdirSync(stagingPath, { recursive: true });
  writeFileSync(join(stagingPath, 'supp.xlsx'), BOOK);
  writeFileSync(join(stagingPath, 'tabB.txt'), TAB_B);
  const pulled = [];
  const remote = { pull: (path, dest, { files }) => { pulled.push(files); mkdirSync(dest, { recursive: true }); for (const f of files) cpSync(join(path, f), join(dest, f), { recursive: true }); } };
  const workArea = join(root, 'preprocess');
  const staging = [{ path: 'supp.xlsx', sha256: sha(BOOK) }, { path: 'tabB.txt', sha256: sha(TAB_B) }];
  return { workArea, stagingPath, remote, staging, pulled };
}

const fetchWith = (s, staging = s.staging) => runFetch({
  workArea: s.workArea, proposalId: 'PXD1', staging, stagingHost: 'yew', stagingPath: s.stagingPath, remote: s.remote, against: 'origin/rebuild70', pendingGenomes: []
});

test('runFetch pulls every staged file into input/ and records their digests in fetch.json', () => {
  const s = staged();
  const record = fetchWith(s);
  assert.deepEqual(s.pulled, [['supp.xlsx', 'tabB.txt']]);
  assert.deepEqual(record.files, s.staging);
  assert.equal(record.against, 'origin/rebuild70');
  assert.equal(readFileSync(join(s.workArea, 'input', 'tabB.txt'), 'utf-8'), TAB_B);
  assert.deepEqual(JSON.parse(readFileSync(join(s.workArea, 'fetch.json'), 'utf-8')), record);
});

test('runFetch refuses a staged file whose sha256 differs from the proposal, and writes no fetch.json', () => {
  const s = staged();
  const bad = [s.staging[0], { path: 'tabB.txt', sha256: 'f'.repeat(64) }];
  assert.throws(() => fetchWith(s, bad), /tabB\.txt has sha256 [0-9a-f]{64}, not f{64}/);
  assert.equal(existsSync(join(s.workArea, 'fetch.json')), false);
});

test('runFetch refuses a staged file without a recorded sha256, or a proposal staging nothing', () => {
  const s = staged();
  assert.throws(() => fetchWith(s, [{ path: 'supp.xlsx' }]), /no sha256 for supp\.xlsx/);
  assert.throws(() => fetchWith(s, []), /stages no files/);
});

test('runInventory needs fetch first', async () => {
  await assert.rejects(() => runInventory({ workArea: staged().workArea, sampleCount: 10 }), /run proteomics\.js fetch first/);
});

test('runInventory describes every sheet: header row, columns, ranges and logged guesses', async () => {
  const s = staged();
  fetchWith(s);
  const record = await runInventory({ workArea: s.workArea, sampleCount: 10 });
  assert.deepEqual(record.files.map((f) => [f.file, f.sheets.map((sh) => sh.name)]), [['supp.xlsx', ['Description', 'S9', 'S10 log2']], ['tabB.txt', ['tabB.txt']]]);
  const s9 = record.files[0].sheets[1];
  assert.equal(s9.rows, 6);
  assert.equal(s9.headerRow, 2);
  assert.equal(s9.columns.length, 13);
  assert.deepEqual(s9.columns[1], { column: 2, header: 'Organism', nonEmpty: 4, numeric: 0, min: null, max: null, logged: null });
  assert.deepEqual(s9.columns[3], { column: 4, header: 'Abundance F1', nonEmpty: 3, numeric: 3, min: 900, max: 15000, logged: 'raw' });
  assert.equal(s9.columns[12].max, 150000);
  assert.equal(record.files[0].sheets[2].columns[1].logged, 'log2?');

  const tab = record.files[1].sheets[0];
  assert.equal(tab.headerRow, 1);
  assert.equal(tab.rows, 3);
  assert.deepEqual(tab.columns.map((c) => c.header), ['Sequence', 'Modifications', 'Protein', 'Spectra']);
  assert.deepEqual(tab.columns[3], { column: 4, header: 'Spectra', nonEmpty: 2, numeric: 2, min: 3, max: 12, logged: 'raw' });

  assert.deepEqual(record.flags, [{
    file: 'supp.xlsx', sheet: 'Description', sampleCount: 10, mentions: ['16-plex', '16 samples'],
    text: 'Proteins quantified by TMT 16-plex in 16 samples of P. falciparum blood stages.'
  }]);
  assert.deepEqual(JSON.parse(readFileSync(join(s.workArea, 'inventory.json'), 'utf-8')), record);
  const summary = formatInventory(record);
  assert.match(summary, /supp\.xlsx \/ S9: 6 rows, header row 2, 13 columns/);
  assert.match(summary, /4 Abundance F1: 3 values, 900\.\.15000, raw/);
  assert.match(summary, /FLAG supp\.xlsx \/ Description mentions 16-plex, 16 samples; the proposal has 10 samples/);
});

test('runInventory refuses an input changed since fetch', async () => {
  const s = staged();
  fetchWith(s);
  chmodSync(join(s.workArea, 'input', 'tabB.txt'), 0o644);
  writeFileSync(join(s.workArea, 'input', 'tabB.txt'), 'x\n');
  await assert.rejects(() => runInventory({ workArea: s.workArea, sampleCount: 10 }), /input\/tabB\.txt changed since fetch/);
});

test('runInventory reads a CSV as one sheet, honouring quotes', async () => {
  const s = staged();
  const csv = 'Gene,"Note, quoted",Value\nG1,"a, b",1.5\n';
  writeFileSync(join(s.stagingPath, 'q.csv'), csv);
  fetchWith(s, [{ path: 'q.csv', sha256: sha(csv) }]);
  const [file] = (await runInventory({ workArea: s.workArea, sampleCount: 2 })).files;
  assert.deepEqual(file.sheets[0].columns.map((c) => c.header), ['Gene', 'Note, quoted', 'Value']);
});

test('loggedGuess reads the value range; descriptionMentions only flags a description-like sheet with another size', () => {
  assert.equal(loggedGuess(120, 5e6), 'raw');
  assert.equal(loggedGuess(14.2, 31), 'log2?');
  assert.equal(loggedGuess(4.1, 9.8), 'log10?');
  assert.equal(loggedGuess(-2.5, 3.1), null);
  assert.deepEqual(descriptionMentions('README', 'A 10-plex TMT run of 10 samples', 10), []);
  assert.deepEqual(descriptionMentions('Data', 'TMT 16-plex', 10), []);
  assert.deepEqual(descriptionMentions('Read me', 'iTRAQ 8plex, 8 channels', 10), ['8plex', '8 channels']);
});

test('runFetch refuses a staging entry that is a directory', () => {
  const s = staged();
  mkdirSync(join(s.stagingPath, 'sub'));
  writeFileSync(join(s.stagingPath, 'sub', 'a.txt'), 'a\n');
  assert.throws(() => fetchWith(s, [{ path: 'sub', sha256: 'a'.repeat(64) }]), /staging lists sub, which is a directory; list its files/);
  assert.equal(existsSync(join(s.workArea, 'fetch.json')), false);
});

test('runInventory describes a column of 200k values', async () => {
  const s = staged();
  const n = 200000;
  const big = `Gene\tIntensity\n${Array.from({ length: n }, (_, i) => `G${i}\t${i + 1}`).join('\n')}\n`;
  writeFileSync(join(s.stagingPath, 'big.tsv'), big);
  fetchWith(s, [{ path: 'big.tsv', sha256: sha(big) }]);
  const [file] = (await runInventory({ workArea: s.workArea, sampleCount: 1 })).files;
  assert.deepEqual(file.sheets[0].columns[1], { column: 2, header: 'Intensity', nonEmpty: n, numeric: n, min: 1, max: n, logged: 'raw' });
});

const KEPT = [1, 2, 3, 4, 6, 7, 8, 9];
const QUANT_SAMPLES = KEPT.map((i) => ({ sampleId: `pk_F${i}`, label: `F${i}` }));
const QUANT_ENTRY = { datasetClass: 'quantitativeMassSpecProfiles', name: 'S9_abundance' };
const qRow = (acc, org, base) => [acc, org, `${acc} protein`, ...CHANNELS.map((_, i) => base + i + 0.125)];
const QUANT_BOOK = workbook([
  { name: 'Notes', rows: [['About'], ['x']] },
  {
    name: 'S9', rows: [
      ['Supplementary Table S9'],
      ['Accession', 'Organism', 'Description', ...CHANNELS],
      qRow('PKNH_0101-p1', 'Pk', 15000),
      qRow('PKNH_0102.1;PKNH_0104.1', 'Pk', 2000),
      qRow('P12345', 'Hs', 900),
      qRow('PKNH_0101.1', 'Pk', 7),
      ['PKNH_0103', 'Pk', 'no quant']
    ]
  }
]);

async function quantArea() {
  const s = staged();
  writeFileSync(join(s.stagingPath, 'q.xlsx'), QUANT_BOOK);
  fetchWith(s, [{ path: 'q.xlsx', sha256: sha(QUANT_BOOK) }]);
  await runInventory({ workArea: s.workArea, sampleCount: 8 });
  return s;
}

const confirmed = (proposal) => ({
  ...proposal, level: 'protein-group', groupSeparator: ';', idStrip: ['-p\\d+$', '\\.\\d+$'], rowFilter: { column: 2, equals: 'Pk' }
});

test('proposeMapping guesses sheet, header, ID and sample columns and logged from inventory.json', async () => {
  const s = await quantArea();
  const { mapping, evidence } = proposeMapping({ workArea: s.workArea, entry: QUANT_ENTRY, samples: QUANT_SAMPLES });
  assert.equal(mapping.file, 'q.xlsx');
  assert.equal(mapping.sheet, 'S9');
  assert.equal(mapping.headerRow, 2);
  assert.equal(mapping.idColumn, 1);
  assert.equal(mapping.logged, 'no');
  assert.equal(mapping.measure, 'Abundance');
  assert.deepEqual(mapping.samples, KEPT.map((i) => ({ sampleId: `pk_F${i}`, column: 3 + i })));
  assert.ok(evidence.some((e) => /S9/.test(e)));
});

test('writeMapping refuses samples that differ from the entry and records the input digest', async () => {
  const s = await quantArea();
  const { mapping } = proposeMapping({ workArea: s.workArea, entry: QUANT_ENTRY, samples: QUANT_SAMPLES });
  assert.throws(() => writeMapping({ workArea: s.workArea, entry: QUANT_ENTRY, samples: QUANT_SAMPLES, mapping: { ...mapping, samples: mapping.samples.slice(1) } }), /missing pk_F1/);
  assert.throws(() => writeMapping({ workArea: s.workArea, entry: QUANT_ENTRY, samples: QUANT_SAMPLES, mapping: { ...mapping, logged: 'ln' } }), /logged/);
  const path = writeMapping({ workArea: s.workArea, entry: QUANT_ENTRY, samples: QUANT_SAMPLES, mapping: confirmed(mapping) });
  assert.equal(path, join(s.workArea, 'mapping', 'quantitativeMassSpecProfiles__S9_abundance.json'));
  assert.equal(JSON.parse(readFileSync(path, 'utf-8')).input.sha256, sha(QUANT_BOOK));
});

test('runQuantConvert writes the gene x sample tab, analysisConfig.xml, workspace copies and convert.json', async () => {
  const s = await quantArea();
  const { mapping } = proposeMapping({ workArea: s.workArea, entry: QUANT_ENTRY, samples: QUANT_SAMPLES });
  writeMapping({ workArea: s.workArea, entry: QUANT_ENTRY, samples: QUANT_SAMPLES, mapping: confirmed(mapping) });
  const record = await runQuantConvert({ workArea: s.workArea, entry: QUANT_ENTRY, samples: QUANT_SAMPLES });
  const dir = join(s.workArea, 'final', 'quantitativeMassSpecProfiles__S9_abundance');
  const lines = readFileSync(join(dir, 'S9_abundance.tab'), 'utf-8').trimEnd().split('\n');
  assert.equal(lines[0], ['ID', ...QUANT_SAMPLES.map((x) => x.sampleId)].join('\t'));
  const vals = (base) => KEPT.map((i) => String(base + i - 1 + 0.125));
  assert.deepEqual(lines.slice(1), [
    ['PKNH_0101', ...vals(15000)].join('\t'),
    ['PKNH_0102', ...vals(2000)].join('\t'),
    ['PKNH_0104', ...vals(2000)].join('\t')
  ]);
  const dup = record.findings.find((f) => f.check === 'duplicate-id');
  assert.deepEqual([dup.count, dup.sample], [1, ['PKNH_0101']]);
  assert.ok(record.findings.some((f) => f.check === 'no-values' && f.count === 1));
  const xml = readFileSync(join(dir, 'analysisConfig.xml'), 'utf-8');
  assert.match(xml, /<step class="ApiCommonData::Load::QuantitativeProteomicsAnalysis">/);
  assert.match(xml, /<property name="profileSetName" value="S9_abundance"\/>/);
  assert.match(xml, /<property name="inputFile" value="S9_abundance\.tab"\/>/);
  assert.match(xml, /<property name="makePercentiles" value="1"\/>/);
  assert.match(xml, /<property name="isLogged" value="0"\/>/);
  assert.equal((xml.match(/<step /g) ?? []).length, 1);
  const ws = join(s.workArea, 'workspace', 'quantitativeMassSpecProfiles__S9_abundance');
  assert.match(readFileSync(join(ws, 'S9.tsv'), 'utf-8'), /^Supplementary Table S9\t/);
  assert.ok(existsSync(join(ws, 'mapping.json')));
  const conv = JSON.parse(readFileSync(join(s.workArea, 'convert.json'), 'utf-8'));
  const e = conv.entries['quantitativeMassSpecProfiles/S9_abundance'];
  assert.equal(e.input.sha256, sha(QUANT_BOOK));
  assert.equal(e.outputs['final/quantitativeMassSpecProfiles__S9_abundance/S9_abundance.tab'], sha(readFileSync(join(dir, 'S9_abundance.tab'))));
  assert.ok(e.mapping);
});

test('runQuantConvert writes isLogged 1 for a logged measure', async () => {
  const s = await quantArea();
  const { mapping } = proposeMapping({ workArea: s.workArea, entry: QUANT_ENTRY, samples: QUANT_SAMPLES });
  writeMapping({ workArea: s.workArea, entry: QUANT_ENTRY, samples: QUANT_SAMPLES, mapping: { ...confirmed(mapping), logged: 'log2' } });
  await runQuantConvert({ workArea: s.workArea, entry: QUANT_ENTRY, samples: QUANT_SAMPLES });
  const xml = readFileSync(join(s.workArea, 'final', 'quantitativeMassSpecProfiles__S9_abundance', 'analysisConfig.xml'), 'utf-8');
  assert.match(xml, /<property name="isLogged" value="1"\/>/);
});

test('runQuantConvert refuses a mapping whose recorded input digest differs from fetch.json', async () => {
  const s = await quantArea();
  const { mapping } = proposeMapping({ workArea: s.workArea, entry: QUANT_ENTRY, samples: QUANT_SAMPLES });
  writeMapping({ workArea: s.workArea, entry: QUANT_ENTRY, samples: QUANT_SAMPLES, mapping: confirmed(mapping) });
  const fetchJson = join(s.workArea, 'fetch.json');
  const f = JSON.parse(readFileSync(fetchJson, 'utf-8'));
  f.files[0].sha256 = 'e'.repeat(64);
  writeFileSync(fetchJson, JSON.stringify(f));
  await assert.rejects(() => runQuantConvert({ workArea: s.workArea, entry: QUANT_ENTRY, samples: QUANT_SAMPLES }), /mapping .* was confirmed against q\.xlsx [0-9a-f]{64}, but fetch\.json has e{64}/);
});

test('entrySamples throws for an entry absent from samples.json', () => {
  const json = { schemaVersion: 1, entries: { 'quantitativeMassSpecProfiles/S9_abundance': { organism: 'pk', samples: QUANT_SAMPLES } } };
  assert.deepEqual(entrySamples(json, QUANT_ENTRY), QUANT_SAMPLES);
  assert.throws(() => entrySamples(json, { ...QUANT_ENTRY, name: 'other' }), /quantitativeMassSpecProfiles\/other has no samples in samples\.json/);
  assert.throws(() => entrySamples({ entries: { 'quantitativeMassSpecProfiles/S9_abundance': { samples: [] } } }, QUANT_ENTRY), /has no samples/);
});

test('mappingProblems refuses a mapping with no samples', async () => {
  const s = await quantArea();
  const { mapping } = proposeMapping({ workArea: s.workArea, entry: QUANT_ENTRY, samples: QUANT_SAMPLES });
  assert.throws(() => writeMapping({ workArea: s.workArea, entry: QUANT_ENTRY, samples: [], mapping: { ...confirmed(mapping), samples: [] } }), /samples must list at least one sample/);
});

test('runQuantConvert reports an output with no data rows as an error', async () => {
  const s = await quantArea();
  const { mapping } = proposeMapping({ workArea: s.workArea, entry: QUANT_ENTRY, samples: QUANT_SAMPLES });
  writeMapping({ workArea: s.workArea, entry: QUANT_ENTRY, samples: QUANT_SAMPLES, mapping: { ...confirmed(mapping), rowFilter: { column: 2, equals: 'Mm' } } });
  const record = await runQuantConvert({ workArea: s.workArea, entry: QUANT_ENTRY, samples: QUANT_SAMPLES });
  assert.equal(record.rows, 0);
  assert.ok(record.findings.some((f) => f.check === 'no-rows' && f.severity === 'error'));
});

const PEP_ENTRY = { datasetClass: 'massSpecPreprocessedNoOrfs', name: 'tabB_peptides' };
const PEP_SAMPLES = [{ sampleId: 'pf_A', label: 'A' }, { sampleId: 'pf_B', label: 'B' }];
const PM_TEXT = 'package ApiCommonData::Load::MassSpecTransform;\n1;\npackage ApiCommonData::Load::MassSpecTransform::EveryLineIsPeptideLine;\n1;\n';
const PEP_MAPPING = {
  file: 'tabB.txt', sheet: 'tabB.txt', skipLines: 0, headerRegex: '^Sequence', delimiter: '\t',
  class: 'ApiCommonData::Load::MassSpecTransform::EveryLineIsPeptideLine',
  proteinIdColumn: 3, peptideSequenceColumn: 1,
  samples: [{ sampleId: 'pf_A', peptideSpectrumColumn: 4 }, { sampleId: 'pf_B', peptideSpectrumColumn: 2 }]
};

function peptideTool(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mst-'));
  const module = join(dir, 'MassSpecTransform.pm');
  writeFileSync(module, PM_TEXT);
  return { perl: '/usr/bin/perl', env: { PERL5LIB: '/build/lib/perl' }, version: 'acd5ha', script: '/build/bin/parseSimpleMassSpec.pl', module };
}

const fakePerl = (calls, { proteins = 1 } = {}) => (cmd, args, opts) => {
  calls.push({ cmd, args, opts });
  const out = args[args.indexOf('-output_file') + 1];
  writeFileSync(out, '# source_id\tdescription\nPF3D7_0101\t\n'.repeat(proteins));
  return '';
};

async function peptideArea() {
  const s = staged();
  fetchWith(s);
  writeMapping({ workArea: s.workArea, entry: PEP_ENTRY, samples: PEP_SAMPLES, mapping: PEP_MAPPING });
  return s;
}

test('runPeptideConvert writes one 0-based props file per sample and runs parseSimpleMassSpec once each', async (t) => {
  const s = await peptideArea();
  const calls = [];
  const tool = peptideTool(t);
  const record = await runPeptideConvert({ workArea: s.workArea, entry: PEP_ENTRY, samples: PEP_SAMPLES, tool, exec: fakePerl(calls) });
  const ws = join(s.workArea, 'workspace', 'massSpecPreprocessedNoOrfs__tabB_peptides');
  const final = join(s.workArea, 'final', 'massSpecPreprocessedNoOrfs__tabB_peptides');
  assert.equal(readFileSync(join(ws, 'tabB.txt.tsv'), 'utf-8'), TAB_B);
  assert.equal(readFileSync(join(ws, 'pf_A.props'), 'utf-8'), [
    'class=ApiCommonData::Load::MassSpecTransform::EveryLineIsPeptideLine', 'skipLines=0', 'headerRegex=^Sequence', 'delimiter=\\t',
    'proteinIdColumn=2', 'geneSourceIdColumn=', 'peptideSequenceColumn=0', 'peptideSpectrumColumn=3', 'peptideIonScoreColumn=', ''
  ].join('\n'));
  assert.match(readFileSync(join(ws, 'pf_B.props'), 'utf-8'), /^peptideSpectrumColumn=1$/m);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args, [tool.script, '-data_file', join(ws, 'tabB.txt.tsv'), '-output_file', join(final, 'pf_A.tab'), '-config_file', join(ws, 'pf_A.props')]);
  assert.equal(calls[0].cmd, tool.perl);
  assert.equal(calls[0].opts.env, tool.env);
  assert.deepEqual(calls[0].opts.stdio, ['ignore', 'pipe', 'pipe']);
  assert.equal(record.apiCommonData, 'acd5ha');
  assert.deepEqual(record.findings, []);
  const conv = JSON.parse(readFileSync(join(s.workArea, 'convert.json'), 'utf-8'));
  const e = conv.entries['massSpecPreprocessedNoOrfs/tabB_peptides'];
  assert.equal(e.apiCommonData, 'acd5ha');
  assert.equal(e.class, PEP_MAPPING.class);
  assert.deepEqual(Object.keys(e.outputs).filter((k) => k.startsWith('final/')).sort(), [
    'final/massSpecPreprocessedNoOrfs__tabB_peptides/pf_A.tab', 'final/massSpecPreprocessedNoOrfs__tabB_peptides/pf_B.tab'
  ]);
});

test('runPeptideConvert writes trimPeptideRegex and optional columns when given, and a never-matching headerRegex when none', async (t) => {
  const s = staged();
  fetchWith(s);
  const { headerRegex, ...rest } = PEP_MAPPING;
  writeMapping({ workArea: s.workArea, entry: PEP_ENTRY, samples: PEP_SAMPLES, mapping: { ...rest, skipLines: 1, geneSourceIdColumn: 3, peptideIonScoreColumn: 4, trimPeptideRegex: '^(.+)$' } });
  await runPeptideConvert({ workArea: s.workArea, entry: PEP_ENTRY, samples: PEP_SAMPLES, tool: peptideTool(t), exec: fakePerl([]) });
  const props = readFileSync(join(s.workArea, 'workspace', 'massSpecPreprocessedNoOrfs__tabB_peptides', 'pf_A.props'), 'utf-8');
  for (const line of ['skipLines=1', 'headerRegex=(?!)', 'geneSourceIdColumn=2', 'peptideIonScoreColumn=3', 'trimPeptideRegex=^(.+)$']) assert.match(props, new RegExp(`^${line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
});

test('runPeptideConvert stops on a class not in the build\'s MassSpecTransform.pm, running nothing', async (t) => {
  const s = staged();
  fetchWith(s);
  writeMapping({ workArea: s.workArea, entry: PEP_ENTRY, samples: PEP_SAMPLES, mapping: { ...PEP_MAPPING, class: 'ApiCommonData::Load::MassSpecTransform::NewPaper' } });
  const calls = [];
  await assert.rejects(() => runPeptideConvert({ workArea: s.workArea, entry: PEP_ENTRY, samples: PEP_SAMPLES, tool: peptideTool(t), exec: fakePerl(calls) }),
    /needs a new MassSpecTransform subclass in ApiCommonData \(ApiCommonData::Load::MassSpecTransform::NewPaper not in acd5ha\)/);
  assert.equal(calls.length, 0);
});

test('runPeptideConvert reports a sample output with no proteins as an error, and a Perl failure with its output', async (t) => {
  const s = await peptideArea();
  const record = await runPeptideConvert({ workArea: s.workArea, entry: PEP_ENTRY, samples: PEP_SAMPLES, tool: peptideTool(t), exec: fakePerl([], { proteins: 0 }) });
  const f = record.findings.find((x) => x.check === 'no-proteins');
  assert.equal(f.severity, 'error');
  assert.deepEqual(f.sample, ['pf_A', 'pf_B']);
  const failing = () => { const e = new Error('exit 255'); e.stderr = 'Could not resolve Required Colulmns'; throw e; };
  await assert.rejects(() => runPeptideConvert({ workArea: s.workArea, entry: PEP_ENTRY, samples: PEP_SAMPLES, tool: peptideTool(t), exec: failing }), /pf_A: .*Could not resolve Required Colulmns/);
});

test('writeMapping checks a peptide mapping: columns, samples, class and props-safe values', async () => {
  const s = staged();
  fetchWith(s);
  const bad = (m) => () => writeMapping({ workArea: s.workArea, entry: PEP_ENTRY, samples: PEP_SAMPLES, mapping: { ...PEP_MAPPING, ...m } });
  assert.throws(bad({ proteinIdColumn: 0 }), /proteinIdColumn must be a column number/);
  assert.throws(bad({ samples: PEP_MAPPING.samples.slice(1) }), /missing pf_A/);
  assert.throws(bad({ samples: [{ sampleId: 'pf_A' }, PEP_MAPPING.samples[1]] }), /sample pf_A needs a peptideSpectrumColumn/);
  assert.throws(bad({ class: 'Other::Class' }), /class must be ApiCommonData::Load::MassSpecTransform or one of its subclasses/);
  assert.throws(bad({ delimiter: ',' }), /delimiter must be a tab/);
  assert.throws(bad({ headerRegex: ' ^Seq' }), /headerRegex cannot start or end with whitespace/);
  assert.throws(bad({ trimPeptideRegex: '(' }), /trimPeptideRegex .* is not a regex/);
  assert.throws(bad({ skipLines: -1 }), /skipLines must be 0 or more/);
});

test('massSpecTransform is missing when the build lacks parseSimpleMassSpec.pl or MassSpecTransform.pm', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mst-ws-'));
  const buildDir = join(dir, 'build');
  mkdirSync(join(buildDir, 'lib/perl/ApiCommonData/Load'), { recursive: true });
  mkdirSync(join(buildDir, 'bin'));
  writeFileSync(join(dir, 'perl'), '');
  const ws = { dir, buildDir, env: {}, repos: { ApiCommonData: { sha: 'acd5ha' } }, executables: { perl: join(dir, 'perl') } };
  const resolve = () => createToolResolver(ws).resolveTool('massSpecTransform');
  assert.match(resolve().missing, /parseSimpleMassSpec\.pl/);
  writeFileSync(join(buildDir, 'bin/parseSimpleMassSpec.pl'), '');
  assert.match(resolve().missing, /MassSpecTransform\.pm/);
  writeFileSync(join(buildDir, 'lib/perl/ApiCommonData/Load/MassSpecTransform.pm'), PM_TEXT);
  const { tool } = resolve();
  assert.equal(tool.script, join(buildDir, 'bin/parseSimpleMassSpec.pl'));
  assert.equal(tool.module, join(buildDir, 'lib/perl/ApiCommonData/Load/MassSpecTransform.pm'));
  assert.equal(tool.version, 'acd5ha');
});

test('MassSpecTransform converts tab B with the real build', needsValidationRoot, async (t) => {
  const { tool, missing } = realValidationTools('proteomics').resolveTool('massSpecTransform');
  assert.equal(missing, undefined);
  const s = await peptideArea();
  const record = await runPeptideConvert({ workArea: s.workArea, entry: PEP_ENTRY, samples: PEP_SAMPLES, tool });
  assert.deepEqual(record.findings.filter((f) => f.severity === 'error'), []);
  const tab = readFileSync(join(s.workArea, 'final', 'massSpecPreprocessedNoOrfs__tabB_peptides', 'pf_A.tab'), 'utf-8');
  assert.match(tab, /PF3D7_0101/);
});

const groupMapping = { headerRow: 1, idColumn: 1, level: 'protein-group', groupSeparator: ';', samples: [{ sampleId: 'A', column: 2 }] };

test('quantTab: a gene\'s own row wins over a protein group listed before it', () => {
  const tab = quantTab([['ID', 'A'], ['G1;G2', '5'], ['G2', '7']], groupMapping);
  assert.deepEqual(tab.text.trimEnd().split('\n').slice(1), ['G1\t5', 'G2\t7']);
  assert.equal(tab.findings.find((f) => f.check === 'duplicate-id'), undefined);
  const group = tab.findings.find((f) => f.check === 'group-values');
  assert.deepEqual([group.severity, group.sample], ['warning', ['G1']]);
});

test('quantTab: an ID only in groups keeps its first group\'s values and is reported; repeated own rows stay duplicate-id', () => {
  const tab = quantTab([['ID', 'A'], ['G1;G2', '5'], ['G3;G2', '6'], ['G4', '1'], ['G4', '2']], groupMapping);
  assert.deepEqual(tab.text.trimEnd().split('\n').slice(1), ['G1\t5', 'G2\t5', 'G3\t6', 'G4\t1']);
  assert.deepEqual(tab.findings.find((f) => f.check === 'group-values').sample, ['G1', 'G2', 'G3']);
  assert.deepEqual(tab.findings.find((f) => f.check === 'duplicate-id').sample, ['G4']);
});

test('quantTab: members that strip to one ID are that ID\'s own row, not group values', () => {
  const tab = quantTab([['ID', 'A'], ['PF3D7_x.1;PF3D7_x.2', '5']], { ...groupMapping, idStrip: ['\\.\\d+$'] });
  assert.deepEqual(tab.text.trimEnd().split('\n').slice(1), ['PF3D7_x\t5']);
  assert.equal(tab.findings.find((f) => f.check === 'group-values'), undefined);
});

test('quantTab: NA-like cells become blanks and are counted in na-blanked', () => {
  const mapping = { headerRow: 1, idColumn: 1, level: 'gene', samples: [{ sampleId: 'A', column: 2 }, { sampleId: 'B', column: 3 }, { sampleId: 'C', column: 4 }] };
  const tab = quantTab([['ID', 'A', 'B', 'C'], ['G1', 'NaN', '#N/A', '3'], ['G2', 'NA', 'Inf', '-Inf'], ['G3', 'nan', '1', '2']], mapping);
  assert.deepEqual(tab.text.trimEnd().split('\n').slice(1), ['G1\t\t\t3', 'G3\t\t1\t2']);
  const f = tab.findings.find((x) => x.check === 'na-blanked');
  assert.deepEqual([f.severity, f.count], ['info', 6]);
  assert.deepEqual(tab.findings.find((x) => x.check === 'no-values').sample, ['G2']);
  assert.equal(quantTab([['ID', 'A'], ['G1', '1']], { ...mapping, samples: mapping.samples.slice(0, 1) }).findings.find((x) => x.check === 'na-blanked'), undefined);
});

test('writeMapping refuses a peptide sampleId that is not a safe file name', async () => {
  const s = staged();
  fetchWith(s);
  for (const id of ['../x', 'a/b', 'a\\b', 'a b', '..']) {
    const samples = [{ sampleId: id, label: 'A' }, PEP_SAMPLES[1]];
    const mapping = { ...PEP_MAPPING, samples: [{ sampleId: id, peptideSpectrumColumn: 4 }, PEP_MAPPING.samples[1]] };
    assert.throws(() => writeMapping({ workArea: s.workArea, entry: PEP_ENTRY, samples, mapping }), /sampleId .* cannot be a file name/);
  }
});

test('runPeptideConvert keeps workspace/ flat for a staged file in a subdirectory, with matching digests', async (t) => {
  const s = staged();
  mkdirSync(join(s.stagingPath, 'sub'));
  writeFileSync(join(s.stagingPath, 'sub', 'tabB.txt'), TAB_B);
  fetchWith(s, [...s.staging, { path: 'sub/tabB.txt', sha256: sha(TAB_B) }]);
  writeMapping({ workArea: s.workArea, entry: PEP_ENTRY, samples: PEP_SAMPLES, mapping: { ...PEP_MAPPING, file: 'sub/tabB.txt', sheet: 'sub/tabB.txt' } });
  const record = await runPeptideConvert({ workArea: s.workArea, entry: PEP_ENTRY, samples: PEP_SAMPLES, tool: peptideTool(t), exec: fakePerl([]) });
  const rel = join('workspace', 'massSpecPreprocessedNoOrfs__tabB_peptides', 'tabB.txt.tsv');
  assert.equal(readFileSync(join(s.workArea, rel), 'utf-8'), TAB_B);
  assert.equal(record.outputs[rel], sha(TAB_B));
});
