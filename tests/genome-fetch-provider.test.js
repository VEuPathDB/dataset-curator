import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { annotationSourceOf, assemblyDirUrl, readChecksums, runFetch, verifyFetch } from '../shared/scripts/genome/commands/fetch.js';
import { PipelineError, sha256 } from '../shared/scripts/genome/workdir.js';
import { FIXED_NOW, stubNcbi, tempDir, TINY_ACCESSION, TINY_ASSEMBLY, TINY_GFF, tinyFiles } from './genome-helpers.js';

const NCBI_GFF = `${TINY_ASSEMBLY}_genomic.gff.gz`;
const SOURCE = 'yew:/veupath/dataStaging/X/genome.gff';
const md5 = (text) => createHash('md5').update(text).digest('hex');

function withoutNcbiGff() {
  const files = tinyFiles();
  delete files[NCBI_GFF];
  return files;
}

function providerFile(text = TINY_GFF, name = 'genome.gff') {
  const dir = tempDir('provider-');
  writeFileSync(join(dir, name), text);
  return join(dir, name);
}

const fetchProvider = (workDir, provider, files = withoutNcbiGff()) =>
  runFetch({ workDir, accession: TINY_ACCESSION, provider, fetchBytes: stubNcbi(TINY_ACCESSION, TINY_ASSEMBLY, files).fetchBytes, now: FIXED_NOW });

test('a provider GFF is copied into fetch/ and recorded with its source; NCBI gives the rest', async () => {
  const workDir = tempDir('fetch-');
  const record = await fetchProvider(workDir, { gff: providerFile(), source: SOURCE, name: 'Lab', version: 'v1' });
  assert.deepEqual(record.annotation, { source: 'provider', provider: 'Lab', version: 'v1' });
  assert.deepEqual(record.files.gff, { name: 'genome.gff', origin: 'provider', source: SOURCE, url: null, sha256: sha256(TINY_GFF) });
  assert.equal(readFileSync(join(workDir, 'fetch/genome.gff'), 'utf-8'), TINY_GFF);
  assert.ok(record.files.fasta.url.startsWith(assemblyDirUrl(TINY_ACCESSION)));
  assert.deepEqual(Object.keys(record.files), ['gff', 'fasta', 'report', 'protein']);
  assert.equal(record.ncbiGffIgnored, undefined);
  const verified = verifyFetch(workDir, 'survey');
  assert.equal(verified.paths.gff, join(workDir, 'fetch/genome.gff'));
  assert.equal(annotationSourceOf(verified.record), 'provider');
});

test('a provider GFF already in fetch/ is adopted where it is', async () => {
  const workDir = tempDir('fetch-');
  mkdirSync(join(workDir, 'fetch'), { recursive: true });
  writeFileSync(join(workDir, 'fetch/genome.gff'), TINY_GFF);
  const record = await fetchProvider(workDir, { gff: join(workDir, 'fetch/genome.gff'), source: SOURCE, name: 'Lab', version: 'v1' });
  assert.equal(record.files.gff.sha256, sha256(TINY_GFF));
  assert.equal(existsSync(join(workDir, 'fetch/genome.gff.part')), false);
});

test('a remote provider path is refused with the rsync to run', async () => {
  await assert.rejects(fetchProvider(tempDir('fetch-'), { gff: SOURCE, source: SOURCE, name: 'Lab', version: 'v1' }),
    (e) => e instanceof PipelineError && /remote path/.test(e.problem) && /rsync -av yew:/.test(e.next));
});

test('provider options without --providerGff are refused', async () => {
  await assert.rejects(fetchProvider(tempDir('fetch-'), { source: SOURCE, name: 'Lab', version: 'v1' }), /--providerGff: is required with the other/);
});

test('NCBI also having a GFF is recorded as ignored, not downloaded', async () => {
  const files = tinyFiles();
  const ncbi = stubNcbi(TINY_ACCESSION, TINY_ASSEMBLY, files);
  const listing = `${assemblyDirUrl(TINY_ACCESSION)}${TINY_ASSEMBLY}/`;
  const fetchBytes = async (url) => (url === listing ? Buffer.from(`<a href="${NCBI_GFF}">x</a>`) : ncbi.fetchBytes(url));
  const workDir = tempDir('fetch-');
  const record = await runFetch({ workDir, accession: TINY_ACCESSION, provider: { gff: providerFile(), source: SOURCE, name: 'Lab', version: 'v1' }, fetchBytes, now: FIXED_NOW });
  assert.equal(record.ncbiGffIgnored, `${listing}${NCBI_GFF}`);
  assert.ok(!ncbi.requests.some((u) => u.endsWith(NCBI_GFF)));
});

test('checksums: a match records the md5, a mismatch or a missing line is refused', async () => {
  const gff = providerFile();
  const sums = join(tempDir('sums-'), 'MD5SUMS');
  writeFileSync(sums, `${md5(TINY_GFF)}  ./genome.gff\n${md5('x')}  function/products.txt\n`);
  assert.deepEqual(readChecksums(sums), { 'genome.gff': md5(TINY_GFF), 'products.txt': md5('x') });
  const record = await fetchProvider(tempDir('fetch-'), { gff, source: SOURCE, name: 'Lab', version: 'v1', checksums: sums });
  assert.equal(record.files.gff.md5, md5(TINY_GFF));
  writeFileSync(sums, `${md5('other')}  genome.gff\n`);
  await assert.rejects(fetchProvider(tempDir('fetch-'), { gff, source: SOURCE, name: 'Lab', version: 'v1', checksums: sums }), /differs from the checksums file/);
  writeFileSync(sums, `${md5('other')}  other.gff\n`);
  await assert.rejects(fetchProvider(tempDir('fetch-'), { gff, source: SOURCE, name: 'Lab', version: 'v1', checksums: sums }), /not listed in the checksums file/);
});

test('a re-run keeps the record; another provider file, or a switch of source, is refused', async () => {
  const workDir = tempDir('fetch-');
  const gff = providerFile();
  const first = await fetchProvider(workDir, { gff, source: SOURCE, name: 'Lab', version: 'v1' });
  assert.deepEqual(await fetchProvider(workDir, { gff, source: SOURCE, name: 'Lab', version: 'v1' }), first);
  await assert.rejects(fetchProvider(workDir, { gff: providerFile(`${TINY_GFF}# changed\n`), source: SOURCE, name: 'Lab', version: 'v1' }), /differs from the gff fetch\.json recorded/);
  await assert.rejects(fetchProvider(workDir, null, tinyFiles()), /holds provider annotation, not genbank/);
});

test('a GenBank work area refuses a provider GFF', async () => {
  const workDir = tempDir('fetch-');
  await fetchProvider(workDir, null, tinyFiles());
  await assert.rejects(fetchProvider(workDir, { gff: providerFile(), source: SOURCE, name: 'Lab', version: 'v1' }, tinyFiles()), /holds genbank annotation, not provider/);
});

test('a provider protein FASTA is recorded as the provider\'s; a re-run without it is refused', async () => {
  const workDir = tempDir('fetch-');
  const protein = providerFile('>p1\nMA\n', 'proteins.faa');
  const record = await fetchProvider(workDir, { gff: providerFile(), source: SOURCE, name: 'Lab', version: 'v1', protein });
  assert.equal(record.files.protein.origin, 'provider');
  assert.equal(record.files.protein.name, 'proteins.faa');
  await assert.rejects(fetchProvider(workDir, { gff: providerFile(), source: SOURCE, name: 'Lab', version: 'v1' }), /pass --providerProtein proteins\.faa again/);
});

test('a provider GFF needs the provider name and version, and a re-run must name the same', async () => {
  const workDir = tempDir('fetch-');
  const gff = providerFile();
  await assert.rejects(fetchProvider(workDir, { gff, source: SOURCE }), /needs --providerName and --providerVersion/);
  await fetchProvider(workDir, { gff, source: SOURCE, name: 'Lab', version: 'v1' });
  await assert.rejects(fetchProvider(workDir, { gff, source: SOURCE, name: 'Lab', version: 'v2' }), /records provider Lab v1, not Lab v2/);
});

test('a re-run with the same file and a new source records the new source', async () => {
  const workDir = tempDir('fetch-');
  const gff = providerFile();
  await fetchProvider(workDir, { gff, source: SOURCE, name: 'Lab', version: 'v1' });
  const moved = 'yew:/veupath/dataStaging/Y/genome.gff';
  const record = await fetchProvider(workDir, { gff, source: moved, name: 'Lab', version: 'v1' });
  assert.equal(record.files.gff.source, moved);
  assert.equal(record.files.gff.sha256, sha256(TINY_GFF));
});

const ZENODO = 'https://zenodo.org/records/1/files';
/** NCBI's stub plus provider files served at their URLs; `served` counts each URL's downloads. */
function withDownloads(urls, files = withoutNcbiGff()) {
  const ncbi = stubNcbi(TINY_ACCESSION, TINY_ASSEMBLY, files);
  const served = new Map();
  const fetchBytes = async (url) => {
    if (!Object.hasOwn(urls, url)) return ncbi.fetchBytes(url);
    served.set(url, (served.get(url) ?? 0) + 1);
    return urls[url] === null ? null : Buffer.from(urls[url]);
  };
  return { fetchBytes, served };
}
const fetchDownload = (workDir, provider, stub) => runFetch({ workDir, accession: TINY_ACCESSION, provider, fetchBytes: stub.fetchBytes, now: FIXED_NOW });

test('a provider GFF and protein given by URL are downloaded and recorded with the URL as source and their md5', async () => {
  const workDir = tempDir('fetch-');
  const gffUrl = `${ZENODO}/genome.gff3`;
  const proteinUrl = `${ZENODO}/proteins.fasta`;
  const stub = withDownloads({ [gffUrl]: TINY_GFF, [proteinUrl]: '>p\nMK\n' });
  const record = await fetchDownload(workDir, { gff: gffUrl, name: 'Lab', version: 'v1', protein: proteinUrl }, stub);
  assert.deepEqual(record.files.gff, { name: 'genome.gff3', origin: 'provider', source: gffUrl, url: gffUrl, sha256: sha256(TINY_GFF), md5: md5(TINY_GFF) });
  assert.deepEqual(record.files.protein, { name: 'proteins.fasta', origin: 'provider', source: proteinUrl, url: proteinUrl, sha256: sha256('>p\nMK\n'), md5: md5('>p\nMK\n') });
  assert.equal(readFileSync(join(workDir, 'fetch/genome.gff3'), 'utf-8'), TINY_GFF);
  await fetchDownload(workDir, { gff: gffUrl, name: 'Lab', version: 'v1', protein: proteinUrl }, stub);
  assert.deepEqual([stub.served.get(gffUrl), stub.served.get(proteinUrl)], [1, 1]);
});

test('a downloaded file is checked against --providerChecksums', async () => {
  const workDir = tempDir('fetch-');
  const gffUrl = `${ZENODO}/genome.gff3`;
  const sums = providerFile(`${'0'.repeat(32)}  genome.gff3\n`, 'MD5SUMS');
  await assert.rejects(fetchDownload(workDir, { gff: gffUrl, name: 'Lab', version: 'v1', checksums: sums }, withDownloads({ [gffUrl]: TINY_GFF })),
    (e) => e instanceof PipelineError && /md5 .* differs from the checksums file/.test(e.problem));
});

test('a URL giving a landing page, nothing or no file name is refused', async () => {
  const cases = [
    [`${ZENODO}/genome.gff3`, '<!DOCTYPE html><html><body>Zenodo</body></html>', /HTML page or nothing/],
    [`${ZENODO}/genome.gff3`, null, /not found/],
    ['https://zenodo.org/records/1/', TINY_GFF, /unusable file name/]
  ];
  for (const [url, body, problem] of cases) {
    await assert.rejects(fetchDownload(tempDir('fetch-'), { gff: url, name: 'Lab', version: 'v1' }, withDownloads({ [url]: body })),
      (e) => e instanceof PipelineError && problem.test(e.problem), url);
  }
});

test('a downloaded GFF takes its URL as source; another --providerSource is refused', async () => {
  const gffUrl = `${ZENODO}/genome.gff3`;
  await assert.rejects(fetchDownload(tempDir('fetch-'), { gff: gffUrl, source: SOURCE, name: 'Lab', version: 'v1' }, withDownloads({ [gffUrl]: TINY_GFF })),
    (e) => e instanceof PipelineError && e.file === '--providerSource');
  const record = await fetchDownload(tempDir('fetch-'), { gff: gffUrl, source: gffUrl, name: 'Lab', version: 'v1' }, withDownloads({ [gffUrl]: TINY_GFF }));
  assert.equal(record.files.gff.source, gffUrl);
});

test('re-fetching a copied provider file by its URL records the URL', async () => {
  const workDir = tempDir('fetch-');
  const gffUrl = `${ZENODO}/genome.gff3`;
  await fetchProvider(workDir, { gff: providerFile(TINY_GFF, 'genome.gff3'), source: SOURCE, name: 'Lab', version: 'v1' });
  const record = await fetchDownload(workDir, { gff: gffUrl, name: 'Lab', version: 'v1' }, withDownloads({ [gffUrl]: TINY_GFF }));
  assert.deepEqual([record.files.gff.source, record.files.gff.url], [gffUrl, gffUrl]);
});
