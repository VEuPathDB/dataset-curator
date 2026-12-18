import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createGit } from '../shared/scripts/lib/git-ops.js';
import { startProposal, writeProposal } from '../shared/scripts/lib/proposal-ops.js';
import { fixtures, initRepo, stubTicket, addProteomicsClasses } from './helpers.js';

const REBUILD = 'rebuild02';
const ACCESSION = 'MSV000101814';
const QUANT = 'quantitativeMassSpecProfiles';
const PEPTIDE = 'massSpecPreprocessedNoOrfs';
const manifestInput = {
  accession: ACCESSION, datasetType: 'proteomics', project: 'FungiDB', organism: 'tfakST1',
  contacts: { primary: 'jane.doe', additional: [] },
  skill: { name: 'propose-proteomics', version: '0.0.0' }
};

const overrides = {
  staging: ['tmt.tab', 'peptides.tab'].map((path) => ({ path, sha256: '0'.repeat(64) })),
  entries: [
    { datasetClass: QUANT, name: 'Encystation_TMT', version: '2026-12-16', organism: 'tfakST1', props: { hasTimeSeries: 'true' }, staged: 'tmt.tab', samples: [{ sampleId: 'T0', label: '0h' }] },
    { datasetClass: PEPTIDE, name: 'Encystation_TMT', version: '2026-12-16', organism: 'tfakST1', props: { genomeVersion: '$$genomeVersion$$' }, staged: 'peptides.tab', samples: [{ sampleId: 'P', label: 'Peptides' }] }
  ],
  presenter: {
    shared: { pubmedIds: ['12345'] },
    entries: Object.fromEntries([QUANT, PEPTIDE].map((c) => [`${c}/Encystation_TMT`, {
      displayName: 'Encystation', shortDisplayName: 'Encystation', shortAttribution: 'Stefely et al.', summary: 'Summary', description: 'Description',
      ...(c === QUANT ? { injectorProps: { isLogged: '1' } } : {})
    }]))
  }
};

const PENDING = 'tfakST-1';

/** GCA_000001.1 on master proposing tfakST-1, its curated organism record saying isReferenceStrain. */
function pendingGenome(repo, isReferenceStrain) {
  const dir = join(repo, 'Proposals/GCA_000001.1');
  cpSync(join(fixtures, 'proposals/GCA_000001.1'), dir, { recursive: true });
  writeFileSync(join(dir, 'curated/organism.json'), JSON.stringify({ isReferenceStrain }) + '\n');
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'pending genome']);
  execFileSync('git', ['-C', repo, 'push', '-q', 'origin', 'master']);
}

const onOrganism = (over, organism) => ({ ...over, entries: over.entries.map((e) => ({ ...e, organism })) });

async function write(over, { pending, warn = () => {} } = {}) {
  const { repo, root } = initRepo('proteomics-write-');
  addProteomicsClasses(repo);
  execFileSync('git', ['-C', repo, 'push', '-q', 'origin', `master:${REBUILD}`]);
  if (pending) pendingGenome(repo, pending);
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: ACCESSION, datasetType: 'proteomics' });
  mkdirSync(join(root, 'tmp'), { recursive: true });
  const inputs = ['tmt.tab', 'peptides.tab'].map((f) => `${ACCESSION}_staged_${f}.json`).map((n) => {
    cpSync(join(fixtures, 'proposals', ACCESSION, 'inputs', n), join(root, 'tmp', n));
    return join(root, 'tmp', n);
  });
  const input0 = pending ? { ...manifestInput, organism: PENDING } : manifestInput;
  const run = (o) => {
    const path = join(root, 'overrides.json');
    writeFileSync(path, JSON.stringify(o));
    return writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: input0, curator: 'someone@apidb.org', inputs, curated: [], warn, overrides: path });
  };
  return { ...(await run(over)), rewrite: run };
}

const readJson = (dir, f) => JSON.parse(readFileSync(join(dir, 'curated', f), 'utf-8'));

test('write-proposal writes a proteomics proposal: entries, samples.json and the nested presenter', async () => {
  const { dir } = await write(overrides);
  const datasets = readJson(dir, 'datasets.json').datasets;
  assert.deepEqual(datasets.map((e) => [e.datasetClass, e.name]), [[QUANT, 'Encystation_TMT'], [PEPTIDE, 'Encystation_TMT']]);
  assert.equal(datasets[1].props.fileNameRegex, '\\.tab$');
  assert.deepEqual(datasets.map((e) => e.source.paths[0].split('/').pop()), ['tmt.tab', 'peptides.tab']);
  assert.deepEqual(Object.keys(readJson(dir, 'samples.json').entries), [`${QUANT}/Encystation_TMT`, `${PEPTIDE}/Encystation_TMT`]);
  const presenter = readJson(dir, 'presenter.json');
  assert.deepEqual(presenter.shared.pubmedIds, ['12345']);
  assert.deepEqual(presenter.entries[`${QUANT}/Encystation_TMT`].injectorProps, { isLogged: '1' });
  assert.equal(presenter.entries[`${PEPTIDE}/Encystation_TMT`].shortAttribution, 'Stefely et al.');
});

test('write-proposal checks each proteomics entry presenter, naming the entry', async () => {
  const bad = structuredClone(overrides);
  bad.presenter.entries[`${PEPTIDE}/Encystation_TMT`].shortAttribution = '';
  await assert.rejects(write(bad), new RegExp(`entry ${PEPTIDE}/Encystation_TMT: shortAttribution is required and is empty`));
});

test('write-proposal takes a pending reference-strain organism, warning it is not loaded', async () => {
  const warnings = [];
  const { dir } = await write(onOrganism(overrides, PENDING), { pending: 'true', warn: (w) => warnings.push(w) });
  assert.ok(warnings.some((w) => w.includes(`${PENDING} is not loaded: genome proposal GCA_000001.1 proposes it`)));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8')).organisms[0].source, { proposal: 'GCA_000001.1' });
});

test('write-proposal refuses a pending organism its genome proposal marks not the reference strain', async () => {
  await assert.rejects(write(onOrganism(overrides, PENDING), { pending: 'false' }), new RegExp(`${PENDING} is not the reference strain of its species`));
});

test('write-proposal refuses a proteomics proposal whose samples.json disagrees with its entries', async () => {
  const bad = structuredClone(overrides);
  bad.entries[1].samples = [];
  await assert.rejects(write(bad), new RegExp(`Curated artifacts of ${ACCESSION} disagree:\\n  - entry ${PEPTIDE}/Encystation_TMT has no samples in samples.json`));
});

test('re-writing after changing one entry keeps the others', async () => {
  const { rewrite } = await write(overrides);
  const changed = structuredClone(overrides);
  changed.entries[0].version = '2026-12-17';
  changed.entries[0].samples.push({ sampleId: 'T8', label: '8h' });
  const { dir } = await rewrite(changed);
  const datasets = readJson(dir, 'datasets.json').datasets;
  assert.deepEqual(datasets.map((e) => e.version), ['2026-12-17', '2026-12-16']);
  const samples = readJson(dir, 'samples.json').entries;
  assert.equal(samples[`${QUANT}/Encystation_TMT`].samples.length, 2);
  assert.deepEqual(samples[`${PEPTIDE}/Encystation_TMT`].samples, [{ sampleId: 'P', label: 'Peptides' }]);
  assert.equal(readJson(dir, 'presenter.json').entries[`${PEPTIDE}/Encystation_TMT`].shortAttribution, 'Stefely et al.');
});
