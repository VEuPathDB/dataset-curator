import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, writeFileSync, mkdirSync, existsSync, readFileSync, cpSync, readdirSync, statSync, mkdtempSync, rmSync, renameSync } from 'node:fs';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createGit } from '../shared/scripts/lib/git-ops.js';
import { startProposal, writeProposal, publishProposal, artifactsToWrite } from '../shared/scripts/lib/proposal-ops.js';
import { pendingReferenceStrainFlag } from '../shared/scripts/lib/organisms.js';
import { readOnRef } from '../shared/scripts/lib/manifest.js';
import { requestRevision, markReady, startVerification } from '../shared/scripts/lib/verification-ops.js';
import { sandboxDisposal } from '../shared/scripts/dataset-types/sandboxes.js';
import { sandboxName } from '../shared/scripts/lib/sandbox-db.js';
import { fakeContainers } from './sandbox-docker-fake.js';
import { sandboxLabels } from './genome-trial-helpers.js';
import { mergeProposal } from '../shared/scripts/lib/merge-ops.js';
import { formatReportComment } from '../shared/scripts/lib/validation.js';
import { fixtures, initRepo, otherClone, stubTicket, stubGh, loaded, loadedIn } from './helpers.js';

const REBUILD = 'rebuild02';
const setupRepo = () => {
  const setup = initRepo('proposal-ops-');
  execFileSync('git', ['-C', setup.repo, 'push', '-q', 'origin', `master:${REBUILD}`]);
  return setup;
};

/** Moves origin/rebuild02 to master, so organisms added to master are on the rebuild branch too. */
const refreshRebuild = (repo) => execFileSync('git', ['-C', repo, 'push', '-q', '-f', 'origin', `master:${REBUILD}`]);

const manifestInput = {
  accession: 'GCA_000001.1', datasetType: 'genome-assembly', project: 'FungiDB',
  organism: 'tfakST-1',
  contacts: { primary: 'jane.doe', additional: ['ravi.kumar'] },
  skill: { name: 'propose-genome-assembly', version: '2.0.0' }
};

const plantedManifest = {
  accession: 'GCA_000001.1', datasetType: 'genome-assembly',
  organisms: [{ proposedOrganismAbbrev: 'tfakST-1', source: 'new', project: 'FungiDB', species: 'Testus fakeus', strain: 'ST-1', ncbiTaxonId: '999001' }],
  contacts: { primary: 'jane.doe', additional: ['ravi.kumar'] },
  skill: { name: 'propose-genome-assembly', version: '2.0.0' },
  schemaVersion: 4, curator: 'someone@apidb.org', createdAt: '2026-09-18T00:00:00.000Z'
};

const TICKET = { system: 'github', id: '42', url: 'https://r/issues/42' };

/**
 * Commits a proposal for accession onto master in `repo` and pushes it. The manifest's datasetClass,
 * name and version become its one entry in curated/datasets.json, unless datasets gives its entries.
 */
function plantProposalOnMaster(repo, manifest, accession = manifest.accession, datasets) {
  const { datasetClass, name, version, ...rest } = manifest;
  const dir = join(repo, 'Proposals', accession);
  mkdirSync(join(dir, 'curated'), { recursive: true });
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(rest, null, 2) + '\n');
  const entries = datasets ?? (datasetClass ? [{ datasetClass, name, version, props: {}, source: { type: 'sra' } }] : null);
  if (entries) writeFileSync(join(dir, 'curated', 'datasets.json'), JSON.stringify({ schemaVersion: 2, datasets: entries }, null, 2) + '\n');
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', `plant ${accession}`]);
  execFileSync('git', ['-C', repo, 'push', '-q']);
}

/** Copies a fetch fixture into a scratch dir and returns its path. */
function inputFile(root, name = 'GCA_000001.1_dataset_report.json') {
  const tmp = join(root, 'tmp');
  mkdirSync(tmp, { recursive: true });
  const dest = join(tmp, name);
  cpSync(join(fixtures, 'proposals/GCA_000001.1/inputs', name), dest);
  return dest;
}

/** The fewest inputs a genome proposal needs for a complete presenter. */
const genomeInputs = (root) => [inputFile(root), inputFile(root, 'PRJNA000001_bioproject.json'), inputFile(root, '999001_taxonomy.json')];

// --- startProposal ---------------------------------------------------------

test('startProposal refuses an unknown dataset type before fetching, listing the known ones', async () => {
  const git = { fetch: () => assert.fail('fetched') };
  await assert.rejects(startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'rnaseq' }),
    (e) => e.message === 'Unknown dataset type "rnaseq"; known: bulk-rnaseq, chipseq, dnaseq, functional-update, genome-assembly, proteomics');
});

test('startProposal refuses when the tree is dirty', async () => {
  const { repo } = setupRepo();
  const git = createGit(repo);
  writeFileSync(join(repo, 'junk'), 'x');
  await assert.rejects(startProposal({ git, ticket: stubTicket(), accession: 'X', datasetType: 'bulk-rnaseq' }), /working tree is not clean/);
});

test('startProposal refuses when not on master and names the branch', async () => {
  const { repo } = setupRepo();
  const git = createGit(repo);
  git.createBranch('scratch', 'master');
  await assert.rejects(
    startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' }),
    /Expected to be on master, but on "scratch".*checkout master/s
  );
});

test('startProposal reports a detached HEAD by name', async () => {
  const { repo } = setupRepo();
  const git = createGit(repo);
  execFileSync('git', ['-C', repo, 'checkout', '-q', '--detach', 'HEAD']);
  await assert.rejects(
    startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' }),
    /but on "detached HEAD"/
  );
});

test('startProposal refuses when master is behind origin', async () => {
  const { root, repo, bare } = setupRepo();
  const other = otherClone(root, bare);
  writeFileSync(join(other, 'newfile'), 'x');
  execFileSync('git', ['-C', other, 'add', '.']);
  execFileSync('git', ['-C', other, 'commit', '-q', '-m', 'ahead']);
  execFileSync('git', ['-C', other, 'push', '-q']);
  await assert.rejects(
    startProposal({ git: createGit(repo), ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' }),
    /behind origin\/master.*pull/s
  );
});

test('startProposal refuses when the local proposal branch exists', async () => {
  const { repo } = setupRepo();
  const git = createGit(repo);
  git.createBranch('proposal/GCA_000001.1', 'master');
  git.checkout('master');
  await assert.rejects(
    startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' }),
    /branch -D proposal\/GCA_000001\.1/
  );
});

test('startProposal refuses when the proposal branch exists on origin', async () => {
  const { root, repo, bare } = setupRepo();
  const other = otherClone(root, bare);
  execFileSync('git', ['-C', other, 'checkout', '-q', '-b', 'proposal/GCA_000001.1']);
  execFileSync('git', ['-C', other, 'push', '-q', '-u', 'origin', 'proposal/GCA_000001.1']);
  await assert.rejects(
    startProposal({ git: createGit(repo), ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' }),
    /push origin --delete proposal\/GCA_000001\.1/
  );
});

test('startProposal creates the branch for a new accession', async () => {
  const { repo } = setupRepo();
  const git = createGit(repo);
  const result = await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  assert.equal(result.mode, 'new');
  assert.equal(git.currentBranch(), 'proposal/GCA_000001.1');
});

test('startProposal on an existing proposal consults the ticket', async () => {
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, ticket: TICKET });

  const blocked = stubTicket({ status: 'loading' });
  await assert.rejects(startProposal({ git: createGit(repo), ticket: blocked, accession: 'GCA_000001.1', datasetType: 'genome-assembly' }), /status is "loading"/);

  const draft = await startProposal({ git: createGit(repo), ticket: stubTicket({ status: 'draft' }), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  assert.equal(draft.mode, 'update');
  execFileSync('git', ['-C', repo, 'checkout', '-q', 'master']);
  execFileSync('git', ['-C', repo, 'branch', '-q', '-D', 'proposal/GCA_000001.1']);
  const ok = await startProposal({ git: createGit(repo), ticket: stubTicket({ status: 'proposed' }), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  assert.equal(ok.mode, 'update');
  assert.equal(ok.existingTicket.id, '42');
});

test('startProposal updates a Ready to load proposal and refuses loading, QA or done, naming the allowed statuses', async () => {
  for (const status of ['loading', 'qa', 'finalqa', 'done']) {
    const { repo } = setupRepo();
    plantProposalOnMaster(repo, { ...plantedManifest, ticket: TICKET });
    await assert.rejects(startProposal({ git: createGit(repo), ticket: stubTicket({ status }), accession: 'GCA_000001.1', datasetType: 'genome-assembly' }),
      new RegExp(`status is "${status}"\\. Only a draft, proposed, verifying, ready or revision ticket can be updated`));
  }
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, ticket: TICKET });
  const ready = await startProposal({ git: createGit(repo), ticket: stubTicket({ status: 'ready' }), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  assert.equal(ready.mode, 'update');
  const { repo: other } = setupRepo();
  plantProposalOnMaster(other, { ...plantedManifest, ticket: TICKET });
  const verifying = await startProposal({ git: createGit(other), ticket: stubTicket({ status: 'verifying' }), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  assert.equal(verifying.mode, 'update');
});

test('startProposal updates a proposal that needs revision', async () => {
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, ticket: TICKET });
  const result = await startProposal({ git: createGit(repo), ticket: stubTicket({ status: 'revision' }), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  assert.equal(result.mode, 'update');
});

test('startProposal stops on a ticketless existing proposal unless forced', async () => {
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, plantedManifest);
  const git = createGit(repo);
  await assert.rejects(
    startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' }),
    /has no ticket, so its status cannot be checked.*--force-update/s
  );
  assert.equal(git.branchExists('proposal/GCA_000001.1'), false);

  const forced = await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly', forceUpdate: true });
  assert.equal(forced.mode, 'update');
  assert.equal(git.currentBranch(), 'proposal/GCA_000001.1');
});

// --- writeProposal ---------------------------------------------------------

const rnaPlanted = (accession, externalIds) => ({
  ...plantedManifest, accession, datasetType: 'bulk-rnaseq', organisms: loaded('tfakST1'), externalIds
});

test('startProposal refuses when a proposal on master already records one of the external ids', async () => {
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, rnaPlanted('PRJNA000002', { bioproject: 'PRJNA000002', geo: 'GSE0002' }));
  await assert.rejects(
    startProposal({ git: createGit(repo), ticket: stubTicket(), accession: 'GSE0002', datasetType: 'bulk-rnaseq', externalIds: { geo: 'GSE0002', bioproject: 'PRJNA000002' } }),
    /Proposal PRJNA000002 \(origin\/master\) already covers (GSE0002|PRJNA000002)[\s\S]*start-proposal\.js PRJNA000002 --type bulk-rnaseq/
  );
});

test('startProposal refuses when a proposal branch on origin is named for, or records, one of the external ids', async () => {
  const { root, repo, bare } = setupRepo();
  const other = otherClone(root, bare);
  execFileSync('git', ['-C', other, 'checkout', '-q', '-b', 'proposal/PRJNA000002']);
  execFileSync('git', ['-C', other, 'push', '-q', '-u', 'origin', 'proposal/PRJNA000002']);
  await assert.rejects(
    startProposal({ git: createGit(repo), ticket: stubTicket(), accession: 'GSE0002', datasetType: 'bulk-rnaseq', externalIds: { geo: 'GSE0002', bioproject: 'PRJNA000002' } }),
    /Proposal PRJNA000002 \(origin\/proposal\/PRJNA000002\) already covers PRJNA000002/
  );

  const { root: root2, repo: repo2, bare: bare2 } = setupRepo();
  const third = otherClone(root2, bare2);
  execFileSync('git', ['-C', third, 'checkout', '-q', '-b', 'proposal/PRJNA000003']);
  execFileSync('git', ['-C', third, 'push', '-q', '-u', 'origin', 'proposal/PRJNA000003']);
  plantProposalOnMaster(third, rnaPlanted('PRJNA000003', { bioproject: 'PRJNA000003', geo: 'GSE0003' }));
  await assert.rejects(
    startProposal({ git: createGit(repo2), ticket: stubTicket(), accession: 'GSE0003', datasetType: 'bulk-rnaseq', externalIds: { geo: 'GSE0003' } }),
    /Proposal PRJNA000003 \(origin\/proposal\/PRJNA000003\) already covers GSE0003/
  );
});

test('startProposal allows an update of the same accession whatever it records', async () => {
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, { ...rnaPlanted('PRJNA000002', { bioproject: 'PRJNA000002', geo: 'GSE0002' }), ticket: TICKET });
  const result = await startProposal({ git: createGit(repo), ticket: stubTicket(), accession: 'PRJNA000002', datasetType: 'bulk-rnaseq', externalIds: { geo: 'GSE0002', bioproject: 'PRJNA000002' } });
  assert.equal(result.mode, 'update');
});

test('startProposal allows another dataset type for a BioProject a proposal already covers', async () => {
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, { ...rnaPlanted('PRJNA000002', { bioproject: 'PRJNA000002' }), ticket: TICKET });
  const result = await startProposal({ git: createGit(repo), ticket: stubTicket(), accession: 'PRJNA000002', datasetType: 'dnaseq', externalIds: { bioproject: 'PRJNA000002' } });
  assert.deepEqual(result, { mode: 'new', proposalId: 'PRJNA000002_dnaseq' });
});

test('startProposal treats a proposal branch with no manifest yet as any type', async () => {
  const { root, repo, bare } = setupRepo();
  const other = otherClone(root, bare);
  execFileSync('git', ['-C', other, 'checkout', '-q', '-b', 'proposal/PRJNA000002_chipseq']);
  execFileSync('git', ['-C', other, 'push', '-q', '-u', 'origin', 'proposal/PRJNA000002_chipseq']);
  await assert.rejects(
    startProposal({ git: createGit(repo), ticket: stubTicket(), accession: 'GSE0002', datasetType: 'chipseq', externalIds: { geo: 'GSE0002', bioproject: 'PRJNA000002' } }),
    /Proposal PRJNA000002_chipseq \(origin\/proposal\/PRJNA000002_chipseq\) already covers PRJNA000002/
  );
});

test('startProposal resolves an existing sibling to its id and allocates the accession when free', async () => {
  const { repo } = setupRepo();
  const fresh = await startProposal({ git: createGit(repo), ticket: stubTicket(), accession: 'PRJNA000002', datasetType: 'dnaseq' });
  assert.deepEqual(fresh, { mode: 'new', proposalId: 'PRJNA000002' });

  const { repo: repo2 } = setupRepo();
  plantProposalOnMaster(repo2, { ...rnaPlanted('PRJNA000002', { bioproject: 'PRJNA000002' }), ticket: TICKET });
  plantProposalOnMaster(repo2, { ...rnaPlanted('PRJNA000002', { bioproject: 'PRJNA000002' }), datasetType: 'chipseq', ticket: { ...TICKET, id: '43', url: 'https://r/issues/43' } }, 'PRJNA000002_chipseq');
  const update = await startProposal({ git: createGit(repo2), ticket: stubTicket({ status: 'proposed' }), accession: 'PRJNA000002', datasetType: 'chipseq' });
  assert.equal(update.mode, 'update');
  assert.equal(update.proposalId, 'PRJNA000002_chipseq');
  assert.equal(update.existingTicket.id, '43');
  assert.equal(createGit(repo2).currentBranch(), 'proposal/PRJNA000002_chipseq');
});

test('startProposal allocates the sibling id while the accession is only a branch on origin', async () => {
  const { root, repo, bare } = setupRepo();
  const other = otherClone(root, bare);
  execFileSync('git', ['-C', other, 'checkout', '-q', '-b', 'proposal/PRJNA000002']);
  execFileSync('git', ['-C', other, 'push', '-q', '-u', 'origin', 'proposal/PRJNA000002']);
  plantProposalOnMaster(other, rnaPlanted('PRJNA000002', { bioproject: 'PRJNA000002' }));
  const result = await startProposal({ git: createGit(repo), ticket: stubTicket(), accession: 'PRJNA000002', datasetType: 'dnaseq' });
  assert.deepEqual(result, { mode: 'new', proposalId: 'PRJNA000002_dnaseq' });
});

test('startProposal allocates the sibling id while the accession is a local branch with another type written', async () => {
  const { repo } = setupRepo();
  const git = createGit(repo);
  git.createBranch('proposal/PRJNA000002', 'master');
  const dir = join(repo, 'Proposals', 'PRJNA000002');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(rnaPlanted('PRJNA000002', { bioproject: 'PRJNA000002' }), null, 2) + '\n');
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'write PRJNA000002']);
  git.checkout('master');
  const result = await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000002', datasetType: 'dnaseq' });
  assert.deepEqual(result, { mode: 'new', proposalId: 'PRJNA000002_dnaseq' });
});

test('startProposal names the branch to continue or delete when a sibling branch has no manifest yet', async () => {
  const { root, repo, bare } = setupRepo();
  const other = otherClone(root, bare);
  execFileSync('git', ['-C', other, 'checkout', '-q', '-b', 'proposal/PRJNA000002_chipseq']);
  execFileSync('git', ['-C', other, 'push', '-q', '-u', 'origin', 'proposal/PRJNA000002_chipseq']);
  await assert.rejects(
    startProposal({ git: createGit(repo), ticket: stubTicket(), accession: 'PRJNA000002', datasetType: 'chipseq' }),
    /already covers PRJNA000002[\s\S]*Continue on proposal\/PRJNA000002_chipseq[\s\S]*push origin --delete proposal\/PRJNA000002_chipseq/
  );
});

test('startProposal refuses an accession whose directory on master has no readable manifest', async () => {
  const { repo } = setupRepo();
  const dir = join(repo, 'Proposals', 'PRJNA000002');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'manifest.json'), '{ not json');
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'broken PRJNA000002']);
  execFileSync('git', ['-C', repo, 'push', '-q']);
  await assert.rejects(
    startProposal({ git: createGit(repo), ticket: stubTicket(), accession: 'PRJNA000002', datasetType: 'dnaseq' }),
    /Proposals\/PRJNA000002 on origin\/master has no readable manifest; fix it before proposing PRJNA000002 again/
  );
});

test('startProposal resolves a sibling on an origin branch and refuses to start it again', async () => {
  const { root, repo, bare } = setupRepo();
  plantProposalOnMaster(repo, rnaPlanted('PRJNA000002', { bioproject: 'PRJNA000002' }));
  const other = otherClone(root, bare);
  execFileSync('git', ['-C', other, 'checkout', '-q', '-b', 'proposal/PRJNA000002_chipseq']);
  execFileSync('git', ['-C', other, 'push', '-q', '-u', 'origin', 'proposal/PRJNA000002_chipseq']);
  plantProposalOnMaster(other, { ...rnaPlanted('PRJNA000002', { bioproject: 'PRJNA000002' }), datasetType: 'chipseq' }, 'PRJNA000002_chipseq');
  await assert.rejects(
    startProposal({ git: createGit(repo), ticket: stubTicket(), accession: 'PRJNA000002', datasetType: 'chipseq' }),
    /Branch proposal\/PRJNA000002_chipseq already exists on origin/
  );
});

test('writeProposal records externalIds and keeps those already recorded', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const write = (externalIds) => writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: { ...manifestInput, externalIds }, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: []
  });
  const first = await write({ bioproject: 'PRJNA000001' });
  assert.deepEqual(first.manifest.externalIds, { bioproject: 'PRJNA000001' });
  assert.deepEqual(Object.keys(first.manifest).slice(0, 3), ['schemaVersion', 'accession', 'externalIds']);
  const again = await write({});
  assert.deepEqual(again.manifest.externalIds, { bioproject: 'PRJNA000001' });
});

test('writeProposal copies files and writes a valid manifest', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const tmp = join(root, 'tmp'); mkdirSync(tmp);
  const src = join(fixtures, 'proposals/GCA_000001.1/inputs');
  for (const f of ['GCA_000001.1_dataset_report.json', 'PRJNA000001_bioproject.json', 'GCA_000001.1_pubmed.json', '999001_taxonomy.json']) {
    cpSync(join(src, f), join(tmp, f));
  }
  const { dir } = await writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org',
    inputs: [join(tmp, 'GCA_000001.1_dataset_report.json'), join(tmp, 'PRJNA000001_bioproject.json'), join(tmp, 'GCA_000001.1_pubmed.json'), join(tmp, '999001_taxonomy.json')],
    curated: []
  });
  assert.equal(dir, join(repo, 'Proposals/GCA_000001.1'));
  assert.ok(existsSync(join(dir, 'inputs/GCA_000001.1_dataset_report.json')));
  const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8'));
  assert.equal(m.schemaVersion, 4);
  assert.deepEqual(m.organisms, [{ proposedOrganismAbbrev: 'tfakST-1', source: 'new', project: 'FungiDB', species: 'Testus fakeus', strain: 'ST-1', ncbiTaxonId: '999001' }]);
  assert.equal(m.curator, 'someone@apidb.org');
  assert.equal(m.ticket, undefined);
  assert.ok(!Number.isNaN(Date.parse(m.createdAt)));
});

test('writeProposal derives curated/organism.json against the rebuild branch, with organism overrides', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const write = (extra = {}) => writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], ...extra });

  const { dir, organism } = await write();
  const onDisk = JSON.parse(readFileSync(join(dir, 'curated/organism.json'), 'utf-8'));
  assert.deepEqual(onDisk, organism);
  assert.equal(organism.checkedAgainst, `origin/${REBUILD}`);
  assert.equal(organism.isReferenceStrain, 'false');
  assert.equal(organism.referenceStrainOrganismAbbrev, 'tfakST1');
  assert.equal(organism.familyRepOrganismAbbrev, 'tfakST1');

  const overrides = join(root, 'overrides.json');
  writeFileSync(overrides, JSON.stringify({ organism: { genomeVersion: '2024-05-01', familyRepOrganismAbbrev: 'other1' } }));
  const again = await write({ overrides });
  assert.equal(again.organism.genomeVersion, '2024-05-01');
  assert.equal(again.organism.familyRepOrganismAbbrev, 'other1');

  const handMade = join(root, 'organism.json');
  writeFileSync(handMade, '{}');
  await assert.rejects(write({ curated: [handMade] }), /organism\.json is derived by this script; pass curator edits with --overrides/);
});

test('writeProposal warns when the species is a live OrthoMCL core organism on the rebuild branch, and only for an annotated genome', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  const file = join(repo, 'Datasets/lib/xml/datasets/OrthoMCL.xml');
  const entry = '<dataset class="orthomclCoreFromUniprot">\n<prop name="proteomeId">UP000000001</prop>\n<prop name="organismName">Testus fakeus</prop>\n<prop name="ncbiTaxonId">777</prop>\n<prop name="abbrev">tfak</prop>\n</dataset>';
  const commitCore = (body) => {
    writeFileSync(file, `<datasets>\n${body}\n</datasets>\n`);
    execFileSync('git', ['-C', repo, 'add', '.']);
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'core']);
  };
  commitCore(entry);
  execFileSync('git', ['-C', repo, 'push', '-q']);
  refreshRebuild(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const overrides = join(root, 'overrides.json');
  const coreWarnings = async (source) => {
    const warnings = [];
    writeFileSync(overrides, JSON.stringify({ annotation: { source } }));
    await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], overrides, warn: (m) => warnings.push(m) });
    return warnings.filter((w) => w.includes('OrthoMCL core'));
  };
  const [warning, ...rest] = await coreWarnings('genbank');
  assert.deepEqual(rest, []);
  assert.match(warning, /^Warning: Testus fakeus is already an OrthoMCL core organism on origin\/rebuild02 \(tfak, Testus fakeus, taxon 777, UniProt UP000000001\); .*needs a full rebuild/);
  assert.deepEqual(await coreWarnings('none'), []);

  commitCore(`<!-- load in FungiDB as core\n${entry}\n-->`);
  execFileSync('git', ['-C', repo, 'push', '-q', '-f', 'origin', `HEAD:${REBUILD}`]);
  git.fetch();
  assert.deepEqual(await coreWarnings('genbank'), []);
});

test('writeProposal refuses an "update" override for a type that takes none', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const overrides = join(root, 'overrides.json');
  writeFileSync(overrides, JSON.stringify({ update: { datasetClass: 'productNames' } }));
  await assert.rejects(
    writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], overrides }),
    /genome-assembly proposals take no "update" override/
  );
});

test('writeProposal rejects unknown contacts', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [],
    manifestInput: { ...manifestInput, contacts: { primary: 'nobody', additional: [] } }
  }), /nobody.*not found in allContacts/);
});

test('writeProposal refuses when not on the proposal branch', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org',
    inputs: genomeInputs(root), curated: []
  }), /Expected to be on proposal\/GCA_000001\.1[\s\S]*start-proposal\.js GCA_000001\.1/);
  assert.equal(existsSync(join(repo, 'Proposals/GCA_000001.1')), false);
});

test('writeProposal lists every missing input and leaves the existing proposal alone', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const good = genomeInputs(root);
  const { dir } = await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: good, curated: [] });
  const before = readFileSync(join(dir, 'manifest.json'), 'utf-8');

  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org',
    inputs: [...good, join(root, 'tmp/missing-a.json')], curated: [join(root, 'tmp/missing-b.json')]
  }), (err) => {
    assert.match(err.message, /missing-a\.json/);
    assert.match(err.message, /missing-b\.json/);
    return true;
  });
  assert.equal(readFileSync(join(dir, 'manifest.json'), 'utf-8'), before);
  assert.ok(existsSync(join(dir, 'inputs/GCA_000001.1_dataset_report.json')));
});

test('writeProposal carries the ticket recorded on origin/master into the new manifest', async () => {
  const { repo, root } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, ticket: TICKET });
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const { dir } = await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [] });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8')).ticket, TICKET);
});

/** Plants a manifest.json in the working tree's Proposals/<accession>/ without committing it. */
function plantWorkingManifest(repo, contents, accession = 'GCA_000001.1') {
  const dir = join(repo, 'Proposals', accession);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'manifest.json'), contents);
}

test('writeProposal keeps the ticket from an older-schema manifest already in the working tree', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  plantWorkingManifest(repo, JSON.stringify({ ...plantedManifest, schemaVersion: 1, ticket: TICKET }));
  const { dir } = await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [] });
  const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8'));
  assert.equal(m.schemaVersion, 4);
  assert.deepEqual(m.ticket, TICKET);
});

test('writeProposal ignores a malformed existing manifest instead of failing', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  plantWorkingManifest(repo, '{ not json');
  const { dir } = await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [] });
  assert.equal(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8')).ticket, undefined);
});

test('writeProposal prefers manifestInput.ticket over the working-tree ticket', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  plantWorkingManifest(repo, JSON.stringify({ ...plantedManifest, ticket: TICKET }));
  const given = { system: 'github', id: '7', url: 'https://r/issues/7' };
  const { dir } = await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: { ...manifestInput, ticket: given }, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [] });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8')).ticket, given);
});

test('writeProposal prefers the working-tree ticket over a different one on origin/master', async () => {
  const { repo, root } = setupRepo();
  const onMaster = { system: 'github', id: '9', url: 'https://r/issues/9' };
  plantProposalOnMaster(repo, { ...plantedManifest, ticket: onMaster });
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  plantWorkingManifest(repo, JSON.stringify({ ...plantedManifest, ticket: TICKET }));
  const { dir } = await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [] });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8')).ticket, TICKET);
});

test('writeProposal ignores and warns about a malformed ticket in the existing manifest', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  plantWorkingManifest(repo, JSON.stringify({ ...plantedManifest, ticket: { system: 'github', id: '', url: 'nope' } }));
  const warnings = [];
  const { dir } = await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], warn: (m) => warnings.push(m) });
  assert.equal(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8')).ticket, undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /malformed ticket \(ticket\.id is required; ticket\.url must be an http\(s\) URL\)/);
});

test('writeProposal stays silent about an unparseable or ticketless existing manifest', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const warnings = [];
  for (const contents of ['{ not json', JSON.stringify(plantedManifest)]) {
    plantWorkingManifest(repo, contents);
    await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], warn: (m) => warnings.push(m) });
  }
  assert.deepEqual(warnings, []);
});

const rnaManifestInput = {
  ...manifestInput, accession: 'PRJNA000003', datasetType: 'bulk-rnaseq', organism: 'tfakST1',
  contacts: { primary: 'jane.doe', additional: [] }, skill: { name: 'propose-bulk-rnaseq', version: '2.0.0' }
};

/** RNA-seq inputs and sample annotations in a scratch dir, plus an overrides file when given. */
function rnaFiles(root, overrides) {
  const tmp = join(root, 'tmp');
  mkdirSync(tmp, { recursive: true });
  const src = join(fixtures, 'proposals/PRJNA000003/inputs');
  const inputs = ['PRJNA000003_sra_metadata.json', 'GSE0002_family.xml'].map((f) => {
    cpSync(join(src, f), join(tmp, f));
    return join(tmp, f);
  });
  const annotations = join(tmp, 'PRJNA000003_sample_annotations.json');
  cpSync(join(fixtures, 'proposals/PRJNA000003/curated/PRJNA000003_sample_annotations.json'), annotations);
  if (!overrides) return { inputs, curated: [annotations] };
  const path = join(tmp, 'overrides.json');
  writeFileSync(path, JSON.stringify(overrides));
  return { inputs, curated: [annotations], overrides: path };
}

test('writeProposal derives curated/presenter.json with the curator overrides folded in', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const { dir, presenter } = await writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org',
    ...rnaFiles(root, { presenter: { shortDisplayName: 'Cold shock', shortAttribution: 'Roe et al.' } })
  });
  const onDisk = JSON.parse(readFileSync(join(dir, 'curated/presenter.json'), 'utf-8'));
  assert.deepEqual(onDisk, presenter);
  assert.equal(onDisk.shortDisplayName, 'Cold shock');
  assert.equal(onDisk.name, undefined);
  assert.equal(existsSync(join(dir, 'curated/overrides.json')), false);
});

test('writeProposal refuses an incomplete presenter and leaves the existing proposal alone', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const complete = rnaFiles(root, { presenter: { shortDisplayName: 'Cold shock', shortAttribution: 'Roe et al.' } });
  const { dir } = await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...complete });
  const before = readFileSync(join(dir, 'curated/presenter.json'), 'utf-8');

  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', inputs: complete.inputs, curated: complete.curated
  }), /Invalid presenter for PRJNA000003 \(set missing fields under "presenter" in --overrides; injector props go under "presenter": \{ "injectorProps": \{ \.\.\. \} \}\):\n  - shortDisplayName is required and is empty\n  - shortAttribution is required and is empty/);
  assert.equal(readFileSync(join(dir, 'curated/presenter.json'), 'utf-8'), before);
});

test('writeProposal records the dataset entry: derived name and version unless overridden; the manifest has no identity', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const presenter = { shortDisplayName: 'Cold shock', shortAttribution: 'Roe et al.' };
  const derived = await writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, { presenter })
  });
  assert.deepEqual(derived.datasets.map((e) => [e.datasetClass, e.name, e.version]), [['rnaSeqExperiment', 'Doe_2024', '2024-05-01']]);
  assert.deepEqual(Object.keys(derived.manifest), ['schemaVersion', 'accession', 'datasetType', 'organisms', 'contacts', 'curator', 'createdAt', 'skill']);

  const chosen = await writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org',
    ...rnaFiles(root, { name: 'Doe_cold_shock_2024', version: '2024-06-02', presenter })
  });
  const onDisk = JSON.parse(readFileSync(join(chosen.dir, 'curated', 'datasets.json'), 'utf-8'));
  assert.deepEqual(onDisk.datasets.map((e) => [e.name, e.version]), [['Doe_cold_shock_2024', '2024-06-02']]);
});

test('writeProposal asks for a version it cannot derive', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const { inputs, curated, overrides } = rnaFiles(root, { presenter: { shortDisplayName: 'x', shortAttribution: 'y' } });
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', curated,
    inputs: inputs.filter((f) => !f.endsWith('_family.xml')), overrides
  }), /No name or version could be derived for PRJNA000003; set "name" and "version" in the --overrides file/);
  assert.equal(existsSync(join(repo, 'Proposals/PRJNA000003')), false);
});

test('writeProposal refuses a name built from the accession', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org',
    ...rnaFiles(root, { name: 'PRJNA000003', presenter: { shortDisplayName: 'x', shortAttribution: 'y' } })
  }), /name "PRJNA000003" must be readable, not built from the accession/);
});

const coldShock = { name: 'Doe_cold_shock_2024', presenter: { shortDisplayName: 'Cold shock', shortAttribution: 'Roe et al.' } };

test('writeProposal derives curated/datasets.json with the one entry of a single-entry type', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const { dir, datasets } = await writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock)
  });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'curated/datasets.json'), 'utf-8')), { schemaVersion: 2, datasets });
  assert.equal(existsSync(join(dir, 'curated/dataset.json')), false);
  assert.deepEqual(datasets[0].source, { type: 'sra' });
  assert.equal(datasets[0].props.isStrandSpecific, 'true');
});

test('re-writing a proposal in the old shape writes datasets.json and drops dataset.json and the manifest identity', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const write = () => writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock) });
  const { dir, datasets: [entry] } = await write();
  const manifestPath = join(dir, 'manifest.json');
  const { datasetClass, name, version, props, source } = entry;
  writeFileSync(manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(manifestPath, 'utf-8')), datasetClass, name, version }, null, 2) + '\n');
  writeFileSync(join(dir, 'curated', 'dataset.json'), JSON.stringify({ schemaVersion: 1, props, source }, null, 2) + '\n');
  rmSync(join(dir, 'curated', 'datasets.json'));
  const again = await write();
  assert.deepEqual(again.datasets, [entry]);
  assert.equal(existsSync(join(dir, 'curated', 'dataset.json')), false);
  const onDisk = JSON.parse(readFileSync(manifestPath, 'utf-8'));
  assert.deepEqual(['datasetClass', 'name', 'version'].filter((k) => k in onDisk), []);
});

test('a genome proposal writes no dataset entries and takes no name or version', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const write = (extra = {}) => writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], warn: () => {}, ...extra });
  const { dir, datasets } = await write();
  assert.deepEqual(datasets, []);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'curated', 'datasets.json'), 'utf-8')), { schemaVersion: 2, datasets: [] });
  const overrides = join(root, 'overrides.json');
  writeFileSync(overrides, JSON.stringify({ name: 'GenBank' }));
  await assert.rejects(write({ overrides }), /genome-assembly proposals take no name or version; their dataset entries come from preprocessing/);
});

const PRODUCTS = { datasetClass: 'productNames', name: 'GenBank', version: '$$functAnnotVersion$$', props: {}, source: { type: 'server', paths: ['/staging/products.txt'] } };
const KEPT_CONSTANTS = { functAnnotVersion: '2017-03-09' };

/** Amends a written genome proposal the way preprocessing does: one entry and its constants. */
function amendAsPreprocessing(dir) {
  writeFileSync(join(dir, 'curated', 'datasets.json'), JSON.stringify({ schemaVersion: 2, datasets: [PRODUCTS] }, null, 2) + '\n');
  const record = join(dir, 'curated', 'organism.json');
  writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, 'utf-8')), constants: KEPT_CONSTANTS }, null, 2) + '\n');
}

test('re-writing a genome proposal keeps the entries and constants preprocessing added to the working tree', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const write = () => writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], warn: () => {} });
  const { dir } = await write();
  amendAsPreprocessing(dir);
  const again = await write();
  assert.deepEqual(again.datasets, [PRODUCTS]);
  assert.deepEqual(again.organism.constants, KEPT_CONSTANTS);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'curated', 'organism.json'), 'utf-8')).constants, KEPT_CONSTANTS);
});

test('re-writing an amended genome proposal keeps the amended organism props and schema version 2', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const write = () => writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], warn: () => {} });
  const { dir } = await write();
  const recordPath = join(dir, 'curated', 'organism.json');
  const amended = { annotationIncludesTRNAs: 'true', maxIntronSize: '1000', isHugeGenome: 'false', isNotEbiGenome: 'true', isCore: 'false', runExportPred: 'false', isFamilyRepresentative: 'false', familyNcbiTaxonIds: '1', familyNameForFiles: 'Testaceae', orthomclAbbrev: 'tfkp' };
  writeFileSync(recordPath, JSON.stringify({ ...JSON.parse(readFileSync(recordPath, 'utf-8')), ...amended, schemaVersion: 2 }, null, 2) + '\n');
  const again = await write();
  const onDisk = JSON.parse(readFileSync(recordPath, 'utf-8'));
  assert.equal(onDisk.schemaVersion, 2);
  assert.deepEqual(Object.fromEntries(Object.keys(amended).map((k) => [k, onDisk[k]])), amended);
  assert.equal(again.organism.orthomclAbbrev, 'tfkp');
});

test('re-writing an amended genome proposal keeps the family representative the amendment set, unless Phase 1 derives or is given one', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const write = (extra = {}) => writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], warn: () => {}, ...extra });
  const emptied = join(root, 'empty-rep.json');
  writeFileSync(emptied, JSON.stringify({ organism: { familyRepOrganismAbbrev: '' } }));
  const { dir, organism } = await write({ overrides: emptied });
  const recordPath = join(dir, 'curated', 'organism.json');
  const repOf = () => JSON.parse(readFileSync(recordPath, 'utf-8')).familyRepOrganismAbbrev;
  assert.equal(organism.familyRepOrganismAbbrev, '');
  const amend = (rep) => writeFileSync(recordPath, JSON.stringify({ ...JSON.parse(readFileSync(recordPath, 'utf-8')), familyRepOrganismAbbrev: rep, orthomclAbbrev: 'tfak', schemaVersion: 2 }, null, 2) + '\n');
  amend('x');
  await write({ overrides: emptied });
  assert.equal(repOf(), 'x');
  const given = join(root, 'given-rep.json');
  writeFileSync(given, JSON.stringify({ organism: { familyRepOrganismAbbrev: 'y' } }));
  await write({ overrides: given });
  assert.equal(repOf(), 'y');
  amend('x');
  await write();
  assert.equal(repOf(), 'tfakST1');
});

test('re-writing a genome proposal with no working copy keeps the entries and constants on master', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const write = () => writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], warn: () => {} });
  const { dir } = await write();
  amendAsPreprocessing(dir);
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'preprocessing amends GCA_000001.1']);
  execFileSync('git', ['-C', repo, 'push', '-q', 'origin', 'HEAD:master']);
  rmSync(dir, { recursive: true });
  const again = await write();
  assert.deepEqual(again.datasets, [PRODUCTS]);
  assert.deepEqual(again.organism.constants, KEPT_CONSTANTS);
});

test('re-writing a genome proposal refuses a kept entry whose datasetName a sibling on master already uses', async () => {
  const { repo, root } = setupRepo();
  plantProposalOnMaster(repo, {
    ...plantedManifest, accession: 'PRJNA000009', datasetType: 'bulk-rnaseq',
    organisms: [{ proposedOrganismAbbrev: 'tfakST-1', source: { proposal: 'GCA_000001.1' }, project: 'FungiDB' }]
  }, 'PRJNA000009', [PRODUCTS]);
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const write = () => writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], warn: () => {} });
  const { dir } = await write();
  amendAsPreprocessing(dir);
  await assert.rejects(write(), (e) => e.message === 'Proposal PRJNA000009 on master already uses the name "GenBank" for tfakST-1; give the entry a distinct name, for example by appending a numeric suffix');
  writeFileSync(join(dir, 'curated', 'datasets.json'), JSON.stringify({ schemaVersion: 2, datasets: [{ ...PRODUCTS, name: 'GenBank_2' }] }, null, 2) + '\n');
  assert.deepEqual((await write()).datasets.map((e) => e.name), ['GenBank_2']);
});

test('writeProposal refuses a name the organism file already has', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, { ...coldShock, name: 'Existing_2020' })
  }), /Datasets\/lib\/xml\/datasets\/FungiDB\/tfakST1\.xml on origin\/rebuild02 already has a rnaSeqExperiment named "Existing_2020"/);
});

test('writeProposal refuses a name an additional organism already has', async () => {
  const { repo, root } = setupRepo();
  cpSync(join(fixtures, 'tfakST1.xml'), join(repo, 'Datasets/lib/xml/datasets/FungiDB/tfakST2.xml'));
  const path = join(repo, 'Datasets/lib/xml/datasets/FungiDB/tfakST2.xml');
  writeFileSync(path, readFileSync(path, 'utf-8').replace('Existing_2020', 'Doe_cold_shock_2024'));
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'tfakST2']);
  execFileSync('git', ['-C', repo, 'push', '-q']);
  refreshRebuild(repo);
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const files = rnaFiles(root, coldShock);
  const [annotations] = files.curated;
  const tagged = JSON.parse(readFileSync(annotations, 'utf-8'));
  tagged.samples.forEach((sample) => { sample.organisms = ['tfakST1', 'tfakST2']; });
  writeFileSync(annotations, JSON.stringify(tagged));
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: { ...rnaManifestInput, additionalOrganisms: ['tfakST2'] }, curator: 'someone@apidb.org', ...files
  }), /FungiDB\/tfakST2\.xml on origin\/rebuild02 already has a rnaSeqExperiment named "Doe_cold_shock_2024"/);
});

test('writeProposal records the RNA-seq organisms as loaded organisms', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const { manifest } = await writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock)
  });
  assert.equal(manifest.schemaVersion, 4);
  assert.deepEqual(manifest.organisms, loaded('tfakST1'));
  for (const k of ['organismAbbrev', 'referenceOrganismAbbrev', 'additionalOrganismAbbrevs']) assert.equal(manifest[k], undefined, k);
  assert.equal(manifest.targetBuild, undefined);
});

test('a genome proposal refuses additional organisms', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: { ...manifestInput, additionalOrganisms: ['tfakST2'] }, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: []
  }), /genome-assembly proposals align to one organism; --also-organism is not allowed/);
});

test('a genome proposal takes organism overrides over what the assembly report says', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const overrides = join(root, 'organism-overrides.json');
  writeFileSync(overrides, JSON.stringify({ organism: { strain: 'ST 1' } }));
  const { manifest } = await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], overrides });
  assert.deepEqual(manifest.organisms, [{ proposedOrganismAbbrev: 'tfakST-1', source: 'new', project: 'FungiDB', species: 'Testus fakeus', strain: 'ST 1', ncbiTaxonId: '999001' }]);
});

test('a genome proposal whose report names no species says how to set one', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const inputs = genomeInputs(root);
  const report = JSON.parse(readFileSync(inputs[0], 'utf-8'));
  delete report.reports[0].organism.organism_name;
  writeFileSync(inputs[0], JSON.stringify(report));
  await assert.rejects(writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs, curated: [] }),
    /organisms\[0\]\.species must name a genus and species; set "organism": \{ "species": "<Genus species>" \} in --overrides/);

  const overrides = join(root, 'organism-overrides.json');
  writeFileSync(overrides, JSON.stringify({ organism: { species: 'Testus fakeus' } }));
  const { manifest } = await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs, curated: [], overrides });
  assert.equal(manifest.organisms[0].species, 'Testus fakeus');
});

test('a genome proposal whose report has no strain takes its isolate, and warns', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const inputs = genomeInputs(root);
  const report = JSON.parse(readFileSync(inputs[0], 'utf-8'));
  report.reports[0].organism.infraspecific_names = { isolate: 'Iso 7' };
  writeFileSync(inputs[0], JSON.stringify(report));
  const warnings = [];
  const { manifest } = await writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: { ...manifestInput, organism: 'tfakIso_7' }, curator: 'someone@apidb.org',
    inputs, curated: [], warn: (m) => warnings.push(m)
  });
  assert.equal(manifest.organisms[0].strain, 'Iso 7');
  assert.deepEqual(warnings, ['Warning: the assembly report has no strain; using isolate "Iso 7" as the strain. Set "organism": { "strain": ... } in --overrides to change it.']);
});

test('an RNA-seq proposal refuses organism overrides', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, { ...coldShock, organism: { strain: 'x' } })
  }), /bulk-rnaseq proposals take no "organism" overrides; they apply to genome proposals/);
});

test('writeProposal refuses a name another proposal on master already uses', async () => {
  const { repo, root } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, accession: 'PRJNA000009', datasetType: 'bulk-rnaseq',
    organisms: loaded('tfakST1'),
    datasetClass: 'rnaSeqExperiment', name: 'Doe_cold_shock_2024', version: '2024-05-01' });
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock)
  }), /Proposal PRJNA000009 on master already uses the name "Doe_cold_shock_2024" for tfakST1/);
});

test('writeProposal refuses a name another proposal on master uses for one of its additional organisms', async () => {
  const { repo, root } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, accession: 'PRJNA000009', datasetType: 'bulk-rnaseq',
    organisms: loaded('tfakST2', 'tfakST1'),
    datasetClass: 'rnaSeqExperiment', name: 'Doe_cold_shock_2024', version: '2024-05-01' });
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock)
  }), /Proposal PRJNA000009 on master already uses the name "Doe_cold_shock_2024" for tfakST1/);
});

test('writeProposal refuses a name a proposal on master in the old shape uses', async () => {
  const { repo, root } = setupRepo();
  const dir = join(repo, 'Proposals', 'PRJNA000009');
  mkdirSync(join(dir, 'curated'), { recursive: true });
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ ...plantedManifest, accession: 'PRJNA000009', datasetType: 'bulk-rnaseq', organisms: loaded('tfakST1'),
    datasetClass: 'rnaSeqExperiment', name: 'Doe_cold_shock_2024', version: '2024-05-01' }, null, 2) + '\n');
  cpSync(join(fixtures, 'proposals/PRJNA000002/curated/dataset.json'), join(dir, 'curated', 'dataset.json'));
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'plant PRJNA000009 in the old shape']);
  execFileSync('git', ['-C', repo, 'push', '-q']);
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock)
  }), /Proposal PRJNA000009 on master already uses the name "Doe_cold_shock_2024" for tfakST1/);
});

test('writeProposal checks every entry of a proposal on master', async () => {
  const { repo, root } = setupRepo();
  const entry = (datasetClass) => ({ datasetClass, name: 'Doe_cold_shock_2024', version: '2024-05-01', props: {}, source: { type: 'sra' } });
  plantProposalOnMaster(repo, { ...plantedManifest, accession: 'PRJNA000009', datasetType: 'bulk-rnaseq', organisms: loaded('tfakST1') }, 'PRJNA000009',
    [entry('chipSeqExperiment'), entry('rnaSeqExperiment')]);
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock)
  }), /Proposal PRJNA000009 on master already uses the name "Doe_cold_shock_2024" for tfakST1/);
});

test('writeProposal still sees the names of a proposal on master that fails validation', async () => {
  const { repo, root } = setupRepo();
  const bad = (name) => ({ datasetClass: 'rnaSeqExperiment', name, version: 'not-a-date', props: 'nope', extra: 1 });
  plantProposalOnMaster(repo, { ...plantedManifest, accession: 'PRJNA000009', datasetType: 'bulk-rnaseq', organisms: loaded('tfakST1') }, 'PRJNA000009',
    [null, { datasetClass: 5, name: 'x' }, bad('Other_name'), bad('Doe_cold_shock_2024')]);
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock)
  }), /Proposal PRJNA000009 on master already uses the name "Doe_cold_shock_2024" for tfakST1/);
});

test('writeProposal is not stopped by a proposal on master whose datasets.json is unreadable', async () => {
  const { repo, root } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, accession: 'PRJNA000009', datasetType: 'bulk-rnaseq', organisms: loaded('tfakST1') }, 'PRJNA000009', []);
  writeFileSync(join(repo, 'Proposals/PRJNA000009/curated/datasets.json'), '{not json');
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'break PRJNA000009']);
  execFileSync('git', ['-C', repo, 'push', '-q']);
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const { manifest } = await writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock)
  });
  assert.equal(manifest.accession, 'PRJNA000003');
});

test('writeProposal allows a sibling of another dataset class to use the same name', async () => {
  const { repo, root } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, accession: 'PRJNA000003', datasetType: 'chipseq',
    organisms: loaded('tfakST1'),
    datasetClass: 'chipSeqExperiment', name: 'Doe_cold_shock_2024', version: '2024-05-01' });
  const git = createGit(repo);
  const { proposalId } = await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  assert.equal(proposalId, 'PRJNA000003_bulk-rnaseq');
  const { dir, manifest } = await writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, proposalId, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock)
  });
  assert.equal(dir, join(repo, 'Proposals/PRJNA000003_bulk-rnaseq'));
  assert.equal(manifest.accession, 'PRJNA000003');
});

test('writeProposal allows another dataset class at another accession to use the same name', async () => {
  const { repo, root } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, accession: 'PRJNA000009', datasetType: 'chipseq',
    organisms: loaded('tfakST1'),
    datasetClass: 'chipSeqExperiment', name: 'Doe_cold_shock_2024', version: '2024-05-01' });
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const { manifest } = await writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock)
  });
  assert.equal(manifest.accession, 'PRJNA000003');
});

test('publishProposal titles the ticket with the proposal id', async () => {
  const { repo, root } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, accession: 'PRJNA000003', datasetType: 'chipseq', organisms: loaded('tfakST1'), ticket: TICKET });
  const gh = stubGh();
  const git = createGit(repo, { exec: gh.exec });
  const { proposalId } = await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, proposalId, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock) });
  const ticket = stubTicket();
  await publishProposal({ git, ticket, repoPath: repo, proposalId, build: '02' });
  const create = ticket.calls.find((c) => c[0] === 'create');
  assert.equal(create[1], '[FungiDB] PRJNA000003_bulk-rnaseq T. fakeus tfakST1');
  assert.match(create[2], /^Proposal: `Proposals\/PRJNA000003_bulk-rnaseq`$/m);
});

const SIBLING_ID_ADVICE = "You are on proposal/PRJNA000003_bulk-rnaseq; this proposal's id is PRJNA000003_bulk-rnaseq. Pass PRJNA000003_bulk-rnaseq (write-proposal.js --proposal PRJNA000003_bulk-rnaseq, publish-proposal.js PRJNA000003_bulk-rnaseq).";
const treeStatus = (repo) => execFileSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf-8' });

test('writeProposal on a sibling branch, given the bare accession, names the sibling id and touches nothing', async () => {
  const { repo, root } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, accession: 'PRJNA000003', datasetType: 'chipseq', organisms: loaded('tfakST1'), ticket: TICKET });
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const before = treeStatus(repo);
  await assert.rejects(writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, proposalId: 'PRJNA000003', manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock) }),
    (e) => e.message === SIBLING_ID_ADVICE);
  assert.equal(treeStatus(repo), before);
});

test('publishProposal on a sibling branch, given the bare accession, names the sibling id and touches nothing', async () => {
  const { repo, root } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, accession: 'PRJNA000003', datasetType: 'chipseq', organisms: loaded('tfakST1'), ticket: TICKET });
  const gh = stubGh();
  const git = createGit(repo, { exec: gh.exec });
  const { proposalId } = await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, proposalId, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock) });
  const before = treeStatus(repo);
  const ticket = stubTicket();
  await assert.rejects(publishProposal({ git, ticket, repoPath: repo, proposalId: 'PRJNA000003', build: '02' }), (e) => e.message === SIBLING_ID_ADVICE);
  assert.equal(treeStatus(repo), before);
  assert.deepEqual(ticket.calls, []);
});

/** Commits files (repo-relative path to contents) to master and moves the rebuild branch there. */
function commitToRebuild(repo, files) {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(repo, rel, '..'), { recursive: true });
    writeFileSync(join(repo, rel), text);
  }
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'rebuild content']);
  execFileSync('git', ['-C', repo, 'push', '-q']);
  refreshRebuild(repo);
}

/** An organism file for abbrev holding one rnaSeqExperiment named name. */
const organismFileNaming = (abbrev, name) => readFileSync(join(fixtures, 'tfakST1.xml'), 'utf-8').replace(/tfakST1/g, abbrev).replace('Existing_2020', name);

/** RNA-seq files with every sample tagged for tfakST1 and tfakST2. */
function rnaFilesForBoth(root, overrides) {
  const files = rnaFiles(root, overrides);
  const a = JSON.parse(readFileSync(files.curated[0], 'utf-8'));
  a.samples.forEach((sample) => { sample.organisms = ['tfakST1', 'tfakST2']; });
  writeFileSync(files.curated[0], JSON.stringify(a));
  return files;
}
const bothInput = { ...rnaManifestInput, additionalOrganisms: ['tfakST2'] };
const tfakST2File = { 'Datasets/lib/xml/datasets/FungiDB/tfakST2.xml': organismFileNaming('tfakST2', 'Existing_2020') };
/** A presenter file holding one presenter that claims datasets by pattern. */
const patternPresenter = (name, pattern) => `<?xml version="1.0"?>\n<datasetPresenters>\n  <datasetPresenter name="${name}"\n                    datasetNamePattern="${pattern}">\n  </datasetPresenter>\n</datasetPresenters>\n`;
const CHOOSE = 'choose another "name" in --overrides';
const tgonFile = (name) => ({ 'Datasets/lib/xml/datasets/ToxoDB/tgonME49.xml': organismFileNaming('tgonME49', name) });

test('a multi-organism name is refused when an organism file in another project has it; one organism may share it', async () => {
  const { repo, root } = setupRepo();
  commitToRebuild(repo, { ...tfakST2File, ...tgonFile('Doe_cold_shock_2024') });
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock) });
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: bothInput, curator: 'someone@apidb.org', ...rnaFilesForBoth(root, coldShock)
  }), (e) => e.message === `Datasets/lib/xml/datasets/ToxoDB/tgonME49.xml on origin/rebuild02 already has a rnaSeqExperiment named "Doe_cold_shock_2024", which the multi-organism presenter's datasetNamePattern "%_Doe_cold_shock_2024_rnaSeq_RSRC" would also match; ${CHOOSE}`);
});

test('a multi-organism name is refused when its pattern would match a longer name in any organism file', async () => {
  const { repo, root } = setupRepo();
  commitToRebuild(repo, { ...tfakST2File, ...tgonFile('X_Doe_cold_shock_2024') });
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: bothInput, curator: 'someone@apidb.org', ...rnaFilesForBoth(root, coldShock)
  }), (e) => e.message === `Datasets/lib/xml/datasets/ToxoDB/tgonME49.xml on origin/rebuild02 already has a rnaSeqExperiment named "X_Doe_cold_shock_2024", which the multi-organism presenter's datasetNamePattern "%_Doe_cold_shock_2024_rnaSeq_RSRC" would also match; ${CHOOSE}`);
});

test('a name is refused when any datasetNamePattern on the rebuild branch would match its dataset, whatever the presenter is called', async () => {
  for (const [presenter, pattern] of [['cold_shock_2024_rnaSeq_RSRC', '%_cold_shock_2024_rnaSeq_RSRC'], ['HPI_Doe_cold_ebi_rnaSeq_RSRC', '%Doe_cold%_rnaSeq_RSRC']]) {
    const { repo, root } = setupRepo();
    commitToRebuild(repo, { 'Model/lib/xml/datasetPresenters/ToxoDB.xml': patternPresenter(presenter, pattern) });
    const git = createGit(repo);
    await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
    await assert.rejects(writeProposal({
      rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock)
    }), (e) => e.message === `Model/lib/xml/datasetPresenters/ToxoDB.xml on origin/rebuild02 has a presenter with datasetNamePattern "${pattern}", which would also match this proposal's dataset tfakST1_Doe_cold_shock_2024_rnaSeq_RSRC; ${CHOOSE}`);
  }
});

test('a name is refused when a multi-organism proposal on master would match by pattern, either way round', async () => {
  const planted = (name, organisms) => ({ ...plantedManifest, accession: 'PRJNA000009', datasetType: 'bulk-rnaseq', organisms,
    datasetClass: 'rnaSeqExperiment', name, version: '2024-05-01' });

  const single = setupRepo();
  plantProposalOnMaster(single.repo, planted('cold_shock_2024', loadedIn('ToxoDB', 'tgonME49', 'tgonRH')));
  let git = createGit(single.repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: single.repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(single.root, coldShock)
  }), (e) => e.message === `Proposal PRJNA000009 on master is multi-organism, and its datasetNamePattern "%_cold_shock_2024_rnaSeq_RSRC" would also match this proposal's dataset tfakST1_Doe_cold_shock_2024_rnaSeq_RSRC; ${CHOOSE}`);

  const multi = setupRepo();
  commitToRebuild(multi.repo, tfakST2File);
  plantProposalOnMaster(multi.repo, planted('X_Doe_cold_shock_2024', loadedIn('ToxoDB', 'tgonME49')));
  git = createGit(multi.repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: multi.repo, manifestInput: bothInput, curator: 'someone@apidb.org', ...rnaFilesForBoth(multi.root, coldShock)
  }), (e) => e.message === `Proposal PRJNA000009 on master names a dataset tgonME49_X_Doe_cold_shock_2024_rnaSeq_RSRC, which this proposal's datasetNamePattern "%_Doe_cold_shock_2024_rnaSeq_RSRC" would also match; ${CHOOSE}`);
});

test('a name that only a longer name (Doe_cold_shock_2024b) extends is free, for one organism or several', async () => {
  const { repo, root } = setupRepo();
  commitToRebuild(repo, {
    ...tfakST2File, ...tgonFile('Doe_cold_shock_2024b'),
    'Model/lib/xml/datasetPresenters/ToxoDB.xml': patternPresenter('Doe_cold_shock_2024b_rnaSeq_RSRC', '%_Doe_cold_shock_2024b_rnaSeq_RSRC')
  });
  plantProposalOnMaster(repo, { ...plantedManifest, accession: 'PRJNA000009', datasetType: 'bulk-rnaseq', organisms: loadedIn('ToxoDB', 'tgonME49', 'tgonRH'),
    datasetClass: 'rnaSeqExperiment', name: 'Doe_cold_shock_2024b', version: '2024-05-01' });
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock) });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: bothInput, curator: 'someone@apidb.org', ...rnaFilesForBoth(root, coldShock), curatedEdits: 'replace' });
});

test('a single-organism name another single-organism proposal on master uses for another organism is free', async () => {
  const { repo, root } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, accession: 'PRJNA000009', datasetType: 'bulk-rnaseq', organisms: loadedIn('ToxoDB', 'tgonME49'),
    datasetClass: 'rnaSeqExperiment', name: 'Doe_cold_shock_2024', version: '2024-05-01' });
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock) });
});


test('writeProposal refuses an organism with no dataset file in the project', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: { ...rnaManifestInput, organism: 'nopeST1' }, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock)
  }), /Organisms do not check out against origin\/rebuild02:\n  - nopeST1 is not an organism on origin\/rebuild02 and no genome proposal on master proposes it/);
});

test('writeProposal refuses a hand-written dataset.json among the curated files', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const handWritten = join(root, 'dataset.json');
  writeFileSync(handWritten, '{}');
  const files = rnaFiles(root, coldShock);
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...files, curated: [...files.curated, handWritten]
  }), /dataset\.json is derived by this script; pass curator edits with --overrides/);
});

test('writeProposal refuses a hand-written datasets.json among the curated files', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const handWritten = join(root, 'datasets.json');
  writeFileSync(handWritten, '{}');
  const files = rnaFiles(root, coldShock);
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...files, curated: [...files.curated, handWritten]
  }), /datasets\.json is derived by this script; pass curator edits with --overrides/);
});

test('a single-entry type takes a literal name and version from --overrides, not a $$constant$$', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const write = (overrides) => writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, { ...coldShock, ...overrides })
  });
  await assert.rejects(write({ name: '$$organismAbbrev$$' }), /Invalid dataset identity for PRJNA000003:\n  - name may contain only letters, digits and underscores, and must start with a letter$/);
  await assert.rejects(write({ version: '$$functAnnotVersion$$' }), /Invalid dataset identity for PRJNA000003:\n  - version must be a date, YYYY-MM-DD$/);
});

test('a genome proposal refuses dataset overrides', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const overrides = join(root, 'overrides.json');
  writeFileSync(overrides, JSON.stringify({ dataset: { props: {} } }));
  await assert.rejects(writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], warn: () => {}, overrides }),
    /genome-assembly proposals take no dataset overrides; their dataset entries come from preprocessing/);
});

test('types without deriveEntries refuse an entries override', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const overrides = join(root, 'overrides.json');
  writeFileSync(overrides, JSON.stringify({ entries: [] }));
  await assert.rejects(writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], warn: () => {}, overrides }),
    /genome-assembly proposals take no entries override/);
  const rna = setupRepo();
  const rnaGit = createGit(rna.repo);
  await startProposal({ git: rnaGit, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git: rnaGit, repoPath: rna.repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(rna.root, { ...coldShock, entries: [] })
  }), /bulk-rnaseq proposals take no entries override/);
});

test('re-writing a genome proposal keeps the working tree entries over master\'s when they differ', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const write = () => writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], warn: () => {} });
  const { dir } = await write();
  amendAsPreprocessing(dir);
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'preprocessing amends GCA_000001.1']);
  execFileSync('git', ['-C', repo, 'push', '-q', 'origin', 'HEAD:master']);
  writeFileSync(join(dir, 'curated', 'datasets.json'), JSON.stringify({ schemaVersion: 2, datasets: [{ ...PRODUCTS, name: 'Working' }] }, null, 2) + '\n');
  assert.deepEqual((await write()).datasets.map((e) => e.name), ['Working']);
});

test('re-writing a genome proposal whose entries on master are invalid says they were read from master', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const write = () => writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], warn: () => {} });
  const { dir } = await write();
  writeFileSync(join(dir, 'curated', 'datasets.json'), JSON.stringify({ schemaVersion: 2, datasets: [{ ...PRODUCTS, props: 'nope' }] }, null, 2) + '\n');
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'bad entries for GCA_000001.1']);
  execFileSync('git', ['-C', repo, 'push', '-q', 'origin', 'HEAD:master']);
  rmSync(dir, { recursive: true });
  await assert.rejects(write(), /Invalid dataset entries of GCA_000001\.1:[\s\S]*\(read from origin\/master; restore the proposal in the working tree to fix it\)/);
});

test('writeProposal refuses a hand-written presenter.json among the curated files', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const handWritten = join(root, 'presenter.json');
  writeFileSync(handWritten, '{}');
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', inputs: rnaFiles(root).inputs, curated: [handWritten]
  }), /presenter\.json is derived by this script; pass curator edits with --overrides/);
  assert.equal(existsSync(join(repo, 'Proposals/PRJNA000003')), false);
});

test('writeProposal writes the curated artifacts beside presenter.json', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const { dir } = await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock) });
  for (const f of ['samplesheet.csv', 'analysisConfig.xml', 'entity-sample.tsv', 'entity-sample.yaml']) {
    assert.equal(readFileSync(join(dir, 'curated', 'tfakST1', f), 'utf-8'), readFileSync(join(fixtures, 'proposals/PRJNA000003/curated/tfakST1', f), 'utf-8'), f);
  }
});

test('writeProposal refuses a --curated file it derives itself', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const files = rnaFiles(root, coldShock);
  const sheet = join(root, 'tmp', 'samplesheet.csv');
  writeFileSync(sheet, 'sample,fastq_1,fastq_2\n');
  await assert.rejects(writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...files, curated: [...files.curated, sheet] }),
    /samplesheet\.csv is derived by this script/);
});

const chipManifestInput = {
  ...rnaManifestInput, accession: 'PRJNA000011', datasetType: 'chipseq', skill: { name: 'propose-chipseq', version: '2.6.0' }
};
const chipOverrides = (experimentType) => ({
  name: 'Doe_histone_2025', version: '2025-04-01',
  presenter: { shortDisplayName: 'Tfak histone', shortAttribution: 'Doe 2025' },
  dataset: { props: { experimentType } }
});

/** ChIP-seq inputs, annotations changed by edit, and overrides in a scratch dir. */
function chipFiles(root, experimentType, edit) {
  const tmp = join(root, 'tmp');
  mkdirSync(tmp, { recursive: true });
  const src = join(fixtures, 'proposals/PRJNA000011');
  const sra = join(tmp, 'PRJNA000011_sra_metadata.json');
  cpSync(join(src, 'inputs/PRJNA000011_sra_metadata.json'), sra);
  const annotationsFile = join(tmp, 'PRJNA000011_sample_annotations.json');
  const annotations = JSON.parse(readFileSync(join(src, 'curated/PRJNA000011_sample_annotations.json'), 'utf-8'));
  edit(annotations);
  writeFileSync(annotationsFile, JSON.stringify(annotations));
  const overrides = join(tmp, 'overrides.json');
  writeFileSync(overrides, JSON.stringify(chipOverrides(experimentType)));
  return { inputs: [sra], curated: [annotationsFile], overrides };
}

test('writeProposal warns about a chipseq ChIP sample without an input', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000011', datasetType: 'bulk-rnaseq' });
  const warnings = [];
  const dropH3Input = (a) => { delete a.samples.find((s) => s.sampleId === 'BF_H3_ChIP').input; };
  await writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: chipManifestInput, curator: 'someone@apidb.org',
    ...chipFiles(root, 'histonemod', dropH3Input), warn: (m) => warnings.push(m)
  });
  assert.ok(warnings.includes('Warning: ChIP sample BF_H3_ChIP has no input, so no peaks are called for it'), warnings.join('\n'));
});

test('writeProposal refuses a chipseq histonemod experiment without inputs', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000011', datasetType: 'bulk-rnaseq' });
  const dropInputs = (a) => {
    a.samples = a.samples.filter((s) => s.role !== 'input');
    for (const s of a.samples) delete s.input;
  };
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: chipManifestInput, curator: 'someone@apidb.org', ...chipFiles(root, 'histonemod', dropInputs)
  }), /experimentType histonemod needs input samples/);
});

// --- publishProposal -------------------------------------------------------

/** start + write a proposal on its branch, ready to publish. */
async function preparedProposal({ planted, gh = stubGh() } = {}) {
  const { repo, root, bare } = setupRepo();
  if (planted) plantProposalOnMaster(repo, planted);
  const git = createGit(repo, { exec: gh.exec });
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [] });
  return { repo, root, bare, git, gh };
}

/** The --body passed to the one gh pr create call. */
const prBody = (gh) => {
  const args = gh.calls.find(a => a[0] === 'pr' && a[1] === 'create');
  return args[args.indexOf('--body') + 1];
};

test('publishProposal creates the ticket, commits it in the manifest, opens a PR citing it', async () => {
  const { repo, git, gh } = await preparedProposal();
  const ticket = stubTicket();
  const result = await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' });

  assert.equal(result.prUrl, 'https://github.com/VEuPathDB/VEuPathDatasets/pull/7');
  assert.equal(result.ticket.id, '42');
  assert.equal(result.resumed, false);
  assert.equal(git.isClean(), true);
  assert.equal(gh.calls[0][0], 'auth');
  assert.equal(gh.creates(), 1);
  assert.equal(ticket.calls[0][0], 'create');
  assert.equal(ticket.calls[0][3], '02');
  assert.match(ticket.calls[0][2], /^Proposal: `Proposals\/GCA_000001\.1`$/m);
  assert.match(prBody(gh), /^Part of https:\/\/r\/issues\/42\n/);
  assert.match(prBody(gh), /^Proposal: `Proposals\/GCA_000001\.1`$/m);
  assert.deepEqual(ticket.notes, ['Pull request: https://github.com/VEuPathDB/VEuPathDatasets/pull/7']);
  const onRemote = JSON.parse(git.showFile('origin/proposal/GCA_000001.1', 'Proposals/GCA_000001.1/manifest.json'));
  assert.deepEqual(onRemote.ticket, TICKET);
  assert.equal(git.commitsForPath('origin/proposal/GCA_000001.1', 'Proposals/GCA_000001.1').length, 1);
});

test('publishProposal lists each dataset entry as class, name and version', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo, { exec: stubGh().exec });
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock) });
  const ticket = stubTicket();
  await publishProposal({ git, ticket, repoPath: repo, proposalId: 'PRJNA000003', build: '02' });
  const create = ticket.calls.find((c) => c[0] === 'create');
  assert.match(create[2], /^Dataset: rnaSeqExperiment Doe_cold_shock_2024 2024-05-01$/m);
  assert.doesNotMatch(create[2], /^(Name|Version): /m);
});

test('publishProposal lists entries of one class and name apart by their soTerm', async () => {
  const { repo, git } = await preparedProposal();
  const entry = (soTerm) => ({
    datasetClass: 'fasta_secondary_genome', name: 'asm', version: '2024-05-01',
    props: { ncbiTaxonId: '$$ncbiTaxonId$$', table: 'DoTS::ExternalNASequence', soTerm, sourceIdRegex: '^>(\\S+)' },
    source: { type: 'server', paths: ['/x'] }
  });
  writeFileSync(join(repo, 'Proposals', 'GCA_000001.1', 'curated', 'datasets.json'), JSON.stringify({ schemaVersion: 2, datasets: [entry('supercontig'), entry('contig')] }));
  const ticket = stubTicket();
  await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' });
  const create = ticket.calls.find((c) => c[0] === 'create');
  assert.match(create[2], /^Dataset: fasta_secondary_genome asm \(supercontig\) 2024-05-01$/m);
  assert.match(create[2], /^Dataset: fasta_secondary_genome asm \(contig\) 2024-05-01$/m);
});

test('publishProposal refuses invalid dataset entries before any ticket or git change', async () => {
  const { repo, root } = setupRepo();
  const gh = stubGh();
  const git = createGit(repo, { exec: gh.exec });
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const { dir } = await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock) });
  writeFileSync(join(dir, 'curated', 'datasets.json'), '{}');
  const ticket = stubTicket();
  await assert.rejects(publishProposal({ git, ticket, repoPath: repo, proposalId: 'PRJNA000003', build: '02' }), /Invalid dataset entries of PRJNA000003/);
  assert.deepEqual(ticket.calls, []);
  assert.equal(gh.creates(), 0);
});

test('publishProposal refuses an entry whose class the dataset type does not allow, before any ticket', async () => {
  const { repo, git } = await preparedProposal();
  const entry = { datasetClass: 'rnaSeqExperiment', name: 'x', version: '2024-05-01', props: {}, source: { type: 'sra' } };
  writeFileSync(join(repo, 'Proposals', 'GCA_000001.1', 'curated', 'datasets.json'), JSON.stringify({ schemaVersion: 2, datasets: [entry] }));
  const ticket = stubTicket();
  await assert.rejects(publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' }), /Invalid dataset entries of GCA_000001\.1[\s\S]*rnaSeqExperiment/);
  assert.deepEqual(ticket.calls, []);
});

test('publishProposal names the pending genome of a linked organism', async () => {
  const { repo, root } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, accession: 'GCA_000009.1' });
  const gh = stubGh();
  const git = createGit(repo, { exec: gh.exec });
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: { ...rnaManifestInput, organism: 'tfakST-1' }, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock) });
  await publishProposal({ git, ticket: stubTicket(), repoPath: repo, proposalId: 'PRJNA000003', build: '02' });
  assert.match(prBody(gh), /^Organisms: tfakST-1 \(pending genome GCA_000009\.1\)$/m);
});

test('publishProposal titles a genome ticket with the manifest species', async () => {
  const { repo, git } = await preparedProposal();
  const ticket = stubTicket();
  await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' });
  assert.equal(ticket.calls.find((c) => c[0] === 'create')[1], '[FungiDB] GCA_000001.1 T. fakeus tfakST-1');
});

test('publishProposal titles a linked organism with its pending genome species', async () => {
  const { repo, root } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, accession: 'GCA_000009.1' });
  const git = createGit(repo, { exec: stubGh().exec });
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: { ...rnaManifestInput, organism: 'tfakST-1' }, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock) });
  const ticket = stubTicket();
  await publishProposal({ git, ticket, repoPath: repo, proposalId: 'PRJNA000003', build: '02' });
  assert.match(ticket.calls.find((c) => c[0] === 'create')[1], / T\. fakeus tfakST-1$/);
});

/** Drops the organism's full name from FungiDB.xml on master, as a project file without one. */
function dropFullName(repo) {
  const file = join(repo, 'Datasets/lib/xml/datasets/FungiDB.xml');
  writeFileSync(file, readFileSync(file, 'utf-8').replace(/\s*<prop name="organismFullName">[^<]*<\/prop>/, ''));
  execFileSync('git', ['-C', repo, 'commit', '-q', '-am', 'drop full name']);
  execFileSync('git', ['-C', repo, 'push', '-q']);
}

test('publishProposal refuses a loaded organism with no full name before any ticket or git change', async () => {
  const { repo, root } = setupRepo();
  dropFullName(repo);
  refreshRebuild(repo);
  const gh = stubGh();
  const git = createGit(repo, { exec: gh.exec });
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock) });
  const ticket = stubTicket();
  await assert.rejects(publishProposal({ git, ticket, repoPath: repo, proposalId: 'PRJNA000003', build: '02' }),
    /^Error: No species for tfakST1: no organismFullName for tfakST1 in Datasets\/lib\/xml\/datasets\/FungiDB\.xml on origin\/master or origin\/rebuild02$/);
  assert.equal(ticket.calls.some((c) => c[0] === 'create'), false);
  assert.equal(gh.calls.some((a) => a[0] === 'pr' && a[1] === 'create'), false);
});

test('publishProposal titles an organism loaded only on the rebuild branch', async () => {
  const { repo, root } = setupRepo();
  dropFullName(repo);
  const gh = stubGh();
  const git = createGit(repo, { exec: gh.exec });
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock) });
  const ticket = stubTicket();
  await publishProposal({ git, ticket, repoPath: repo, proposalId: 'PRJNA000003', build: '02' });
  assert.equal(ticket.calls.find((c) => c[0] === 'create')[1], '[FungiDB] PRJNA000003 T. fakeus tfakST1');
});

test('publishProposal on an update needs no species', async () => {
  const { repo, root } = setupRepo();
  dropFullName(repo);
  refreshRebuild(repo);
  plantProposalOnMaster(repo, { ...plantedManifest, accession: 'PRJNA000003', datasetType: 'bulk-rnaseq', organisms: loaded('tfakST1'), ticket: TICKET });
  const git = createGit(repo, { exec: stubGh().exec });
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock) });
  const ticket = stubTicket();
  const { title } = await publishProposal({ git, ticket, repoPath: repo, proposalId: 'PRJNA000003' });
  assert.equal(ticket.calls.some((c) => c[0] === 'create'), false);
  assert.equal(title, '[FungiDB] PRJNA000003 tfakST1');
});

test('publishProposal on an update comments instead of creating a ticket', async () => {
  const { repo, git, gh } = await preparedProposal({ planted: { ...plantedManifest, ticket: TICKET } });
  const ticket = stubTicket();
  const result = await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1' });
  assert.equal(result.ticket.id, '42');
  assert.deepEqual(ticket.calls.map(c => c[0]), ['getStatus', 'comment']);
  assert.match(ticket.notes[0], /^Proposal updated\. Pull request: .*pull\/7/);
  assert.equal(ticket.created(), 0);
  assert.match(prBody(gh), /^Part of https:\/\/r\/issues\/42\n/);
});

test('a schemaVersion 3 proposal on master is updated: start, write and publish keep its ticket', async () => {
  const { organisms: [{ project, ...organism }], ...v4 } = plantedManifest;
  const v3 = { ...v4, schemaVersion: 3, project, organisms: [organism], ticket: TICKET };
  const { repo, git } = await preparedProposal({ planted: v3 });
  assert.deepEqual(JSON.parse(readFileSync(join(repo, 'Proposals/GCA_000001.1/manifest.json'), 'utf-8')).ticket, TICKET);
  const ticket = stubTicket();
  const result = await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1' });
  assert.equal(result.ticket.id, '42');
  assert.equal(ticket.created(), 0);
});

test('startProposal still refuses a malformed ticket on master, whatever the schemaVersion', async () => {
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, schemaVersion: 3, ticket: { system: 'github', id: '42' } });
  await assert.rejects(startProposal({ git: createGit(repo), ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' }),
    /origin\/master:Proposals\/GCA_000001\.1\/manifest\.json has a malformed ticket: ticket\.url must be an http\(s\) URL/);
});

test('re-writing a published proposal keeps its ticket, so the next publish reuses it', async () => {
  const { repo, root, git, gh } = await preparedProposal();
  const ticket = stubTicket();
  await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' });

  const { dir } = await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [] });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8')).ticket, TICKET);

  const second = await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' });
  assert.equal(second.ticket.id, '42');
  assert.equal(ticket.created(), 1);
  assert.equal(gh.creates(), 1);
});

test('publishProposal refuses off the proposal branch and names the cleanup', async () => {
  const { repo, git } = await preparedProposal();
  execFileSync('git', ['-C', repo, 'stash', '-q', '-u']);
  git.checkout('master');
  await assert.rejects(
    publishProposal({ git, ticket: stubTicket(), repoPath: repo, proposalId: 'GCA_000001.1' }),
    /checkout -- Proposals\/GCA_000001\.1 Model\/lib\/xml\/datasetPresenters\/contacts\/allContacts\.xml/
  );
});

test('publishProposal stops when there is nothing to publish', async () => {
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, ticket: TICKET });
  const gh = stubGh();
  const git = createGit(repo, { exec: gh.exec });
  // branch cut from master with the proposal already on it and nothing rewritten
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  await assert.rejects(
    publishProposal({ git, ticket: stubTicket(), repoPath: repo, proposalId: 'GCA_000001.1' }),
    /[Nn]othing to publish/
  );
});

test('publishProposal stops when gh is not authenticated, before committing', async () => {
  const { repo, root } = setupRepo();
  const exec = (cmd, args, opts) => {
    if (cmd === 'gh') throw new Error('gh: You are not logged into any GitHub hosts');
    return execFileSync(cmd, args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  };
  const git = createGit(repo, { exec });
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [] });
  await assert.rejects(
    publishProposal({ git, ticket: stubTicket(), repoPath: repo, proposalId: 'GCA_000001.1' }),
    /gh is not authenticated; run: gh auth login/
  );
  assert.equal(git.aheadOf('origin/master'), 0);
});

test('re-running publishProposal resumes without a second PR or ticket', async () => {
  const { repo, git, gh } = await preparedProposal();
  const ticket = stubTicket();
  await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' });
  const again = await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' });

  assert.equal(again.resumed, true);
  assert.equal(again.prUrl, 'https://github.com/VEuPathDB/VEuPathDatasets/pull/7');
  assert.equal(again.ticket.id, '42');
  assert.equal(gh.creates(), 1);
  assert.equal(ticket.calls.filter(c => c[0] === 'create').length, 1);
  assert.equal(ticket.comments(), 1);
  assert.equal(git.aheadOf('origin/master'), 1);
});

test('publishProposal after gh pr create fails reuses the pull request it opened', async () => {
  const { repo, git, gh } = await preparedProposal({ gh: stubGh({ failCreates: 1 }) });
  const ticket = stubTicket();

  await assert.rejects(publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' }));
  assert.equal(ticket.created(), 1);
  assert.equal(ticket.comments(), 0);

  const result = await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' });
  assert.equal(result.resumed, true);
  assert.equal(result.prUrl, 'https://github.com/VEuPathDB/VEuPathDatasets/pull/7');
  assert.equal(gh.creates(), 1);
  assert.equal(ticket.created(), 1);
  assert.equal(ticket.comments(), 1);
  assert.equal(git.aheadOf('origin/master'), 1);
  assert.deepEqual(readOnRef(git, 'origin/proposal/GCA_000001.1', 'GCA_000001.1').ticket, TICKET);
});

test('publishProposal after the ticket system fails creates exactly one ticket', async () => {
  const { repo, git, gh } = await preparedProposal();
  const ticket = stubTicket({ failCreates: 1 });

  await assert.rejects(publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' }), /ticket system unavailable/);
  assert.equal(gh.creates(), 0);
  assert.equal(git.aheadOf('origin/master'), 0);

  const result = await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' });
  assert.equal(result.ticket.id, '42');
  assert.equal(result.resumed, false);
  assert.equal(ticket.created(), 1);
  assert.equal(ticket.comments(), 1);
  assert.equal(gh.creates(), 1);
  assert.equal(git.aheadOf('origin/master'), 1);
  assert.deepEqual(readOnRef(git, 'origin/proposal/GCA_000001.1', 'GCA_000001.1').ticket, TICKET);
});

test('publishProposal passes the manifest dataset type to the ticket and leaves a fresh status alone', async () => {
  const { repo, git } = await preparedProposal();
  const ticket = stubTicket();
  await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' });
  assert.equal(ticket.calls[0][4], 'genome-assembly');
  assert.equal(ticket.calls.some(c => c[0] === 'setStatus'), false);
});

test('publishProposal records a ticket whose project status failed, and the re-run sets it without a second ticket', async () => {
  const { repo, git, gh } = await preparedProposal();
  const ticket = stubTicket({ failProjectOnCreates: 1 });

  await assert.rejects(publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' }),
    /Issue https:\/\/r\/issues\/42 was created but .*It is recorded in Proposals\/GCA_000001\.1\/manifest\.json: do not discard the working-tree changes in Proposals\/GCA_000001\.1\/\. Fix the cause first \(usually gh auth refresh -s project, or add the missing options to the project's Status field by hand\), then re-run publish\./s);
  assert.deepEqual(JSON.parse(readFileSync(join(repo, 'Proposals/GCA_000001.1/manifest.json'), 'utf-8')).ticket, TICKET);
  assert.equal(gh.creates(), 0);

  const result = await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' });
  assert.equal(result.ticket.id, '42');
  assert.equal(ticket.created(), 1);
  assert.deepEqual(ticket.calls.filter(c => c[0] === 'setStatus'), [['setStatus', '42', 'draft']]);
  assert.equal(gh.creates(), 1);
  assert.deepEqual(readOnRef(git, 'origin/proposal/GCA_000001.1', 'GCA_000001.1').ticket, TICKET);
});

test('publishProposal checks the dataset type has an issue label before changing anything, on an update too', async () => {
  const { repo, git, gh } = await preparedProposal({ planted: { ...plantedManifest, ticket: TICKET } });
  const ticket = stubTicket({ unlabelledTypes: ['genome-assembly'] });
  const ahead = git.aheadOf('origin/master');
  await assert.rejects(publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1' }),
    /No issue label for dataset type "genome-assembly"/);
  assert.equal(git.aheadOf('origin/master'), ahead);
  assert.equal(git.isClean(), false);
  assert.equal(gh.calls.some(a => a[0] === 'pr'), false);
  assert.deepEqual(ticket.calls, []);
});

test('an update published at Preprocessing stays there; from Ready to load or Needs revision it returns to Proposed', async () => {
  const toProposed = [['setStatus', '42', 'proposed']];
  for (const [status, expected] of [['verifying', []], ['ready', toProposed], ['revision', toProposed]]) {
    const { repo, git, gh } = await preparedProposal({ planted: { ...plantedManifest, ticket: TICKET } });
    const ticket = stubTicket({ status });
    await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1' });
    assert.deepEqual(ticket.calls.filter(c => c[0] === 'setStatus'), expected);
    assert.equal(gh.creates(), 1);
    const kinds = ticket.calls.map(c => c[0]);
    if (expected.length) assert.ok(kinds.indexOf('comment') < kinds.indexOf('setStatus'));
  }
});

test('publishing an update leaves a proposed or merged-draft ticket alone', async () => {
  for (const status of ['proposed', 'draft']) {
    const { repo, git } = await preparedProposal({ planted: { ...plantedManifest, ticket: TICKET } });
    const ticket = stubTicket({ status });
    await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1' });
    assert.equal(ticket.calls.some(c => c[0] === 'setStatus'), false);
  }
});

test('a fresh publish re-run keeps the ticket at Initial draft', async () => {
  const { repo, git } = await preparedProposal();
  const ticket = stubTicket({ status: 'draft' });
  await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' });
  await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' });
  assert.deepEqual(ticket.calls.filter(c => c[0] === 'setStatus'), [['setStatus', '42', 'draft']]);
});

// --- startVerification -----------------------------------------------------

test('startVerification claims a merged Proposed proposal: assigns the issue, then sets verifying', async () => {
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, ticket: TICKET });
  const ticket = stubTicket({ status: 'proposed' });
  const result = await startVerification({ git: createGit(repo, { exec: stubGh().exec }), ticket, proposalId: 'GCA_000001.1' });
  assert.deepEqual(result, { ticket: TICKET, status: 'verifying', notice: null });
  assert.deepEqual(ticket.calls.filter(c => c[0] !== 'getStatus'), [['assign', '42'], ['setStatus', '42', 'verifying']]);
});

test('startVerification refuses an unmerged proposal, an open update, a failed lookup and a ticket not Proposed', async () => {
  const notMerged = setupRepo();
  const t1 = stubTicket();
  await assert.rejects(startVerification({ git: createGit(notMerged.repo, { exec: stubGh().exec }), ticket: t1, proposalId: 'GCA_000001.1' }),
    /Proposal GCA_000001\.1 is not on origin\/master; verify it after its proposal pull request merges/);
  assert.deepEqual(t1.calls, []);

  const { repo } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, ticket: TICKET });
  const writes = (t) => t.calls.filter(c => ['assign', 'setStatus', 'comment'].includes(c[0]));

  const t2 = stubTicket();
  await assert.rejects(startVerification({ git: createGit(repo, { exec: stubGh({ openPr: 'https://github.com/VEuPathDB/VEuPathDatasets/pull/12' }).exec }), ticket: t2, proposalId: 'GCA_000001.1' }),
    /An update to GCA_000001\.1 is awaiting review in https:\/\/github\.com\/VEuPathDB\/VEuPathDatasets\/pull\/12/);
  assert.deepEqual(writes(t2), []);

  const t3 = stubTicket();
  await assert.rejects(startVerification({ git: createGit(repo, { exec: stubGh({ failOpenLookup: true }).exec }), ticket: t3, proposalId: 'GCA_000001.1' }),
    /Cannot check for an open update to GCA_000001\.1 from proposal\/GCA_000001\.1, so verification is not started: gh: HTTP 502/);
  assert.deepEqual(writes(t3), []);

  for (const [status, option] of [['verifying', 'Preprocessing'], ['ready', 'Ready to load'], ['revision', 'Needs revision'], ['loading', 'Loading in progress'], ['qa', 'Post Load QA'], ['finalqa', 'Final QA']]) {
    const t = stubTicket({ status });
    await assert.rejects(startVerification({ git: createGit(repo, { exec: stubGh().exec }), ticket: t, proposalId: 'GCA_000001.1' }),
      new RegExp(`The ticket https://r/issues/42 is at "${option}"; only a "Proposed" proposal can start verification`));
    assert.deepEqual(writes(t), []);
  }

  const noTicket = setupRepo();
  plantProposalOnMaster(noTicket.repo, plantedManifest);
  await assert.rejects(startVerification({ git: createGit(noTicket.repo, { exec: stubGh().exec }), ticket: stubTicket(), proposalId: 'GCA_000001.1' }),
    /Proposal GCA_000001\.1 on origin\/master has no ticket/);
});

test('startVerification claims a bulk-rnaseq sibling (another type holds the accession) by its id', async () => {
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, { ...rnaPlanted('PRJNA000002', { bioproject: 'PRJNA000002' }), ticket: TICKET }, 'PRJNA000002_bulk-rnaseq');
  const ticket = stubTicket({ status: 'proposed' });
  const result = await startVerification({ git: createGit(repo, { exec: stubGh().exec }), ticket, proposalId: 'PRJNA000002_bulk-rnaseq' });
  assert.equal(result.status, 'verifying');
});

/** A passing genome report for GCA_000001.1 as origin/master has it: mark-ready needs one for a type with validators. */
const genomeReport = (repo) => formatReportComment({
  schemaVersion: 1, accession: 'GCA_000001.1', proposalId: 'GCA_000001.1', datasetType: 'genome-assembly',
  proposalTree: execFileSync('git', ['-C', repo, 'rev-parse', 'origin/master:Proposals/GCA_000001.1'], { encoding: 'utf-8' }).trim(),
  against: null, workspace: '/ws', tools: {}, repos: {}, findings: [], verdict: 'pass'
});
/** A validation workspace holding nothing for the proposal. */
const NO_WORKSPACE = { assertDisposable() {}, where: () => ({ typeDir: '/ws', dir: '/ws/proposals/GCA_000001.1' }), dispose: () => null };
const SANDBOX_WORK = '/ws/proposals/GCA_000001.1/preprocess';
/**
 * A sandbox disposal that appends its drop to log; failDrop makes drop throw, failRecord makes recorded throw,
 * absent makes the drop find the container gone, noWorkspace makes assertWorkspace refuse (no type directory).
 */
const sandboxStub = (log, { container = 'j_sbx_gca_000001_1_0123abcd', failDrop = false, failRecord = false, absent = false, noWorkspace = false } = {}) => ({
  applies: (type) => type === 'genome-assembly',
  recorded(type) {
    if (failRecord) throw new Error(`${SANDBOX_WORK}/trial/trial.json is not valid JSON`);
    return type === 'genome-assembly' ? container : null;
  },
  workArea: () => SANDBOX_WORK,
  recordPath: () => `${SANDBOX_WORK}/trial/trial.json`,
  assertWorkspace(type) {
    log.push(['assertWorkspace', type]);
    if (noWorkspace) throw new Error('/ws does not exist; check --workspace');
  },
  async drop(type) {
    log.push(['drop', type]);
    if (failDrop || failRecord) throw new Error('permission denied');
    const recorded = this.recorded(type);
    if (!recorded) return { database: null, result: 'unrecorded', recordPath: this.recordPath(type) };
    return { container: recorded, result: absent ? 'absent' : 'removed' };
  }
});
const DROPPED = { container: 'j_sbx_gca_000001_1_0123abcd', result: 'removed' };
/** A sandbox disposal with nothing recorded. */
const NO_SANDBOX = sandboxStub([], { container: null });
/** A validation workspace that appends its calls to log. */
const loggingWorkspace = (log) => ({
  assertDisposable(type) { log.push(['assert', type]); },
  where: () => ({ typeDir: '/ws', dir: '/ws/proposals/GCA_000001.1' }),
  dispose(type) { log.push(['dispose', type]); return '/ws/proposals/GCA_000001.1'; }
});

// --- Initial draft at verification -------------------------------------------

const MERGED_PROPOSAL = { url: 'https://github.com/VEuPathDB/VEuPathDatasets/pull/7', number: 7, baseRefName: 'master', headRefOid: 'b'.repeat(40) };
const DRAFT_NOTICE = 'The proposal PR https://github.com/VEuPathDB/VEuPathDatasets/pull/7 is merged but the ticket was still at "Initial draft"; continuing as Proposed.';

test('verification commands treat a merged Initial draft as Proposed, with a notice', async () => {
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, ticket: TICKET });
  const report = genomeReport(repo);
  const git = () => createGit(repo, { exec: stubGh({ merged: MERGED_PROPOSAL }).exec });

  const t1 = stubTicket({ status: 'draft' });
  const started = await startVerification({ git: git(), ticket: t1, proposalId: 'GCA_000001.1' });
  assert.equal(started.notice, DRAFT_NOTICE);
  assert.deepEqual(t1.calls.filter(c => c[0] === 'setStatus'), [['setStatus', '42', 'verifying']]);

  const t2 = stubTicket({ status: 'draft', existingComments: [report] });
  const ready = await markReady({ git: git(), ticket: t2, proposalId: 'GCA_000001.1', workspace: NO_WORKSPACE, sandbox: NO_SANDBOX });
  assert.equal(ready.notice, DRAFT_NOTICE);
  assert.deepEqual(t2.calls.filter(c => c[0] === 'setStatus'), [['setStatus', '42', 'ready']]);

  const t3 = stubTicket({ status: 'draft' });
  const sent = await requestRevision({ git: git(), ticket: t3, repoPath: repo, proposalId: 'GCA_000001.1', sandbox: NO_SANDBOX, reason: 'r' });
  assert.equal(sent.notice, DRAFT_NOTICE);
  assert.deepEqual(t3.calls.filter(c => c[0] === 'setStatus'), [['setStatus', '42', 'revision']]);

  const t4 = stubTicket({ status: 'proposed', existingComments: [report] });
  assert.equal((await markReady({ git: git(), ticket: t4, proposalId: 'GCA_000001.1', workspace: NO_WORKSPACE, sandbox: NO_SANDBOX })).notice, null);
});

test('verification commands refuse an Initial draft whose proposal PR has not merged', async () => {
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, ticket: TICKET });
  const writes = (t) => t.calls.filter(c => ['assign', 'setStatus', 'comment'].includes(c[0]));
  const notMerged = /The proposal PR from proposal\/GCA_000001\.1 is not merged yet; the ticket is at "Initial draft"\./;
  for (const run of [
    (git, ticket) => startVerification({ git, ticket, proposalId: 'GCA_000001.1' }),
    (git, ticket) => markReady({ git, ticket, proposalId: 'GCA_000001.1' }),
    (git, ticket) => requestRevision({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', sandbox: NO_SANDBOX, reason: 'r' })
  ]) {
    const ticket = stubTicket({ status: 'draft' });
    await assert.rejects(run(createGit(repo, { exec: stubGh().exec }), ticket), notMerged);
    assert.deepEqual(writes(ticket), []);
  }

  // request-revision on a proposal only on its branch: review happens on the open PR
  const { repo: branchOnly, git } = await preparedProposal({ gh: stubGh({ openPr: 'https://github.com/VEuPathDB/VEuPathDatasets/pull/8' }) });
  const path = join(branchOnly, 'Proposals/GCA_000001.1/manifest.json');
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf-8')), ticket: TICKET }, null, 2) + '\n');
  const ticket = stubTicket({ status: 'draft' });
  await assert.rejects(requestRevision({ git, ticket, repoPath: branchOnly, proposalId: 'GCA_000001.1', reason: 'r' }),
    /The proposal PR https:\/\/github\.com\/VEuPathDB\/VEuPathDatasets\/pull\/8 is not merged yet; the ticket is at "Initial draft"\./);
  assert.deepEqual(writes(ticket), []);
});

test('verification at Initial draft fails closed when the merged-PR lookup fails', async () => {
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, ticket: TICKET });
  const ticket = stubTicket({ status: 'draft' });
  await assert.rejects(markReady({ git: createGit(repo, { exec: stubGh({ failMergedLookup: true }).exec }), ticket, proposalId: 'GCA_000001.1' }),
    /Cannot check whether the proposal PR from proposal\/GCA_000001\.1 merged, so it is not marked ready: gh: HTTP 503/);
  assert.equal(ticket.calls.some(c => c[0] === 'setStatus' || c[0] === 'comment'), false);
});

// --- requestRevision -------------------------------------------------------

test('requestRevision comments the reason once and sets the ticket to revision', async () => {
  for (const status of ['proposed', 'verifying', 'ready']) {
    const { repo } = setupRepo();
    plantProposalOnMaster(repo, { ...plantedManifest, ticket: TICKET });
    const ticket = stubTicket({ status });
    const result = await requestRevision({ git: createGit(repo), ticket, repoPath: repo, proposalId: 'GCA_000001.1', sandbox: NO_SANDBOX, reason: ' Strandedness is wrong ' });
    assert.deepEqual(result.ticket, TICKET);
    assert.deepEqual(ticket.notes, ['Needs revision: Strandedness is wrong']);
    assert.deepEqual(ticket.calls.filter(c => c[0] === 'setStatus'), [['setStatus', '42', 'revision']]);
  }
});

test('requestRevision on a ticket already at revision adds the new reason and leaves the status', async () => {
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, ticket: TICKET });
  const ticket = stubTicket({ status: 'revision', existingComments: ['Needs revision: first'] });
  const result = await requestRevision({ git: createGit(repo), ticket, repoPath: repo, proposalId: 'GCA_000001.1', sandbox: NO_SANDBOX, reason: 'second' });
  assert.equal(result.status, 'revision');
  assert.deepEqual(ticket.notes, ['Needs revision: first', 'Needs revision: second']);
  assert.equal(ticket.calls.some(c => c[0] === 'setStatus'), false);
});

// --- markReady -------------------------------------------------------------

test('markReady verifies a merged proposal: notes the report and the note once, and sets ready', async () => {
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, ticket: TICKET });
  const git = createGit(repo, { exec: stubGh().exec });
  const report = genomeReport(repo);
  const ticket = stubTicket({ status: 'proposed', existingComments: [report] });
  const result = await markReady({ git, ticket, proposalId: 'GCA_000001.1', note: ' reads resolve ', workspace: NO_WORKSPACE, sandbox: NO_SANDBOX });
  assert.deepEqual(result.ticket, TICKET);
  assert.deepEqual(ticket.notes, [report, 'Verified: report pass (no tools)\nNote: reads resolve']);
  assert.deepEqual(ticket.calls.filter(c => c[0] === 'setStatus'), [['setStatus', '42', 'ready']]);

  const quiet = stubTicket({ status: 'proposed', existingComments: [report] });
  await markReady({ git, ticket: quiet, proposalId: 'GCA_000001.1', workspace: NO_WORKSPACE, sandbox: NO_SANDBOX });
  assert.deepEqual(quiet.notes, [report, 'Verified: report pass (no tools)']);
  assert.deepEqual(quiet.calls.filter(c => c[0] === 'setStatus'), [['setStatus', '42', 'ready']]);

  const claimed = stubTicket({ status: 'verifying', existingComments: [report] });
  await markReady({ git, ticket: claimed, proposalId: 'GCA_000001.1', workspace: NO_WORKSPACE, sandbox: NO_SANDBOX });
  assert.deepEqual(claimed.calls.filter(c => c[0] === 'setStatus'), [['setStatus', '42', 'ready']]);
});

test('markReady refuses a proposal that is not merged', async () => {
  const { repo } = setupRepo();
  const ticket = stubTicket();
  await assert.rejects(markReady({ git: createGit(repo, { exec: stubGh().exec }), ticket, proposalId: 'GCA_000001.1' }),
    /Proposal GCA_000001\.1 is not on origin\/master; verify it after its proposal pull request merges/);
  assert.deepEqual(ticket.calls, []);
});

test('markReady refuses while an update awaits review', async () => {
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, ticket: TICKET });
  const gh = stubGh({ openPr: 'https://github.com/VEuPathDB/VEuPathDatasets/pull/12' });
  const ticket = stubTicket();
  await assert.rejects(markReady({ git: createGit(repo, { exec: gh.exec }), ticket, proposalId: 'GCA_000001.1' }),
    /An update to GCA_000001\.1 is awaiting review in https:\/\/github\.com\/VEuPathDB\/VEuPathDatasets\/pull\/12; verify it after that merges/);
  const list = gh.calls.find(a => a[0] === 'pr' && a[1] === 'list');
  assert.equal(list[list.indexOf('--head') + 1], 'proposal/GCA_000001.1');
  assert.equal(ticket.calls.some(c => c[0] === 'setStatus' || c[0] === 'comment'), false);
});

test('markReady refuses when it cannot check for an open update', async () => {
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, ticket: TICKET });
  const ticket = stubTicket();
  await assert.rejects(markReady({ git: createGit(repo, { exec: stubGh({ failOpenLookup: true }).exec }), ticket, proposalId: 'GCA_000001.1' }),
    /Cannot check for an open update to GCA_000001\.1 from proposal\/GCA_000001\.1, so it is not marked ready: gh: HTTP 502/);
  assert.equal(ticket.calls.some(c => c[0] === 'setStatus' || c[0] === 'comment'), false);
});

test('markReady refuses a ticket that is not Proposed, naming its option', async () => {
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, ticket: TICKET });
  for (const [status, option] of [['ready', 'Ready to load'], ['revision', 'Needs revision'], ['loading', 'Loading in progress'], ['qa', 'Post Load QA'], ['finalqa', 'Final QA']]) {
    const ticket = stubTicket({ status });
    await assert.rejects(markReady({ git: createGit(repo, { exec: stubGh().exec }), ticket, proposalId: 'GCA_000001.1', note: 'n' }),
      new RegExp(`The ticket https://r/issues/42 is at "${option}"; only a "Proposed" or "Preprocessing" proposal can be marked ready`));
    assert.equal(ticket.calls.some(c => c[0] === 'setStatus' || c[0] === 'comment'), false);
  }
});

test('markReady refuses a merged proposal with no ticket', async () => {
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, plantedManifest);
  await assert.rejects(markReady({ git: createGit(repo, { exec: stubGh().exec }), ticket: stubTicket(), proposalId: 'GCA_000001.1' }),
    /Proposal GCA_000001\.1 on origin\/master has no ticket/);
});

test('requestRevision takes the ticket of a proposal on origin/master over a stale working-tree copy', async () => {
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, ticket: TICKET });
  const path = join(repo, 'Proposals/GCA_000001.1/manifest.json');
  writeFileSync(path, JSON.stringify({ ...plantedManifest, ticket: { system: 'github', id: '7', url: 'https://r/issues/7' } }, null, 2) + '\n');
  const ticket = stubTicket();
  await requestRevision({ git: createGit(repo), ticket, repoPath: repo, proposalId: 'GCA_000001.1', sandbox: NO_SANDBOX, reason: 'r' });
  assert.deepEqual(ticket.calls.filter(c => c[0] === 'setStatus'), [['setStatus', '42', 'revision']]);
});

test('requestRevision reads an unmerged proposal\'s ticket from the working tree', async () => {
  const { repo, git } = await preparedProposal();
  const working = { system: 'github', id: '77', url: 'https://r/issues/77' };
  const path = join(repo, 'Proposals/GCA_000001.1/manifest.json');
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf-8')), ticket: working }, null, 2) + '\n');
  const ticket = stubTicket();
  await requestRevision({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', reason: 'r' });
  assert.deepEqual(ticket.calls.filter(c => c[0] === 'setStatus'), [['setStatus', '77', 'revision']]);
});

test('requestRevision refuses an empty reason, a missing ticket, and a ticket past review', async () => {
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, ticket: TICKET });
  const git = createGit(repo);
  for (const reason of ['', '   ', undefined]) {
    const ticket = stubTicket();
    await assert.rejects(requestRevision({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', reason }), /A reason is required/);
    assert.deepEqual(ticket.calls, []);
  }
  for (const status of ['loading', 'qa', 'finalqa', 'done']) {
    const ticket = stubTicket({ status });
    await assert.rejects(requestRevision({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', sandbox: NO_SANDBOX, reason: 'r' }),
      new RegExp(`status is "${status}"; only a proposed, verifying, ready or revision ticket can take a revision request`));
    assert.equal(ticket.calls.some(c => c[0] === 'comment' || c[0] === 'setStatus'), false);
  }
  await assert.rejects(requestRevision({ git, ticket: stubTicket(), repoPath: repo, proposalId: 'GCA_999999.1', reason: 'r' }),
    /No ticket found for GCA_999999\.1/);
});

// --- sandbox disposal -------------------------------------------------------

/** A genome proposal on master with a passing report, and a ticket at verifying. */
function genomeOnMaster() {
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, ticket: TICKET });
  return { repo, git: createGit(repo, { exec: stubGh().exec }), ticket: stubTicket({ status: 'verifying', existingComments: [genomeReport(repo)] }) };
}

/** A validation root whose genome work area for GCA_000001.1 holds trialText as trial/trial.json. */
function sandboxRoot(t, trialText) {
  const root = mkdtempSync(join(tmpdir(), 'sandbox-root-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const typeDir = join(root, 'annotated-genome-validation');
  const proposalDir = join(typeDir, 'proposals/GCA_000001.1');
  mkdirSync(join(proposalDir, 'preprocess/trial'), { recursive: true });
  mkdirSync(join(proposalDir, 'sandbox'));
  writeFileSync(join(proposalDir, 'sandbox/pg_service.conf'), '[x]\n');
  writeFileSync(join(proposalDir, 'preprocess/trial/trial.json'), trialText);
  return { root, proposalDir, sandboxDir: join(proposalDir, 'sandbox'), record: join(proposalDir, 'preprocess/trial/trial.json'), work: join(proposalDir, 'preprocess') };
}
const fakeDocker = (calls) => (cmd, args) => { calls.push(args); return ''; };
const ALICE_SANDBOX = sandboxName('alice', 'GCA_000001.1');
const containerTrial = (host = hostname()) => JSON.stringify({ schemaVersion: 4, sandbox: { container: ALICE_SANDBOX, host } });
const aliceContainer = () => fakeContainers({ containers: { [ALICE_SANDBOX]: { labels: sandboxLabels('GCA_000001.1', 'alice') } } });

test('markReady drops the sandbox after setting ready and before removing the workspace', async () => {
  const { git, ticket } = genomeOnMaster();
  const result = await markReady({ git, ticket, proposalId: 'GCA_000001.1', workspace: loggingWorkspace(ticket.calls), sandbox: sandboxStub(ticket.calls) });
  const order = ticket.calls.filter(c => ['assert', 'setStatus', 'drop', 'dispose'].includes(c[0])).map(c => c[0]);
  assert.deepEqual(order, ['assert', 'setStatus', 'drop', 'dispose']);
  assert.deepEqual(result.sandboxDrop, DROPPED);
  assert.equal(result.disposed, '/ws/proposals/GCA_000001.1');
  assert.equal(result.disposeError, null);
});

test('markReady refuses a genome proposal without its sandbox before any ticket change', async () => {
  const { git, ticket } = genomeOnMaster();
  await assert.rejects(markReady({ git, ticket, proposalId: 'GCA_000001.1', workspace: NO_WORKSPACE }), /--workspace is required for genome-assembly/);
  assert.equal(ticket.calls.some(c => c[0] === 'setStatus' || c[0] === 'comment'), false);
});

test('markReady keeps the workspace when the drop fails, naming the database and the undo command', async () => {
  const { git, ticket } = genomeOnMaster();
  const result = await markReady({ git, ticket, proposalId: 'GCA_000001.1', workspace: loggingWorkspace(ticket.calls), sandbox: sandboxStub(ticket.calls, { failDrop: true }) });
  assert.equal(result.status, 'ready');
  assert.ok(ticket.calls.some(c => c[0] === 'setStatus' && c[2] === 'ready'));
  assert.equal(ticket.calls.some(c => c[0] === 'dispose'), false);
  assert.equal(result.sandboxDrop, null);
  assert.equal(result.disposed, null);
  assert.equal(result.noWorkspaceUnder, null);
  assert.match(result.disposeError, /j_sbx_gca_000001_1_0123abcd was not removed: permission denied; .*remove it by hand with scripts\/genome\/genome-pipeline\.js trial --workDir \/ws\/proposals\/GCA_000001\.1\/preprocess --undo/);
});

test('markReady names the trial record when it cannot read the database from it', async (t) => {
  for (const text of ['{ not json', 'null']) {
    const { git, ticket } = genomeOnMaster();
    const { root, record } = sandboxRoot(t, text);
    const calls = [];
    const sandbox = sandboxDisposal({ root, proposalId: 'GCA_000001.1', exec: fakeDocker(calls) });
    const result = await markReady({ git, ticket, proposalId: 'GCA_000001.1', workspace: loggingWorkspace(ticket.calls), sandbox });
    assert.equal(result.status, 'ready');
    assert.equal(ticket.calls.some(c => c[0] === 'dispose'), false);
    assert.ok(result.disposeError.startsWith(`the sandbox named in ${record} was not removed: ${record} is not`), result.disposeError);
    assert.deepEqual(calls, []);
  }
});

test('markReady removes the container the trial recorded, whoever runs it', async (t) => {
  assert.notEqual(userInfo().username, 'alice');
  const { git, ticket } = genomeOnMaster();
  const { root, sandboxDir } = sandboxRoot(t, containerTrial());
  const docker = aliceContainer();
  const sandbox = sandboxDisposal({ root, proposalId: 'GCA_000001.1', exec: docker.exec });
  const result = await markReady({ git, ticket, proposalId: 'GCA_000001.1', workspace: NO_WORKSPACE, sandbox });
  assert.deepEqual(result.sandboxDrop, { container: ALICE_SANDBOX, result: 'removed' });
  assert.deepEqual(docker.calls.filter((c) => c.args[0] === 'rm').map((c) => c.args), [['rm', '-f', '-v', ALICE_SANDBOX]]);
  assert.deepEqual(docker.state.containers, {});
  assert.equal(existsSync(sandboxDir), false);
  assert.equal(result.disposeError, null);
});

test('requestRevision removes the container and sandbox/ but keeps proposals/<id>/', async (t) => {
  const { repo, git } = genomeOnMaster();
  const { root, proposalDir, sandboxDir, record } = sandboxRoot(t, containerTrial());
  const docker = aliceContainer();
  const result = await requestRevision({ git, ticket: stubTicket({ status: 'verifying' }), repoPath: repo, proposalId: 'GCA_000001.1', reason: 'r',
    sandbox: sandboxDisposal({ root, proposalId: 'GCA_000001.1', exec: docker.exec }) });
  assert.deepEqual(result.sandboxDrop, { container: ALICE_SANDBOX, result: 'removed' });
  assert.equal(result.dropError, null);
  assert.deepEqual(docker.state.containers, {});
  assert.equal(existsSync(sandboxDir), false);
  assert.ok(existsSync(proposalDir) && existsSync(record));
});

test('requestRevision says the container was removed when only its sandbox/ could not be', async (t) => {
  const { repo, git } = genomeOnMaster();
  const { root, proposalDir, sandboxDir } = sandboxRoot(t, containerTrial());
  const docker = aliceContainer();
  chmodSync(proposalDir, 0o500);
  let result;
  try {
    result = await requestRevision({ git, ticket: stubTicket({ status: 'verifying' }), repoPath: repo, proposalId: 'GCA_000001.1', reason: 'r',
      sandbox: sandboxDisposal({ root, proposalId: 'GCA_000001.1', exec: docker.exec }) });
  } finally {
    chmodSync(proposalDir, 0o700);
  }
  assert.deepEqual(docker.state.containers, {});
  assert.equal(result.dropError, `removed sandbox ${ALICE_SANDBOX}, but could not remove ${sandboxDir}: EACCES; delete it by hand`);
});

test('markReady and requestRevision remove nothing for a sandbox on another host', async (t) => {
  const runs = [
    (git, ticket, repo, sandbox) => markReady({ git, ticket, proposalId: 'GCA_000001.1', workspace: NO_WORKSPACE, sandbox }),
    (git, ticket, repo, sandbox) => requestRevision({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', reason: 'r', sandbox }),
  ];
  for (const run of runs) {
    const { repo, git, ticket } = genomeOnMaster();
    const { root, sandboxDir } = sandboxRoot(t, containerTrial('other-host'));
    const docker = aliceContainer();
    const result = await run(git, ticket, repo, sandboxDisposal({ root, proposalId: 'GCA_000001.1', exec: docker.exec, host: 'this-host' }));
    assert.deepEqual(result.sandboxDrop, { container: ALICE_SANDBOX, host: 'other-host', result: 'elsewhere' });
    assert.deepEqual(docker.calls, []);
    assert.ok(existsSync(sandboxDir));
  }
});

test('markReady and requestRevision note a legacy server sandbox, running nothing', async (t) => {
  const runs = [
    (git, ticket, repo, sandbox) => markReady({ git, ticket, proposalId: 'GCA_000001.1', workspace: NO_WORKSPACE, sandbox }),
    (git, ticket, repo, sandbox) => requestRevision({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', reason: 'r', sandbox }),
  ];
  for (const run of runs) {
    const { repo, git, ticket } = genomeOnMaster();
    const { root } = sandboxRoot(t, JSON.stringify({ schemaVersion: 3, sandbox: { database: 'alice_sbx_p_0123abcd' } }));
    const calls = [];
    const result = await run(git, ticket, repo, sandboxDisposal({ root, proposalId: 'GCA_000001.1', exec: fakeDocker(calls) }));
    assert.deepEqual(result.sandboxDrop, { database: 'alice_sbx_p_0123abcd', result: 'legacy' });
    assert.deepEqual(calls, []);
  }
});

test('requestRevision refuses a genome proposal on master without its sandbox before any ticket call', async () => {
  const { repo, git } = genomeOnMaster();
  const ticket = stubTicket({ status: 'verifying' });
  await assert.rejects(requestRevision({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', reason: 'r' }),
    /--workspace is required for genome-assembly/);
  assert.deepEqual(ticket.calls, []);
});

test('requestRevision sets the ticket to revision, then drops the sandbox', async () => {
  const { repo, git } = genomeOnMaster();
  const ticket = stubTicket({ status: 'verifying' });
  const result = await requestRevision({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', reason: 'r', sandbox: sandboxStub(ticket.calls) });
  assert.deepEqual(ticket.calls.filter(c => c[0] === 'setStatus' || c[0] === 'drop'), [['setStatus', '42', 'revision'], ['drop', 'genome-assembly']]);
  assert.deepEqual(result.sandboxDrop, DROPPED);
  assert.equal(result.dropError, null);
});

test('requestRevision warns when the drop fails, with the ticket still at revision', async () => {
  const { repo, git } = genomeOnMaster();
  const ticket = stubTicket({ status: 'verifying' });
  const result = await requestRevision({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', reason: 'r', sandbox: sandboxStub(ticket.calls, { failDrop: true }) });
  assert.equal(result.status, 'revision');
  assert.ok(ticket.calls.some(c => c[0] === 'setStatus' && c[2] === 'revision'));
  assert.equal(result.sandboxDrop, null);
  assert.match(result.dropError, /j_sbx_gca_000001_1_0123abcd was not removed: permission denied; .*remove it by hand with scripts\/genome\/genome-pipeline\.js trial --workDir \/ws\/proposals\/GCA_000001\.1\/preprocess --undo/);
});

test('requestRevision refuses a --workspace without the type directory before any ticket call', async () => {
  const { repo, git } = genomeOnMaster();
  const ticket = stubTicket({ status: 'verifying' });
  await assert.rejects(requestRevision({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', reason: 'r', sandbox: sandboxStub(ticket.calls, { noWorkspace: true }) }),
    /\/ws does not exist; check --workspace/);
  assert.deepEqual(ticket.calls, [['assertWorkspace', 'genome-assembly']]);
});

test('requestRevision refuses a real root that holds no type directory', async (t) => {
  const { repo, git } = genomeOnMaster();
  const root = mkdtempSync(join(tmpdir(), 'sandbox-wrong-root-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ticket = stubTicket({ status: 'verifying' });
  const calls = [];
  await assert.rejects(requestRevision({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', reason: 'r', sandbox: sandboxDisposal({ root, proposalId: 'GCA_000001.1', exec: fakeDocker(calls) }) }),
    { message: `${join(root, 'annotated-genome-validation')} does not exist; check --workspace` });
  assert.deepEqual(ticket.calls, []);
  assert.deepEqual(calls, []);
});

test('requestRevision sends back a ready genome proposal whose proposals/<id>/ mark-ready removed', async (t) => {
  const { repo, git } = genomeOnMaster();
  const { root } = sandboxRoot(t, '{}');
  rmSync(join(root, 'annotated-genome-validation', 'proposals'), { recursive: true });
  const ticket = stubTicket({ status: 'ready' });
  const calls = [];
  const result = await requestRevision({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', reason: 'r', sandbox: sandboxDisposal({ root, proposalId: 'GCA_000001.1', exec: fakeDocker(calls) }) });
  assert.equal(result.status, 'revision');
  assert.deepEqual(ticket.calls.filter(c => c[0] === 'setStatus'), [['setStatus', '42', 'revision']]);
  assert.deepEqual(result.sandboxDrop, { database: null, result: 'noWorkspace', typeDir: join(root, 'annotated-genome-validation'), proposalId: 'GCA_000001.1' });
  assert.equal(result.dropError, null);
  assert.deepEqual(calls, []);
});

test('requestRevision and markReady report a workspace with no trial record, and a sandbox already gone', async () => {
  for (const run of [
    ({ repo, git, ticket }, sandbox) => requestRevision({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', reason: 'r', sandbox }),
    ({ git, ticket }, sandbox) => markReady({ git, ticket, proposalId: 'GCA_000001.1', workspace: NO_WORKSPACE, sandbox })
  ]) {
    const unrecorded = await run(genomeOnMaster(), NO_SANDBOX);
    assert.deepEqual(unrecorded.sandboxDrop, { database: null, result: 'unrecorded', recordPath: `${SANDBOX_WORK}/trial/trial.json` });
    const gone = await run(genomeOnMaster(), sandboxStub([], { absent: true }));
    assert.deepEqual(gone.sandboxDrop, { ...DROPPED, result: 'absent' });
  }
});

test('a live trial/.lock stops the drop: markReady keeps the workspace, requestRevision warns', async (t) => {
  const lockedRoot = () => {
    const { root, work } = sandboxRoot(t, containerTrial());
    writeFileSync(join(work, 'trial', '.lock'), '{}');
    return root;
  };
  const running = 'a trial is running for GCA_000001.1 (trial/.lock); wait for it or remove a stale lock';
  const calls = [];

  const ready = genomeOnMaster();
  const marked = await markReady({ git: ready.git, ticket: ready.ticket, proposalId: 'GCA_000001.1', workspace: loggingWorkspace(ready.ticket.calls),
    sandbox: sandboxDisposal({ root: lockedRoot(), proposalId: 'GCA_000001.1', exec: fakeDocker(calls) }) });
  assert.equal(marked.status, 'ready');
  assert.equal(ready.ticket.calls.some(c => c[0] === 'dispose'), false);
  assert.ok(marked.disposeError.includes(`${ALICE_SANDBOX} was not removed: ${running}`), marked.disposeError);

  const sent = genomeOnMaster();
  const revision = await requestRevision({ git: sent.git, ticket: stubTicket({ status: 'verifying' }), repoPath: sent.repo, proposalId: 'GCA_000001.1', reason: 'r',
    sandbox: sandboxDisposal({ root: lockedRoot(), proposalId: 'GCA_000001.1', exec: fakeDocker(calls) }) });
  assert.equal(revision.status, 'revision');
  assert.ok(revision.dropError.includes(running), revision.dropError);
  assert.deepEqual(calls, []);
});

test('publishing an update refuses a ticket past review before committing or pushing', async () => {
  for (const [status, option] of [['loading', 'Loading in progress'], ['qa', 'Post Load QA'], ['finalqa', 'Final QA'], ['done', 'Done']]) {
    const { repo, git, gh } = await preparedProposal({ planted: { ...plantedManifest, ticket: TICKET } });
    const ticket = stubTicket({ status });
    await assert.rejects(publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1' }),
      new RegExp(`The ticket https://r/issues/42 is at "${option}"; only Initial draft, Proposed, Preprocessing, Ready to load or Needs revision proposals can be updated`));
    assert.equal(git.aheadOf('origin/master'), 0);
    assert.equal(gh.calls.some(a => a[0] === 'pr'), false);
    assert.equal(git.remoteBranchExists('proposal/GCA_000001.1'), false);
    assert.equal(ticket.calls.some(c => c[0] === 'comment' || c[0] === 'setStatus'), false);
  }
});

test('a re-run publish of a recorded ticket with no project status yet goes on and sets Initial draft', async () => {
  const { repo, git } = await preparedProposal();
  const path = join(repo, 'Proposals/GCA_000001.1/manifest.json');
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf-8')), ticket: TICKET }, null, 2) + '\n');
  const noStatus = Object.assign(new Error('Issue #42 is not in project VEuPathDB/25'), { code: 'NO_STATUS' });
  const ticket = stubTicket({ statuses: { 42: noStatus } });
  await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' });
  assert.deepEqual(ticket.calls.filter(c => c[0] === 'setStatus'), [['setStatus', '42', 'draft']]);

  const { repo: other, git: otherGit } = await preparedProposal();
  const otherPath = join(other, 'Proposals/GCA_000001.1/manifest.json');
  writeFileSync(otherPath, JSON.stringify({ ...JSON.parse(readFileSync(otherPath, 'utf-8')), ticket: TICKET }, null, 2) + '\n');
  await assert.rejects(publishProposal({ git: otherGit, ticket: stubTicket({ statuses: { 42: new Error('HTTP 502') } }), repoPath: other, proposalId: 'GCA_000001.1', build: '02' }),
    /HTTP 502/);
  assert.equal(otherGit.aheadOf('origin/master'), 0);
});

test('a recorded ticket with no project status is refused when its issue is closed', async () => {
  const { repo, git } = await preparedProposal();
  const path = join(repo, 'Proposals/GCA_000001.1/manifest.json');
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf-8')), ticket: TICKET }, null, 2) + '\n');
  const noStatus = Object.assign(new Error('Issue #42 is not in project VEuPathDB/25'), { code: 'NO_STATUS' });
  const ticket = stubTicket({ statuses: { 42: noStatus }, closed: ['42'] });
  await assert.rejects(publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' }),
    /The ticket https:\/\/r\/issues\/42 is closed and has no project status; reopen it, or remove it from Proposals\/GCA_000001\.1\/manifest\.json to file a new one/);
  assert.equal(git.aheadOf('origin/master'), 0);
  assert.equal(ticket.calls.some(c => c[0] === 'setStatus' || c[0] === 'comment'), false);
});

test('an update whose ticket has no project status is refused, not repaired', async () => {
  const { repo, git } = await preparedProposal({ planted: { ...plantedManifest, ticket: TICKET } });
  const noStatus = Object.assign(new Error('Issue #42 is not in project VEuPathDB/25'), { code: 'NO_STATUS' });
  const ticket = stubTicket({ statuses: { 42: noStatus } });
  await assert.rejects(publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1' }), /Issue #42 is not in project/);
  assert.equal(git.aheadOf('origin/master'), 0);
  assert.equal(ticket.calls.some(c => c[0] === 'setStatus' || c[0] === 'comment'), false);
});

test('publish on master with a merged proposal does not claim its committed ticket would be lost', async () => {
  const { repo } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, ticket: TICKET });
  const err = await publishProposal({ git: createGit(repo, { exec: stubGh().exec }), ticket: stubTicket(), repoPath: repo, proposalId: 'GCA_000001.1' })
    .then(() => null, e => e);
  assert.match(err.message, /Expected to be on proposal\/GCA_000001\.1/);
  assert.doesNotMatch(err.message, /must not be lost/);
});

test('publish checks the project before changing anything', async () => {
  const { repo, git, gh } = await preparedProposal();
  const ticket = stubTicket({ projectError: 'Project VEuPathDB/25 has no single-select field "Status"' });
  await assert.rejects(publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' }), /no single-select field "Status"/);
  assert.equal(ticket.created(), 0);
  assert.equal(git.aheadOf('origin/master'), 0);
  assert.equal(gh.calls.some(a => a[0] === 'pr'), false);
  assert.equal(ticket.projectChecks, 1);
});

test('off the proposal branch with a recorded ticket, publish says to switch back rather than discard', async () => {
  const { repo, git } = await preparedProposal();
  const path = join(repo, 'Proposals/GCA_000001.1/manifest.json');
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf-8')), ticket: TICKET }, null, 2) + '\n');
  git.checkout('master');
  const err = await publishProposal({ git, ticket: stubTicket(), repoPath: repo, proposalId: 'GCA_000001.1' }).then(() => null, e => e);
  assert.match(err.message, /records ticket https:\/\/r\/issues\/42, which must not be lost/);
  assert.match(err.message, /checkout proposal\/GCA_000001\.1/);
  assert.doesNotMatch(err.message, /checkout --/);
});

test('publishProposal amends rather than stacking a commit when the manifest changed after the push', async () => {
  const { repo, git } = await preparedProposal();
  const ticket = stubTicket();
  await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' });

  // A run that died between writing the manifest and amending leaves the tree
  // dirty on a branch that is already one commit ahead.
  const manifestPath = join(repo, 'Proposals/GCA_000001.1/manifest.json');
  const m = JSON.parse(readFileSync(manifestPath, 'utf-8'));
  writeFileSync(manifestPath, JSON.stringify({ ...m, createdAt: '2026-09-19T12:00:00.000Z' }, null, 2) + '\n');

  await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' });
  assert.equal(git.aheadOf('origin/master'), 1);
  assert.equal(git.isClean(), true);
  const onRemote = readOnRef(git, 'origin/proposal/GCA_000001.1', 'GCA_000001.1');
  assert.equal(onRemote.createdAt, '2026-09-19T12:00:00.000Z');
  assert.deepEqual(onRemote.ticket, TICKET);
});

test('publishProposal in update mode comments exactly once across two runs', async () => {
  const { repo, git } = await preparedProposal({ planted: { ...plantedManifest, ticket: TICKET } });
  const ticket = stubTicket();
  await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1' });
  await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1' });
  assert.equal(ticket.comments(), 1);
  assert.match(ticket.calls.find(c => c[0] === 'comment')[2], /pull\/7/);
  assert.equal(ticket.created(), 0);
});

test('publishProposal in update mode stays quiet when the ticket already carries the note', async () => {
  const { repo, git } = await preparedProposal({ planted: { ...plantedManifest, ticket: TICKET } });
  const first = stubTicket();
  await publishProposal({ git, ticket: first, repoPath: repo, proposalId: 'GCA_000001.1' });
  const body = first.calls.find(c => c[0] === 'comment')[2];

  // a fresh client that sees the note the earlier run left behind
  const preloaded = stubTicket({ existingComments: [body] });
  await publishProposal({ git, ticket: preloaded, repoPath: repo, proposalId: 'GCA_000001.1' });
  assert.equal(preloaded.comments(), 0);
});

test('publish needs a build to create a ticket', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo, { exec: stubGh().exec });
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [] });
  const ticket = stubTicket();
  await assert.rejects(publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1' }),
    /A new ticket needs a build: re-run with --build NN/);
  assert.equal(ticket.created(), 0);
});

test('publish titles the ticket with species, the PR without, and carries the build as its milestone', async () => {
  const { repo, root } = setupRepo();
  const gh = stubGh();
  const git = createGit(repo, { exec: gh.exec });
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [] });
  const ticket = stubTicket();
  const { title } = await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '73' });
  const create = ticket.calls.find(c => c[0] === 'create');
  assert.equal(create[1], '[FungiDB] GCA_000001.1 T. fakeus tfakST-1');
  assert.equal(create[3], '73');
  assert.equal(title, '[FungiDB] GCA_000001.1 tfakST-1');
  assert.doesNotMatch(create[2], /build/i);
  assert.equal(git.headSubject(), 'Propose GCA_000001.1 (genome-assembly, FungiDB)');
});

test('publish labels an annotated genome by its variant', async () => {
  const { repo, root } = setupRepo();
  const gh = stubGh();
  const git = createGit(repo, { exec: gh.exec });
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [] });
  const ticket = stubTicket();
  await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '73' });
  assert.equal(ticket.calls.find(c => c[0] === 'create')[5], 'annotated');
  assert.deepEqual(ticket.labelChecks, [['genome-assembly', 'annotated']]);
});

test('publish labels a genome without annotation as unannotated', async () => {
  const { repo, root } = setupRepo();
  const gh = stubGh();
  const git = createGit(repo, { exec: gh.exec });
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const [report, ...rest] = genomeInputs(root);
  const parsed = JSON.parse(readFileSync(report, 'utf-8'));
  delete parsed.reports[0].annotation_info;
  writeFileSync(report, JSON.stringify(parsed));
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: [report, ...rest], curated: [] });
  const ticket = stubTicket();
  await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '73' });
  assert.equal(ticket.calls.find(c => c[0] === 'create')[5], 'unannotated');
});

/** Records tfakST2's full name in FungiDB.xml on origin/rebuild02 only, as a genome loaded since the last merge-back. */
function nameTfakST2OnRebuild(repo) {
  const file = join(repo, 'Datasets/lib/xml/datasets/FungiDB.xml');
  writeFileSync(file, readFileSync(file, 'utf-8').replace('</datasets>', '  <dataset class="organism">\n    <prop name="organismAbbrev">tfakST2</prop>\n    <prop name="organismFullName">Testus fakeus strain ST2</prop>\n  </dataset>\n</datasets>'));
  execFileSync('git', ['-C', repo, 'commit', '-q', '-am', 'name tfakST2']);
  execFileSync('git', ['-C', repo, 'push', '-q', 'origin', `HEAD:${REBUILD}`]);
  execFileSync('git', ['-C', repo, 'reset', '-q', '--hard', 'origin/master']);
}

test('publish passes no label variant for a type without one', async () => {
  const { repo, root } = setupRepo();
  commitToRebuild(repo, tfakST2File);
  nameTfakST2OnRebuild(repo);
  const gh = stubGh();
  const git = createGit(repo, { exec: gh.exec });
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: bothInput, curator: 'someone@apidb.org', ...rnaFilesForBoth(root, coldShock) });
  const ticket = stubTicket();
  await publishProposal({ git, ticket, repoPath: repo, proposalId: 'PRJNA000003', build: '02' });
  assert.equal(ticket.calls.find(c => c[0] === 'create')[5], undefined);
  assert.deepEqual(ticket.labelChecks, [['bulk-rnaseq', undefined]]);
});

test('publish titles a multi-organism proposal with every organism, primary first', async () => {
  const { repo, root } = setupRepo();
  commitToRebuild(repo, tfakST2File);
  nameTfakST2OnRebuild(repo);
  const gh = stubGh();
  const git = createGit(repo, { exec: gh.exec });
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: bothInput, curator: 'someone@apidb.org', ...rnaFilesForBoth(root, coldShock) });
  const ticket = stubTicket();
  const { title } = await publishProposal({ git, ticket, repoPath: repo, proposalId: 'PRJNA000003', build: '02' });
  assert.equal(title, '[FungiDB] PRJNA000003 tfakST1, tfakST2');
  assert.equal(ticket.calls.find(c => c[0] === 'create')[1], '[FungiDB] PRJNA000003 T. fakeus tfakST1, T. fakeus tfakST2');
  const create = gh.calls.find(a => a[0] === 'pr' && a[1] === 'create');
  assert.equal(create[create.indexOf('--title') + 1], '[FungiDB] PRJNA000003 tfakST1, tfakST2');
});

test('publish refuses a --build that disagrees with the recorded ticket', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo, { exec: stubGh().exec });
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: { ...manifestInput, ticket: TICKET }, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [] });
  await assert.rejects(publishProposal({ git, ticket: stubTicket({ build: '72' }), repoPath: repo, proposalId: 'GCA_000001.1', build: '73' }),
    /ticket https:\/\/r\/issues\/42 is in build 72, not 73; move its milestone instead of passing --build/);
});

test('publish accepts a matching --build on a re-run', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo, { exec: stubGh().exec });
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: { ...manifestInput, ticket: TICKET }, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [] });
  const r = await publishProposal({ git, ticket: stubTicket({ build: '73' }), repoPath: repo, proposalId: 'GCA_000001.1', build: '73' });
  assert.ok(r.prUrl);
});

// --- manifest.readOnRef, exercised against a real repository ---------------

test('readOnRef returns the validated manifest on a ref, or null when absent', () => {
  const { repo } = setupRepo();
  const git = createGit(repo);
  assert.equal(readOnRef(git, 'origin/master', 'GCA_000001.1'), null);
  plantProposalOnMaster(repo, { ...plantedManifest, ticket: TICKET });
  git.fetch();
  const m = readOnRef(git, 'origin/master', 'GCA_000001.1');
  assert.equal(m.accession, 'GCA_000001.1');
  assert.equal(m.ticket.id, '42');
});

test('readOnRef rejects an invalid manifest on the ref', () => {
  const { repo } = setupRepo();
  const git = createGit(repo);
  plantProposalOnMaster(repo, { ...plantedManifest, organisms: [{ ...plantedManifest.organisms[0], project: 'NotADB' }] });
  git.fetch();
  assert.throws(() => readOnRef(git, 'origin/master', 'GCA_000001.1'), /organisms\[0\]\.project "NotADB" is not valid/);
});

test('writeProposal commits the normalized sample annotations', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const { dir } = await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock) });
  const saved = JSON.parse(readFileSync(join(dir, 'curated/PRJNA000003_sample_annotations.json'), 'utf-8'));
  assert.deepEqual(saved.samples.map((s) => [s.sampleId, s.biosample]), [['SAMN1', 'SAMN1'], ['SAMN2', 'SAMN2']]);
});

test('writeProposal refuses a proposal whose x-axis description is blanked', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org',
    ...rnaFiles(root, { ...coldShock, presenter: { ...coldShock.presenter, injectorProps: { graphXAxisSamplesDescription: '' } } })
  }), /injectorProps\.graphXAxisSamplesDescription is required and is empty/);
});

test('publish refuses curated artifacts edited out of agreement', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo, { exec: stubGh().exec });
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const { dir } = await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock) });
  const p = join(dir, 'curated', 'tfakST1', 'samplesheet.csv');
  writeFileSync(p, readFileSync(p, 'utf-8').replace('SAMN2,', 'SAMN8,'));
  const ticket = stubTicket();
  await assert.rejects(publishProposal({ git, ticket, repoPath: repo, proposalId: 'PRJNA000003', build: '02' }), /Curated artifacts of PRJNA000003 disagree:/);
  assert.equal(ticket.created(), 0);
});

test('writeProposal takes reads not in SRA from curator-named files', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const { curated, inputs } = rnaFiles(root);
  const a = JSON.parse(readFileSync(curated[0], 'utf-8'));
  a.samples = [
    { sampleId: 'ctl', label: 'Control', factors: { condition: 'control' },
      files: [{ fastq_1: 'ctl_L1_R1.fq.gz', fastq_2: 'ctl_L1_R2.fq.gz' }, { fastq_1: 'ctl_L2_R1.fq.gz', fastq_2: 'ctl_L2_R2.fq.gz' }] },
    { sampleId: 'hot', label: 'Stressed', factors: { condition: 'stressed' }, files: [{ fastq_1: 'hot_R1.fq.gz', fastq_2: 'hot_R2.fq.gz' }] }
  ];
  writeFileSync(curated[0], JSON.stringify(a));
  const overrides = join(root, 'tmp', 'overrides.json');
  writeFileSync(overrides, JSON.stringify({
    ...coldShock,
    presenter: { ...coldShock.presenter, displayName: 'RNA-Seq of Testus fakeus', summary: 'Stress response' },
    dataset: { source: { type: 'server', paths: ['/data/doe'] } }
  }));
  const { dir, datasets: [{ props }] } = await writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org',
    inputs: inputs.filter((f) => f.endsWith('_family.xml')), curated, overrides
  });
  assert.equal(props.hasPairedEnds, 'true');
  assert.equal(props.fromSRA, 'false');
  assert.equal(readFileSync(join(dir, 'curated/tfakST1/samplesheet.csv'), 'utf-8'), [
    'sample,fastq_1,fastq_2',
    'ctl,ctl_L1_R1.fq.gz,ctl_L1_R2.fq.gz',
    'ctl,ctl_L2_R1.fq.gz,ctl_L2_R2.fq.gz',
    'hot,hot_R1.fq.gz,hot_R2.fq.gz'
  ].join('\n') + '\n');
  assert.match(readFileSync(join(dir, 'curated/tfakST1/analysisConfig.xml'), 'utf-8'), /<value>Control\|ctl<\/value>/);
  assert.doesNotMatch(readFileSync(join(dir, 'curated/tfakST1/entity-sample.tsv'), 'utf-8').split('\n')[0], /SRA\.ID\.s\./);
  assert.doesNotMatch(readFileSync(join(dir, 'curated/tfakST1/entity-sample.yaml'), 'utf-8'), /SRA\.ID\.s\./);
});

// --- hand edits to the curated artifacts -------------------------------------

const ASK = 'Ask the curator, then re-run with --keep-edits to keep them or --replace-edits to rewrite them (or per file: --keep-edit <file>, --replace-edit <file>).';

/** Every path under dir with its contents, to show a refused write changed nothing. */
const treeSnapshot = (dir) => Object.fromEntries(readdirSync(dir, { recursive: true }).sort()
  .map((f) => [f, statSync(join(dir, f)).isFile() ? readFileSync(join(dir, f), 'utf-8') : null]));

/** An RNA-seq proposal written once, with a writer for re-runs. */
async function writtenRnaProposal() {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const rewrite = (opts = {}) => writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock), ...opts });
  const { dir } = await rewrite();
  const curatedText = (f) => readFileSync(join(dir, 'curated', 'tfakST1', f), 'utf-8');
  const handEdit = (f, from, to) => writeFileSync(join(dir, 'curated', 'tfakST1', f), curatedText(f).replace(from, to));
  return { dir, root, rewrite, curatedText, handEdit };
}

const editConfig = (handEdit) => handEdit('analysisConfig.xml', 'stress &amp; recovery', 'stress and recovery');
const editSheet = (handEdit) => handEdit('samplesheet.csv', 'sample,fastq_1,fastq_2\n', 'sample,fastq_1,fastq_2\r\n');

test('writeProposal re-runs without asking when the curated artifacts are as derived', async () => {
  const { rewrite } = await writtenRnaProposal();
  await rewrite();
});

test('writeProposal refuses to replace a hand-edited artifact unless told, and changes nothing', async () => {
  const { dir, rewrite, handEdit } = await writtenRnaProposal();
  editConfig(handEdit);
  const before = treeSnapshot(dir);
  await assert.rejects(rewrite(), (e) =>
    e.message.includes(`curated/tfakST1/analysisConfig.xml differs from what write-proposal would derive (hand edits, or changed annotations). ${ASK}`)
    && !e.message.includes('samplesheet.csv'));
  assert.deepEqual(treeSnapshot(dir), before);
});

test('writeProposal refuses a re-run whose annotations changed a label, naming the files it touches', async () => {
  const { root, rewrite } = await writtenRnaProposal();
  const changed = join(root, 'changed', 'PRJNA000003_sample_annotations.json');
  mkdirSync(join(root, 'changed'));
  const a = JSON.parse(readFileSync(join(fixtures, 'proposals/PRJNA000003/curated/PRJNA000003_sample_annotations.json'), 'utf-8'));
  a.samples[0].label = 'Mock';
  writeFileSync(changed, JSON.stringify(a));
  await assert.rejects(rewrite({ curated: [changed] }), (e) =>
    /^curated\/tfakST1\/analysisConfig\.xml, curated\/tfakST1\/entity-sample\.tsv differ/.test(e.message) && !e.message.includes('samplesheet.csv'));
});

test('writeProposal keeps or replaces hand edits as the curator decided', async () => {
  const { rewrite, curatedText, handEdit } = await writtenRnaProposal();
  editConfig(handEdit);
  await rewrite({ curatedEdits: 'keep' });
  assert.match(curatedText('analysisConfig.xml'), /stress and recovery/);
  await rewrite({ curatedEdits: 'replace' });
  assert.match(curatedText('analysisConfig.xml'), /stress &amp; recovery/);
});

test('writeProposal keeps one hand-edited file and replaces another when chosen per file', async () => {
  const { rewrite, curatedText, handEdit } = await writtenRnaProposal();
  editConfig(handEdit);
  editSheet(handEdit);
  await rewrite({ curatedEdits: { keep: ['tfakST1/analysisConfig.xml'], replace: ['tfakST1/samplesheet.csv'] } });
  assert.match(curatedText('analysisConfig.xml'), /stress and recovery/);
  assert.doesNotMatch(curatedText('samplesheet.csv'), /\r/);
});

test('writeProposal refuses per-file choices that miss, repeat or name a file that does not differ', async () => {
  const { dir, rewrite, handEdit } = await writtenRnaProposal();
  editConfig(handEdit);
  editSheet(handEdit);
  const before = treeSnapshot(dir);
  const refused = (curatedEdits, line) => assert.rejects(rewrite({ curatedEdits }), (e) => e.message.includes(line) && e.message.includes(ASK));
  await refused({ keep: ['tfakST1/analysisConfig.xml'] }, 'curated/tfakST1/samplesheet.csv differs and has no choice');
  await refused({ keep: ['tfakST1/analysisConfig.xml', 'tfakST1/samplesheet.csv'], replace: ['tfakST1/samplesheet.csv'] }, 'curated/tfakST1/samplesheet.csv is chosen more than once');
  await refused({ keep: ['tfakST1/analysisConfig.xml', 'tfakST1/samplesheet.csv', 'notes.txt'] }, 'curated/notes.txt is not a curated artifact that differs');
  await refused({ keep: ['tfakST1/analysisConfig.xml', 'tfakST1/samplesheet.csv'], replace: ['tfakST1/entity-sample.yaml'] }, 'curated/tfakST1/entity-sample.yaml is not a curated artifact that differs');
  assert.deepEqual(treeSnapshot(dir), before);
});

test('writeProposal still checks agreement of the hand edits it keeps', async () => {
  const { rewrite, handEdit } = await writtenRnaProposal();
  handEdit('samplesheet.csv', 'SAMN2,', 'SAMN8,');
  await assert.rejects(rewrite({ curatedEdits: 'keep' }), /Curated artifacts of PRJNA000003 disagree:/);
  await assert.rejects(rewrite({ curatedEdits: { keep: ['tfakST1/samplesheet.csv'] } }), /Curated artifacts of PRJNA000003 disagree:/);
});

test('writeProposal refuses an unknown curatedEdits choice', async () => {
  const { rewrite } = await writtenRnaProposal();
  for (const curatedEdits of ['merge', { keep: 'samplesheet.csv' }, { drop: [] }]) {
    await assert.rejects(rewrite({ curatedEdits }), /curatedEdits must be "keep", "replace" or \{ keep: \[\.\.\.\], replace: \[\.\.\.\] \}/);
  }
});

const ARTIFACTS = ['samplesheet.csv', 'analysisConfig.xml', 'entity-sample.tsv', 'entity-sample.yaml'];

/** A written single-organism RNA-seq proposal moved back to the schemaVersion 3 flat curated/ layout, with what was derived. */
async function inFlatLayout() {
  const written = await writtenRnaProposal();
  const curated = join(written.dir, 'curated');
  const derived = Object.fromEntries(ARTIFACTS.map((f) => [f, written.curatedText(f)]));
  for (const f of ARTIFACTS) renameSync(join(curated, 'tfakST1', f), join(curated, f));
  rmSync(join(curated, 'tfakST1'), { recursive: true });
  const editFlatSheet = () => writeFileSync(join(curated, 'samplesheet.csv'), derived['samplesheet.csv'].replace('fastq_2\n', 'fastq_2\r\n'));
  return { ...written, derived, editFlatSheet };
}

const flatGone = (dir) => ARTIFACTS.every((f) => !existsSync(join(dir, 'curated', f)));

test('writeProposal moves untouched flat artifacts of a single-organism proposal into its organism directory without asking', async () => {
  const { dir, rewrite, curatedText, derived } = await inFlatLayout();
  await rewrite();
  for (const f of ARTIFACTS) assert.equal(curatedText(f), derived[f], f);
  assert.ok(flatGone(dir));
});

test('writeProposal refuses a hand-edited flat artifact without a choice, naming only it, and changes nothing', async () => {
  const { dir, rewrite, editFlatSheet } = await inFlatLayout();
  editFlatSheet();
  const before = treeSnapshot(dir);
  await assert.rejects(rewrite(), (e) => e.message.startsWith(`curated/samplesheet.csv differs from what write-proposal would derive (hand edits, or changed annotations). ${ASK}`));
  assert.deepEqual(treeSnapshot(dir), before);
});

test('keeping a hand-edited flat artifact moves the edit into the organism directory', async () => {
  for (const curatedEdits of ['keep', { keep: ['samplesheet.csv'] }, { keep: ['curated/samplesheet.csv'] }, { keep: ['tfakST1/samplesheet.csv'] }]) {
    const { dir, rewrite, curatedText, editFlatSheet } = await inFlatLayout();
    editFlatSheet();
    await rewrite({ curatedEdits });
    assert.match(curatedText('samplesheet.csv'), /fastq_2\r\n/, JSON.stringify(curatedEdits));
    assert.ok(flatGone(dir));
  }
});

test('replacing a hand-edited flat artifact writes the derived one into the organism directory', async () => {
  for (const named of ['samplesheet.csv', 'curated/tfakST1/samplesheet.csv']) {
    const { dir, rewrite, curatedText, derived, editFlatSheet } = await inFlatLayout();
    editFlatSheet();
    await rewrite({ curatedEdits: { replace: [named] } });
    assert.equal(curatedText('samplesheet.csv'), derived['samplesheet.csv'], named);
    assert.ok(flatGone(dir));
  }
});

test('a flat artifact beside its organism directory still belongs to no current organism', async () => {
  const { dir, rewrite } = await writtenRnaProposal();
  writeFileSync(join(dir, 'curated', 'samplesheet.csv'), 'sample,fastq_1,fastq_2\nhand,made,\n');
  await assert.rejects(rewrite({ curatedEdits: 'keep' }), /curated\/samplesheet\.csv belongs to no current organism; replace it to drop it/);
  await rewrite({ curatedEdits: 'replace' });
  assert.equal(existsSync(join(dir, 'curated', 'samplesheet.csv')), false);
});

test('artifactsToWrite leaves a flat artifact of a multi-organism proposal to the curator, saying where edits go', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'artifacts-to-write-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'curated'));
  writeFileSync(join(dir, 'curated', 'samplesheet.csv'), 'old');
  const derived = { 'tfakST1/samplesheet.csv': 'one', 'tfakST2/samplesheet.csv': 'two' };
  const listed = [...Object.keys(derived), 'samplesheet.csv'];
  const organisms = ['tfakST1', 'tfakST2'];
  assert.throws(() => artifactsToWrite(dir, derived, listed, undefined, { organisms }), /^Error: curated\/samplesheet\.csv differs from what write-proposal would derive/);
  assert.throws(() => artifactsToWrite(dir, derived, listed, 'keep', { organisms }),
    (e) => e.message === 'curated/samplesheet.csv is in the schemaVersion 3 flat layout and belongs to no one organism; replace it to drop it, or copy your edits into curated/<abbrev>/samplesheet.csv first');
  assert.deepEqual(artifactsToWrite(dir, derived, listed, 'replace', { organisms }), derived);
});

test('artifactsToWrite makes the curator decide on a listed artifact the type no longer derives', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'artifacts-to-write-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'curated'));
  writeFileSync(join(dir, 'curated', 'a.txt'), 'a');
  writeFileSync(join(dir, 'curated', 'old.txt'), 'kept');
  assert.throws(() => artifactsToWrite(dir, { 'a.txt': 'a' }, ['a.txt', 'old.txt']), /curated\/old\.txt differs from what write-proposal would derive/);
  assert.throws(() => artifactsToWrite(dir, { 'a.txt': 'a' }, ['a.txt', 'old.txt'], 'keep'), /curated\/old\.txt belongs to no current organism; replace it to drop it/);
  assert.deepEqual(artifactsToWrite(dir, { 'a.txt': 'a' }, ['a.txt', 'old.txt'], 'replace'), { 'a.txt': 'a' });
});

// --- mergeProposal ----------------------------------------------------------

const PR7 = 'https://github.com/VEuPathDB/VEuPathDatasets/pull/7';

/** A proposal published to proposal/<acc> with its PR open, through the same stubbed gh. */
async function publishedProposal(ghOpts = {}) {
  const gh = stubGh(ghOpts);
  const prepared = await preparedProposal({ gh });
  await publishProposal({ git: prepared.git, ticket: stubTicket({ status: 'draft' }), repoPath: prepared.repo, proposalId: 'GCA_000001.1', build: '02' });
  return { ...prepared, gh };
}

test('mergeProposal merges an Initial draft PR, notes it once and moves the ticket to Proposed', async () => {
  const { git, gh } = await publishedProposal();
  const ticket = stubTicket({ status: 'draft' });
  const result = await mergeProposal({ git, ticket, proposalId: 'GCA_000001.1' });
  assert.deepEqual(result, { prUrl: PR7, ticket: TICKET, resumed: false });
  assert.deepEqual(gh.calls.filter(a => a[1] === 'merge'), [['pr', 'merge', 'proposal/GCA_000001.1', '--merge']]);
  assert.deepEqual(ticket.notes, [`Merged ${PR7}`]);
  assert.deepEqual(ticket.calls.filter(c => c[0] === 'setStatus'), [['setStatus', '42', 'proposed']]);
  assert.equal(ticket.projectChecks, 1);
});

test('mergeProposal merges an update PR of a Proposed dataset and leaves the status', async () => {
  const gh = stubGh();
  const { git } = await preparedProposal({ planted: { ...plantedManifest, ticket: TICKET }, gh });
  await publishProposal({ git, ticket: stubTicket(), repoPath: git.repoPath, proposalId: 'GCA_000001.1' });
  const ticket = stubTicket({ status: 'proposed' });
  await mergeProposal({ git, ticket, proposalId: 'GCA_000001.1' });
  assert.equal(gh.calls.filter(a => a[1] === 'merge').length, 1);
  assert.deepEqual(ticket.notes, [`Merged ${PR7}`]);
  assert.equal(ticket.calls.some(c => c[0] === 'setStatus'), false);
});

test('mergeProposal re-run after the merge finishes the note and status without merging again', async () => {
  const { git, gh } = await publishedProposal();
  const first = stubTicket({ status: 'draft' });
  first.setStatus = async () => { throw new Error('HTTP 502'); };
  await assert.rejects(mergeProposal({ git, ticket: first, proposalId: 'GCA_000001.1' }), /HTTP 502/);

  const again = stubTicket({ status: 'draft', existingComments: [`Merged ${PR7}`] });
  const result = await mergeProposal({ git, ticket: again, proposalId: 'GCA_000001.1' });
  assert.equal(result.resumed, true);
  assert.equal(gh.calls.filter(a => a[1] === 'merge').length, 1);
  assert.equal(again.comments(), 0);
  assert.deepEqual(again.calls.filter(c => c[0] === 'setStatus'), [['setStatus', '42', 'proposed']]);
});

test('mergeProposal refuses a PR gh cannot merge and leaves the ticket alone', async () => {
  const { git } = await publishedProposal({ mergeError: 'Pull request #7 is not mergeable: the merge commit cannot be cleanly created' });
  const ticket = stubTicket({ status: 'draft' });
  await assert.rejects(mergeProposal({ git, ticket, proposalId: 'GCA_000001.1' }),
    /Cannot merge https:\/\/github\.com\/VEuPathDB\/VEuPathDatasets\/pull\/7: .*not mergeable.*\nThe ticket is unchanged\./s);
  assert.equal(ticket.calls.some(c => c[0] === 'setStatus' || c[0] === 'comment'), false);
});

test('mergeProposal refuses a ticket past Preprocessing, before merging', async () => {
  const { git, gh } = await publishedProposal();
  for (const [status, option] of [['ready', 'Ready to load'], ['revision', 'Needs revision'], ['loading', 'Loading in progress']]) {
    const ticket = stubTicket({ status });
    await assert.rejects(mergeProposal({ git, ticket, proposalId: 'GCA_000001.1' }),
      new RegExp(`The ticket https://r/issues/42 is at "${option}"; merge-proposal merges only "Initial draft", "Proposed" or "Preprocessing" proposals`));
    assert.equal(ticket.calls.some(c => c[0] === 'setStatus' || c[0] === 'comment'), false);
  }
  assert.equal(gh.calls.some(a => a[1] === 'merge'), false);
});

test('mergeProposal merges an amendment made during Preprocessing and leaves the status', async () => {
  const gh = stubGh();
  const { git } = await preparedProposal({ planted: { ...plantedManifest, ticket: TICKET }, gh });
  await publishProposal({ git, ticket: stubTicket({ status: 'verifying' }), repoPath: git.repoPath, proposalId: 'GCA_000001.1' });
  const ticket = stubTicket({ status: 'verifying' });
  await mergeProposal({ git, ticket, proposalId: 'GCA_000001.1' });
  assert.equal(gh.calls.filter(a => a[1] === 'merge').length, 1);
  assert.deepEqual(ticket.notes, [`Merged ${PR7}`]);
  assert.equal(ticket.calls.some(c => c[0] === 'setStatus'), false);
});

test('mergeProposal fails closed when it cannot look up the PR, and refuses when there is none', async () => {
  const { git } = await publishedProposal({ failOpenLookup: true });
  const ticket = stubTicket({ status: 'draft' });
  await assert.rejects(mergeProposal({ git, ticket, proposalId: 'GCA_000001.1' }),
    /Cannot check for an open proposal PR from proposal\/GCA_000001\.1, so nothing is merged: gh: HTTP 502/);
  assert.deepEqual(ticket.calls, []);

  const { repo } = setupRepo();
  plantProposalOnMaster(repo, { ...plantedManifest, ticket: TICKET });
  await assert.rejects(mergeProposal({ git: createGit(repo, { exec: stubGh().exec }), ticket: stubTicket(), proposalId: 'GCA_000001.1' }),
    /No open or merged proposal PR from proposal\/GCA_000001\.1/);
});

test('mergeProposal refuses a merge gh accepted but did not complete, leaving the ticket alone', async () => {
  const { git, gh } = await publishedProposal({ mergeQueued: true });
  const ticket = stubTicket({ status: 'draft' });
  await assert.rejects(mergeProposal({ git, ticket, proposalId: 'GCA_000001.1' }),
    /https:\/\/github\.com\/VEuPathDB\/VEuPathDatasets\/pull\/7 is queued or pending, not merged; re-run merge-proposal after it merges\. The ticket is unchanged\./);
  assert.equal(gh.calls.filter(a => a[1] === 'merge').length, 1);
  assert.equal(ticket.calls.some(c => c[0] === 'setStatus' || c[0] === 'comment'), false);
});

test('mergeProposal refuses a proposal PR that does not target master', async () => {
  const { git, gh } = await publishedProposal({ openBase: 'rebuild02' });
  const ticket = stubTicket({ status: 'draft' });
  await assert.rejects(mergeProposal({ git, ticket, proposalId: 'GCA_000001.1' }),
    /The PR https:\/\/github\.com\/VEuPathDB\/VEuPathDatasets\/pull\/7 from proposal\/GCA_000001\.1 targets rebuild02, not master/);
  assert.equal(gh.calls.some(a => a[1] === 'merge'), false);
  assert.deepEqual(ticket.calls, []);
});

test('mergeProposal reads the ticket at the PR head, fetching it when the branch is gone', async () => {
  const { root, bare, repo } = await publishedProposal();
  const head = execFileSync('git', ['-C', repo, 'rev-parse', 'origin/proposal/GCA_000001.1'], { encoding: 'utf-8' }).trim();
  execFileSync('git', ['-C', bare, 'update-ref', 'refs/pull/7/head', head]);
  execFileSync('git', ['-C', bare, 'update-ref', '-d', 'refs/heads/proposal/GCA_000001.1']);
  const other = otherClone(root, bare);
  const gh = stubGh({ openPr: PR7, openHead: head });
  const ticket = stubTicket({ status: 'draft' });
  const result = await mergeProposal({ git: createGit(other, { exec: gh.exec }), ticket, proposalId: 'GCA_000001.1' });
  assert.deepEqual(result.ticket, TICKET);
  assert.deepEqual(ticket.calls.filter(c => c[0] === 'setStatus'), [['setStatus', '42', 'proposed']]);
});

// --- organisms against the rebuild branch ----------------------------------

test('writeProposal refuses a rebuild branch that is not named or not on origin', async () => {
  const { root, repo } = setupRepo();
  const git = createGit(repo);
  git.createBranch('proposal/GCA_000001.1', 'master');
  const args = { git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [] };
  await assert.rejects(writeProposal({ ...args, rebuildBranch: undefined }), /--rebuild-branch must name the build's rebuild branch, e\.g\. rebuild73; got "undefined"/);
  await assert.rejects(writeProposal({ ...args, rebuildBranch: 'rebuild99' }), /origin\/rebuild99 does not exist; ask the curator which rebuild branch they mean/);
});

test('writeProposal refuses a genome whose abbreviation is already an organism on the rebuild branch', async () => {
  const { root, repo } = setupRepo();
  const git = createGit(repo);
  git.createBranch('proposal/GCA_000001.1', 'master');
  await assert.rejects(writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: { ...manifestInput, organism: 'tfakST1' },
    curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [] }),
  /Organisms do not check out against origin\/rebuild02:\n  - tfakST1 already names FungiDB\/tfakST1\.xml on origin\/rebuild02/);
});

test('writeProposal records the genome organism from the assembly report and warns off the convention', async () => {
  const { root, repo } = setupRepo();
  const git = createGit(repo);
  git.createBranch('proposal/GCA_000001.1', 'master');
  const warnings = [];
  const { manifest } = await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: { ...manifestInput, organism: 'tfakX' },
    curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], warn: (w) => warnings.push(w) });
  assert.deepEqual(manifest.organisms, [{ proposedOrganismAbbrev: 'tfakX', source: 'new', project: 'FungiDB', species: 'Testus fakeus', strain: 'ST-1', ncbiTaxonId: '999001' }]);
  assert.deepEqual(warnings, ['Warning: tfakX differs from the convention tfakST-1; Phase 2 will stop for a person to decide']);
});

test('writeProposal reads organisms from the rebuild branch, not the checkout', async () => {
  const { repo } = setupRepo();
  const git = createGit(repo);
  // On master only: an organism the rebuild branch does not have.
  cpSync(join(repo, 'Datasets/lib/xml/datasets/FungiDB/tfakST1.xml'), join(repo, 'Datasets/lib/xml/datasets/FungiDB/tfakOnlyMaster.xml'));
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'master only']);
  execFileSync('git', ['-C', repo, 'push', '-q']);
  git.createBranch('proposal/PRJNA000003', 'master');
  await assert.rejects(writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: { ...rnaManifestInput, organism: 'tfakOnlyMaster' },
    curator: 'someone@apidb.org', inputs: [], curated: [] }),
  /tfakOnlyMaster is not an organism on origin\/rebuild02 and no genome proposal on master proposes it/);
});

/** Renames tfakST1's Existing_2020 experiment to name, committed and pushed on branch through a separate clone. */
function nameExperimentOn(root, bare, branch, name) {
  const other = otherClone(root, bare, branch);
  const path = join(other, 'Datasets/lib/xml/datasets/FungiDB/tfakST1.xml');
  writeFileSync(path, readFileSync(path, 'utf-8').replace('Existing_2020', name));
  execFileSync('git', ['-C', other, 'commit', '-q', '-am', `${name} on ${branch}`]);
  execFileSync('git', ['-C', other, 'push', '-q']);
}

test('writeProposal checks the experiment name against the rebuild branch, not the checkout', async () => {
  const { root, repo, bare } = setupRepo();
  nameExperimentOn(root, bare, REBUILD, coldShock.name);
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock)
  }), /FungiDB\/tfakST1\.xml on origin\/rebuild02 already has a rnaSeqExperiment named "Doe_cold_shock_2024"/);
});

test('writeProposal accepts an experiment name only master has', async () => {
  const { root, repo, bare } = setupRepo();
  nameExperimentOn(root, bare, 'master', coldShock.name);
  execFileSync('git', ['-C', repo, 'pull', '-q']);
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const { datasets } = await writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock)
  });
  assert.equal(datasets[0].name, 'Doe_cold_shock_2024');
});

test('writeProposal reports a malformed abbreviation as invalid, before any cross-check warning', async () => {
  const { root, repo } = setupRepo();
  const git = createGit(repo);
  git.createBranch('proposal/GCA_000001.1', 'master');
  const warnings = [];
  await assert.rejects(writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: { ...manifestInput, organism: 'tfak ST1' },
    curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], warn: (w) => warnings.push(w) }),
  /Invalid manifest:\n  - organisms\[0\]\.proposedOrganismAbbrev must be letters, digits/);
  assert.deepEqual(warnings, []);
});

test('writeProposal reports a malformed RNA-seq abbreviation as invalid, not only as an unknown organism', async () => {
  const { repo } = setupRepo();
  const git = createGit(repo);
  git.createBranch('proposal/PRJNA000003', 'master');
  await assert.rejects(writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: { ...rnaManifestInput, organism: 'tfak ST1' },
    curator: 'someone@apidb.org', inputs: [], curated: [] }),
  (e) => /^Invalid manifest:\n  - organisms\[0\]\.proposedOrganismAbbrev must be letters, digits/.test(e.message)
    && /Organisms do not check out against .*:\n  - tfak ST1 is not an organism/.test(e.message) && !/project "undefined"/.test(e.message));
});

/** HostDB/hfakH1.xml on master and on the rebuild branch. */
function addHostOrganism(repo) {
  mkdirSync(join(repo, 'Datasets/lib/xml/datasets/HostDB'), { recursive: true });
  writeFileSync(join(repo, 'Datasets/lib/xml/datasets/HostDB/hfakH1.xml'),
    readFileSync(join(fixtures, 'tfakST1.xml'), 'utf-8').replace(/tfakST1/g, 'hfakH1').replace('value="FungiDB"', 'value="HostDB"'));
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'hfakH1']);
  execFileSync('git', ['-C', repo, 'push', '-q']);
  refreshRebuild(repo);
}

test('writeProposal aligns to a host in another project, each organism with its own samples', async () => {
  const { repo, root } = setupRepo();
  addHostOrganism(repo);
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const files = rnaFiles(root, coldShock);
  const annotationsPath = files.curated.find((f) => f.endsWith('_sample_annotations.json'));
  const a = JSON.parse(readFileSync(annotationsPath, 'utf-8'));
  writeFileSync(annotationsPath, JSON.stringify({ ...a, samples: a.samples.map((s, i) => ({ ...s, organisms: i === 0 ? ['hfakH1'] : ['tfakST1', 'hfakH1'] })) }));

  const { dir, manifest } = await writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, curator: 'someone@apidb.org', ...files,
    manifestInput: { ...rnaManifestInput, additionalOrganisms: ['hfakH1'] }
  });
  assert.deepEqual(manifest.organisms, [...loaded('tfakST1'), ...loadedIn('HostDB', 'hfakH1')]);
  const sheet = (o) => readFileSync(join(dir, 'curated', o, 'samplesheet.csv'), 'utf-8').trim().split('\n').length - 1;
  assert.equal(sheet('hfakH1'), a.samples.length);
  assert.equal(sheet('tfakST1'), a.samples.length - 1);
});

test('writeProposal refuses a host alignment whose samples are not tagged', async () => {
  const { repo, root } = setupRepo();
  addHostOrganism(repo);
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, curator: 'someone@apidb.org', ...rnaFiles(root, coldShock),
    manifestInput: { ...rnaManifestInput, additionalOrganisms: ['hfakH1'] }
  }), /Sample organisms of PRJNA000003 do not match its organisms:\n  - Sample \S+: list the organisms it aligns to/);
});

const providerOverrides = { annotation: { source: 'provider', provider: 'JGI', version: '2024-03', functionalProvider: 'Smith lab', functionalVersion: 'v2' }, staging: [{ path: 'tfak.gff3' }] };

test('writeProposal records the annotation source, from the report or the curator, and carries it and staging forward', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const warnings = [];
  const write = (extra = {}) => writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], warn: (w) => warnings.push(w), ...extra });

  assert.deepEqual((await write()).manifest.annotation, { source: 'genbank' });

  const overrides = join(root, 'overrides.json');
  writeFileSync(overrides, JSON.stringify(providerOverrides));
  const provider = await write({ overrides });
  assert.deepEqual(provider.manifest.annotation, providerOverrides.annotation);
  assert.deepEqual(provider.manifest.staging, providerOverrides.staging);
  assert.equal(provider.organism.isAnnotatedGenome, 'true');
  assert.equal(provider.presenter.history.annotationSource, 'JGI');
  assert.ok(warnings.includes('Warning: GCA_000001.1 has GenBank annotation; the provider annotation replaces it'));

  const again = await write();
  assert.deepEqual(again.manifest.annotation, providerOverrides.annotation);
  assert.deepEqual(again.manifest.staging, providerOverrides.staging);
  const keys = Object.keys(JSON.parse(readFileSync(join(again.dir, 'manifest.json'), 'utf-8')));
  assert.equal(keys.indexOf('annotation'), keys.indexOf('organisms') + 1);
  assert.equal(keys.indexOf('staging'), keys.indexOf('skill') + 1);

  writeFileSync(overrides, JSON.stringify({ annotation: { source: 'none' } }));
  warnings.length = 0;
  const switched = await write({ overrides });
  assert.deepEqual(switched.manifest.staging, providerOverrides.staging);
  assert.deepEqual(warnings.filter((w) => w.includes('staging')),
    ['Warning: staging still lists tfak.gff3 but the annotation source is "none"; set "staging": [] in --overrides to drop it']);
  writeFileSync(overrides, JSON.stringify({ annotation: { source: 'none' }, staging: [] }));
  assert.deepEqual((await write({ overrides })).manifest.staging, []);
});

test('publishProposal lists a provider annotation\'s provenance in the ticket', async () => {
  const { repo, root, git } = await preparedProposal();
  const overrides = join(root, 'overrides.json');
  const annotation = { ...providerOverrides.annotation, functionalProvider: 'Smith lab', functionalVersion: 'v2', note: 'https://zenodo.org/records/1' };
  writeFileSync(overrides, JSON.stringify({ ...providerOverrides, annotation }));
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], overrides, warn: () => {} });
  const ticket = stubTicket();
  await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' });
  assert.match(ticket.calls[0][2], /^Structural annotation: JGI, 2024-03\nFunctional annotation: Smith lab, v2\nAnnotation note: https:\/\/zenodo\.org\/records\/1\nStaged files: tfak\.gff3$/m);
});

test('writeProposal refuses a provider annotation without staged files, and genbank without GenBank annotation', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const write = (overridesObj, inputs = genomeInputs(root)) => {
    const overrides = join(root, 'overrides.json');
    writeFileSync(overrides, JSON.stringify(overridesObj));
    return writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs, curated: [], overrides, warn: () => {} });
  };
  await assert.rejects(write({ annotation: providerOverrides.annotation }),
    /a provider annotation needs its files listed in manifest "staging", in dataStaging\/<proposal id>\//);

  const inputs = genomeInputs(root);
  const report = JSON.parse(readFileSync(inputs[0], 'utf-8'));
  delete report.reports[0].annotation_info;
  writeFileSync(inputs[0], JSON.stringify(report));
  await assert.rejects(write({ annotation: { source: 'genbank' } }, inputs), /GCA_000001\.1 has no GenBank annotation/);
});

test('an RNA-seq proposal refuses an annotation override', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  await assert.rejects(writeProposal({
    rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, { ...coldShock, annotation: { source: 'none' } })
  }), /bulk-rnaseq proposals take no "annotation" override; it applies to genome proposals/);
});

test('writeProposal re-derives genbank and none from the report each run unless the overrides set them', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const write = (inputs, overrides) => writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs, curated: [], overrides, warn: () => {} });

  const bare = genomeInputs(root);
  const annotated = readFileSync(bare[0], 'utf-8');
  const report = JSON.parse(annotated);
  delete report.reports[0].annotation_info;
  writeFileSync(bare[0], JSON.stringify(report));
  assert.deepEqual((await write(bare)).manifest.annotation, { source: 'none' });

  writeFileSync(bare[0], annotated);
  assert.deepEqual((await write(bare)).manifest.annotation, { source: 'genbank' });

  const overrides = join(root, 'overrides.json');
  writeFileSync(overrides, JSON.stringify({ annotation: { source: 'none' } }));
  assert.deepEqual((await write(bare, overrides)).manifest.annotation, { source: 'none' });
  assert.deepEqual((await write(bare)).manifest.annotation, { source: 'genbank' });
});

test('an RNA-seq proposal keeps its staging across a re-write that omits it', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'PRJNA000003', datasetType: 'bulk-rnaseq' });
  const write = (extra) => writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: rnaManifestInput, curator: 'someone@apidb.org', ...rnaFiles(root, { ...coldShock, ...extra }) });
  const staging = [{ path: 'reads/a.fq.gz' }];
  assert.deepEqual((await write({ staging })).manifest.staging, staging);
  assert.deepEqual((await write({})).manifest.staging, staging);
});

test('pendingReferenceStrainFlag reads isReferenceStrain from a pending genome\'s curated organism record on origin/master', () => {
  const { repo } = setupRepo();
  const plantRecord = (accession, isReferenceStrain) => {
    mkdirSync(join(repo, 'Proposals', accession, 'curated'), { recursive: true });
    writeFileSync(join(repo, 'Proposals', accession, 'curated', 'organism.json'), JSON.stringify({ isReferenceStrain }) + '\n');
  };
  plantRecord('GCA_000007.1', 'true');
  plantRecord('GCA_000008.1', 'false');
  plantProposalOnMaster(repo, { ...plantedManifest, accession: 'GCA_000007.1' });
  plantProposalOnMaster(repo, { ...plantedManifest, accession: 'GCA_000009.1' });
  execFileSync('git', ['-C', repo, 'fetch', '-q']);
  const git = createGit(repo);
  assert.equal(pendingReferenceStrainFlag(git, 'origin/master', 'GCA_000007.1'), 'true');
  assert.equal(pendingReferenceStrainFlag(git, 'origin/master', 'GCA_000008.1'), 'false');
  assert.equal(pendingReferenceStrainFlag(git, 'origin/master', 'GCA_000009.1'), undefined);
});

// --- attaching an existing ticket ------------------------------------------

const ATTACH_URL = 'https://github.com/VEuPathDB/VEuPathDatasets/issues/9';
const ATTACHED = { system: 'github', id: '9', url: ATTACH_URL };

test('writeProposal records an attached open, updatable ticket in the manifest', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const ticket = stubTicket({ status: 'draft' });
  const { dir } = await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], ticketUrl: ATTACH_URL, ticket });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8')).ticket, ATTACHED);
});

test('writeProposal attaches an open ticket with no project status yet', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const ticket = stubTicket({ statuses: { 9: Object.assign(new Error('no status'), { code: 'NO_STATUS' }) } });
  const { dir } = await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], ticketUrl: ATTACH_URL, ticket });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8')).ticket, ATTACHED);
});

test('writeProposal refuses a closed, non-updatable, non-GitHub or other-repository ticket and changes no proposal file', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const { dir } = await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [] });
  const before = readFileSync(join(dir, 'manifest.json'), 'utf-8');
  const attempt = (ticketUrl, ticket) => writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], ticketUrl, ticket });

  await assert.rejects(attempt(ATTACH_URL, stubTicket({ status: 'loading' })),
    { message: `ticket ${ATTACH_URL} has status "loading"; only draft, proposed, verifying, ready or revision can be attached` });
  await assert.rejects(attempt(ATTACH_URL, stubTicket({ status: 'proposed', closed: ['9'] })),
    { message: `ticket ${ATTACH_URL} has status "closed"; only draft, proposed, verifying, ready or revision can be attached` });
  await assert.rejects(attempt('https://github.com/VEuPathDB/VEuPathDatasets/pull/9', stubTicket()),
    { message: '--ticket https://github.com/VEuPathDB/VEuPathDatasets/pull/9 is not a GitHub issue URL' });
  await assert.rejects(attempt('https://github.com/Other/Repo/issues/9', stubTicket()),
    { message: '--ticket https://github.com/Other/Repo/issues/9 is in Other/Repo, but tickets live in VEuPathDB/VEuPathDatasets' });
  assert.equal(readFileSync(join(dir, 'manifest.json'), 'utf-8'), before);
});

test('publish with an attached ticket creates none and leaves its title and labels alone', async () => {
  const { repo, root } = setupRepo();
  const gh = stubGh();
  const git = createGit(repo, { exec: gh.exec });
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], ticketUrl: ATTACH_URL, ticket: stubTicket() });
  const ticket = stubTicket();
  const result = await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '02' });
  assert.deepEqual(result.ticket, ATTACHED);
  assert.equal(ticket.calls.filter((c) => c[0] === 'create').length, 0);
  assert.deepEqual(ticket.labelChecks, [['genome-assembly', undefined]]);
  assert.equal(gh.calls.filter((a) => a[0] === 'issue' && ['edit', 'create'].includes(a[1])).length, 0);
  assert.match(prBody(gh), new RegExp(`^Part of ${ATTACH_URL}\\n`));
  const onRemote = JSON.parse(git.showFile('origin/proposal/GCA_000001.1', 'Proposals/GCA_000001.1/manifest.json'));
  assert.deepEqual(onRemote.ticket, ATTACHED);
});

test('writeProposal refuses a --ticket that would orphan the ticket the proposal already records', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  const { dir } = await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput: { ...manifestInput, ticket: TICKET }, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [] });
  const before = readFileSync(join(dir, 'manifest.json'), 'utf-8');
  await assert.rejects(writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], ticketUrl: ATTACH_URL, ticket: stubTicket() }),
    { message: `proposal GCA_000001.1 already has ticket ${TICKET.url}; --ticket ${ATTACH_URL} would orphan it` });
  assert.equal(readFileSync(join(dir, 'manifest.json'), 'utf-8'), before);
});

test('writeProposal accepts a --ticket naming the ticket the proposal already records', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo);
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], ticketUrl: ATTACH_URL, ticket: stubTicket() });
  const { dir } = await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], ticketUrl: ATTACH_URL, ticket: stubTicket() });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8')).ticket, ATTACHED);
});

test('publish puts an attached ticket with no milestone under Build NN from --build', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo, { exec: stubGh().exec });
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], ticketUrl: ATTACH_URL, ticket: stubTicket() });
  const ticket = stubTicket({ builds: { 9: null } });
  await publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '73' });
  assert.deepEqual(ticket.calls.filter((c) => c[0] === 'setBuild'), [['setBuild', '9', '73']]);
  assert.equal(await ticket.getBuild(ATTACHED), '73');
});

test('publish still refuses --build for an attached ticket in another build', async () => {
  const { repo, root } = setupRepo();
  const git = createGit(repo, { exec: stubGh().exec });
  await startProposal({ git, ticket: stubTicket(), accession: 'GCA_000001.1', datasetType: 'genome-assembly' });
  await writeProposal({ rebuildBranch: REBUILD, git, repoPath: repo, manifestInput, curator: 'someone@apidb.org', inputs: genomeInputs(root), curated: [], ticketUrl: ATTACH_URL, ticket: stubTicket() });
  const ticket = stubTicket({ builds: { 9: '72' } });
  await assert.rejects(publishProposal({ git, ticket, repoPath: repo, proposalId: 'GCA_000001.1', build: '73' }),
    new RegExp(`ticket ${ATTACH_URL} is in build 72, not 73`));
  assert.equal(ticket.calls.filter((c) => c[0] === 'setBuild').length, 0);
});
