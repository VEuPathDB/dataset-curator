import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readlinkSync, lstatSync, symlinkSync, rmSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeDeliveryTree, assertDeliverable, deliveryHandoff, deliveryProblems, DELIVERY_SCHEMA_VERSION } from '../shared/scripts/lib/delivery.js';

const F1 = 'FungiDB/a1/rnaSeq/N/v/final';
const F2 = 'HostDB/h1/rnaSeq/N/v/final';

function inputs() {
  const base = mkdtempSync(join(tmpdir(), 'delivery-'));
  const proposalDir = join(base, 'src/PRJNA1');
  mkdirSync(join(proposalDir, 'curated'), { recursive: true });
  writeFileSync(join(proposalDir, 'manifest.json'), '{}');
  const stagingDir = join(base, 'staging');
  mkdirSync(stagingDir);
  writeFileSync(join(stagingDir, 'big.gff3'), 'gff');
  const files = { [`${F1}/samplesheet.csv`]: 's1', [`${F2}/samplesheet.csv`]: 's2', 'common/rnaSeq/x/2026-10/final/a1_N_rnaSeq_RSRC/entity-sample.tsv': 't' };
  return { dir: join(base, 'delivery/PRJNA1'), finals: [F1, F2], files, proposalDir, proposalId: 'PRJNA1', stagingDir };
}

test('writeDeliveryTree lays out final/, fromProvider/ with the proposal and staging, links, workspace/ and the record', () => {
  const i = inputs();
  const { record } = writeDeliveryTree({ ...i, record: { accession: 'PRJNA1' } });
  assert.equal(readFileSync(join(i.dir, F1, 'samplesheet.csv'), 'utf-8'), 's1');
  const home = join(i.dir, 'FungiDB/a1/rnaSeq/N/v/fromProvider');
  assert.ok(existsSync(join(home, 'PRJNA1/manifest.json')));
  assert.equal(readFileSync(join(home, 'big.gff3'), 'utf-8'), 'gff');
  assert.equal(readlinkSync(join(i.dir, 'HostDB/h1/rnaSeq/N/v/fromProvider')), '../../../../../FungiDB/a1/rnaSeq/N/v/fromProvider');
  assert.ok(lstatSync(join(i.dir, 'HostDB/h1/rnaSeq/N/v/workspace')).isDirectory());
  const paths = record.files.map((f) => f.path);
  assert.ok(paths.includes(`${F1}/samplesheet.csv`) && paths.includes('FungiDB/a1/rnaSeq/N/v/fromProvider/big.gff3'));
  assert.ok(record.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256)));
  assert.deepEqual(JSON.parse(readFileSync(join(i.dir, 'delivery.json'), 'utf-8')), record);
});

test('relative symlinks in the proposal and staging stay the same relative links; staging is moved in', () => {
  const i = inputs();
  symlinkSync('../manifest.json', join(i.proposalDir, 'curated/manifest-link.json'));
  mkdirSync(join(i.stagingDir, 'reads'));
  symlinkSync('../big.gff3', join(i.stagingDir, 'reads/alias.gff3'));
  writeDeliveryTree({ ...i, record: {} });
  const home = join(i.dir, 'FungiDB/a1/rnaSeq/N/v/fromProvider');
  assert.equal(readlinkSync(join(home, 'PRJNA1/curated/manifest-link.json')), '../manifest.json');
  assert.equal(readlinkSync(join(home, 'reads/alias.gff3')), '../big.gff3');
  assert.equal(existsSync(join(i.stagingDir, 'big.gff3')), false);
});

test('a re-run replaces everything but workspace/', () => {
  const i = inputs();
  writeDeliveryTree({ ...i, record: {} });
  writeFileSync(join(i.dir, 'FungiDB/a1/rnaSeq/N/v/workspace/hours-of-work.bam'), 'bam');
  writeFileSync(join(i.dir, F1, 'stray.txt'), 'x');
  const { record } = writeDeliveryTree({ ...i, files: { ...i.files, [`${F1}/samplesheet.csv`]: 'new' }, record: {} });
  assert.equal(readFileSync(join(i.dir, 'FungiDB/a1/rnaSeq/N/v/workspace/hours-of-work.bam'), 'utf-8'), 'bam');
  assert.equal(existsSync(join(i.dir, F1, 'stray.txt')), false);
  assert.equal(readFileSync(join(i.dir, F1, 'samplesheet.csv'), 'utf-8'), 'new');
  assert.ok(!record.files.some((f) => f.path.includes('/workspace/')));
});

test('a delivery path not ending in final is refused before anything is written', () => {
  const i = inputs();
  assert.throws(() => writeDeliveryTree({ ...i, finals: ['FungiDB/a1/rnaSeq/N/v/data'], record: {} }), /must end in "final"/);
  assert.equal(existsSync(i.dir), false);
});

test('deliveryHandoff is one rsync that keeps links, leaves server modes alone and leaves out the record', () => {
  assert.equal(deliveryHandoff({ dir: '/ws/delivery/PRJNA1', manualDelivery: { host: 'yew', root: '/m' } }),
    "Copy the delivery to the server; -l keeps the fromProvider links; permissions and directory times on the server are left alone:\n  rsync -rlt --omit-dir-times --exclude delivery.json '/ws/delivery/PRJNA1/' yew:'/m/'");
});

test('deliveryHandoff quotes paths, escaping embedded quotes', () => {
  assert.match(deliveryHandoff({ dir: "/ws/it's here", manualDelivery: { host: 'yew', root: '/m d' } }),
    / '\/ws\/it'\\''s here\/' yew:'\/m d\/'$/);
});

for (const suffix of ['.next', '.old']) {
  test(`a leftover ${suffix} is refused and nothing is deleted`, () => {
    const i = inputs();
    writeDeliveryTree({ ...i, record: {} });
    mkdirSync(`${i.dir}${suffix}/work/workspace`, { recursive: true });
    writeFileSync(`${i.dir}${suffix}/work/workspace/keep.bam`, 'bam');
    assert.throws(() => writeDeliveryTree({ ...i, record: {} }), /interrupted delivery/);
    assert.equal(readFileSync(`${i.dir}${suffix}/work/workspace/keep.bam`, 'utf-8'), 'bam');
    assert.ok(existsSync(join(i.dir, F1, 'samplesheet.csv')));
  });
}

test('a failed build leaves no .next and the existing tree untouched', () => {
  const i = inputs();
  writeDeliveryTree({ ...i, record: {} });
  writeFileSync(join(i.dir, 'FungiDB/a1/rnaSeq/N/v/workspace/keep.bam'), 'bam');
  assert.throws(() => writeDeliveryTree({ ...i, proposalDir: join(i.dir, 'missing'), record: {} }));
  assert.equal(existsSync(`${i.dir}.next`), false);
  assert.equal(readFileSync(join(i.dir, 'FungiDB/a1/rnaSeq/N/v/workspace/keep.bam'), 'utf-8'), 'bam');
  assert.ok(existsSync(join(i.dir, F1, 'samplesheet.csv')));
});

const WS1 = 'FungiDB/a1/rnaSeq/N/v/workspace';

function populatedThenMoved(newF1) {
  const i = inputs();
  writeDeliveryTree({ ...i, record: {} });
  writeFileSync(join(i.dir, WS1, 'hours-of-work.bam'), 'bam');
  const before = readFileSync(join(i.dir, 'delivery.json'), 'utf-8');
  const files = Object.fromEntries(Object.entries(i.files).map(([p, t]) => [p.replace(F1, newF1), t]));
  return { i, before, next: { ...i, finals: [newF1, F2], files, record: {} } };
}

test('a populated workspace/ at a path the delivery no longer uses (version change) is refused and nothing changes', () => {
  const { i, before, next } = populatedThenMoved('FungiDB/a1/rnaSeq/N/v2/final');
  assert.throws(() => writeDeliveryTree(next), { message: `${i.dir}/${WS1} holds preprocessing output but this delivery no longer uses that path; move it to ${i.dir}/FungiDB/a1/rnaSeq/N/v2/workspace or remove it, then re-run` });
  assert.equal(readFileSync(join(i.dir, WS1, 'hours-of-work.bam'), 'utf-8'), 'bam');
  assert.equal(readFileSync(join(i.dir, 'delivery.json'), 'utf-8'), before);
  assert.equal(existsSync(`${i.dir}.next`), false);
  assert.equal(existsSync(join(i.dir, 'FungiDB/a1/rnaSeq/N/v2')), false);
});

test('a populated workspace/ of a changed abbreviation is refused, pointing at the new workspace/', () => {
  const { i, before, next } = populatedThenMoved('FungiDB/a2/rnaSeq/N/v/final');
  assert.throws(() => writeDeliveryTree(next), { message: `${i.dir}/${WS1} holds preprocessing output but this delivery no longer uses that path; move it to the new workspace/ or remove it, then re-run` });
  assert.equal(readFileSync(join(i.dir, WS1, 'hours-of-work.bam'), 'utf-8'), 'bam');
  assert.equal(readFileSync(join(i.dir, 'delivery.json'), 'utf-8'), before);
});

test('a single-organism abbreviation change names its one new workspace/', () => {
  const i = inputs();
  const one = { ...i, finals: [F1], files: { [`${F1}/samplesheet.csv`]: 's1' } };
  writeDeliveryTree({ ...one, record: {} });
  writeFileSync(join(i.dir, WS1, 'x.bam'), 'bam');
  const F = 'FungiDB/a2/rnaSeq/N/v/final';
  assert.throws(() => writeDeliveryTree({ ...one, finals: [F], files: { [`${F}/samplesheet.csv`]: 's1' }, record: {} }),
    { message: `${i.dir}/${WS1} holds preprocessing output but this delivery no longer uses that path; move it to ${i.dir}/FungiDB/a2/rnaSeq/N/v/workspace or remove it, then re-run` });
});

for (const [change, F] of [['version', 'FungiDB/a1/rnaSeq/N/v2/final'], ['abbreviation', 'FungiDB/a2/rnaSeq/N/v/final']]) {
  test(`an empty workspace/ left by a ${change} change is dropped`, () => {
    const i = inputs();
    writeDeliveryTree({ ...i, record: {} });
    writeDeliveryTree({ ...i, finals: [F, F2], files: { [`${F}/samplesheet.csv`]: 's1' }, record: {} });
    assert.equal(existsSync(join(i.dir, WS1)), false);
    assert.ok(lstatSync(join(i.dir, F, '../workspace')).isDirectory());
  });
}

test('deliveryProblems names each entry whose directory or file the planned delivery lacks', () => {
  const locations = [
    { label: 'fasta_primary_genome_sequence GenBank (chromosome)', relative: 'P/o/genome/chromosome_GenBank_fasta/2017-03-09/final', file: null },
    { label: 'productNames GenBank', relative: 'P/o/function/GenBank_product_names/2017-03-09/final', file: 'products.txt' }
  ];
  assert.deepEqual(deliveryProblems(locations, {}), [
    'fasta_primary_genome_sequence GenBank (chromosome): P/o/genome/chromosome_GenBank_fasta/2017-03-09/final/ is missing',
    'productNames GenBank: P/o/function/GenBank_product_names/2017-03-09/final/products.txt is missing or empty'
  ]);
  assert.deepEqual(deliveryProblems(locations, {
    'P/o/genome/chromosome_GenBank_fasta/2017-03-09/final/genome.fasta': '>c1\nACGT\n',
    'P/o/function/GenBank_product_names/2017-03-09/final/products.txt': 'g1\tkinase\n'
  }), []);
  assert.deepEqual(deliveryProblems([locations[1]], { 'P/o/function/GenBank_product_names/2017-03-09/final/products.txt': '' }),
    ['productNames GenBank: P/o/function/GenBank_product_names/2017-03-09/final/products.txt is missing or empty']);
});

test('writeDeliveryTree copies source files beside text files and hashes them in the record', () => {
  const i = inputs();
  const src = mkdtempSync(join(tmpdir(), 'sources-'));
  writeFileSync(join(src, 'genome.fasta'), '>c1\nACGT\n');
  writeFileSync(join(src, 'genome.gff3'), '##gff-version 3\n');
  const sources = { [`${F1}/genome.fasta`]: join(src, 'genome.fasta'), [`${F1}/sub/genome.gff3`]: join(src, 'genome.gff3') };
  const { record } = writeDeliveryTree({ ...i, sources, record: { schemaVersion: 1 } });
  assert.equal(readFileSync(join(i.dir, F1, 'genome.fasta'), 'utf-8'), '>c1\nACGT\n');
  assert.equal(readFileSync(join(i.dir, F1, 'sub/genome.gff3'), 'utf-8'), '##gff-version 3\n');
  assert.equal(readFileSync(join(i.dir, F1, 'samplesheet.csv'), 'utf-8'), 's1');
  const listed = Object.fromEntries(record.files.map((f) => [f.path, f.sha256]));
  assert.equal(listed[`${F1}/genome.fasta`], createHash('sha256').update('>c1\nACGT\n').digest('hex'));
  writeFileSync(join(src, 'genome.fasta'), 'edited later');
  assert.equal(readFileSync(join(i.dir, F1, 'genome.fasta'), 'utf-8'), '>c1\nACGT\n');
});

test('a source that cannot be copied leaves no .next and the existing tree untouched', () => {
  const i = inputs();
  writeDeliveryTree({ ...i, record: { schemaVersion: 1 } });
  assert.throws(() => writeDeliveryTree({ ...i, sources: { [`${F1}/gone.fasta`]: join(tmpdir(), 'no-such-source-file') }, record: { schemaVersion: 1 } }), /ENOENT/);
  assert.equal(existsSync(`${i.dir}.next`), false);
  assert.equal(readFileSync(join(i.dir, F1, 'samplesheet.csv'), 'utf-8'), 's1');
});

test('a path given both as text and as a source is refused before anything is written', () => {
  const i = inputs();
  const src = mkdtempSync(join(tmpdir(), 'sources-'));
  writeFileSync(join(src, 'x'), 'x');
  assert.throws(() => writeDeliveryTree({ ...i, sources: { [`${F1}/samplesheet.csv`]: join(src, 'x') }, record: { schemaVersion: 1 } }),
    /given both as text and as a source file: FungiDB\/a1\/rnaSeq\/N\/v\/final\/samplesheet\.csv/);
  assert.equal(existsSync(i.dir), false);
  assert.equal(existsSync(`${i.dir}.next`), false);
});

test('deliveryProblems counts a non-empty source file as present', () => {
  const src = mkdtempSync(join(tmpdir(), 'sources-'));
  writeFileSync(join(src, 'full'), 'g1\tkinase\n');
  writeFileSync(join(src, 'empty'), '');
  const dirEntry = { label: 'fasta_primary_genome_sequence GenBank (chromosome)', relative: 'P/o/genome/c/v/final', file: null };
  const fileEntry = { label: 'productNames GenBank', relative: 'P/o/function/p/v/final', file: 'products.txt' };
  assert.deepEqual(deliveryProblems([dirEntry, fileEntry], {}, {
    'P/o/genome/c/v/final/genome.fasta': join(src, 'full'),
    'P/o/function/p/v/final/products.txt': join(src, 'full')
  }), []);
  assert.deepEqual(deliveryProblems([fileEntry], {}, { 'P/o/function/p/v/final/products.txt': join(src, 'empty') }),
    ['productNames GenBank: P/o/function/p/v/final/products.txt is missing or empty']);
});

const HOME = 'FungiDB/a1/rnaSeq/N/v/fromProvider';
const sha = (text) => createHash('sha256').update(text).digest('hex');
const handEdited = (abs) => `${abs} was edited or added by hand; rename it or move it out of workspace/, then re-run`;
const isLink = (abs) => `${abs} is a link; prepare-delivery writes only into real directories — replace it with a real directory (moving its contents), then re-run`;
const readRecord = (i) => readFileSync(join(i.dir, 'delivery.json'), 'utf-8');

function sourceFile(name, text) {
  const src = mkdtempSync(join(tmpdir(), 'source-'));
  writeFileSync(join(src, name), text);
  return join(src, name);
}

test('provided files go into the home fromProvider and are listed in files', () => {
  const i = inputs();
  const { record } = writeDeliveryTree({ ...i, provided: { 'ncbi/genomic.gff': sourceFile('genomic.gff', 'ncbi gff') }, record: {} });
  assert.equal(readFileSync(join(i.dir, HOME, 'ncbi/genomic.gff'), 'utf-8'), 'ncbi gff');
  assert.equal(readFileSync(join(i.dir, 'HostDB/h1/rnaSeq/N/v/fromProvider/ncbi/genomic.gff'), 'utf-8'), 'ncbi gff');
  assert.equal(readFileSync(join(i.dir, HOME, 'big.gff3'), 'utf-8'), 'gff');
  const listed = Object.fromEntries(record.files.map((f) => [f.path, f.sha256]));
  assert.equal(listed[`${HOME}/ncbi/genomic.gff`], sha('ncbi gff'));
});

test('a provided path colliding with the proposal copy or a staging file is refused before anything is written', () => {
  for (const [path, what] of [['PRJNA1/manifest.json', /fromProvider\/PRJNA1\/manifest\.json would collide with /], ['big.gff3', /fromProvider\/big\.gff3 would collide with /]]) {
    const i = inputs();
    assert.throws(() => writeDeliveryTree({ ...i, provided: { [path]: sourceFile('x', 'x') }, record: {} }), what);
    assert.equal(existsSync(i.dir), false);
    assert.equal(existsSync(`${i.dir}.next`), false);
    assert.equal(readFileSync(join(i.stagingDir, 'big.gff3'), 'utf-8'), 'gff');
  }
});

test('workspace files are written, recorded apart from files, and the schemaVersion is 2', () => {
  const i = inputs();
  const workspace = { [`${WS1}/sub/ids.tsv`]: { from: sourceFile('ids.tsv', 'a\tb\n') }, [`${WS1}/commands.md`]: { text: '# commands\n' } };
  const { record } = writeDeliveryTree({ ...i, workspace, record: { schemaVersion: DELIVERY_SCHEMA_VERSION } });
  assert.equal(DELIVERY_SCHEMA_VERSION, 2);
  assert.equal(record.schemaVersion, 2);
  assert.equal(readFileSync(join(i.dir, WS1, 'sub/ids.tsv'), 'utf-8'), 'a\tb\n');
  assert.equal(readFileSync(join(i.dir, WS1, 'commands.md'), 'utf-8'), '# commands\n');
  assert.deepEqual(record.workspace, [
    { path: `${WS1}/commands.md`, sha256: sha('# commands\n') },
    { path: `${WS1}/sub/ids.tsv`, sha256: sha('a\tb\n') }
  ]);
  assert.ok(!record.files.some((f) => f.path.includes('/workspace/')));
  assert.deepEqual(JSON.parse(readRecord(i)), record);
});

test('a re-run replaces the previous run\'s workspace files and removes those it no longer writes, keeping a person\'s file', () => {
  const i = inputs();
  writeDeliveryTree({ ...i, workspace: { [`${WS1}/a.txt`]: { text: 'v1' }, [`${WS1}/sub/b.txt`]: { text: 'v1' } }, record: {} });
  writeFileSync(join(i.dir, WS1, 'notes.txt'), 'mine');
  const { record } = writeDeliveryTree({ ...i, workspace: { [`${WS1}/a.txt`]: { text: 'v2' } }, record: {} });
  assert.equal(readFileSync(join(i.dir, WS1, 'a.txt'), 'utf-8'), 'v2');
  assert.equal(existsSync(join(i.dir, WS1, 'sub')), false);
  assert.equal(readFileSync(join(i.dir, WS1, 'notes.txt'), 'utf-8'), 'mine');
  assert.deepEqual(record.workspace, [{ path: `${WS1}/a.txt`, sha256: sha('v2') }]);
});

test('an edited pipeline file in workspace/ is refused, naming it, and nothing changes', () => {
  for (const nextWorkspace of [{ [`${WS1}/a.txt`]: { text: 'v2' } }, {}]) {
    const i = inputs();
    writeDeliveryTree({ ...i, workspace: { [`${WS1}/a.txt`]: { text: 'v1' }, [`${WS1}/b.txt`]: { text: 'v1' } }, record: {} });
    writeFileSync(join(i.dir, WS1, 'a.txt'), 'edited');
    const before = readRecord(i);
    assert.throws(() => assertDeliverable({ dir: i.dir, finals: i.finals, workspace: nextWorkspace }), { message: handEdited(join(i.dir, WS1, 'a.txt')) });
    assert.throws(() => writeDeliveryTree({ ...i, workspace: nextWorkspace, record: {} }), { message: handEdited(join(i.dir, WS1, 'a.txt')) });
    assert.equal(readFileSync(join(i.dir, WS1, 'a.txt'), 'utf-8'), 'edited');
    assert.equal(readFileSync(join(i.dir, WS1, 'b.txt'), 'utf-8'), 'v1');
    assert.equal(readRecord(i), before);
    assert.equal(existsSync(`${i.dir}.next`), false);
  }
});

test('a person\'s file at a path the pipeline now writes is refused unless its content is what would be written', () => {
  const i = inputs();
  writeDeliveryTree({ ...i, record: {} });
  writeFileSync(join(i.dir, WS1, 'a.txt'), 'mine');
  assert.throws(() => writeDeliveryTree({ ...i, workspace: { [`${WS1}/a.txt`]: { text: 'pipeline' } }, record: {} }), { message: handEdited(join(i.dir, WS1, 'a.txt')) });
  assert.equal(readFileSync(join(i.dir, WS1, 'a.txt'), 'utf-8'), 'mine');
  writeFileSync(join(i.dir, WS1, 'a.txt'), 'pipeline');
  const { record } = writeDeliveryTree({ ...i, workspace: { [`${WS1}/a.txt`]: { text: 'pipeline' } }, record: {} });
  assert.deepEqual(record.workspace, [{ path: `${WS1}/a.txt`, sha256: sha('pipeline') }]);
});

test('after a crash that wrote new workspace content under the old record, a re-run succeeds', () => {
  const i = inputs();
  writeDeliveryTree({ ...i, workspace: { [`${WS1}/a.txt`]: { text: 'v1' }, [`${WS1}/b.txt`]: { text: 'v1' }, [`${WS1}/c.txt`]: { text: 'v1' } }, record: {} });
  const workspace = { [`${WS1}/a.txt`]: { text: 'v2' }, [`${WS1}/b.txt`]: { text: 'v2' }, [`${WS1}/d.txt`]: { text: 'v2' } };
  writeFileSync(join(i.dir, WS1, 'a.txt'), 'v2');
  writeFileSync(join(i.dir, WS1, 'd.txt'), 'v2');
  rmSync(join(i.dir, WS1, 'c.txt'));
  const { record } = writeDeliveryTree({ ...i, workspace, record: {} });
  for (const name of ['a.txt', 'b.txt', 'd.txt']) assert.equal(readFileSync(join(i.dir, WS1, name), 'utf-8'), 'v2');
  assert.equal(existsSync(join(i.dir, WS1, 'c.txt')), false);
  assert.deepEqual(record.workspace.map((f) => f.path), ['a.txt', 'b.txt', 'd.txt'].map((n) => `${WS1}/${n}`));
});

test('a leftover .part beside a workspace file the run replaces is refused, never overwritten', () => {
  const i = inputs();
  writeDeliveryTree({ ...i, workspace: { [`${WS1}/a.txt`]: { text: 'v1' } }, record: {} });
  writeFileSync(join(i.dir, WS1, 'a.txt.part'), 'half');
  assert.throws(() => writeDeliveryTree({ ...i, workspace: { [`${WS1}/a.txt`]: { text: 'v2' } }, record: {} }),
    { message: `${join(i.dir, WS1, 'a.txt')}.part is left from an interrupted delivery or was added by hand; if it is yours, rename or move it; if it is left from an interrupted delivery, remove it; then re-run` });
  assert.equal(readFileSync(join(i.dir, WS1, 'a.txt.part'), 'utf-8'), 'half');
  assert.equal(readFileSync(join(i.dir, WS1, 'a.txt'), 'utf-8'), 'v1');
});

test('a workspace no longer used, holding only the previous run\'s unchanged files, is removed', () => {
  const i = inputs();
  writeDeliveryTree({ ...i, workspace: { [`${WS1}/a.txt`]: { text: 'v1' }, [`${WS1}/sub/b.txt`]: { text: 'v1' } }, record: {} });
  const F = 'FungiDB/a1/rnaSeq/N/v2/final';
  const { record } = writeDeliveryTree({ ...i, finals: [F, F2], files: { [`${F}/samplesheet.csv`]: 's1' }, workspace: { 'FungiDB/a1/rnaSeq/N/v2/workspace/a.txt': { text: 'v1' } }, record: {} });
  assert.equal(existsSync(join(i.dir, WS1)), false);
  assert.equal(readFileSync(join(i.dir, 'FungiDB/a1/rnaSeq/N/v2/workspace/a.txt'), 'utf-8'), 'v1');
  assert.deepEqual(record.workspace.map((f) => f.path), ['FungiDB/a1/rnaSeq/N/v2/workspace/a.txt']);
});

test('a workspace no longer used, holding a person\'s file, is refused as before', () => {
  const i = inputs();
  writeDeliveryTree({ ...i, workspace: { [`${WS1}/a.txt`]: { text: 'v1' } }, record: {} });
  writeFileSync(join(i.dir, WS1, 'hours-of-work.bam'), 'bam');
  const before = readRecord(i);
  const F = 'FungiDB/a1/rnaSeq/N/v2/final';
  assert.throws(() => writeDeliveryTree({ ...i, finals: [F, F2], files: { [`${F}/samplesheet.csv`]: 's1' }, record: {} }),
    { message: `${i.dir}/${WS1} holds preprocessing output but this delivery no longer uses that path; move it to ${i.dir}/FungiDB/a1/rnaSeq/N/v2/workspace or remove it, then re-run` });
  assert.equal(readFileSync(join(i.dir, WS1, 'a.txt'), 'utf-8'), 'v1');
  assert.equal(readFileSync(join(i.dir, WS1, 'hours-of-work.bam'), 'utf-8'), 'bam');
  assert.equal(readRecord(i), before);
});

test('a version 1 delivery.json is read as having written no workspace files', () => {
  const i = inputs();
  writeDeliveryTree({ ...i, record: { schemaVersion: 1 } });
  writeFileSync(join(i.dir, WS1, 'a.txt'), 'v1');
  writeFileSync(join(i.dir, 'delivery.json'), JSON.stringify({ schemaVersion: 1, files: [] }));
  assert.throws(() => writeDeliveryTree({ ...i, workspace: { [`${WS1}/a.txt`]: { text: 'v2' } }, record: {} }), { message: handEdited(join(i.dir, WS1, 'a.txt')) });
  const { record } = writeDeliveryTree({ ...i, record: {} });
  assert.equal(readFileSync(join(i.dir, WS1, 'a.txt'), 'utf-8'), 'v1');
  assert.deepEqual(record.workspace, []);
});

/** A delivery whose workspace/, or workspace/sub, was replaced by a link to an outside directory holding a person's file. */
function linkedWorkspace(at) {
  const i = inputs();
  writeDeliveryTree({ ...i, record: {} });
  const outside = mkdtempSync(join(tmpdir(), 'outside-'));
  writeFileSync(join(outside, 'a.txt'), 'theirs');
  if (at === WS1) rmSync(join(i.dir, WS1), { recursive: true });
  else mkdirSync(join(i.dir, WS1), { recursive: true });
  symlinkSync(outside, join(i.dir, at));
  return { i, outside };
}

for (const at of [WS1, `${WS1}/sub`]) {
  test(`a link at ${at === WS1 ? 'workspace/' : 'a subdirectory of workspace/'} on a written path is refused as a link, and its target is untouched`, () => {
    const { i, outside } = linkedWorkspace(at);
    const name = at === WS1 ? 'a.txt' : 'sub/a.txt';
    const workspace = { [`${WS1}/${name}`]: { text: 'pipeline' } };
    const before = readRecord(i);
    assert.throws(() => assertDeliverable({ dir: i.dir, finals: i.finals, workspace }), { message: isLink(join(i.dir, at)) });
    assert.throws(() => writeDeliveryTree({ ...i, workspace, record: {} }), { message: isLink(join(i.dir, at)) });
    assert.equal(readFileSync(join(outside, 'a.txt'), 'utf-8'), 'theirs');
    assert.deepEqual(readdirSync(outside), ['a.txt']);
    assert.equal(readRecord(i), before);
    assert.equal(existsSync(`${i.dir}.next`), false);
  });
}

test('a regular file where a written path needs a directory is refused as added by hand', () => {
  const i = inputs();
  writeDeliveryTree({ ...i, record: {} });
  writeFileSync(join(i.dir, WS1, 'sub'), 'mine');
  assert.throws(() => writeDeliveryTree({ ...i, workspace: { [`${WS1}/sub/a.txt`]: { text: 'pipeline' } }, record: {} }), { message: handEdited(join(i.dir, WS1, 'sub')) });
  assert.equal(readFileSync(join(i.dir, WS1, 'sub'), 'utf-8'), 'mine');
});

test('a build failing after workspace/ was updated in place says so and asks for a re-run before copying', () => {
  const i = inputs();
  writeDeliveryTree({ ...i, workspace: { [`${WS1}/a.txt`]: { text: 'v1' } }, record: {} });
  const gone = join(tmpdir(), 'no-such-source-file');
  assert.throws(() => writeDeliveryTree({ ...i, sources: { [`${F1}/gone.fasta`]: gone }, workspace: { [`${WS1}/a.txt`]: { text: 'v2' } }, record: {} }),
    (err) => {
      assert.ok(err.message.startsWith(`Building ${i.dir}.next failed after workspace/ files in ${i.dir} were already updated in place: ENOENT`), err.message);
      assert.match(err.message, /; fix the cause, then re-run prepare-delivery before copying the delivery to the server$/);
      return true;
    });
  assert.equal(readFileSync(join(i.dir, WS1, 'a.txt'), 'utf-8'), 'v2');
  assert.equal(existsSync(`${i.dir}.next`), false);
});

test('writeDeliveryTree returns the workspace files it wrote and those it removed', () => {
  const i = inputs();
  const first = writeDeliveryTree({ ...i, workspace: { [`${WS1}/a.txt`]: { text: 'v1' }, [`${WS1}/sub/b.txt`]: { text: 'v1' }, [`${WS1}/c.txt`]: { text: 'v1' } }, record: {} });
  assert.deepEqual(first.written, [`${WS1}/a.txt`, `${WS1}/c.txt`, `${WS1}/sub/b.txt`]);
  assert.deepEqual(first.removed, []);
  const second = writeDeliveryTree({ ...i, workspace: { [`${WS1}/a.txt`]: { text: 'v2' }, [`${WS1}/c.txt`]: { text: 'v1' } }, record: {} });
  assert.deepEqual(second.written, [`${WS1}/a.txt`]);
  assert.deepEqual(second.removed, [`${WS1}/sub/b.txt`]);
  assert.equal(Object.hasOwn(JSON.parse(readRecord(i)), 'removed'), false);
});

test('the files of a workspace no longer used are listed as removed', () => {
  const i = inputs();
  writeDeliveryTree({ ...i, workspace: { [`${WS1}/a.txt`]: { text: 'v1' } }, record: {} });
  const F = 'FungiDB/a1/rnaSeq/N/v2/final';
  const { removed } = writeDeliveryTree({ ...i, finals: [F, F2], files: { [`${F}/samplesheet.csv`]: 's1' }, record: {} });
  assert.deepEqual(removed, [`${WS1}/a.txt`]);
});
