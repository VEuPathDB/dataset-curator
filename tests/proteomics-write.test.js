import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createGit } from '../shared/scripts/lib/git-ops.js';
import { startProposal, writeProposal } from '../shared/scripts/lib/proposal-ops.js';
import { fixtures, initRepo, stubTicket } from './helpers.js';

const REBUILD = 'rebuild02';
const ACCESSION = 'MSV000101814';
const QUANT = 'quantitativeMassSpecProfiles';
const PEPTIDE = 'massSpecPreprocessedNoOrfs';
const manifestInput = {
  accession: ACCESSION, datasetType: 'proteomics', project: 'FungiDB', organism: 'tfakST1',
  contacts: { primary: 'jane.doe', additional: [] },
  skill: { name: 'propose-proteomics', version: '0.0.0' }
};

const classXml = (name, datasetName, dir, props) => `  <datasetClass class="${name}" category="" datasetFileHint="">
${['projectName', 'organismAbbrev', 'name', 'version', ...props].map((p) => `    <prop name="${p}">x</prop>`).join('\n')}
    <datasetLoader datasetName="${datasetName}" version="\${version}" plugin="ApiCommonData::Load::Plugin::LoadNothing" scope="organism" organismAbbrev="\${organismAbbrev}">
      <manualGet fileOrDir="\${projectName}/\${organismAbbrev}/${dir}/\${name}/\${version}/final"/>
    </datasetLoader>
  </datasetClass>
`;

function addClasses(repo) {
  const path = join(repo, 'Model/lib/xml/datasetClass/classes.xml');
  const extra = classXml(QUANT, '${organismAbbrev}_quantitativeMassSpec_${name}_RSRC', 'quantitativeMassSpec', ['hasTimeSeries'])
    + classXml(PEPTIDE, '${organismAbbrev}_massSpec_${name}_RSRC', 'massSpec', ['genomeVersion', 'fileNameRegex']);
  writeFileSync(path, readFileSync(path, 'utf-8').replace('</datasetClasses>', `${extra}</datasetClasses>`));
  execFileSync('git', ['-C', repo, 'commit', '-q', '-am', 'proteomics classes']);
  execFileSync('git', ['-C', repo, 'push', '-q', 'origin', 'master']);
}

const overrides = {
  entries: [
    { datasetClass: QUANT, name: 'Encystation_TMT', version: '2026-12-16', organism: 'tfakST1', props: { hasTimeSeries: 'true' }, samples: [{ sampleId: 'T0', label: '0h' }] },
    { datasetClass: PEPTIDE, name: 'Encystation_TMT', version: '2026-12-16', organism: 'tfakST1', props: { genomeVersion: '$$genomeVersion$$' }, samples: [{ sampleId: 'P', label: 'Peptides' }] }
  ],
  presenter: {
    shared: { pubmedIds: ['12345'] },
    entries: Object.fromEntries([QUANT, PEPTIDE].map((c) => [`${c}/Encystation_TMT`, {
      displayName: 'Encystation', shortDisplayName: 'Encystation', shortAttribution: 'Stefely et al.', summary: 'Summary', description: 'Description',
      ...(c === QUANT ? { injectorProps: { isLogged: '1' } } : {})
    }]))
  }
};

async function write(over) {
  const { repo, root } = initRepo('proteomics-write-');
  addClasses(repo);
  execFileSync('git', ['-C', repo, 'push', '-q', 'origin', `master:${REBUILD}`]);
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: ACCESSION, datasetType: 'proteomics' });
  mkdirSync(join(root, 'tmp'), { recursive: true });
  const input = join(root, 'tmp', `${ACCESSION}_staged.json`);
  cpSync(join(fixtures, 'proposals', ACCESSION, 'inputs', `${ACCESSION}_staged.json`), input);
  const path = join(root, 'overrides.json');
  writeFileSync(path, JSON.stringify(over));
  return writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: [input], curated: [], warn: () => {}, overrides: path });
}

const readJson = (dir, f) => JSON.parse(readFileSync(join(dir, 'curated', f), 'utf-8'));

test('write-proposal writes a proteomics proposal: entries, samples.json and the nested presenter', async () => {
  const { dir } = await write(overrides);
  const datasets = readJson(dir, 'datasets.json').datasets;
  assert.deepEqual(datasets.map((e) => [e.datasetClass, e.name]), [[QUANT, 'Encystation_TMT'], [PEPTIDE, 'Encystation_TMT']]);
  assert.equal(datasets[1].props.fileNameRegex, '\\.tab$');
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
