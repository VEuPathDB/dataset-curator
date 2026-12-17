import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  fetchRepositoryMetadata, fetchRepositoryRecord, repositoryUrl, assertRepositoryAccession
} from '../shared/scripts/lib/proteomics-repositories.js';
import { repositoryInputName } from '../shared/scripts/dataset-types/proteomics/curated.js';
import * as proteomics from '../shared/scripts/dataset-types/proteomics.js';

const fixtures = new URL('./fixtures/proteomics-repositories/', import.meta.url).pathname;
const fixture = (name) => readFileSync(join(fixtures, `${name}.json`), 'utf-8');
const src = new URL('./fixtures/proposals/MSV000101814/', import.meta.url).pathname;

function serving(body, { status = 200 } = {}) {
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    return { ok: status < 400, status, text: async () => body };
  };
  return { fetch, calls };
}

test('a PRIDE project parses to the repository shape', async () => {
  const { fetch, calls } = serving(fixture('PXD000001'));
  assert.deepEqual(await fetchRepositoryMetadata('PXD000001', { fetch }), {
    repository: 'PRIDE',
    title: 'TMT spikes -  Using R and Bioconductor for proteomics data analysis',
    description: 'Expected reporter ion ratios for spiked proteins.',
    species: ['Erwinia carotovora'],
    instruments: ['LTQ Orbitrap Velos'],
    pubmedIds: ['23692960'],
    dois: ['10.1016/j.bbapap.2013.04.032'],
    submitters: ['Laurent Gatto'],
    url: 'https://www.ebi.ac.uk/pride/archive/projects/PXD000001'
  });
  assert.deepEqual(calls, [repositoryUrl('PXD000001')]);
  assert.equal(calls[0], 'https://www.ebi.ac.uk/pride/ws/archive/v2/projects/PXD000001');
});

test('a MassIVE dataset parses to the repository shape', async () => {
  const { fetch, calls } = serving(fixture('MSV000079514'));
  assert.deepEqual(await fetchRepositoryMetadata('MSV000079514', { fetch }), {
    repository: 'MassIVE',
    title: 'A draft map of the human proteome',
    description: 'Here, we report a draft map of the human proteome.',
    species: ['Homo sapiens'],
    instruments: ['LTQ Orbitrap Velos', 'LTQ Orbitrap Elite'],
    pubmedIds: ['24669763', '24870542'],
    dois: ['10.1021/pr401169q'],
    submitters: ['CCMS System', 'Dr Akhilesh Pandey'],
    url: 'https://massive.ucsd.edu/ProteoSAFe/QueryMSV?id=MSV000079514'
  });
  assert.equal(calls[0], 'https://massive.ucsd.edu/ProteoSAFe/proxi/v0.1/datasets/MSV000079514');
});

test('404, network error, malformed JSON and an unknown accession each give unavailable', async () => {
  const notFound = await fetchRepositoryRecord('PXD999999', serving('{}', { status: 404 }));
  assert.match(notFound.unavailable, /HTTP 404/);
  const down = await fetchRepositoryRecord('PXD000001', { fetch: async () => { throw new Error('ECONNREFUSED'); } });
  assert.match(down.unavailable, /ECONNREFUSED/);
  const garbled = await fetchRepositoryRecord('MSV000079514', serving('<html>oops'));
  assert.match(garbled.unavailable, /not JSON/);
  const unknown = await fetchRepositoryRecord('GSE12345', serving('{}'));
  assert.match(unknown.unavailable, /not a PRIDE PXD or MassIVE MSV accession/);
  assert.equal(repositoryInputName('PXD000001'), 'PXD000001_repository.json');
});

function withRepository(t, record) {
  const root = mkdtempSync(join(tmpdir(), 'proteomics-repo-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'MSV000101814');
  cpSync(src, dir, { recursive: true });
  writeFileSync(join(dir, 'inputs', repositoryInputName('MSV000101814')), JSON.stringify(record));
  return dir;
}

const RECORD = {
  repository: 'MassIVE', title: 'Encystation proteome', description: 'TMT and LFQ of encysting trophozoites.',
  species: ['Wrongus speciesus'], instruments: ['Orbitrap'], pubmedIds: ['111', '222'], dois: [], submitters: ['A B'],
  url: 'https://massive.ucsd.edu/ProteoSAFe/QueryMSV?id=MSV000101814'
};

test('derivePresenter seeds summary, description, pubmedIds and a link from the repository record', (t) => {
  const p = proteomics.derivePresenter(withRepository(t, RECORD));
  assert.deepEqual(p.shared.pubmedIds, ['111', '222']);
  assert.deepEqual(p.shared.links, [{ text: 'MassIVE MSV000101814', url: RECORD.url }]);
  for (const e of Object.values(p.entries)) {
    assert.equal(e.summary, 'Encystation proteome');
    assert.equal(e.description, 'TMT and LFQ of encysting trophozoites.');
  }
  assert.ok(!JSON.stringify(p).includes('Wrongus'));
});

test('curator overrides win over the repository seed', (t) => {
  const dir = withRepository(t, RECORD);
  const key = Object.keys(proteomics.derivePresenter(src).entries)[0];
  const p = proteomics.derivePresenter(dir, { shared: { pubmedIds: ['9'] }, entries: { [key]: { summary: 'Mine' } } });
  assert.deepEqual(p.shared.pubmedIds, ['9']);
  assert.equal(p.entries[key].summary, 'Mine');
  assert.equal(p.entries[key].description, RECORD.description);
});

test('derivePresenter is unchanged without the record or when it is unavailable', (t) => {
  const plain = proteomics.derivePresenter(src);
  assert.deepEqual(proteomics.derivePresenter(withRepository(t, { unavailable: 'HTTP 404' })), plain);
  assert.deepEqual(plain.shared.pubmedIds, []);
  assert.deepEqual(plain.shared.links, []);
  assert.ok(Object.values(plain.entries).every((e) => e.summary === '' && e.description === ''));
});

test('a hanging repository times out to unavailable', async () => {
  const hang = (url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  const r = await fetchRepositoryRecord('PXD000001', { fetch: hang, timeoutMs: 20 });
  assert.match(r.unavailable, /timed out|abort/i);
});

test('an accession that is not PXD or MSV digits is refused before any URL or path', async () => {
  for (const bad of ['PXD', 'pxd000001', 'PXD0001/../x', 'MSV12a', 'PXD000001 ', '../MSV1']) {
    assert.throws(() => assertRepositoryAccession(bad), /not a PRIDE PXD or MassIVE MSV accession/);
    assert.throws(() => repositoryUrl(bad), /not a PRIDE PXD or MassIVE MSV accession/);
    const { fetch, calls } = serving('{}');
    assert.ok((await fetchRepositoryRecord(bad, { fetch })).unavailable);
    assert.deepEqual(calls, []);
  }
  assert.doesNotThrow(() => assertRepositoryAccession('MSV000079514'));
});
