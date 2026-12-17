import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync, chmodSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { runFetch, runInventory, formatInventory, loggedGuess, descriptionMentions } from '../shared/scripts/dataset-types/proteomics/commands.js';
import { workbook } from './xlsx-helpers.js';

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
