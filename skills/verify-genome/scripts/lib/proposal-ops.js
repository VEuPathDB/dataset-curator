import { mkdirSync, mkdtempSync, copyFileSync, cpSync, existsSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import {
  write as writeManifest, read as readManifest, readTicketOnRef, readWorkingTreeTicket, validate, organismsOf, organismRuleOf, namesGenusAndSpecies,
  idsOf, projectsOf, proposalRelativePath, proposalBranch, siblingProposalId, manifestRelativePath, MANIFEST_FILENAME, PROPOSALS_DIR, homeProject,
  datasetTypeExists, announce, isDownloaded, withStagedPaths
} from './manifest.js';
import { readContactIds, readContactName, contactsPath, CONTACTS_RELATIVE_PATH } from './contacts.js';
import { assertClean, assertOnBranch } from './guards.js';
import {
  readOverrides, assertValidPresenter, presenterPath, PRESENTER_FILENAME, DATASET_FILENAME, DATASETS_FILENAME, DATASETS_SCHEMA_VERSION,
  PREVIEW_BUILD, renderDatasets, datasetsOf, readerOnRef, entryNamed, entryLabel, assertValidEntries, entryIdentityErrors, constantsOf, amendedOrganismOf, nameAdvice, isAmendedEntry, renderedPresenters
} from '../dataset-types/_common.js';
import { loadDatasetType } from '../dataset-types/index.js';
import { DATASET_TYPE_NAMES } from '../dataset-types/meta.js';
import { memoClassOf, sameDatasetName } from './dataset-classes.js';
import { datasetFileRelativePath, entryDatasetExists, namePatternClash, usesNamePattern } from './dataset-file.js';
import { likeToRegExp } from './presenter-file.js';
import { readOrganismIndex, pendingGenomeProposals, crossCheckOrganisms } from './organisms.js';
import { readProjectOrganisms, organismDatasetProps, projectFileRelativePath } from './project-organisms.js';

export { PROPOSALS_DIR, proposalRelativePath, proposalBranch };

/** A pending genome proposal's isReferenceStrain from its curated organism record, or undefined before it has one. */
export function pendingReferenceStrainFlag(git, ref, accession) {
  try { return JSON.parse(git.showFile(ref, `${proposalRelativePath(accession)}/curated/organism.json`)).isReferenceStrain; }
  catch { return undefined; }
}

/**
 * Every stop message names how to get back on the proposal branch, except on
 * a sibling's branch for the accession given: there the id is what is wrong.
 */
function assertOnProposalBranch(git, proposalId, recovery) {
  const current = git.currentBranch();
  const sibling = DATASET_TYPE_NAMES.map((type) => siblingProposalId(proposalId, type)).find((id) => current === proposalBranch(id));
  if (sibling) {
    throw new Error(`You are on ${current}; this proposal's id is ${sibling}. Pass ${sibling} (write-proposal.js --proposal ${sibling}, publish-proposal.js ${sibling}).`);
  }
  return assertOnBranch(git, proposalBranch(proposalId), recovery);
}

// Before loading starts; a proposal on master waiting for its build, or sent back, is still editable.
const UPDATABLE_STATUSES = ['draft', 'proposed', 'verifying', 'ready', 'revision'];
// An updated proposal needs review again; one updated during preprocessing is already being reviewed.
const REREVIEW_STATUSES = ['ready', 'revision'];

const readWorkingTreeManifest = (manifestPath) => {
  try { return JSON.parse(readFileSync(manifestPath, 'utf-8')); }
  catch { return undefined; }
};

const manifestOn = (git, ref, proposalId) => {
  try { return JSON.parse(git.showFile(ref, manifestRelativePath(proposalId))); }
  catch { return null; }
};

/**
 * Refuses when another proposal of datasetType already covers one of ids: a
 * proposal branch named for one of them, or a manifest recording one, on
 * origin/master or on another proposal branch on origin. A branch with no
 * manifest yet counts as every type. Call after git.fetch().
 */
export function assertNoOtherProposalFor(git, proposalId, datasetType, ids) {
  const covering = (other, where, ref, advise) => {
    const m = manifestOn(git, ref, other);
    if (m && m.datasetType !== datasetType) return;
    const named = ids.find((id) => other === id || other === siblingProposalId(id, datasetType));
    const shared = named ?? idsOf(m ?? {}).find((id) => ids.includes(id));
    if (shared) throw new Error(`Proposal ${other} (${where}) already covers ${shared}. ${advise(m?.accession ?? shared)}`);
  };
  const onBranch = (branch, deleteCommand) => () =>
    `Continue on ${branch}, or delete it to start over:\n  git -C '${git.repoPath}' ${deleteCommand} ${branch}`;
  for (const id of ids) {
    for (const other of [id, siblingProposalId(id, datasetType)]) {
      const branch = proposalBranch(other);
      if (other !== proposalId && git.branchExists(branch)) covering(other, `branch ${branch} here`, `refs/heads/${branch}`, onBranch(branch, 'branch -D'));
    }
  }
  for (const other of git.listDir('origin/master', PROPOSALS_DIR)) {
    if (other !== proposalId) {
      covering(other, 'origin/master', 'origin/master', (accession) => `Propose under it instead: node scripts/start-proposal.js ${accession} --type ${datasetType}`);
    }
  }
  for (const branch of git.remoteBranches(proposalBranch(''))) {
    const other = branch.slice(proposalBranch('').length);
    if (other !== proposalId) covering(other, `origin/${branch}`, `origin/${branch}`, onBranch(branch, 'push origin --delete'));
  }
}

/** The id of the proposal of accession and datasetType on origin/master or its branch on origin, or null. */
function existingProposalId(git, accession, datasetType) {
  const isIt = (m) => m?.accession === accession && m?.datasetType === datasetType;
  return [accession, siblingProposalId(accession, datasetType)].find((id) =>
    isIt(manifestOn(git, 'origin/master', id)) ||
    (git.remoteBranchExists(proposalBranch(id)) && isIt(manifestOn(git, `origin/${proposalBranch(id)}`, id)))) ?? null;
}

/** The accession, unless a proposal of another type has it: on master, or written on its branch here or on origin. */
function newProposalId(git, accession, datasetType) {
  const branch = proposalBranch(accession);
  const otherType = (ref) => { const m = manifestOn(git, ref, accession); return Boolean(m) && m.datasetType !== datasetType; };
  const onMaster = git.listDir('origin/master', PROPOSALS_DIR).includes(accession);
  if (onMaster && !manifestOn(git, 'origin/master', accession)) {
    throw new Error(`${proposalRelativePath(accession)} on origin/master has no readable manifest; fix it before proposing ${accession} again`);
  }
  const taken = onMaster ||
    (git.branchExists(branch) && otherType(`refs/heads/${branch}`)) || (git.remoteBranchExists(branch) && otherType(`origin/${branch}`));
  return taken ? siblingProposalId(accession, datasetType) : accession;
}

/**
 * Verifies the checkout is on a clean, current master, finds the proposal of
 * accession and datasetType or allocates its id, checks no proposal branch
 * for that id is here or on origin and no other proposal of the type covers
 * one of externalIds; if the proposal is on origin/master, consults its
 * ticket. Creates proposal/<proposalId>.
 * Returns { mode: 'new', proposalId } or { mode: 'update', proposalId, existingTicket }.
 */
export async function startProposal({ git, ticket, accession, datasetType, externalIds = {}, forceUpdate = false }) {
  if (!datasetType) throw new Error('startProposal needs the dataset type');
  if (!datasetTypeExists(datasetType)) {
    throw new Error(`Unknown dataset type "${datasetType}"; known: ${[...DATASET_TYPE_NAMES].sort().join(', ')}`);
  }
  git.fetch();

  assertOnBranch(git, 'master', `git -C '${git.repoPath}' checkout master`);
  assertClean(git);
  if (!git.isUpToDate('master')) {
    throw new Error(`master is behind origin/master; run: git -C '${git.repoPath}' pull`);
  }
  const proposalId = existingProposalId(git, accession, datasetType) ?? newProposalId(git, accession, datasetType);
  const branch = proposalBranch(proposalId);
  if (git.branchExists(branch)) {
    throw new Error(`Branch ${branch} already exists here. Delete it to start over:\n  git -C '${git.repoPath}' branch -D ${branch}`);
  }
  if (git.remoteBranchExists(branch)) {
    throw new Error(`Branch ${branch} already exists on origin. Delete it to start over:\n  git -C '${git.repoPath}' push origin --delete ${branch}`);
  }
  assertNoOtherProposalFor(git, proposalId, datasetType, idsOf({ accession, externalIds }));

  let result = { mode: 'new', proposalId };
  const existing = readTicketOnRef(git, 'origin/master', proposalId);
  if (existing.exists) {
    if (existing.ticket) {
      const status = await ticket.getStatus(existing.ticket);
      if (!UPDATABLE_STATUSES.includes(status)) {
        throw new Error(`Proposal ${proposalId} exists and its ticket ${existing.ticket.url} status is "${status}". Only a ${UPDATABLE_STATUSES.slice(0, -1).join(', ')} or ${UPDATABLE_STATUSES.at(-1)} ticket can be updated.`);
      }
    } else if (!forceUpdate) {
      throw new Error(`Proposal ${proposalId} exists on master but its manifest has no ticket, so its status cannot be checked. Add the ticket to ${manifestRelativePath(proposalId)} on master, or re-run with --force-update to treat it as proposed.`);
    }
    result = { mode: 'update', proposalId, existingTicket: existing.ticket };
  }

  git.createBranch(branch, 'master');
  return result;
}

const MANIFEST_ORDER = [
  'schemaVersion', 'accession', 'externalIds', 'datasetType', 'organisms', 'annotation',
  'contacts', 'curator', 'createdAt', 'skill', 'staging', 'ticket'
];
const inManifestOrder = (m) => Object.fromEntries(MANIFEST_ORDER.filter((k) => k in m).map((k) => [k, m[k]]));

/** Other proposals on master are read unvalidated. */
const organismsIn = (m) => (Array.isArray(m.organisms) ? m.organisms : [])
  .map((o) => o?.proposedOrganismAbbrev).filter((a) => typeof a === 'string' && a !== '');

/**
 * Another proposal's entries on ref that name a class and a name. Other proposals are not validated here,
 * so a malformed entry or file never hides the names that can be read; unreadable JSON yields none.
 */
function entriesOn(git, ref, proposalId, manifest) {
  try {
    return datasetsOf(proposalRelativePath(proposalId), manifest, { read: readerOnRef(git, ref), lenient: true })
      .filter((e) => typeof e?.datasetClass === 'string' && typeof e.name === 'string');
  } catch { return []; }
}

/** How one dataset's multi-organism datasetNamePattern would match the other's datasets, or null. Each side is { name, organisms }. */
function patternMatchWith(type, ours, theirs) {
  const datasets = ({ organisms, name }) => organisms.map((o) => type.datasetNameFor(o, name));
  if (!type.namePatternFor) return null;
  if (ours.organisms.length > 1) {
    const pattern = type.namePatternFor(ours.name);
    const hit = datasets(theirs).find((d) => likeToRegExp(pattern).test(d));
    if (hit) return `names a dataset ${hit}, which this proposal's datasetNamePattern "${pattern}" would also match`;
  }
  if (theirs.organisms.length > 1) {
    const pattern = type.namePatternFor(theirs.name);
    const hit = datasets(ours).find((d) => likeToRegExp(pattern).test(d));
    if (hit) return `is multi-organism, and its datasetNamePattern "${pattern}" would also match this proposal's dataset ${hit}`;
  }
  return null;
}

/**
 * Each entry's datasetName must be new for each loaded organism, in its file on the rebuild branch, and
 * not used by an entry of the same class in another proposal on master that shares an organism
 * (sameDatasetName; classOf(className) → classDef). For a type whose multi-organism presenter claims
 * datasets by datasetNamePattern (usesNamePattern), no pattern on either side may match the other's datasets.
 */
function assertNamesAreFree(git, rebuildRef, m, entries, type, proposalId, classOf, amended = []) {
  const advice = nameAdvice(type);
  const organisms = organismsOf(m);
  const files = m.organisms.filter((x) => x.source === 'loaded').map((o) => {
    const relFile = datasetFileRelativePath(o.project, o.proposedOrganismAbbrev);
    return { relFile, content: git.showFile(rebuildRef, relFile) };
  });
  for (const e of entries) {
    const classDef = classOf(e.datasetClass);
    for (const { relFile, content } of files) {
      const exists = entryDatasetExists(content, classDef, e);
      if (isAmendedEntry(amended, e) && !exists) {
        throw new Error(`${relFile} on ${rebuildRef} has no ${entryNamed(e)} to update; ${type.amendedEntryAdvice ?? 'check the entry name against the rebuild branch'}`);
      }
      if (!isAmendedEntry(amended, e) && exists) {
        throw new Error(`${relFile} on ${rebuildRef} already has a ${entryNamed(e)}; ${advice}`);
      }
    }
    const clash = namePatternClash(git, rebuildRef, type, { className: e.datasetClass, name: e.name, organisms });
    if (clash) throw new Error(`${clash}; ${advice}`);
  }
  for (const other of git.listDir('origin/master', PROPOSALS_DIR)) {
    if (other === proposalId) continue;
    const theirs = manifestOn(git, 'origin/master', other);
    if (!theirs) continue;
    const theirOrganisms = organismsIn(theirs);
    const sharedOrganism = organisms.find((organism) => theirOrganisms.includes(organism));
    if (!sharedOrganism && !usesNamePattern(type)) continue;
    for (const t of entriesOn(git, 'origin/master', other, theirs)) {
      for (const e of entries.filter((x) => x.datasetClass === t.datasetClass)) {
        if (sharedOrganism && sameDatasetName(classOf(e.datasetClass), e, t)) {
          throw new Error(`Proposal ${other} on master already uses the name "${e.name}" for ${sharedOrganism}; ${advice}`);
        }
        const across = usesNamePattern(type) && patternMatchWith(type, { name: e.name, organisms }, { name: t.name, organisms: theirOrganisms });
        if (across) throw new Error(`Proposal ${other} on master ${across}; ${advice}`);
      }
    }
  }
}

/** Where a type's dataset entries come from, and whether its presenter is derived from them. */
function entrySourceOf(datasetType) {
  const kind = datasetType.singleEntry ? 'single' : datasetType.deriveEntries ? 'chosen' : 'preprocessing';
  return { kind, presenterAfterEntries: kind === 'chosen' };
}

/**
 * The identity of a single-entry type's one dataset: curator overrides first, then what the type
 * derives from the inputs. Other types' entries are chosen or come from preprocessing, so they get null.
 */
function entryIdentityFor(datasetType, entrySource, stagedDir, manifest, overrides, repoPath) {
  if (overrides.entries !== undefined && entrySource.kind !== 'chosen') {
    throw new Error(`${manifest.datasetType} proposals take no entries override`);
  }
  if (entrySource.kind !== 'single') {
    const source = entrySource.kind === 'chosen' ? 'the "entries" override' : 'preprocessing';
    if (overrides.name !== undefined || overrides.version !== undefined) {
      throw new Error(`${manifest.datasetType} proposals take no name or version; their dataset entries come from ${source}`);
    }
    if (overrides.dataset) {
      throw new Error(`${manifest.datasetType} proposals take no dataset overrides; their dataset entries come from ${source}`);
    }
    return null;
  }
  const derived = datasetType.deriveIdentity(stagedDir, {
    primaryContactName: readContactName(contactsPath(repoPath), manifest.contacts.primary)
  });
  const identity = { datasetClass: derived.datasetClass ?? datasetType.datasetClasses[0], name: overrides.name ?? derived.name, version: overrides.version ?? derived.version };
  const missing = ['name', 'version'].filter((k) => !identity[k]);
  if (missing.length) {
    throw new Error(`No ${missing.join(' or ')} could be derived for ${manifest.accession}; set ${missing.map((k) => `"${k}"`).join(' and ')} in the --overrides file`);
  }
  const errors = entryIdentityErrors(identity, { accession: manifest.accession, literalOnly: true });
  if (errors.length) throw new Error(`Invalid dataset identity for ${manifest.accession}:\n  - ${errors.join('\n  - ')}`);
  return identity;
}

/** Derives and writes curated/presenter.json, checked by the type's presenterProblems or else as one flat presenter. */
function derivedPresenter(datasetType, staged, overrides, proposalId) {
  const presenter = datasetType.derivePresenter(staged, overrides);
  const where = `presenter for ${proposalId} (set missing fields under "presenter" in --overrides; injector props go under "presenter": { "injectorProps": { ... } })`;
  writeFileSync(presenterPath(staged), JSON.stringify(presenter, null, 2) + '\n');
  if (typeof datasetType.presenterProblems === 'function') {
    const errors = datasetType.presenterProblems(staged);
    if (errors.length) throw new Error(`Invalid ${where}:\n  - ${errors.join('\n  - ')}`);
  } else {
    assertValidPresenter(presenter, { requiredFields: datasetType.requiredFields, requiredInjectorProps: datasetType.requiredInjectorProps }, where);
  }
  return presenter;
}

/** The entries a deriveEntries type's curator chose, each a valid literal identity; its own records are written to curated/. */
function chosenEntries(datasetType, stagedDir, manifest, entryOverrides, classOf) {
  const classDefs = Object.fromEntries(datasetType.datasetClasses.map((c) => [c, classOf(c)]));
  const { entries, ownRecords = {} } = datasetType.deriveEntries(stagedDir, entryOverrides, classDefs);
  const allowed = datasetType.ownRecordFiles ?? [];
  for (const [f, record] of Object.entries(ownRecords)) {
    if (!allowed.includes(f)) throw new Error(`deriveEntries returned ${f}, which is not among ${manifest.datasetType}'s ownRecordFiles (${allowed.join(', ')})`);
    writeFileSync(join(stagedDir, 'curated', f), JSON.stringify(record, null, 2) + '\n');
  }
  for (const e of entries) {
    const errors = entryIdentityErrors(e, { accession: manifest.accession, literalOnly: true });
    if (errors.length) throw new Error(`Invalid dataset identity for ${manifest.accession}:\n  - ${errors.join('\n  - ')}`);
  }
  return entries;
}

/**
 * What preprocessing added to a proposal whose entries do not come from write-proposal: its entries and
 * curated/organism.json constants and amended props, from the working tree's copy when present, else master's, else none.
 */
function keptFromPreprocessing(git, repoPath, proposalId, manifest, inWorkingTree) {
  const rel = join(PROPOSALS_DIR, proposalId);
  if (inWorkingTree) {
    const dir = join(repoPath, rel);
    return { entries: datasetsOf(dir, manifest), constants: constantsOf(dir), amended: amendedOrganismOf(dir) };
  }
  if (!git.fileExistsOnRef('origin/master', join(rel, MANIFEST_FILENAME))) return { entries: [], constants: {}, amended: {} };
  const read = readerOnRef(git, 'origin/master');
  try {
    return { entries: datasetsOf(rel, manifest, { read }), constants: constantsOf(rel, { read }), amended: amendedOrganismOf(rel, { read }) };
  } catch (err) {
    throw new Error(`${err.message}\n(read from origin/master; restore the proposal in the working tree to fix it)`);
  }
}

const CURATED_EDITS = ['keep', 'replace'];
const ASK_CURATOR = 'Ask the curator, then re-run with --keep-edits to keep them or --replace-edits to rewrite them (or per file: --keep-edit <file>, --replace-edit <file>).';

function assertCuratedEditsShape(curatedEdits) {
  if (curatedEdits === undefined || CURATED_EDITS.includes(curatedEdits)) return;
  const lists = curatedEdits && typeof curatedEdits === 'object' && Object.keys(curatedEdits).every((k) => CURATED_EDITS.includes(k))
    && Object.values(curatedEdits).every((v) => Array.isArray(v) && v.every((f) => typeof f === 'string'));
  if (!lists) throw new Error('curatedEdits must be "keep", "replace" or { keep: [...], replace: [...] }');
}

/** Per-file choices: each differing file chosen exactly once, and nothing else; aliases name a differing file another way. */
function choicesFor(differing, { keep = [], replace = [] }, aliases = {}) {
  const normal = (f) => { const n = f.replace(/^curated\//, ''); return aliases[n] ?? n; };
  const named = [...keep, ...replace].map(normal);
  const problems = [
    ...differing.filter((f) => !named.includes(f)).map((f) => `curated/${f} differs and has no choice`),
    ...[...new Set(named.filter((f, i) => named.indexOf(f) !== i))].map((f) => `curated/${f} is chosen more than once`),
    ...[...new Set(named.filter((f) => !differing.includes(f)))].map((f) => `curated/${f} is not a curated artifact that differs`)
  ];
  if (problems.length) throw new Error(`Choices for the hand-edited curated artifacts do not cover each differing file exactly once:\n  - ${problems.join('\n  - ')}\n${ASK_CURATOR}`);
  return new Set(keep.map(normal));
}

/** Every derived artifact name already in the proposal: flat, or under any organism directory of curated/. */
function artifactsOnDisk(dir, names) {
  const curated = join(dir, 'curated');
  if (!existsSync(curated)) return [];
  const subdirs = readdirSync(curated, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  return [...names, ...subdirs.flatMap((d) => names.map((f) => `${d}/${f}`))];
}

const orphanProblem = (f, organisms) => (organisms?.length > 1 && !f.includes('/')
  ? `curated/${f} is in the schemaVersion 3 flat layout and belongs to no one organism; replace it to drop it, or copy your edits into curated/<abbrev>/${f} first`
  : `curated/${f} belongs to no current organism; replace it to drop it`);

/**
 * The curated artifacts for the staged proposal. Listed artifacts already in
 * the proposal that differ from the derived text (or that are no longer
 * derived) are only replaced, or kept, when the curator has decided which.
 * organisms are the proposal's proposed abbreviations: with one, a flat
 * schemaVersion 3 curated/<f> stands for <abbrev>/<f> when that is absent, and
 * a per-file choice may name it either way.
 */
export function artifactsToWrite(dir, derived, listed, curatedEdits, { organisms } = {}) {
  const onDisk = (f) => existsSync(join(dir, 'curated', f));
  const home = organisms?.length === 1 ? organisms[0] : undefined;
  const targetOf = (f) => (home && !f.includes('/') && !(f in derived) && !onDisk(`${home}/${f}`) ? `${home}/${f}` : f);
  const existing = {};
  for (const f of new Set([...Object.keys(derived), ...listed])) {
    if (onDisk(f)) existing[f] = readFileSync(join(dir, 'curated', f), 'utf-8');
  }
  const differing = Object.keys(existing).filter((f) => existing[f] !== derived[targetOf(f)]);
  if (!differing.length || curatedEdits === 'replace') return derived;
  if (curatedEdits === undefined) {
    throw new Error(`${differing.map((f) => `curated/${f}`).join(', ')} ${differing.length === 1 ? 'differs' : 'differ'} from what write-proposal would derive (hand edits, or changed annotations). ${ASK_CURATOR}`);
  }
  const migrated = Object.fromEntries(differing.filter((f) => targetOf(f) !== f).map((f) => [targetOf(f), f]));
  const kept = curatedEdits === 'keep' ? new Set(differing) : choicesFor(differing, curatedEdits, migrated);
  const orphans = [...kept].filter((f) => !(targetOf(f) in derived));
  if (orphans.length) throw new Error(orphans.map((f) => orphanProblem(f, organisms)).join('\n'));
  const artifacts = { ...derived };
  for (const f of kept) artifacts[targetOf(f)] = existing[f];
  return artifacts;
}

/** The proposal's organisms as the curator named them: introduced by a genome, otherwise loaded. */
function organismsFrom(typeModule, { accession, datasetType, project, organism, additionalOrganisms = [] }, inputs, organismOverrides, warn) {
  const rule = organismRuleOf(datasetType);
  if (organismOverrides && !rule.new) throw new Error(`${datasetType} proposals take no "organism" overrides; they apply to genome proposals`);
  if (rule.max && 1 + additionalOrganisms.length > rule.max) throw new Error(`${datasetType} proposals align to one organism; --also-organism is not allowed`);
  return [organism, ...additionalOrganisms].map((proposedOrganismAbbrev, i) => {
    if (!rule.new) return i === 0 ? { proposedOrganismAbbrev, source: 'loaded', project } : { proposedOrganismAbbrev, source: 'loaded' };
    const derived = typeModule.deriveOrganism(inputs, accession, organismOverrides, warn);
    if (!namesGenusAndSpecies(derived.species)) {
      throw new Error(`organisms[${i}].species must name a genus and species; set "organism": { "species": "<Genus species>" } in --overrides`);
    }
    return { proposedOrganismAbbrev, source: 'new', project, ...derived };
  });
}

/**
 * Writes Proposals/<proposalId>/ with inputs/, curated/ (the derived presenter.json and datasets.json,
 * which holds a single-entry type's one entry and no entries for a genome) and manifest.json, replacing any
 * existing directory, so an old curated/dataset.json and manifest identity are dropped. The
 * proposal is built and trial-rendered in a staging directory first, so a
 * missing input or an incomplete presenter leaves the existing one untouched.
 * overrides is an optional path to curator presenter overrides. curatedEdits
 * ('keep', 'replace', or per file { keep: [...], replace: [...] }) is the
 * curator's choice for curated artifacts that differ from what would be
 * derived; without it such a difference is refused. Organisms are checked
 * against origin/<rebuildBranch> and the genome proposals on origin/master.
 * proposalId defaults to the accession.
 * Returns { dir, presenter, datasets, organism, manifest }.
 */
/**
 * An existing ticket a proposal may take over: open, and at an updatable status or none yet
 * (a hand-opened issue may never have been added to the project; publish then sets its status).
 */
async function attachableTicket(ticket, url) {
  const ref = ticket.refFromUrl(url);
  let status = 'closed';
  if (await ticket.isOpen(ref)) {
    try { status = await ticket.getStatus(ref); }
    catch (e) { if (e.code !== 'NO_STATUS') throw e; return ref; }
  }
  if (!UPDATABLE_STATUSES.includes(status)) {
    throw new Error(`ticket ${url} has status "${status}"; only ${UPDATABLE_STATUSES.slice(0, -1).join(', ')} or ${UPDATABLE_STATUSES.at(-1)} can be attached`);
  }
  return ref;
}

export async function writeProposal({ git, repoPath, rebuildBranch, manifestInput, proposalId = manifestInput.accession, curator, inputs, curated, overrides, curatedEdits, ticketUrl, ticket, warn = (m) => console.error(m) }) {
  const accession = manifestInput.accession;
  assertCuratedEditsShape(curatedEdits);
  assertOnProposalBranch(git, proposalId, `node scripts/start-proposal.js ${accession} --type ${manifestInput.datasetType}`);
  if (!/^rebuild\d+$/.test(rebuildBranch ?? '')) {
    throw new Error(`--rebuild-branch must name the build's rebuild branch, e.g. rebuild73; got "${rebuildBranch}"`);
  }
  const missing = [...inputs, ...curated, ...(overrides ? [overrides] : [])].filter((f) => !existsSync(f));
  if (missing.length) {
    throw new Error(`These files do not exist:\n  - ${missing.join('\n  - ')}\nRe-run the fetch steps that write them, then run this script again.`);
  }
  const attachedTicket = ticketUrl === undefined ? undefined : await attachableTicket(ticket, ticketUrl);
  git.fetch();
  if (!git.remoteBranchExists(rebuildBranch)) {
    throw new Error(`origin/${rebuildBranch} does not exist; ask the curator which rebuild branch they mean`);
  }
  const rebuildRef = `origin/${rebuildBranch}`;

  const dir = join(repoPath, PROPOSALS_DIR, proposalId);
  const contactIds = readContactIds(contactsPath(repoPath));
  // A proposal keeps its ticket across re-writes, whether it was published from this
  // branch (not yet merged) or is already on master, so the branch describes itself.
  const recordedTicket = readWorkingTreeTicket(join(dir, MANIFEST_FILENAME), warn) ?? readTicketOnRef(git, 'origin/master', proposalId).ticket;
  if (attachedTicket && recordedTicket && recordedTicket.url !== attachedTicket.url) {
    throw new Error(`proposal ${proposalId} already has ticket ${recordedTicket.url}; --ticket ${attachedTicket.url} would orphan it`);
  }
  const workingManifest = readWorkingTreeManifest(join(dir, MANIFEST_FILENAME));
  const externalIds = {
    ...(manifestOn(git, 'origin/master', proposalId)?.externalIds ?? {}),
    ...(workingManifest?.externalIds ?? {}),
    ...(manifestInput.externalIds ?? {})
  };

  const datasetType = await loadDatasetType(manifestInput.datasetType);
  const overrideValues = readOverrides(overrides, { nestedPresenter: typeof datasetType.presenterProblems === 'function' });
  if (overrideValues.update !== undefined && !datasetType.deriveUpdate) throw new Error(`${manifestInput.datasetType} proposals take no "update" override`);
  if (overrideValues.annotation !== undefined && !datasetType.deriveAnnotation) {
    throw new Error(`${manifestInput.datasetType} proposals take no "annotation" override; it applies to genome proposals`);
  }
  // Staging and a provider annotation outlive a re-write that omits them (genbank and none are re-derived from the report);
  // the working tree's manifest, when present, wins over master's as a whole.
  const existing = workingManifest ?? manifestOn(git, 'origin/master', proposalId) ?? {};
  const carried = (key) => overrideValues[key] ?? existing[key];
  const staging = withStagedPaths(carried('staging'));
  const chosenAnnotation = overrideValues.annotation ?? (existing.annotation?.source === 'provider' ? existing.annotation : undefined);
  const manifest = {
    schemaVersion: 4,
    accession,
    ...(Object.keys(externalIds).length ? { externalIds } : {}),
    datasetType: manifestInput.datasetType,
    organisms: organismsFrom(datasetType, manifestInput, inputs, overrideValues.organism, warn),
    ...(datasetType.deriveAnnotation ? { annotation: datasetType.deriveAnnotation(inputs, accession, chosenAnnotation, warn) } : {}),
    contacts: { primary: manifestInput.contacts.primary, additional: manifestInput.contacts.additional || [] },
    curator,
    createdAt: new Date().toISOString(),
    skill: manifestInput.skill,
    ...(staging !== undefined ? { staging } : {})
  };
  const ticketRef = attachedTicket ?? manifestInput.ticket ?? recordedTicket;
  if (ticketRef) manifest.ticket = ticketRef;

  const claims = pendingGenomeProposals(git, ['origin/master']);
  const crossCheck = crossCheckOrganisms(manifest, {
    index: readOrganismIndex(git, rebuildRef), claims, rebuild: rebuildRef, rule: organismRuleOf(manifest.datasetType),
    referenceOf: (claim) => pendingReferenceStrainFlag(git, 'origin/master', claim.accession)
  });
  manifest.organisms = crossCheck.organisms;
  const errors = validate(manifest, { dirName: proposalId, contactIds, unplacedOk: true });
  const sections = [
    ...(errors.length ? [`Invalid manifest:\n  - ${errors.join('\n  - ')}`] : []),
    ...(crossCheck.errors.length ? [`Organisms do not check out against ${rebuildRef}:\n  - ${crossCheck.errors.join('\n  - ')}`] : [])
  ];
  if (sections.length) throw new Error(sections.join('\n'));
  for (const w of crossCheck.warnings) warn(`Warning: ${w}`);
  if (manifest.annotation && manifest.annotation.source !== 'provider' && manifest.staging?.length) {
    const files = manifest.staging.map((s) => s.path).join(', ');
    warn(`Warning: staging still lists ${files} but the annotation source is "${manifest.annotation.source}"; set "staging": [] in --overrides to drop ${manifest.staging.length > 1 ? 'them' : 'it'}`);
  }
  const derivedNames = [PRESENTER_FILENAME, DATASETS_FILENAME, DATASET_FILENAME, ...[datasetType.ORGANISM_RECORD_FILENAME ?? []].flat(), ...(datasetType.derivedCuratedFiles ?? []), ...(datasetType.ownRecordFiles ?? [])];
  const clash = curated.find((f) => derivedNames.includes(basename(f)));
  if (clash) throw new Error(`${clash}: ${basename(clash)} is derived by this script; pass curator edits with --overrides`);

  const stagingDir = mkdtempSync(join(tmpdir(), 'proposal-'));
  try {
    const staged = join(stagingDir, proposalId);
    mkdirSync(join(staged, 'inputs'), { recursive: true });
    mkdirSync(join(staged, 'curated'), { recursive: true });
    for (const f of inputs) copyFileSync(f, join(staged, 'inputs', basename(f)));
    for (const f of curated) copyFileSync(f, join(staged, 'curated', basename(f)));

    const full = inManifestOrder(manifest);
    writeManifest(staged, full, { contactIds });
    if (datasetType.deriveUpdate) {
      const update = datasetType.deriveUpdate(staged, overrideValues.update ?? {}, { name: overrideValues.name });
      writeFileSync(join(staged, 'curated', datasetType.ownRecordFiles[0]), JSON.stringify(update, null, 2) + '\n');
    }
    const entrySource = entrySourceOf(datasetType);
    const identity = entryIdentityFor(datasetType, entrySource, staged, full, overrideValues, repoPath);
    // Read before the proposal directory is replaced; other types re-derive their entries instead.
    const kept = entrySource.kind !== 'preprocessing' ? null : keptFromPreprocessing(git, repoPath, proposalId, full, workingManifest !== undefined);
    datasetType.normalizeCurated?.(staged, overrideValues.dataset);

    let presenter = null;
    const ownsPresenter = !datasetType.amendsPresenters;
    const writePresenter = () => {
      presenter = derivedPresenter(datasetType, staged, overrideValues.presenter, proposalId);
    };
    if (ownsPresenter) {
      if (!entrySource.presenterAfterEntries) writePresenter();
    } else if (overrideValues.presenter !== undefined) {
      throw new Error(`${manifestInput.datasetType} proposals have no presenter of their own; drop "presenter" from --overrides`);
    }

    let organism;
    if (datasetType.deriveOrganismRecord) {
      const projectFile = projectFileRelativePath(homeProject(full));
      const projectOrganisms = git.fileExistsOnRef(rebuildRef, projectFile) ? readProjectOrganisms(git.showFile(rebuildRef, projectFile)) : [];
      organism = datasetType.deriveOrganismRecord(staged, { projectOrganisms, claims, checkedAgainst: rebuildRef }, overrideValues.organism, warn);
      if (kept?.amended) {
        const { familyRepOrganismAbbrev: keptRep, ...amended } = kept.amended;
        organism = { ...organism, ...amended, ...(keptRep && !organism.familyRepOrganismAbbrev ? { familyRepOrganismAbbrev: keptRep } : {}) };
      }
      if (Object.keys(kept?.constants ?? {}).length) organism = { ...organism, constants: kept.constants };
      writeFileSync(join(staged, 'curated', datasetType.ORGANISM_RECORD_FILENAME), JSON.stringify(organism, null, 2) + '\n');
    }

    const classOf = memoClassOf(repoPath);
    let entries;
    switch (entrySource.kind) {
      case 'single': {
        const { props, source } = datasetType.deriveDataset(staged, classOf(identity.datasetClass), overrideValues.dataset);
        entries = [{ ...identity, props, source }];
        break;
      }
      case 'chosen':
        entries = chosenEntries(datasetType, staged, full, overrideValues.entries, classOf);
        break;
      default:
        entries = kept.entries;
    }
    writeFileSync(join(staged, 'curated', DATASETS_FILENAME), JSON.stringify({ schemaVersion: DATASETS_SCHEMA_VERSION, datasets: entries }, null, 2) + '\n');
    if (ownsPresenter && entrySource.presenterAfterEntries) writePresenter();
    assertValidEntries(staged, full, datasetType, { classOf });
    // Own records have no artifacts step to check them; check them once the entry exists.
    if (datasetType.ownRecordFiles?.length) datasetType.assertCuratedAgree(staged);
    assertNamesAreFree(git, rebuildRef, full, entries, datasetType, proposalId, classOf, datasetType.amendsEntries?.(staged) ?? []);
    renderDatasets(staged, full, datasetType, classOf);
    if (datasetType.deriveArtifacts) {
      const derived = datasetType.deriveArtifacts(staged);
      const listed = [...Object.keys(derived), ...artifactsOnDisk(dir, datasetType.derivedCuratedFiles ?? [])];
      const artifacts = artifactsToWrite(dir, derived, listed, curatedEdits, { organisms: full.organisms.map((o) => o.proposedOrganismAbbrev) });
      for (const [f, text] of Object.entries(artifacts)) {
        mkdirSync(dirname(join(staged, 'curated', f)), { recursive: true });
        writeFileSync(join(staged, 'curated', f), text);
      }
      datasetType.assertCuratedAgree?.(staged);
      for (const w of datasetType.curatedWarnings?.(staged) ?? []) warn(`Warning: ${w}`);
    }
    renderedPresenters(datasetType, staged, { build: PREVIEW_BUILD });

    if (existsSync(dir)) rmSync(dir, { recursive: true });
    cpSync(staged, dir, { recursive: true });
    return { dir, presenter, datasets: entries, organism, manifest: full };
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

/** "Plasmodium knowlesi strain A1H1" -> "P. knowlesi"; null without a genus and species word. */
export const shortSpecies = (name) => {
  const [genus, epithet] = String(name ?? '').replace(/[[\]]/g, '').replace(/\([^)]*\)/g, ' ').replace(/^\s*Candidatus\s+/i, '')
    .split(/\s+/).filter(Boolean);
  return genus && epithet ? `${genus[0].toUpperCase()}. ${epithet}` : null;
};

/** "[PlasmoDB] PXD1 P. knowlesi pknoA1H1": speciesOf(organism) gives each organism's short species name. */
export const ticketTitle = (proposalId, manifest, speciesOf) =>
  `[${projectsOf(manifest).join(', ')}] ${proposalId} ${manifest.organisms.map((o) => `${speciesOf(o)} ${o.proposedOrganismAbbrev}`).join(', ')}`;

/**
 * Resolves an organism's short species name from where it is recorded: the
 * manifest for a new genome, the project file's organismFullName for a loaded
 * organism (origin/master, then the rebuild branches, highest first), the
 * pending genome proposal's manifest for a linked one. Throws
 * when none names a genus and species. Each project file is read once.
 */
function speciesResolver(git, ref = 'origin/master') {
  const projectProps = new Map();
  const fullNamesOn = (onRef, project) => {
    const key = `${onRef}\0${project}`;
    if (!projectProps.has(key)) {
      const file = projectFileRelativePath(project);
      projectProps.set(key, git.fileExistsOnRef(onRef, file) ? organismDatasetProps(git.showFile(onRef, file)) : []);
    }
    return projectProps.get(key);
  };
  // A freshly loaded organism is on the rebuild branches until the next build-start merge-back reaches master.
  let refsToSearch;
  const loadedRefs = () => refsToSearch ??= [ref, ...git.remoteBranches('rebuild*').filter((b) => /^rebuild\d+$/.test(b))
    .sort((a, b) => Number(b.slice(7)) - Number(a.slice(7))).map((b) => `origin/${b}`)];
  const fail = (abbrev, where) => new Error(`No species for ${abbrev}: ${where}`);
  return (organism) => {
    const abbrev = organism.proposedOrganismAbbrev;
    if (organism.source === 'new') {
      const short = shortSpecies(organism.species);
      if (!short) throw fail(abbrev, `organisms[i].species is "${organism.species ?? ''}"`);
      return short;
    }
    if (organism.source?.proposal) {
      const acc = organism.source.proposal;
      const path = `${proposalRelativePath(acc)}/${MANIFEST_FILENAME}`;
      let species = null;
      if (git.fileExistsOnRef(ref, path)) {
        const organisms = JSON.parse(git.showFile(ref, path)).organisms ?? [];
        const genome = organisms.find((o) => o.source === 'new' && o.proposedOrganismAbbrev === abbrev) ?? organisms.find((o) => o.source === 'new');
        species = shortSpecies(genome?.species);
      }
      if (!species) throw fail(abbrev, `genome proposal ${acc} on ${ref} names no species`);
      return species;
    }
    const project = organism.project;
    const refs = loadedRefs();
    for (const onRef of refs) {
      const species = shortSpecies(fullNamesOn(onRef, project).find((p) => p.organismAbbrev === abbrev)?.organismFullName);
      if (species) return species;
    }
    throw fail(abbrev, `no organismFullName for ${abbrev} in ${projectFileRelativePath(project)} on ${refs.join(' or ')}`);
  };
}

/**
 * Creates the ticket (or reuses the recorded one) and records it in the
 * manifest, commits the proposal and contacts, pushes, opens a PR against
 * master that cites the ticket, and notes the PR on the ticket.
 * Idempotent: a re-run after a failure reuses the commit, the open pull
 * request and the recorded ticket. build is required when a ticket must be
 * created (it becomes the ticket's milestone) and must match the milestone of
 * a ticket already recorded. Returns { prUrl, ticket, title, resumed }, title being the pull request's
 * (without species; a new ticket's title adds each organism's short species name).
 */
export async function publishProposal({ git, ticket, repoPath, proposalId, build }) {
  if (build !== undefined && !/^\d{2,}$/.test(build)) throw new Error(`--build must be two or more digits, e.g. 02; got "${build}"`);
  const branch = proposalBranch(proposalId);
  const dir = join(repoPath, PROPOSALS_DIR, proposalId);

  // Preflight: nothing below mutates git, the ticket system or the manifest.
  // A ticket an earlier run recorded but did not commit must survive the way back.
  const treeTicket = readWorkingTreeTicket(join(dir, MANIFEST_FILENAME), () => {});
  let headTicket;
  try { headTicket = treeTicket ? readTicketOnRef(git, 'HEAD', proposalId).ticket : undefined; } catch { headTicket = undefined; }
  const strayTicket = treeTicket && !(headTicket && headTicket.system === treeTicket.system && headTicket.id === treeTicket.id) ? treeTicket : null;
  assertOnProposalBranch(git, proposalId, strayTicket
    ? `git -C '${repoPath}' checkout ${branch}   (uncommitted changes come along; then re-run publish)\n${manifestRelativePath(proposalId)} records ticket ${strayTicket.url}, which must not be lost: do not discard it.`
    : `git -C '${repoPath}' checkout -- ${proposalRelativePath(proposalId)} ${CONTACTS_RELATIVE_PATH}`);
  git.checkGhAuth();
  await ticket.checkProject();
  const contactIds = readContactIds(contactsPath(repoPath));
  const manifest = readManifest(dir, { contactIds });
  announce(proposalId, manifest);
  const datasetType = await loadDatasetType(manifest.datasetType);
  const entries = assertValidEntries(dir, manifest, datasetType, { classOf: memoClassOf(repoPath) });
  datasetType.assertCuratedAgree?.(dir);
  // Only a new ticket is labelled, so only then is the variant needed.
  const labelVariant = manifest.ticket ? undefined : datasetType.ticketLabelVariant?.(dir);
  ticket.checkDatasetType(manifest.datasetType, labelVariant);
  git.fetch();
  assertNoOtherProposalFor(git, proposalId, manifest.datasetType, idsOf(manifest));

  // An existing ticket is never renamed, so only a new ticket resolves species (here, before anything mutates).
  const priorTicket = readTicketOnRef(git, 'origin/master', proposalId).ticket ?? null;
  const known = manifest.ticket ?? priorTicket;
  const projects = projectsOf(manifest).join(', ');
  // The pull request keeps the plain title; the type label carries the dataset type, so neither repeats it.
  const title = `[${projects}] ${proposalId} ${manifest.organisms.map((o) => o.proposedOrganismAbbrev).join(', ')}`;
  const ticketName = known ? null : ticketTitle(proposalId, manifest, speciesResolver(git));
  // A provider annotation's provenance, for the data loading team; nothing for GenBank or none.
  const providerProvenance = ({ annotation: a, staging }) => (a?.source !== 'provider' ? [] : [
    `Structural annotation: ${a.provider}, ${a.version}`,
    `Functional annotation: ${a.functionalProvider === undefined ? 'not given' : `${a.functionalProvider}, ${a.functionalVersion}`}`,
    ...(a.note === undefined ? [] : [`Annotation note: ${a.note}`]),
    `Staged files: ${(staging ?? []).filter((f) => !isDownloaded(f)).map((f) => f.path).join(', ') || 'none'}`,
    ...(staging ?? []).filter(isDownloaded).map((f) => `Downloaded by preprocessing: ${f.path} from ${f.url}`)
  ]);
  const summary = [
    `Proposal: \`${proposalRelativePath(proposalId)}\``,
    `Dataset type: ${manifest.datasetType}`,
    `Project: ${projects}`,
    `Organisms: ${manifest.organisms.map((o) => o.source?.proposal ? `${o.proposedOrganismAbbrev} (pending genome ${o.source.proposal})` : o.proposedOrganismAbbrev).join(', ')}`,
    ...entries.map((e) => `Dataset: ${entryLabel(e)} ${e.version}`),
    ...providerProvenance(manifest),
    `Primary contact: ${manifest.contacts.primary}`,
    `Additional contacts: ${manifest.contacts.additional.join(', ') || 'none'}`,
    `Curator: ${manifest.curator}`
  ].join('\n');

  const ahead = git.aheadOf('origin/master');
  if (git.isClean() && ahead === 0) {
    throw new Error(`Nothing to publish: ${branch} has no commit beyond origin/master and the working tree is clean. Write the proposal first: node scripts/write-proposal.js --proposal ${proposalId} --accession ${manifest.accession} ...`);
  }

  // The ticket comes first so the pull request is opened citing it. An update
  // is a proposal already on master and keeps that proposal's ticket.
  if (!known && build === undefined) throw new Error('A new ticket needs a build: re-run with --build NN');
  let knownStatus = null;
  if (known) {
    try { knownStatus = await ticket.getStatus(known); }
    catch (e) {
      // A ticket only this branch knows may lack a status an earlier run failed to set; publish sets it below.
      if (priorTicket || e.code !== 'NO_STATUS') throw e;
      if (!(await ticket.isOpen(known))) {
        throw new Error(`The ticket ${known.url} is closed and has no project status; reopen it, or remove it from ${manifestRelativePath(proposalId)} to file a new one`);
      }
    }
    if (knownStatus !== null && !UPDATABLE_STATUSES.includes(knownStatus)) {
      throw new Error(`The ticket ${known.url} is at "${ticket.statusOption(knownStatus)}"; only ${UPDATABLE_STATUSES.map(s => ticket.statusOption(s)).join(', ').replace(/, ([^,]*)$/, ' or $1')} proposals can be updated`);
    }
  }
  if (known && build !== undefined) {
    let current;
    try { current = await ticket.getBuild(known); }
    catch (e) {
      if (e.code !== 'NO_BUILD') throw e;
      await ticket.setBuild(known, build);
      current = build;
    }
    if (current !== build) throw new Error(`The ticket ${known.url} is in build ${current}, not ${build}; move its milestone instead of passing --build`);
  }
  let ref = known;
  if (!ref) {
    try {
      ref = await ticket.create({ title: ticketName, body: summary, build, datasetType: manifest.datasetType, labelVariant });
    } catch (e) {
      // A ticket that exists but failed a later step is recorded, so the re-run reuses it.
      if (!e.ticket) throw e;
      writeManifest(dir, { ...manifest, ticket: e.ticket }, { contactIds });
      throw new Error(`${e.message}\nIt is recorded in ${manifestRelativePath(proposalId)}: do not discard the working-tree changes in ${proposalRelativePath(proposalId)}/. Fix the cause first (usually gh auth refresh -s project, or add the missing options to the project's Status field by hand), then re-run publish.`, { cause: e });
    }
  }
  if (!manifest.ticket) writeManifest(dir, { ...manifest, ticket: ref }, { contactIds });

  if (!git.isClean()) {
    git.add([proposalRelativePath(proposalId), CONTACTS_RELATIVE_PATH]);
    // A branch already ahead was committed by an earlier run; folding the
    // changes in keeps one commit.
    if (ahead >= 1) git.amendNoEdit();
    else git.commit(`Propose ${proposalId} (${manifest.datasetType}, ${projects})`);
  }

  const alreadyPushed = git.remoteBranchExists(branch);
  git.push(branch, { force: alreadyPushed });

  const openPr = git.findPullRequest(branch);
  const prUrl = openPr ?? git.openPullRequest({
    base: 'master', head: branch, title,
    body: `Part of ${ticket.mention(ref)}\n\n${summary}`
  });

  // The URL in the note keeps a re-run from repeating it.
  await ticket.commentOnce(ref, priorTicket
    ? `Proposal updated. Pull request: ${prUrl}\n\n${summary}`
    : `Pull request: ${prUrl}`);

  if (known && !priorTicket) {
    // Not on master yet, so the ticket is this proposal's own initial draft:
    // re-setting repairs a status an earlier run could not set, or returns one sent back for revision.
    await ticket.setStatus(ref, 'draft');
  } else if (priorTicket && REREVIEW_STATUSES.includes(knownStatus)) {
    await ticket.setStatus(ref, 'proposed');
  }

  return { prUrl, ticket: ref, title, resumed: alreadyPushed || openPr !== null };
}
