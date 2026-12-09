import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { assemblyDirUrl, runFetch, verifyFetch } from '../shared/scripts/genome/commands/fetch.js';
import { inputsOf } from '../shared/scripts/genome/commands/inputs.js';
import { PipelineError, sha256 } from '../shared/scripts/genome/workdir.js';
import { FIXED_NOW, fetchedWorkDir, stubNcbi, tempDir, TINY_ACCESSION, TINY_ASSEMBLY, TINY_GFF, TINY_REPORT, tinyFiles } from './genome-helpers.js';

const REPORT = `${TINY_ASSEMBLY}_assembly_report.txt`;
const GFF = `${TINY_ASSEMBLY}_genomic.gff.gz`;
const PROTEIN = `${TINY_ASSEMBLY}_protein.faa.gz`;
const PROTEIN_BODY = gzipSync('>XP_000001.1 hypothetical protein\nMKV*\n');
const withProtein = (body = PROTEIN_BODY) => ({ ...tinyFiles(), [PROTEIN]: body });
const fetchWith = (workDir, files, now = FIXED_NOW) =>
  runFetch({ workDir, accession: TINY_ACCESSION, fetchBytes: stubNcbi(TINY_ACCESSION, TINY_ASSEMBLY, files).fetchBytes, now });
const dropProteinKey = (workDir) => {
  const path = join(workDir, 'fetch', 'fetch.json');
  const record = JSON.parse(readFileSync(path, 'utf-8'));
  const { protein, ...files } = record.files;
  writeFileSync(path, JSON.stringify({ ...record, files }));
  return { ...record, files };
};

test('assemblyDirUrl splits the accession digits the way NCBI FTP does', () => {
  assert.equal(assemblyDirUrl('GCA_000091225.2'), 'https://ftp.ncbi.nlm.nih.gov/genomes/all/GCA/000/091/225/');
  assert.equal(assemblyDirUrl('GCF_000002765.6'), 'https://ftp.ncbi.nlm.nih.gov/genomes/all/GCF/000/002/765/');
  assert.throws(() => assemblyDirUrl('PRJNA13833'), (e) => e instanceof PipelineError && /^fetch: PRJNA13833: is not an NCBI assembly accession/.test(e.message));
});

const listing = (...names) => async () => Buffer.from(names.map((n) => `<a href="${n}/">${n}/</a>`).join('\n'));

test('network errors become PipelineErrors naming the URL', async () => {
  const dirUrl = assemblyDirUrl(TINY_ACCESSION);
  await assert.rejects(runFetch({ workDir: tempDir('fetch-'), accession: TINY_ACCESSION, fetchBytes: async () => { throw new Error('ECONNRESET'); } }),
    (e) => e instanceof PipelineError && e.file === dirUrl && /download failed: ECONNRESET/.test(e.problem) && /retry fetch/.test(e.next));
});

test('a listing with two matching directories or an unsafe name is an error', async () => {
  const run = (...names) => runFetch({ workDir: tempDir('fetch-'), accession: TINY_ACCESSION, fetchBytes: listing(...names) });
  await assert.rejects(run(`${TINY_ASSEMBLY}`, `${TINY_ACCESSION}_OTHER`), /lists more than one assembly directory for GCA_000000001\.1: /);
  await assert.rejects(run(`${TINY_ACCESSION}_a b`), /unusable assembly directory name/);
});

test('a downloaded .gz that is empty or not gzip is refused and leaves no file behind', async () => {
  const bad = tinyFiles();
  bad[GFF] = Buffer.from('<html>error page</html>');
  const workDir = tempDir('fetch-');
  await assert.rejects(runFetch({ workDir, accession: TINY_ACCESSION, fetchBytes: stubNcbi(TINY_ACCESSION, TINY_ASSEMBLY, bad).fetchBytes }),
    (e) => e instanceof PipelineError && e.file.endsWith(GFF) && /empty or not a gzip file/.test(e.problem));
  bad[GFF] = Buffer.alloc(0);
  await assert.rejects(runFetch({ workDir, accession: TINY_ACCESSION, fetchBytes: stubNcbi(TINY_ACCESSION, TINY_ASSEMBLY, bad).fetchBytes }), /empty or not a gzip file/);
  assert.equal(existsSync(join(workDir, 'fetch', GFF)), false);
});

test('downloads and fetch.json are written atomically, leaving no .part files', async () => {
  const workDir = await fetchedWorkDir();
  assert.deepEqual(readdirSync(join(workDir, 'fetch')).filter((n) => n.endsWith('.part')), []);
});

test('a corrupt fetch.json is a PipelineError telling the curator to delete it', async () => {
  const workDir = await fetchedWorkDir();
  writeFileSync(join(workDir, 'fetch/fetch.json'), '{not json');
  await assert.rejects(runFetch({ workDir, accession: TINY_ACCESSION, fetchBytes: stubNcbi(TINY_ACCESSION, TINY_ASSEMBLY, tinyFiles()).fetchBytes }),
    (e) => e instanceof PipelineError && /is not JSON/.test(e.problem) && /delete fetch\/fetch\.json/.test(e.next));
});

test('fetch downloads the GFF, FASTA and report and records each sha256', async () => {
  const workDir = tempDir('fetch-');
  const ncbi = stubNcbi(TINY_ACCESSION, TINY_ASSEMBLY, tinyFiles());
  const record = await runFetch({ workDir, accession: TINY_ACCESSION, fetchBytes: ncbi.fetchBytes, now: FIXED_NOW });
  assert.equal(record.accession, TINY_ACCESSION);
  assert.equal(record.assembly, TINY_ASSEMBLY);
  assert.equal(record.fetchedAt, FIXED_NOW());
  assert.deepEqual(Object.keys(record.files), ['gff', 'fasta', 'report', 'protein']);
  assert.equal(record.files.gff.url, `${assemblyDirUrl(TINY_ACCESSION)}${TINY_ASSEMBLY}/${GFF}`);
  assert.equal(record.files.report.sha256, sha256(TINY_REPORT));
  assert.equal(readFileSync(join(workDir, 'fetch', REPORT), 'utf-8'), TINY_REPORT);
  assert.deepEqual(JSON.parse(readFileSync(join(workDir, 'fetch/fetch.json'), 'utf-8')), record);
  assert.ok(ncbi.requests.every((url) => url.startsWith('https://ftp.ncbi.nlm.nih.gov/genomes/all/GCA/000/000/001/')));
});

test('a re-run reuses local files and keeps the first record', async () => {
  const workDir = await fetchedWorkDir();
  const before = statSync(join(workDir, 'fetch', GFF)).mtimeMs;
  const record = await runFetch({ workDir, accession: TINY_ACCESSION, fetchBytes: stubNcbi(TINY_ACCESSION, TINY_ASSEMBLY, tinyFiles()).fetchBytes, now: () => 'later' });
  assert.equal(record.fetchedAt, FIXED_NOW());
  assert.equal(statSync(join(workDir, 'fetch', GFF)).mtimeMs, before);
});

test('a remote file that drifted from fetch.json is an error naming the file', async () => {
  const workDir = await fetchedWorkDir();
  const drifted = stubNcbi(TINY_ACCESSION, TINY_ASSEMBLY, tinyFiles({ gff: TINY_GFF.replace('U4 snRNA', 'U6 snRNA') }));
  await assert.rejects(runFetch({ workDir, accession: TINY_ACCESSION, fetchBytes: drifted.fetchBytes }),
    (e) => e instanceof PipelineError && e.file === GFF && /NCBI's copy changed since 2026-11-04T00:00:00\.000Z/.test(e.problem));
});

test('an assembly with no annotation GFF is an error', async () => {
  const files = tinyFiles();
  delete files[GFF];
  await assert.rejects(runFetch({ workDir: tempDir('fetch-'), accession: TINY_ACCESSION, fetchBytes: stubNcbi(TINY_ACCESSION, TINY_ASSEMBLY, files).fetchBytes }),
    /fetch: .*genomic\.gff\.gz: GCA_000000001\.1 has no annotation GFF/);
});

test('an accession NCBI does not list is an error', async () => {
  await assert.rejects(runFetch({ workDir: tempDir('fetch-'), accession: 'GCA_000000009.1', fetchBytes: stubNcbi(TINY_ACCESSION, TINY_ASSEMBLY, tinyFiles()).fetchBytes }),
    /fetch: https:\/\/ftp\.ncbi\.nlm\.nih\.gov\/genomes\/all\/GCA\/000\/000\/009\/: lists no assembly directory for GCA_000000009\.1/);
});

test('verifyFetch returns the record and paths, and refuses a local file changed after fetch', async () => {
  const workDir = await fetchedWorkDir();
  const { record, paths } = verifyFetch(workDir, 'survey');
  assert.equal(record.assembly, TINY_ASSEMBLY);
  assert.equal(paths.report, join(workDir, 'fetch', REPORT));
  writeFileSync(join(workDir, 'fetch', REPORT), 'edited');
  assert.throws(() => verifyFetch(workDir, 'survey'), /^PipelineError: survey: .*assembly_report\.txt: does not match fetch\/fetch\.json\nNext: delete it and run fetch again$/);
  assert.throws(() => verifyFetch(tempDir('empty-'), 'build'), /fetch\.json: is missing\nNext: run fetch <assemblyAccession> first/);
});

test('verifyFetch refuses a hand-edited fetch.json missing a file role, naming the record', async () => {
  const workDir = await fetchedWorkDir();
  const path = join(workDir, 'fetch', 'fetch.json');
  const record = JSON.parse(readFileSync(path, 'utf-8'));
  const { fasta, ...files } = record.files;
  writeFileSync(path, JSON.stringify({ ...record, files: { ...files, gff: { ...files.gff, name: '../x' } } }));
  assert.throws(() => verifyFetch(workDir, 'survey'), (e) => e instanceof PipelineError && e.file === path
    && e.problem === 'is incomplete: no files.gff name and sha256, files.fasta name and sha256' && /delete fetch\/fetch\.json and run fetch again/.test(e.next));
  writeFileSync(path, '[]');
  assert.throws(() => verifyFetch(workDir, 'build'), /fetch\.json: is incomplete: no accession, files\.gff/);
});

test('fetch downloads protein.faa.gz when NCBI has it and records it', async () => {
  const workDir = tempDir('fetch-');
  const record = await fetchWith(workDir, withProtein());
  assert.equal(record.files.protein.name, PROTEIN);
  assert.equal(record.files.protein.sha256, sha256(PROTEIN_BODY));
  assert.deepEqual(readFileSync(join(workDir, 'fetch', PROTEIN)), PROTEIN_BODY);
  const { paths, proteinUnknown } = verifyFetch(workDir, 'survey');
  assert.equal(paths.protein, join(workDir, 'fetch', PROTEIN));
  assert.equal(proteinUnknown, false);
});

test('an assembly without protein.faa.gz records protein as null and fetch succeeds', async () => {
  const workDir = tempDir('fetch-');
  const record = await fetchWith(workDir, tinyFiles());
  assert.equal(record.files.protein, null);
  assert.equal(JSON.parse(readFileSync(join(workDir, 'fetch/fetch.json'), 'utf-8')).files.protein, null);
  const { paths, proteinUnknown } = verifyFetch(workDir, 'survey');
  assert.equal(paths.protein, null);
  assert.equal(proteinUnknown, false);
});

test('a protein file that is empty or not gzip is refused', async () => {
  const workDir = tempDir('fetch-');
  await assert.rejects(fetchWith(workDir, withProtein(Buffer.from('<html>error page</html>'))),
    (e) => e instanceof PipelineError && e.file.endsWith(PROTEIN) && /empty or not a gzip file/.test(e.problem));
  await assert.rejects(fetchWith(workDir, withProtein(Buffer.alloc(0))), /empty or not a gzip file/);
  assert.equal(existsSync(join(workDir, 'fetch', PROTEIN)), false);
});

test('a re-run on a fetch.json without a protein key adds it, keeping fetchedAt and the other files', async () => {
  const workDir = await fetchedWorkDir();
  const old = dropProteinKey(workDir);
  const record = await fetchWith(workDir, withProtein(), () => 'later');
  assert.equal(record.fetchedAt, FIXED_NOW());
  assert.deepEqual(record.files, { ...old.files, protein: { name: PROTEIN, url: `${assemblyDirUrl(TINY_ACCESSION)}${TINY_ASSEMBLY}/${PROTEIN}`, sha256: sha256(PROTEIN_BODY) } });
  assert.deepEqual(JSON.parse(readFileSync(join(workDir, 'fetch/fetch.json'), 'utf-8')), record);
});

test('a protein file that appears after fetch recorded none is drift', async () => {
  const workDir = await fetchedWorkDir();
  await assert.rejects(fetchWith(workDir, withProtein()),
    (e) => e instanceof PipelineError && e.file === PROTEIN && /changed since .* \(sha256 none → [0-9a-f]{64}\)/.test(e.problem));
});

test('verifyFetch on a fetch.json without a protein key gives no protein path and proteinUnknown', async () => {
  const workDir = await fetchedWorkDir();
  dropProteinKey(workDir);
  const { paths, proteinUnknown } = verifyFetch(workDir, 'survey');
  assert.equal(paths.protein, null);
  assert.equal(proteinUnknown, true);
});

test('inputsOf leaves out a null protein', () => {
  const gff = { name: GFF, url: 'u', sha256: 'abc' };
  assert.deepEqual(inputsOf({ files: { gff, protein: null } }), { gff: { name: GFF, sha256: 'abc' } });
});
