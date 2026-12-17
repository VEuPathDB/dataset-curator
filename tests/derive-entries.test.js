import './fixtures/derive-entries-hook.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, readFileSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createGit } from '../shared/scripts/lib/git-ops.js';
import { startProposal, writeProposal } from '../shared/scripts/lib/proposal-ops.js';
import { fixtures, initRepo, stubTicket } from './helpers.js';

const REBUILD = 'rebuild02';
const ACCESSION = 'GCA_000001.1';
const manifestInput = {
  accession: ACCESSION, datasetType: 'genome-assembly', project: 'FungiDB', organism: 'tfakST-1',
  contacts: { primary: 'jane.doe', additional: ['ravi.kumar'] },
  skill: { name: 'propose-genome-assembly', version: '2.0.0' }
};
const PRODUCTS = { datasetClass: 'productNames', name: 'Curated', version: '2026-01-01', organism: 'tfakST-1', props: {} };
const COMMENTS = { ...PRODUCTS, datasetClass: 'comments', name: 'Names' };

async function write(entries, more = {}) {
  const { repo, root } = initRepo('derive-entries-');
  execFileSync('git', ['-C', repo, 'push', '-q', 'origin', `master:${REBUILD}`]);
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: ACCESSION, datasetType: 'genome-assembly' });
  mkdirSync(join(root, 'tmp'), { recursive: true });
  const inputs = ['GCA_000001.1_dataset_report.json', 'PRJNA000001_bioproject.json', '999001_taxonomy.json'].map((name) => {
    const dest = join(root, 'tmp', name);
    cpSync(join(fixtures, 'proposals/GCA_000001.1/inputs', name), dest);
    return dest;
  });
  const overrides = join(root, 'overrides.json');
  writeFileSync(overrides, JSON.stringify({ entries, ...more }));
  return writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs, curated: [], warn: () => {}, overrides });
}

const readJson = (dir, f) => JSON.parse(readFileSync(join(dir, 'curated', f), 'utf-8'));

test('a deriveEntries type writes the entries the curator chose and its own records', async () => {
  const { dir } = await write([PRODUCTS, COMMENTS]);
  assert.deepEqual(readJson(dir, 'datasets.json').datasets.map((e) => [e.datasetClass, e.name, e.version]),
    [['productNames', 'Curated', '2026-01-01'], ['comments', 'Names', '2026-01-01']]);
  assert.deepEqual(readJson(dir, 'samples.json'), { classes: ['comments', 'productNames'] });
});

test('a deriveEntries type refuses an invalid entry name with the identity error', async () => {
  await assert.rejects(write([{ ...PRODUCTS, name: '$$organismAbbrev$$' }]),
    /Invalid dataset identity for GCA_000001\.1:\n  - name may contain only letters, digits and underscores, and must start with a letter$/);
});

test('a deriveEntries type refuses an own record not in ownRecordFiles', async () => {
  process.env.DERIVE_ENTRIES_RECORD = 'other.json';
  try {
    await assert.rejects(write([PRODUCTS]), /deriveEntries returned other\.json, which is not among genome-assembly's ownRecordFiles \(samples\.json\)/);
  } finally {
    delete process.env.DERIVE_ENTRIES_RECORD;
  }
});

test('a deriveEntries type still refuses name and dataset overrides', async () => {
  await assert.rejects(write([PRODUCTS], { name: 'X' }), /genome-assembly proposals take no name or version; their dataset entries come from the "entries" override$/);
  await assert.rejects(write([PRODUCTS], { dataset: { props: {} } }), /genome-assembly proposals take no dataset overrides; their dataset entries come from the "entries" override$/);
});
