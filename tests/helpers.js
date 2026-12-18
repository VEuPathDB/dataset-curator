/** Fixtures and stubs shared by the proposal and load operation tests. */
import { mkdtempSync, mkdirSync, cpSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { deriveArtifacts } from '../shared/scripts/dataset-types/bulk-rnaseq.js';
import { createToolResolver } from '../shared/scripts/lib/validation-env.js';
import { openVerifyWorkspace } from '../shared/scripts/lib/validation-workspace.js';
import { readDatasetClass, CLASSES_RELATIVE_PATH } from '../shared/scripts/lib/dataset-classes.js';

import { loadDatasetType } from '../shared/scripts/dataset-types/index.js';
import { DATASET_TYPE_NAMES } from '../shared/scripts/dataset-types/meta.js';
import { parseTicketUrl } from '../shared/scripts/lib/ticket/index.js';

/** Every dataset type module by name, for tests; the shipped code loads types one at a time (loadDatasetType). */
export const DATASET_TYPES = Object.fromEntries(await Promise.all(DATASET_TYPE_NAMES.map(async (t) => [t, await loadDatasetType(t)])));

export const fixtures = new URL('./fixtures/', import.meta.url).pathname;

/** A v4 organisms array of loaded organisms in project. */
export const loadedIn = (project, ...abbrevs) => abbrevs.map((proposedOrganismAbbrev) => ({ proposedOrganismAbbrev, source: 'loaded', project }));

/** A v4 organisms array of loaded FungiDB organisms. */
export const loaded = (...abbrevs) => loadedIn('FungiDB', ...abbrevs);

/** Rewrites a pre-3.0 proposal directory (manifest class/name/version + curated/dataset.json) as curated/datasets.json; returns the new manifest. */
export function convertToDatasetsJson(proposalDir) {
  const manifestPath = join(proposalDir, 'manifest.json');
  const datasetPath = join(proposalDir, 'curated', 'dataset.json');
  const { datasetClass, name, version, ...manifest } = JSON.parse(readFileSync(manifestPath, 'utf-8'));
  const { props, source } = JSON.parse(readFileSync(datasetPath, 'utf-8'));
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  rmSync(datasetPath);
  writeFileSync(join(proposalDir, 'curated', 'datasets.json'), JSON.stringify({ schemaVersion: 2, datasets: [{ datasetClass, name, version, props, source }] }, null, 2) + '\n');
  return manifest;
}

/**
 * Re-aims an RNA-seq proposal directory at organisms ([{ abbrev, project }]),
 * tags each sample with membership[sampleId], and re-derives its curated artifacts.
 */
export function alignTo(proposalDir, organisms, membership) {
  const manifestPath = join(proposalDir, 'manifest.json');
  const m = JSON.parse(readFileSync(manifestPath, 'utf-8'));
  const annotationsPath = join(proposalDir, 'curated', `${m.accession}_sample_annotations.json`);
  const a = JSON.parse(readFileSync(annotationsPath, 'utf-8'));
  const samples = a.samples.map((s) => {
    if (!membership[s.sampleId]) throw new Error(`alignTo: no membership for sample ${s.sampleId}`);
    return { ...s, organisms: membership[s.sampleId] };
  });
  const entries = organisms.map(({ abbrev, project = 'FungiDB' }) => ({ proposedOrganismAbbrev: abbrev, source: 'loaded', project }));
  writeFileSync(manifestPath, JSON.stringify({ ...m, organisms: entries }, null, 2) + '\n');
  writeFileSync(annotationsPath, JSON.stringify({ ...a, samples }, null, 2) + '\n');
  for (const o of m.organisms) rmSync(join(proposalDir, 'curated', o.proposedOrganismAbbrev), { recursive: true, force: true });
  for (const [f, text] of Object.entries(deriveArtifacts(proposalDir))) {
    mkdirSync(dirname(join(proposalDir, 'curated', f)), { recursive: true });
    writeFileSync(join(proposalDir, 'curated', f), text);
  }
}

/** Bare "origin" plus a clone that looks like VEuPathDatasets: master with allContacts.xml. */
export function initRepo(prefix = 'dataset-curator-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const bare = join(root, 'origin.git');
  const repo = join(root, 'VEuPathDatasets');
  execFileSync('git', ['init', '--bare', '-q', '--initial-branch=master', bare]);
  execFileSync('git', ['clone', '-q', bare, repo]);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'someone@apidb.org']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Some One']);
  mkdirSync(join(repo, 'Model/lib/xml/datasetPresenters/contacts'), { recursive: true });
  cpSync(join(fixtures, 'allContacts.xml'), join(repo, 'Model/lib/xml/datasetPresenters/contacts/allContacts.xml'));
  mkdirSync(join(repo, 'Model/lib/xml/datasetClass'), { recursive: true });
  cpSync(join(fixtures, 'classes.xml'), join(repo, 'Model/lib/xml/datasetClass/classes.xml'));
  mkdirSync(join(repo, 'Datasets/lib/xml/datasets/FungiDB'), { recursive: true });
  cpSync(join(fixtures, 'tfakST1.xml'), join(repo, 'Datasets/lib/xml/datasets/FungiDB/tfakST1.xml'));
  cpSync(join(fixtures, 'FungiDB.xml'), join(repo, 'Datasets/lib/xml/datasets/FungiDB.xml'));
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'init']);
  execFileSync('git', ['-C', repo, 'push', '-q', '-u', 'origin', 'master']);
  return { root, repo, bare };
}

/** A second clone of the same origin, for simulating someone else's pushes. */
export function otherClone(root, bare, branch = 'master') {
  const other = join(root, `other-${Math.random().toString(36).slice(2)}`);
  execFileSync('git', ['clone', '-q', '-b', branch, bare, other]);
  execFileSync('git', ['-C', other, 'config', 'user.email', 'other@apidb.org']);
  execFileSync('git', ['-C', other, 'config', 'user.name', 'Other One']);
  return other;
}

/**
 * A ticket client that records its calls. Notes are matched whole, as the
 * real backends match them, so commentOnce is exercised honestly.
 */
/** A status given as an Error is thrown by getStatus. checkProject is counted, not recorded in calls. */
export function stubTicket({ status = 'proposed', statuses = {}, failCreates = 0, failProjectOnCreates = 0, existingComments = [], build = '02', builds = {}, release = '2026-10', releases = {}, unlabelledTypes = [], projectError = null, closed = [] } = {}) {
  const calls = [];
  const notes = [...existingComments];
  let creates = 0;
  const client = {
    calls,
    notes,
    labelChecks: [],
    projectChecks: 0,
    checkProject() {
      client.projectChecks++;
      if (projectError) throw new Error(projectError);
    },
    created: () => calls.filter(c => c[0] === 'created').length,
    comments: () => calls.filter(c => c[0] === 'comment').length,
    async create({ title, body, build, datasetType, labelVariant }) {
      calls.push(['create', title, body, build, datasetType, labelVariant]);
      if (++creates <= failCreates) throw new Error('ticket system unavailable');
      calls.push(['created', title, body]);
      const ref = { system: 'github', id: '42', url: 'https://r/issues/42' };
      if (creates <= failCreates + failProjectOnCreates) {
        throw Object.assign(new Error(`Issue ${ref.url} was created but its Status could not be set`), { ticket: ref });
      }
      return ref;
    },
    refFromUrl: (url) => parseTicketUrl(url, 'VEuPathDB/VEuPathDatasets'),
    mention: (ref) => ref.url,
    async comment(ref, body) { calls.push(['comment', ref.id, body]); notes.push(body); },
    async hasComment(ref, text) { return notes.some(n => n.trim() === text.trim()); },
    async listComments(ref) { calls.push(['listComments', ref.id]); return [...notes]; },
    async commentOnce(ref, body) {
      if (await client.hasComment(ref, body)) return false;
      await client.comment(ref, body);
      return true;
    },
    async getStatus(ref) {
      calls.push(['getStatus', ref.id]);
      const s = ref.id in statuses ? statuses[ref.id] : status;
      if (s instanceof Error) throw s;
      return s;
    },
    async setStatus(ref, s) { calls.push(['setStatus', ref.id, s]); statuses[ref.id] = s; },
    async assign(ref) { calls.push(['assign', ref.id]); },
    async isOpen(ref) { calls.push(['isOpen', ref.id]); return !closed.includes(ref.id); },
    statusOption: (s) => ({ draft: 'Initial draft', proposed: 'Proposed', verifying: 'Preprocessing', ready: 'Ready to load', revision: 'Needs revision', loading: 'Loading in progress', qa: 'Post Load QA', finalqa: 'Final QA', done: 'Done' })[s],
    checkDatasetType(datasetType, labelVariant) {
      client.labelChecks.push([datasetType, labelVariant]);
      if (unlabelledTypes.includes(datasetType)) throw new Error(`No issue label for dataset type "${datasetType}"`);
    },
    async getBuild(ref) {
      calls.push(['getBuild', ref.id]);
      const b = ref.id in builds ? builds[ref.id] : build;
      if (b === null) throw Object.assign(new Error(`Issue #${ref.id} has no "Build {build}" milestone; set one to choose the build`), { code: 'NO_BUILD' });
      return b;
    },
    async setBuild(ref, b) { calls.push(['setBuild', ref.id, b]); builds[ref.id] = b; },
    async getRelease(ref) {
      calls.push(['getRelease', ref.id]);
      const r = ref.id in releases ? releases[ref.id] : release;
      if (r === null) throw new Error('Milestone "Build 02" has no due date; set one: it picks the STF release month');
      return r;
    }
  };
  return client;
}

/**
 * Stubs gh: auth status passes, pr list --state merged answers `merged` (entries as gh
 * reports them, so a load PR's carries its body), pr merge closes the open PR into
 * master (or throws mergeError), pr create returns a URL (optionally throwing
 * the first time *after* the PR exists), pr list reports it once it exists.
 * Everything else runs for real, so git still talks to the fixture repo.
 */
export function stubGh({ failCreates = 0, url = 'https://github.com/VEuPathDB/VEuPathDatasets/pull/7', merged = null, openPr = null, failOpenLookup = false, failMergedLookup = false, mergeError = null, mergeQueued = false, openBase = 'master', openHead = null } = {}) {
  const calls = [];
  let creates = 0;
  let prUrl = openPr;
  const mergedPrs = merged ? [].concat(merged) : [];
  // The head of the open PR is origin/<branch> in the repository gh runs in, as GitHub would report it.
  const headOf = (args, opts) => {
    if (openHead) return openHead;
    const branch = args.includes('--head') ? args[args.indexOf('--head') + 1] : args[2];
    try { return execFileSync('git', ['-C', opts.cwd, 'rev-parse', `refs/remotes/origin/${branch}`], { encoding: 'utf-8' }).trim(); }
    catch { return '0'.repeat(40); }
  };
  const openEntry = (args, opts) => ({ url: prUrl, number: Number(prUrl.split('/').pop()), baseRefName: openBase, headRefOid: headOf(args, opts) });
  const exec = (cmd, args, opts) => {
    if (cmd !== 'gh') return execFileSync(cmd, args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    calls.push(args);
    if (args[0] === 'auth') return '';
    if (args[0] === 'pr' && args[1] === 'create') {
      prUrl = url;
      if (++creates <= failCreates) throw new Error('gh: the PR was opened but the response was lost');
      return `${url}\n`;
    }
    if (args[0] === 'pr' && args[1] === 'list' && args.includes('merged')) {
      if (failMergedLookup) throw new Error('gh: HTTP 503');
      return JSON.stringify(mergedPrs);
    }
    if (args[0] === 'pr' && args[1] === 'merge') {
      if (mergeError) throw new Error(mergeError);
      if (mergeQueued) return '';
      mergedPrs.unshift({ ...openEntry(args, opts), baseRefName: 'master' });
      prUrl = null;
      return '';
    }
    if (args[0] === 'pr' && args[1] === 'list' && !args.includes('--jq')) {
      if (failOpenLookup) throw new Error('gh: HTTP 502');
      return JSON.stringify(prUrl ? [openEntry(args, opts)] : []);
    }
    if (args[0] === 'pr' && args[1] === 'list') {
      return prUrl ? `${prUrl}\n` : '';
    }
    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  };
  return { exec, calls, creates: () => calls.filter(a => a[0] === 'pr' && a[1] === 'create').length };
}

const identity = ['-c', 'user.name=Some One', '-c', 'user.email=someone@apidb.org'];

/** Commits every change in a checkout or worktree. */
export function commitIn(dir, message = 'change') {
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, ...identity, 'commit', '-q', '-m', message]);
}

/** A bare tool repo: master with one commit, plus branches and tags at it. work pushes later commits. */
export function initToolRemote(root, name, { branches = [], tags = [] } = {}) {
  const url = join(root, 'remotes', `${name}.git`);
  const work = join(root, 'remotes', `${name}-work`);
  execFileSync('git', ['init', '--bare', '-q', '--initial-branch=master', url]);
  execFileSync('git', ['clone', '-q', url, work], { stdio: 'pipe' });
  writeFileSync(join(work, 'README'), `${name}\n`);
  commitIn(work, 'init');
  execFileSync('git', ['-C', work, 'push', '-q', '-u', 'origin', 'master']);
  for (const b of branches) execFileSync('git', ['-C', work, 'push', '-q', 'origin', `master:refs/heads/${b}`]);
  for (const t of tags) {
    execFileSync('git', ['-C', work, 'tag', t]);
    execFileSync('git', ['-C', work, 'push', '-q', 'origin', t]);
  }
  return { url, work };
}

/** Pushes a new commit to branch of a tool remote's work clone; returns its sha. */
export function advanceRemote(work, branch = 'master') {
  execFileSync('git', ['-C', work, 'fetch', '-q', 'origin']);
  execFileSync('git', ['-C', work, 'checkout', '-q', '-B', branch, `origin/${branch}`]);
  writeFileSync(join(work, 'README'), `${Math.random()}\n`);
  commitIn(work, 'advance');
  execFileSync('git', ['-C', work, 'push', '-q', 'origin', branch]);
  return execFileSync('git', ['-C', work, 'rev-parse', 'HEAD'], { encoding: 'utf-8' }).trim();
}

/** A validation root with rnaseq-validation/env.json (schema v2). */
export function validationRoot(repos, { build = [], executables = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'validation-root-'));
  const typeDir = join(root, 'rnaseq-validation');
  mkdirSync(typeDir);
  writeFileSync(join(typeDir, 'env.json'), JSON.stringify({ schemaVersion: 2, repos, executables, build }));
  return { root, typeDir };
}

export const headOf = (dir) => execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf-8' }).trim();
export const branchOf = (dir) => execFileSync('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf-8' }).trim();

const VALIDATION_ROOT = process.env.VALIDATION_ROOT;
export const needsValidationRoot = { skip: !VALIDATION_ROOT && 'VALIDATION_ROOT is not set; ask John for the validation workspace root to run real-tool tests' };
let realTools;
/**
 * Real tools from a verify workspace named for the calling test file (node --test runs
 * files in parallel, and one workspace takes one run at a time), refreshed once and kept as a cache.
 */
export const realValidationTools = (name) => realTools ??= createToolResolver(
  openVerifyWorkspace({ root: VALIDATION_ROOT, datasetType: 'bulk-rnaseq', proposalId: `real-tool-tests-${name}`, refresh: true })
);

const SRA_STAGING = {
  dnaseq: { accession: 'PRJNA000010', datasetClass: 'dnaseqExperiment', dataset: {}, presenter: { shortDisplayName: 'Tfak WGS', shortAttribution: 'Doe 2025' } },
  chipseq: { accession: 'PRJNA000011', datasetClass: 'chipSeqExperiment', dataset: { props: { experimentType: 'histonemod' } }, presenter: { shortDisplayName: 'Tfak histone', shortAttribution: 'Doe 2025' } }
};
const sraClassDefs = {};
export const sraClassDef = (type) => sraClassDefs[type] ??= (() => {
  const repo = mkdtempSync(join(tmpdir(), 'classes-'));
  mkdirSync(join(repo, 'Model/lib/xml/datasetClass'), { recursive: true });
  cpSync(join(fixtures, 'classes.xml'), join(repo, CLASSES_RELATIVE_PATH));
  return readDatasetClass(repo, SRA_STAGING[type].datasetClass);
})();

/**
 * A dnaseq or chipseq fixture as write-proposal leaves it; editRuns changes the SRA runs and edit
 * the source annotations, before anything is derived.
 */
export function stageSraProposal(t, type, { dataset = SRA_STAGING[type].dataset, presenter = {}, edit, editRuns } = {}) {
  const { accession } = SRA_STAGING[type];
  const datasetType = DATASET_TYPES[type];
  const tmp = mkdtempSync(join(tmpdir(), `${type}-`));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const dir = join(tmp, accession);
  cpSync(join(fixtures, 'proposals', accession), dir, { recursive: true, filter: (p) => !/expected/.test(p) });
  if (editRuns) {
    const path = join(dir, 'inputs', `${accession}_sra_metadata.json`);
    const metadata = JSON.parse(readFileSync(path, 'utf-8'));
    editRuns(metadata.runs);
    writeFileSync(path, JSON.stringify(metadata, null, 2));
  }
  if (edit) {
    const path = join(dir, 'curated', `${accession}_sample_annotations.json`);
    const a = JSON.parse(readFileSync(path, 'utf-8'));
    edit(a);
    writeFileSync(path, JSON.stringify(a, null, 2));
  }
  datasetType.normalizeCurated(dir, dataset);
  const p = datasetType.derivePresenter(dir, { ...SRA_STAGING[type].presenter, ...presenter });
  writeFileSync(join(dir, 'curated', 'presenter.json'), JSON.stringify(p, null, 2) + '\n');
  writeFileSync(join(dir, 'curated', 'dataset.json'), JSON.stringify(datasetType.deriveDataset(dir, sraClassDef(type), dataset), null, 2) + '\n');
  for (const [f, text] of Object.entries(datasetType.deriveArtifacts(dir))) {
    mkdirSync(dirname(join(dir, 'curated', f)), { recursive: true });
    writeFileSync(join(dir, 'curated', f), text);
  }
  return dir;
}

/** The dnaseq fixture grown to n samples: isolate_A, isolate_B, then isolate_X3 … isolate_X<n>, one run each. */
export function stageDnaseqWithSamples(t, n, opts = {}) {
  if (!(n >= 2)) throw new RangeError(`stageDnaseqWithSamples needs at least 2 samples, the fixture's own; got ${n}`);
  const extra = Array.from({ length: n - 2 }, (_, i) => i + 3);
  return stageSraProposal(t, 'dnaseq', {
    ...opts,
    editRuns: (runs) => {
      const model = runs.find((r) => r.run_accession === 'SRR13');
      for (const i of extra) {
        runs.push({ ...model, run_accession: `SRR9${i}`, sample_accession: `SAMN9${i}`, experiment_accession: `SRX9${i}`, sample_title: `isolate X${i}` });
      }
    },
    edit: (a) => { for (const i of extra) a.samples.push({ runs: [`SRR9${i}`], factors: { strain: `X${i}`, host: 'soil' } }); }
  });
}

const classXml = (name, datasetName, dir, props) => `  <datasetClass class="${name}" category="" datasetFileHint="">
${['projectName', 'organismAbbrev', 'name', 'version', ...props].map((p) => `    <prop name="${p}">x</prop>`).join('\n')}
    <datasetLoader datasetName="${datasetName}" version="\${version}" plugin="ApiCommonData::Load::Plugin::LoadNothing" scope="organism" organismAbbrev="\${organismAbbrev}">
      <manualGet fileOrDir="\${projectName}/\${organismAbbrev}/${dir}/\${name}/\${version}/final"/>
    </datasetLoader>
  </datasetClass>
`;

/** Adds the two proteomics classes to classes.xml on the current branch, and pushes it. */
export function addProteomicsClasses(repo) {
  const path = join(repo, 'Model/lib/xml/datasetClass/classes.xml');
  const extra = classXml('quantitativeMassSpecProfiles', '${organismAbbrev}_quantitativeMassSpec_${name}_RSRC', 'quantitativeMassSpec', ['hasTimeSeries'])
    + classXml('massSpecPreprocessedNoOrfs', '${organismAbbrev}_massSpec_${name}_RSRC', 'massSpec', ['genomeVersion', 'fileNameRegex']);
  writeFileSync(path, readFileSync(path, 'utf-8').replace('</datasetClasses>', `${extra}</datasetClasses>`));
  execFileSync('git', ['-C', repo, 'commit', '-q', '-am', 'proteomics classes']);
  execFileSync('git', ['-C', repo, 'push', '-q', 'origin', 'HEAD']);
}
