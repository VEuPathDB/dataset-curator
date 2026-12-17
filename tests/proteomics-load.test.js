import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createGit } from '../shared/scripts/lib/git-ops.js';
import { loadProposal } from '../shared/scripts/lib/load-ops.js';
import { buildFitness } from '../shared/scripts/lib/build-fitness.js';
import { insertPresenter } from '../shared/scripts/lib/presenter-file.js';
import { renderPresenters } from '../shared/scripts/dataset-types/proteomics.js';
import { formatDeliveryComment } from '../shared/scripts/lib/validation.js';
import { fixtures, initRepo, stubTicket, stubGh, addProteomicsClasses } from './helpers.js';

const ACCESSION = 'MSV000101814';
const REBUILD = 'rebuild02';
const PRESENTERS = 'Model/lib/xml/datasetPresenters/AmoebaDB.xml';
const EMPTY_PRESENTERS = '<?xml version="1.0"?>\n<datasetPresenters>\n</datasetPresenters>\n';
const organismFile = (abbrev) => `Datasets/lib/xml/datasets/AmoebaDB/${abbrev}.xml`;
const LFQ = 'quantitativeMassSpecProfiles/Stefely_Encystation_LFQ';

const organismXml = (abbrev) => `<?xml version="1.0"?>
<datasets>
  <constant name="organismAbbrev" value="${abbrev}"/>
  <constant name="projectName" value="AmoebaDB"/>
  <constant name="genomeVersion" value="2021-01-01"/>
</datasets>
`;

const projectOrganism = (abbrev, taxon) => `
  <dataset class="organism">
    <prop name="organismAbbrev">${abbrev}</prop>
    <prop name="projectName">$$projectName$$</prop>
    <prop name="ncbiTaxonId">${taxon}</prop>
    <prop name="speciesNcbiTaxonId">5755</prop>
    <prop name="isReferenceStrain">true</prop>
  </dataset>
`;

const write = (repo, rel, text) => {
  mkdirSync(join(repo, rel, '..'), { recursive: true });
  writeFileSync(join(repo, rel), text);
};

const commitAll = (repo, message) => {
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', message]);
  execFileSync('git', ['-C', repo, 'push', '-q', '-u', 'origin', 'HEAD']);
};

/** rebuild02 with AmoebaDB's organisms (acasNeff2021, and acasC32023 when two), and the proposal on master with ticket 42. */
function setup({ two = false } = {}) {
  const { repo } = initRepo('proteomics-load-');
  addProteomicsClasses(repo);
  const abbrevs = two ? ['acasNeff2021', 'acasC32023'] : ['acasNeff2021'];
  write(repo, PRESENTERS, EMPTY_PRESENTERS);
  write(repo, 'Datasets/lib/xml/datasets/AmoebaDB.xml', `<?xml version="1.0"?>\n<datasets>\n  <constant name="projectName" value="AmoebaDB"/>\n${abbrevs.map((a, i) => projectOrganism(a, 1257118 + i)).join('')}</datasets>\n`);
  for (const a of abbrevs) write(repo, organismFile(a), organismXml(a));
  commitAll(repo, 'AmoebaDB');
  execFileSync('git', ['-C', repo, 'push', '-q', 'origin', `master:${REBUILD}`]);
  const dir = join(repo, 'Proposals', ACCESSION);
  cpSync(join(fixtures, 'proposals', ACCESSION), dir, { recursive: true });
  const manifestPath = join(dir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
  manifest.ticket = { system: 'github', id: '42', url: 'https://r/issues/42' };
  if (two) {
    manifest.organisms.push({ proposedOrganismAbbrev: 'acasC32023', source: 'loaded', project: 'AmoebaDB' });
    const samplesPath = join(dir, 'curated/samples.json');
    const samples = JSON.parse(readFileSync(samplesPath, 'utf-8'));
    samples.entries[LFQ].organism = 'acasC32023';
    writeFileSync(samplesPath, JSON.stringify(samples, null, 2) + '\n');
  }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  commitAll(repo, 'proposal');
  const proposalDir = join(mkdtempSync(join(tmpdir(), 'proteomics-proposal-')), ACCESSION);
  cpSync(dir, proposalDir, { recursive: true });
  execFileSync('git', ['-C', repo, 'fetch', '-q']);
  execFileSync('git', ['-C', repo, 'checkout', '-q', '-b', REBUILD, `origin/${REBUILD}`]);
  return { repo, abbrevs, proposalDir };
}

function recordedTicket(repo, abbrevs) {
  const proposalTree = execFileSync('git', ['-C', repo, 'rev-parse', `origin/master:Proposals/${ACCESSION}`], { encoding: 'utf-8' }).trim();
  const record = { proposalTree, against: `origin/${REBUILD}`, settlement: abbrevs.map((a) => ({ proposed: a, abbrev: a })), build: '02', release: '2026-10', corpusStep: null, handoff: 'Copy' };
  return stubTicket({ status: 'ready', builds: { 42: '02' }, existingComments: [formatDeliveryComment(record, 'e'.repeat(64))] });
}

const datasetNames = (xml) => [...xml.matchAll(/<prop name="name">([^<]+)<\/prop>/g)].map((m) => m[1]);

test('loading a proteomics proposal adds its three presenters and three dataset entries in one commit', async () => {
  const { repo, abbrevs } = setup();
  const git = createGit(repo, { exec: stubGh().exec });
  await loadProposal({ git, ticket: recordedTicket(repo, abbrevs), repoPath: repo, rebuildBranch: REBUILD, validate: async () => [], proposalId: ACCESSION });
  const ref = `origin/load/${ACCESSION}`;
  const presenters = git.showFile(ref, PRESENTERS);
  assert.equal((presenters.match(/<datasetPresenter /g) ?? []).length, 3);
  assert.deepEqual(datasetNames(git.showFile(ref, organismFile('acasNeff2021'))), ['Stefely_Encystation_TMT', 'Stefely_Encystation_LFQ', 'Stefely_Encystation_TMT_peptides']);
});

test('each proteomics entry loads only into the organism samples.json names', async () => {
  const { repo, abbrevs } = setup({ two: true });
  const gh = stubGh();
  const git = createGit(repo, { exec: gh.exec });
  await loadProposal({ git, ticket: recordedTicket(repo, abbrevs), repoPath: repo, rebuildBranch: REBUILD, validate: async () => [], proposalId: ACCESSION });
  const ref = `origin/load/${ACCESSION}`;
  assert.deepEqual(datasetNames(git.showFile(ref, organismFile('acasNeff2021'))), ['Stefely_Encystation_TMT', 'Stefely_Encystation_TMT_peptides']);
  assert.deepEqual(datasetNames(git.showFile(ref, organismFile('acasC32023'))), ['Stefely_Encystation_LFQ']);
  const prCreate = gh.calls.find((a) => a[0] === 'pr' && a[1] === 'create');
  assert.match(prCreate[prCreate.indexOf('--body') + 1], /Dataset: `quantitativeMassSpecProfiles Stefely_Encystation_LFQ` in `Datasets\/lib\/xml\/datasets\/AmoebaDB\/acasC32023\.xml`$/m);
});

test('build fitness checks each proteomics entry only against its own organism file', async () => {
  const { repo, proposalDir } = setup({ two: true });
  const lfqInNeff = organismXml('acasNeff2021').replace('</datasets>', `  <dataset class="quantitativeMassSpecProfiles">
    <prop name="projectName">$$projectName$$</prop>
    <prop name="organismAbbrev">$$organismAbbrev$$</prop>
    <prop name="name">Stefely_Encystation_LFQ</prop>
    <prop name="version">2026-12-16</prop>
    <prop name="hasTimeSeries">true</prop>
  </dataset>
</datasets>`);
  write(repo, organismFile('acasNeff2021'), lfqInNeff);
  commitAll(repo, 'LFQ under the other organism');
  execFileSync('git', ['-C', repo, 'fetch', '-q']);
  const manifest = JSON.parse(readFileSync(join(proposalDir, 'manifest.json'), 'utf-8'));
  const findings = await buildFitness({ git: createGit(repo), manifest, proposalDir, against: `origin/${REBUILD}` });
  assert.deepEqual(findings.filter((f) => /already has/.test(f.message)), []);
});

test('build fitness names every proteomics presenter already on the ref', async () => {
  const { repo } = setup();
  const proposalDir = join(mkdtempSync(join(tmpdir(), 'proteomics-fit-')), ACCESSION);
  cpSync(join(fixtures, 'proposals', ACCESSION), proposalDir, { recursive: true });
  const taken = renderPresenters(proposalDir, { build: '02' }).reduce((c, xml) => insertPresenter(c, xml), EMPTY_PRESENTERS);
  write(repo, PRESENTERS, taken);
  commitAll(repo, 'presenters taken');
  execFileSync('git', ['-C', repo, 'fetch', '-q']);
  const manifest = JSON.parse(readFileSync(join(proposalDir, 'manifest.json'), 'utf-8'));
  const findings = await buildFitness({ git: createGit(repo), manifest, proposalDir, against: `origin/${REBUILD}` });
  const named = findings.map((f) => f.message.match(/^Presenter "([^"]+)" already exists/)?.[1]).filter(Boolean);
  assert.equal(named.length, 3);
  assert.equal(new Set(named).size, 3);
});

test('the load-proposals skill loads a proteomics proposal, running its content validators from its own copy', async (t) => {
  const { loadProposal: skillLoad } = await import('../skills/load-proposals/scripts/lib/load-ops.js');
  const { contentValidation } = await import('../skills/load-proposals/scripts/lib/validation-ops.js');
  const { validatorsFor } = await import('../skills/load-proposals/scripts/dataset-types/validators.js');
  assert.ok((await validatorsFor('proteomics')).some((v) => v.name === 'referenceStrain' && v.kind === 'content'));
  const root = mkdtempSync(join(tmpdir(), 'validation-root-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'proteomics-validation'));
  writeFileSync(join(root, 'proteomics-validation/env.json'), JSON.stringify({ schemaVersion: 2, repos: {}, executables: {} }));
  const { repo, abbrevs } = setup();
  const git = createGit(repo, { exec: stubGh().exec });
  const validate = contentValidation({ workspace: root, rebuildBranch: REBUILD });
  await skillLoad({ git, ticket: recordedTicket(repo, abbrevs), repoPath: repo, rebuildBranch: REBUILD, validate, proposalId: ACCESSION });
  assert.equal((git.showFile(`origin/load/${ACCESSION}`, PRESENTERS).match(/<datasetPresenter /g) ?? []).length, 3);
});
