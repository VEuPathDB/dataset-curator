import { readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, cpSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import {
  write as writeManifest, readOnRef, announce, proposalRelativePath, organismsOf, homeProject, projectOf, projectsOf,
  MANIFEST_FILENAME, PROPOSALS_DIR
} from './manifest.js';
import { readOrganismIndex, pendingGenomeProposals, genomeOrganismOf, settleOrganisms, SETTLED_NOTE } from './organisms.js';
import {
  presenterFilePath, presenterFileRelativePath, presenterNameExists,
  insertPresenter, extractPresenterName
} from './presenter-file.js';
import { readContactIdsOnRef, CONTACTS_RELATIVE_PATH } from './contacts.js';
import { assertClean, assertOnBranch } from './guards.js';
import { loadDatasetType } from '../dataset-types/index.js';
import { renderDatasets, datasetsOf, readerOnRef, constantsOf, assertValidEntries, entriesLabel, entryLabel, entryNamed, nameAdvice, isAmendedEntry, renderedPresenters, organismsOfEntry } from '../dataset-types/_common.js';
import { applyEdits, editLabel, editTarget } from './load-edits.js';
import { memoClassOf } from './dataset-classes.js';
import { datasetFilePath, datasetFileRelativePath, entryDatasetExists, insertDataset, namePatternClash } from './dataset-file.js';
import { withOrganismConstants, unusedOrganismConstants } from './organism-constants.js';
import { assertStatus } from './ticket/index.js';
import { formatFinding, latestDeliveryRecord } from './validation.js';

export { PROPOSALS_DIR, proposalRelativePath };
// A dry run changes nothing, so it also serves verification before mark-ready.
const DRY_RUN_STATUSES = ['proposed', 'verifying', 'ready', 'revision'];
export const loadBranch = (proposalId) => `load/${proposalId}`;
// Build NN milestones are website releases; rebuildRR branches are database rebuilds.
const REBUILD_BRANCH = /^rebuild\d+$/;

export function assertRebuildBranch(rebuildBranch) {
  if (!REBUILD_BRANCH.test(rebuildBranch ?? '')) throw new Error(`rebuildBranch must name a rebuild branch (rebuildRR); got "${rebuildBranch}"`);
}


/**
 * Proposals on origin/master with the build and status their ticket has,
 * optionally filtered by build and status. Read-only; callers fetch first.
 * One unreadable manifest or ticket must not hide the rest, so it is reported
 * in `errors` rather than thrown.
 * Returns { proposals: [{ proposalId, manifest, build, status }], errors: [{ proposalId, message }] }.
 */
export async function listProposals(git, { ticket, build, status } = {}) {
  if (status !== undefined) assertStatus(status);
  const proposals = [];
  const errors = [];
  const contactIds = readContactIdsOnRef(git, 'origin/master');
  for (const proposalId of git.listDir('origin/master', PROPOSALS_DIR)) {
    try {
      const manifest = readOnRef(git, 'origin/master', proposalId, { contactIds });
      if (!manifest) continue;
      const found = manifest.ticket ? await ticket.getBuild(manifest.ticket) : null;
      if (build && found !== build) continue;
      const current = manifest.ticket ? await ticket.getStatus(manifest.ticket) : null;
      if (status && current !== status) continue;
      proposals.push({ proposalId, manifest, build: found, status: current });
    } catch (err) {
      errors.push({ proposalId, message: err.message });
    }
  }
  return { proposals, errors };
}

/**
 * Rejects with a precise, actionable message on the first failed check.
 * The build (the website release) comes from the milestone of the proposal's
 * ticket, so a proposal with no ticket is refused; the rebuild branch is given,
 * never derived from it. Only a verified (`ready`) proposal loads, though a
 * dry run also accepts one awaiting or failing verification; a resumed load is
 * past that check.
 * The proposal and the contacts it names are read from origin/master, where
 * proposals live; the rebuild branch never holds them. Everything a load writes
 * is rendered here, from a scratch export of origin/master, so the
 * name-collision checks run before anything is touched. The load commit at
 * HEAD of load/<acc>, cut from the rebuild branch, is a previous run that
 * failed after committing, and is reported as `resume` rather than refused.
 * Every organism is settled (see settleOrganisms) before any branch exists.
 * A proposal with dataset entries settles as the delivery record on the ticket
 * says (see recordedDelivery). For one without, settle
 * ({ proposed: abbrev }) is a person's decision on a stop, and a resumed load
 * needs the same settle as the run that committed it.
 * organismConstants ({ abbrev: { name: value } }) supplies, after the data
 * loader confirms them, constants a type requires that an organism file lacks.
 * history ({ key: value }) supplies carried history values a type's loadEdits need.
 */
export async function checkLoadPreconditions({ git, ticket, repoPath, rebuildBranch, proposalId, dryRun = false, settle = {}, organismConstants = {}, validate, history = {} }) {
  assertRebuildBranch(rebuildBranch);
  if (typeof validate !== 'function') throw new Error('validate is required: content validation runs before every load');
  const relDir = proposalRelativePath(proposalId);
  const branch = loadBranch(proposalId);
  git.fetch();

  const onLoadBranch = (git.currentBranch() || '') === branch;
  const dirty = onLoadBranch ? dirtyTreeMessage(repoPath, proposalId, rebuildBranch) : undefined;
  assertClean(git, () => dirty);

  // Contacts are edited on master only; the load commit copies them over.
  const manifest = readOnRef(git, 'origin/master', proposalId, { contactIds: readContactIdsOnRef(git, 'origin/master') });
  if (!manifest) {
    throw new Error(`No proposal found at ${relDir} on origin/master. Check the proposal id, or confirm its proposal pull request was merged.`);
  }
  announce(proposalId, manifest);
  if (!manifest.ticket) {
    throw new Error(`Proposal ${proposalId} has no ticket, so it has no build. Record its ticket in ${relDir}/${MANIFEST_FILENAME} on master.`);
  }
  await ticket.checkProject();
  const build = await ticket.getBuild(manifest.ticket);
  const base = rebuildBranch;
  const presenterPath = presenterFilePath(repoPath, homeProject(manifest));

  if (isResume(git, proposalId, base)) {
    const recorded = await recordedDelivery(git, ticket, manifest, relDir, rebuildBranch, { proposalId, build, dryRun, settle });
    // The load commit may have created the organism file, so a resume settles on the rebuild branch it was cut from.
    const settled = settledAsRecorded(git, manifest, recorded, settle, proposalId, base);
    const edits = await assertSettledAsCommitted(git, manifest, { relDir, build, settled, repoPath, base, branch, byRecord: Boolean(recorded), history });
    return { manifest, base, branch, build, resume: true, settled, recorded, edits };
  }
  if (onLoadBranch) {
    throw new Error(`Branch ${branch} is checked out but does not hold a load commit for ${proposalId}; to start over: ${startOverCommand(repoPath, base, branch)}`);
  }
  const status = await ticket.getStatus(manifest.ticket);
  const draftNote = status === 'draft'
    ? ` An "${ticket.statusOption('draft')}" ticket's proposal PR is still being worked on, or was merged without moving the ticket to "${ticket.statusOption('proposed')}".`
    : '';
  if (dryRun && !DRY_RUN_STATUSES.includes(status)) {
    throw new Error(`The proposal's ticket ${manifest.ticket.url} is at "${ticket.statusOption(status)}"; a dry run needs ${DRY_RUN_STATUSES.map(s => `"${ticket.statusOption(s)}"`).join(', ').replace(/, ([^,]*)$/, ' or $1')}.${draftNote}`);
  }
  if (!dryRun && status !== 'ready') {
    throw new Error(`The proposal's ticket ${manifest.ticket.url} is at "${ticket.statusOption(status)}"; only "${ticket.statusOption('ready')}" proposals load. Verify it and run mark-ready, or request-revision.${draftNote}`);
  }
  const recorded = await recordedDelivery(git, ticket, manifest, relDir, rebuildBranch, { proposalId, build, dryRun, settle });
  assertOnCurrentRebuild(git, repoPath, base, `Loading targets ${base}.`);
  const settled = settledAsRecorded(git, manifest, recorded, settle, proposalId);
  if (git.branchExists(branch)) {
    throw new Error(`Branch ${branch} already exists. Inspect it, then delete it to rerun:\n  git -C '${repoPath}' branch -D ${branch}`);
  }
  if (git.remoteBranchExists(branch)) {
    throw new Error(`Branch origin/${branch} already exists. Inspect its pull request, then delete it to rerun:\n  git -C '${repoPath}' push origin --delete ${branch}`);
  }
  if (!existsSync(presenterPath)) {
    throw new Error(`Presenter file missing: ${presenterFileRelativePath(homeProject(manifest))}. Ask which project file this dataset belongs in.`);
  }

  const rendered = await withProposalFromRef(git, 'origin/master', relDir, async (dir) => {
    const datasetType = await loadDatasetType(manifest.datasetType);
    const classOf = memoClassOf(repoPath);
    assertValidEntries(dir, manifest, datasetType, { classOf });
    await assertValidContent(validate, dir, manifest, proposalId);
    return renderAndCheck(git, manifest, dir, presenterPath, repoPath, build, settled, organismConstants, classOf, { history });
  });
  return { manifest, base, branch, build, resume: false, settled, recorded, ...rendered };
}

/** On load/<proposalId>, cut from base, with this proposal's load commit at HEAD: a run that failed after committing. */
function isResume(git, proposalId, base) {
  const branch = loadBranch(proposalId);
  if ((git.currentBranch() || '') !== branch || git.aheadOf(base) < 1) return false;
  if (!git.isAncestor(base, 'HEAD')) {
    throw new Error(`Branch ${branch} was not cut from ${base}; resume with the --rebuild-branch it was loaded from`);
  }
  const subject = git.headSubject();
  // A load commit that removed the proposal predates loading from master.
  return subject.startsWith(`Load ${proposalId}: `) && !subject.endsWith(', remove proposal');
}

const startOverCommand = (repoPath, base, branch) => `git -C '${repoPath}' checkout -f ${base} && git -C '${repoPath}' branch -D ${branch}`;

function assertOnCurrentRebuild(git, repoPath, base, because) {
  assertOnBranch(git, base, `git -C '${repoPath}' checkout ${base}`, { because });
  if (!git.isUpToDate(base)) {
    throw new Error(`${base} is not at origin/${base}; run: git -C '${repoPath}' pull`);
  }
}

/** Settlement of the manifest's organisms against ref's organism files and every pending genome proposal; never throws on a stop. */
export function settlementOn(git, manifest, ref, settle = {}) {
  return settleOrganisms(manifest, {
    index: readOrganismIndex(git, ref),
    claims: pendingGenomeProposals(git, ['origin/master']),
    // A rebuild branch holds the Proposals/ it was cut with, so master's copy comes first.
    genomeOf: (accession) => genomeOrganismOf(git, 'origin/master', accession) ?? genomeOrganismOf(git, ref, accession),
    settle
  });
}

export const settlementFor = (git, manifest, settle = {}) => settlementOn(git, manifest, 'HEAD', settle);

/**
 * Every Ready to load proposal on origin/master (optionally only those
 * whose ticket is in build) with the abbreviation each organism would load
 * under and the stops a person must resolve first. Runs only on the rebuild branch, at origin.
 * Returns { results: [{ proposalId, organisms, stops }], errors }.
 */
export async function checkOrganisms({ git, ticket, repoPath, rebuildBranch, build }) {
  assertRebuildBranch(rebuildBranch);
  git.fetch();
  assertOnCurrentRebuild(git, repoPath, rebuildBranch, `Organisms are checked on ${rebuildBranch}.`);
  const { proposals, errors } = await listProposals(git, { ticket, build, status: 'ready' });
  const results = proposals.map(({ proposalId, manifest }) => ({ proposalId, ...settlementFor(git, manifest) }));
  return { results, errors };
}

function settledOrStop(git, manifest, settle, resolve, proposalId, ref = 'HEAD') {
  const { organisms, stops } = settlementOn(git, manifest, ref, settle);
  if (stops.length) {
    throw new Error(`Organism abbreviations need a person before ${proposalId} loads:\n  - ${stops.join('\n  - ')}\n${resolve}`);
  }
  return organisms;
}

/**
 * The delivery mark-ready recorded, for a proposal with dataset entries (null
 * otherwise): { record }, refusing a missing or unreadable record, one for an
 * earlier proposal, one prepared against another rebuild branch, or one for
 * another build or release than the ticket now has. A dry run
 * gets { record: null, warning } instead, so verification can still dry-run.
 * Such a proposal settles at preprocessing, so a settle given here is refused.
 */
async function recordedDelivery(git, ticket, manifest, relDir, rebuildBranch, { proposalId, build, dryRun, settle }) {
  if (!datasetsOf(relDir, manifest, { read: readerOnRef(git, 'origin/master') }).length) return null;
  const decisions = Object.entries(settle ?? {});
  if (decisions.length) {
    const pairs = decisions.map(([proposed, abbrev]) => `--settle ${proposed}=${abbrev}`).join(' ');
    throw new Error(`--settle is decided at preprocessing for ${manifest.datasetType}: run prepare-delivery.js --against origin/${rebuildBranch} ${pairs} ${proposalId}, then mark-ready.js again`);
  }
  const again = `run prepare-delivery.js --against origin/${rebuildBranch} ${proposalId}, then mark-ready.js again`;
  const refuse = (problem, warning = `${problem}; this dry run settles organisms afresh`) => {
    if (dryRun) return { record: null, warning };
    throw new Error(`${problem}; ${again}`);
  };
  const found = latestDeliveryRecord(await ticket.listComments(manifest.ticket));
  if (!found) return refuse(`The ticket ${manifest.ticket.url} has no delivery record`, 'No delivery record yet: this dry run settles organisms afresh; run prepare-delivery.js and mark-ready.js before loading.');
  const { record } = found;
  if (!record) return refuse(`The latest delivery record on ${manifest.ticket.url} is unreadable`);
  if (record.proposalTree !== git.objectId('origin/master', relDir)) return refuse(`The delivery record is for an earlier version of ${proposalId}`);
  if (record.against !== `origin/${rebuildBranch}`) return refuse(`The delivery of ${proposalId} was prepared against ${record.against}, not origin/${rebuildBranch}`);
  const release = await ticket.getRelease(manifest.ticket);
  if (record.build !== build || record.release !== release) {
    return refuse(`The delivery of ${proposalId} was prepared for build ${record.build} / release ${record.release}; the ticket now says build ${build} / release ${release}`);
  }
  return { record };
}

/**
 * Settles as the record says, or refuses: the delivery on the server is named
 * by that settlement. Only organisms that would not settle to the recorded
 * abbreviation on their own take it as a decision, so derived notes survive.
 * Without a record (a proposal with no dataset entries), a person's settle decides.
 */
function settledAsRecorded(git, manifest, recorded, settle, proposalId, ref = 'HEAD') {
  if (!recorded) return settledOrStop(git, manifest, settle, 'Resolve each, then re-run.', proposalId, ref);
  const resolve = 'Resolve each with prepare-delivery.js --settle, then mark-ready.js again.';
  if (!recorded.record) return settledOrStop(git, manifest, {}, resolve, proposalId, ref);
  const own = settlementOn(git, manifest, ref).organisms;
  const { settlement } = recorded.record;
  const decisions = Object.fromEntries(settlement
    .filter((s) => own.find((o) => o.proposed === s.proposed)?.abbrev !== s.abbrev)
    .map((s) => [s.proposed, s.abbrev]));
  const settled = settledOrStop(git, manifest, decisions, resolve, proposalId, ref);
  const here = settled.map((o) => o.abbrev).join(' ');
  const then = settlement.map((s) => s.abbrev).join(' ');
  if (here !== then) throw new Error(`${proposalId} settles to ${here} here; the delivery recorded ${then}. Run prepare-delivery.js again, then mark-ready.js.`);
  return settled.map((o) => ({ ...o, notes: o.notes.map((n) => n === SETTLED_NOTE ? 'settled at preprocessing (delivery record)' : n) }));
}

/** Runs fn on a scratch copy of the proposal whose manifest carries the settled abbreviations. */
export async function withSettledProposal(proposalDir, manifest, settled, fn) {
  const proposalId = basename(proposalDir);
  const scratch = mkdtempSync(join(tmpdir(), 'load-settled-'));
  try {
    const dir = join(scratch, proposalId);
    cpSync(proposalDir, dir, { recursive: true });
    const settledManifest = {
      ...manifest,
      organisms: manifest.organisms.map((o, i) => {
        if (settled[i]?.proposed !== o.proposedOrganismAbbrev) throw new Error(`Settlement of ${proposalId} does not match its organisms at ${o.proposedOrganismAbbrev}`);
        return { ...o, organismAbbrev: settled[i].abbrev };
      })
    };
    writeManifest(dir, settledManifest, { settled: true });
    return await fn(dir, settledManifest);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Runs fn on a scratch export of the proposal as ref has it, without touching the checkout. */
async function withProposalFromRef(git, ref, relDir, fn) {
  const scratch = mkdtempSync(join(tmpdir(), 'load-from-ref-'));
  try {
    git.exportTree(ref, relDir, scratch);
    return await fn(join(scratch, relDir));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** A dirty load branch is a previous run, so it gets its own way out. */
function dirtyTreeMessage(repoPath, proposalId, base) {
  const branch = loadBranch(proposalId);
  return `A previous load left uncommitted changes on ${branch}; to start over: ${startOverCommand(repoPath, base, branch)}`;
}

/**
 * A run that got as far as the load commit can be finished by re-running;
 * anything earlier leaves a half-built branch that is cheaper to discard.
 */
function recoveryFooter({ git, repoPath, proposalId, base, branch }) {
  let resumable = false;
  try { resumable = isResume(git, proposalId, base); } catch { resumable = false; }
  if (resumable) return 'Re-run the same command to resume.';
  return `To start over: ${startOverCommand(repoPath, base, branch)}`;
}

/** The load commit names the presenters it inserted, so a resume can recover them. */
function presenterNamesFromCommit(subject) {
  return /^Load \S+: add (.+?) to /.exec(subject)?.[1].split(' ') ?? null;
}

/** The organisms the load commit added its dataset entries to, or null; the entries label is not needed. */
function datasetOrganismsFromCommit(subject) {
  return /^Load \S+: add .+? to \S+, .+ to (\S+(?: \S+)*)$/.exec(subject)?.[1].split(' ') ?? null;
}

/** The entries label the load commit names (the one name, or "N datasets"), or null. */
function datasetsLabelFromCommit(subject) {
  return /^Load \S+: add .+? to \S+, (.+) to \S+(?: \S+)*$/.exec(subject)?.[1] ?? null;
}

/** The edit labels and, when it also inserted entries, their entries label and organisms, of an edit load commit, or null. */
function editsFromCommit(subject) {
  const m = /^Load \S+: edit (.+?)(?:, add (.+) to (\S+(?: \S+)*))?$/.exec(subject);
  return m ? { labels: m[1], added: m[2] ?? null, organisms: m[3]?.split(' ') ?? null } : null;
}

/** One line per edit, marking those the rebuild branch already held (held[i]); a resume knows none (held = []). */
const editLines = (edits, held, fmt) => edits.map((e, i) => `Edit: ${editLabel(e)} in ${fmt(editTarget(e))}${held[i] ? ' (already present)' : ''}`);

/** The load commit message: an edit load names every edit (and lists them with their files in the body); any other names the presenters it adds. */
function loadMessage(proposalId, { presenterNames, project, dataset, edits, held = [] }) {
  const added = dataset ? `${entriesLabel(dataset.entries)} to ${dataset.organisms.map((o) => o.organism).join(' ')}` : null;
  if (!edits.length) return `Load ${proposalId}: add ${presenterNames.join(' ')} to ${project}${added ? `, ${added}` : ''}`;
  return `Load ${proposalId}: edit ${edits.map(editLabel).join('; ')}${added ? `, add ${added}` : ''}\n\n${editLines(edits, held, (f) => f).join('\n')}`;
}

/** loadEdits is how a type's amended presenters and entries change, so either capability without it is a broken type. */
export function assertEditCapabilities(datasetType, name) {
  const amends = ['amendsPresenters', 'amendsEntries'].filter((k) => datasetType[k]);
  if (amends.length && typeof datasetType.loadEdits !== 'function') throw new Error(`Dataset type ${name} declares ${amends.join(' and ')} but has no loadEdits`);
}

const readCheckout = (repoPath) => (rel) => {
  const path = join(repoPath, rel);
  return existsSync(path) ? readFileSync(path, 'utf-8') : null;
};

/**
 * What a load writes, one entry per file: the inserts, then each edit applied in order on top. writes leaves out a
 * file the edits leave as it was; held[i] says edit i changed nothing.
 */
export function composeLoadEdits(inserts, edits, read) {
  const files = new Map(inserts.map((w) => [w.relFile, w.content]));
  const base = (rel) => (files.has(rel) ? files.get(rel) : read(rel));
  const held = edits.map((e) => {
    const [f] = applyEdits([e], base);
    if (f.content === base(f.relFile)) return true;
    files.set(f.relFile, f.content);
    return false;
  });
  return { writes: [...files].map(([relFile, content]) => ({ relFile, content })), held };
}

export const composeLoadWrites = (inserts, edits, read) => composeLoadEdits(inserts, edits, read).writes;

/**
 * A resume pushes the commit an earlier run made, so this run's settlement must name what that commit wrote:
 * the presenters, the dataset organisms and the entries label it names; for an edit load, the same edits,
 * each already held by the checkout. Returns those edits ([] for any other load).
 */
async function assertSettledAsCommitted(git, manifest, { relDir, build, settled, repoPath, base, branch, byRecord, history = {} }) {
  const subject = git.headSubject();
  const startOver = startOverCommand(repoPath, base, branch);
  const refuse = (committed, settling) => {
    throw new Error(byRecord
      ? `This load was committed with ${committed.join(' ')}; the delivery record settles to ${settling.join(' ')}. Start over: ${startOver}`
      : `This load was committed with ${committed.join(' ')}; this run settles to ${settling.join(' ')}. Re-run with the same --settle as the run that committed, or start over: ${startOver}`);
  };
  const committedEdits = editsFromCommit(subject);
  const committedPresenters = presenterNamesFromCommit(subject);
  const committedOrganisms = committedEdits ? committedEdits.organisms : datasetOrganismsFromCommit(subject);
  if (!committedPresenters && !committedOrganisms && !committedEdits) {
    throw new Error(`The load commit "${subject}" names neither presenters nor organisms, so this run cannot confirm it settles the same way. Start over: ${startOver}`);
  }
  let edits = [];
  if (committedEdits) {
    let added;
    ({ edits, added } = await withProposalFromRef(git, 'origin/master', relDir, (dir) => withSettledProposal(dir, manifest, settled, async (d, m) => {
      const type = await loadDatasetType(m.datasetType);
      const amended = type.amendsEntries?.(d) ?? [];
      const inserted = datasetsOf(d, m).filter((e) => !isAmendedEntry(amended, e));
      return { edits: type.loadEdits?.(d, { manifest: m, build, given: { history } }) ?? [], added: inserted.length ? entriesLabel(inserted) : null };
    })));
    const now = edits.map(editLabel).join('; ');
    if (now !== committedEdits.labels) throw new Error(`This load was committed with edits "${committedEdits.labels}"; the proposal now gives "${now}". Start over: ${startOver}`);
    if (added !== committedEdits.added) throw new Error(`This load was committed adding ${committedEdits.added ?? 'no datasets'}; the proposal on origin/master now adds ${added ?? 'no datasets'}. Start over: ${startOver}`);
    // Edits are idempotent, so one the commit holds leaves the checkout unchanged.
    const read = readCheckout(repoPath);
    const missing = edits.filter((e) => composeLoadWrites([], [e], read).length);
    if (missing.length) throw new Error(`The load commit does not hold ${missing.map(editLabel).join('; ')}. Start over: ${startOver}`);
  }
  if (committedPresenters) {
    const datasetType = await loadDatasetType(manifest.datasetType);
    const names = await withProposalFromRef(git, 'origin/master', relDir, (dir) => withSettledProposal(dir, manifest, settled,
      (d) => renderedPresenters(datasetType, d, { build }).map(extractPresenterName)));
    if (names.join(' ') !== committedPresenters.join(' ')) refuse(committedPresenters, names);
  }
  const abbrevs = settled.map((o) => o.abbrev);
  if (committedOrganisms && abbrevs.join(' ') !== committedOrganisms.join(' ')) refuse(committedOrganisms, abbrevs);
  const committedLabel = datasetsLabelFromCommit(subject);
  if (committedLabel) {
    const now = entriesLabel(datasetsOf(relDir, manifest, { read: readerOnRef(git, 'origin/master') }));
    if (now !== committedLabel) throw new Error(`This load was committed with ${committedLabel}; the proposal on origin/master now has ${now}. Start over: ${startOver}`);
  }
  return edits;
}

/** Runs the content validators; any error stops the load before anything changes. */
async function assertValidContent(validate, proposalDir, manifest, proposalId) {
  const errors = (await validate({ proposalDir, manifest })).filter((f) => f.severity === 'error');
  if (errors.length) {
    throw new Error(`Validation of ${proposalId} failed; request a revision, or fix the validation workspace:\n  - ${errors.map(formatFinding).join('\n  - ')}`);
  }
}

/**
 * Everything a load commits, rendered from an export of the proposal: the
 * presenter and, for a proposal with dataset entries, each organism's
 * file entry. Refuses a name already present in any file,
 * or one a datasetNamePattern on HEAD would match across organisms.
 * A type with amendsPresenters needs its presenters present instead; its
 * amendsEntries are re-versioned by its loadEdits rather than inserted.
 * For an edit load, writes is every file the load commits, held marks the
 * edits the checkout already holds, and alreadyLoaded says it holds them all.
 */
async function renderAndCheck(git, manifest, proposalDir, presenterPath, repoPath, build, settled, organismConstants, classOf, given = {}) {
  return withSettledProposal(proposalDir, manifest, settled, async (dir, m) => {
    const datasetType = await loadDatasetType(m.datasetType);
    assertEditCapabilities(datasetType, m.datasetType);
    const presenterFile = readFileSync(presenterPath, 'utf-8');
    const presenters = [];
    if (datasetType.amendsPresenters) {
      const missing = datasetType.presenterNames(dir).filter((n) => !presenterNameExists(presenterFile, n));
      if (missing.length) throw new Error(`Presenter ${missing.join(', ')} is not in ${presenterFileRelativePath(homeProject(m))}; ${m.datasetType} amends an existing presenter`);
    } else {
      presenters.push(...renderedPresenters(datasetType, dir, { build }).map((xml) => ({ xml, name: extractPresenterName(xml) })));
      const taken = presenters.find((p) => presenterNameExists(presenterFile, p.name));
      if (taken) throw new Error(`Presenter "${taken.name}" already exists in ${presenterFileRelativePath(homeProject(m))}. It may already be loaded; ask before continuing.`);
    }
    const amended = datasetType.amendsEntries?.(dir) ?? [];
    const parts = await renderDatasetParts(m, dir, repoPath, { check: true, organismConstants, classOf, amended });
    const edits = datasetType.loadEdits?.(dir, { manifest: m, build, given }) ?? [];
    for (const e of datasetsOf(dir, m).filter((x) => !isAmendedEntry(amended, x))) {
      const clash = namePatternClash(git, 'HEAD', datasetType, { className: e.datasetClass, name: e.name, organisms: organismsOf(m), pattern: datasetType.ownNamePattern?.(dir) });
      if (clash) throw new Error(`${clash}. Request a revision so the curator can ${nameAdvice(datasetType)}.`);
    }
    if (!edits.length) return { presenters, presenterFile, edits, ...parts };
    // Composed against the rebuild branch the load branch is cut from, so a refused edit stops the load before any branch exists.
    const { writes, held } = composeLoadEdits(loadInserts(m, presenters, presenterFile, parts.dataset), edits, readCheckout(repoPath));
    return { presenters, presenterFile, edits, held, writes, alreadyLoaded: !writes.length, ...parts };
  });
}

/** The presenter and organism files with the rendered presenters and entries inserted, and the project files a new organism changes. */
function loadInserts(manifest, presenters, presenterFile, dataset) {
  return [
    ...(presenters.length ? [{ relFile: presenterFileRelativePath(homeProject(manifest)), content: presenters.reduce((c, p) => insertPresenter(c, p.xml), presenterFile) }] : []),
    ...(dataset?.organisms ?? []).map((o) => ({ relFile: o.relFile, content: insertDataset(o.datasetFile, o.xml) })),
    ...(dataset?.projectFiles ?? []).map((p) => ({ relFile: p.relFile, content: p.content }))
  ];
}

/** Whether organism is one the proposal introduces (a genome's), whose organism file load writes. */
const isNewOrganism = (manifest, organism) => manifest.organisms.some((o) => (o.organismAbbrev ?? o.proposedOrganismAbbrev) === organism && o.source === 'new');

/**
 * Every entry's <dataset> element and each organism's file with the entries it holds (organismsOfEntry). check refuses a missing
 * organism file or a datasetName it already has, and adds the constants the entries reference; a new organism of a type
 * with newOrganismFiles gets its organism file rendered and its project file changed (projectFiles) instead.
 */
async function renderDatasetParts(manifest, proposalDir, repoPath, { check, organismConstants = {}, classOf = memoClassOf(repoPath), amended = [] }) {
  const datasetType = await loadDatasetType(manifest.datasetType);
  const entries = datasetsOf(proposalDir, manifest).filter((e) => !isAmendedEntry(amended, e));
  if (!entries.length) return { dataset: null };
  const xml = renderDatasets(proposalDir, manifest, datasetType, classOf, { skip: amended });
  const proposalConstants = constantsOf(proposalDir);
  const projectFiles = [];
  const own = (organism) => (e) => organismsOfEntry(datasetType, proposalDir, manifest, e).includes(organism);
  const organisms = organismsOf(manifest).filter((organism) => entries.some(own(organism))).map((organism) => {
    const ownEntries = entries.filter(own(organism));
    const project = projectOf(manifest, organism);
    const relFile = datasetFileRelativePath(project, organism);
    let datasetFile = null;
    let constantsAdded = [];
    let created = false;
    if (check) {
      if (isNewOrganism(manifest, organism) && datasetType.newOrganismFiles) {
        const made = datasetType.newOrganismFiles({ proposalDir, manifest, organism, repoPath });
        datasetFile = made.organismFile;
        projectFiles.push(made.projectFile);
        created = true;
      } else {
        const path = datasetFilePath(repoPath, project, organism);
        if (!existsSync(path)) throw new Error(`Dataset file missing: ${relFile}. Is ${organism} a ${project} organism on this build?`);
        datasetFile = readFileSync(path, 'utf-8');
      }
      const taken = ownEntries.find((e) => entryDatasetExists(datasetFile, classOf(e.datasetClass), e));
      if (taken) throw new Error(`${relFile} already has a ${entryNamed(taken)}. It may already be loaded; ask before continuing.`);
      const { required, given } = loadConstants(datasetType, proposalConstants, organismConstants[organism]);
      const constants = withOrganismConstants(datasetFile, required, given, organism);
      datasetFile = constants.content;
      constantsAdded = constants.added;
    }
    const ownXml = ownEntries.length === entries.length ? xml : renderDatasets(proposalDir, manifest, datasetType, classOf, { skip: amended, keep: own(organism) });
    return { organism, relFile, datasetFile, xml: ownXml, entries: ownEntries, constantsAdded, ...(created ? { created } : {}) };
  });
  return { dataset: { xml, entries, organisms, projectFiles } };
}

/** Any non-empty value an XML attribute holds, which a proposal's own constants need. */
const CONSTANT_VALUE = /^[^"<>&\r\n]+$/;

/**
 * What withOrganismConstants checks and adds for one organism: the type's required constants and each
 * constant the proposal introduces in curated/organism.json, given by the proposal; a data loader's given values win.
 */
export function loadConstants(datasetType, proposalConstants, given = {}) {
  return {
    required: { ...datasetType.requiredOrganismConstants, ...Object.fromEntries(Object.keys(proposalConstants).filter((k) => !Object.hasOwn(datasetType.requiredOrganismConstants ?? {}, k)).map((k) => [k, CONSTANT_VALUE])) },
    given: { ...proposalConstants, ...given }
  };
}

/** Warnings for given organism constants the load does not use; a resume (resumedBranch) uses none. */
async function constantWarnings(manifest, settled, given, resumedBranch) {
  if (resumedBranch) {
    return Object.entries(given).flatMap(([abbrev, c]) => Object.keys(c).map((name) => `--${name} ${abbrev} was not used: ${resumedBranch} already holds the load commit`));
  }
  const { requiredOrganismConstants: required } = await loadDatasetType(manifest.datasetType);
  return unusedOrganismConstants(given, { organisms: settled.map((o) => o.abbrev), required, accession: manifest.accession, datasetType: manifest.datasetType });
}

/**
 * Renders, inserts the presenter (and the dataset entries, for a proposal
 * with dataset entries), copies origin/master's allContacts.xml when it differs,
 * commits once, pushes, opens a PR against the rebuild branch of the build the
 * ticket names, comments on and transitions the ticket. It writes nothing
 * outside the repository: preprocessing wrote the delivery. dryRun performs
 * only checks and rendering, reading nothing from the ticket but its build,
 * status and delivery record. Idempotent: a re-run after a
 * failure past the commit reuses that commit and any open pull request, and
 * the ticket hears about the pull request once.
 */
export async function loadProposal({ git, ticket, repoPath, rebuildBranch, proposalId, dryRun = false, settle = {}, organismConstants = {}, validate, history = {} }) {
  const pre = await checkLoadPreconditions({ git, ticket, repoPath, rebuildBranch, proposalId, dryRun, settle, organismConstants, validate, history });
  const { manifest, base, branch, build, resume } = pre;
  const edits = pre.edits ?? [];
  const relDir = proposalRelativePath(proposalId);
  const warnings = [];
  if (pre.recorded?.warning) warnings.push(pre.recorded.warning);
  if (resume) warnings.push(`Branch ${branch} already holds the load commit; resuming with push, pull request and ticket.`);
  warnings.push(...await constantWarnings(manifest, pre.settled, organismConstants, resume && branch));
  if (pre.alreadyLoaded) warnings.push(`${proposalId} is already loaded: ${base} holds every edit or a later one (${edits.map(editLabel).join('; ')}); nothing to commit.`);
  if (dryRun) {
    // A resume renders nothing up front; its commit still names the presenters.
    const presenters = pre.presenters ?? [];
    return {
      presenterNames: pre.presenters ? presenters.map((p) => p.name) : edits.length ? [] : presenterNamesFromCommit(git.headSubject()),
      presenters, dataset: pre.dataset ?? null, edits, manifest, warnings, settled: pre.settled, dryRun: true, alreadyLoaded: Boolean(pre.alreadyLoaded)
    };
  }
  if (pre.alreadyLoaded) {
    return { presenterNames: [], edits, manifest, prUrl: null, branch: null, base, warnings, corpusStep: null, settled: pre.settled, dryRun: false, resumed: false, alreadyLoaded: true };
  }

  git.checkGhAuth();

  const { presenterFile, presenters } = pre;
  let presenterNames = presenters?.map((p) => p.name);
  let prUrl;
  let dataset = pre.dataset ?? null;
  const corpusStep = pre.recorded?.record?.corpusStep ?? null;
  const corpusLines = corpusStep ? ['', `STF corpus step, once the delivery is on the server: ${corpusStep}`] : [];
  // Everything below changes the repository, the forge or the ticket, so a
  // failure ends with the one recovery the current state allows.
  try {
    if (!resume) {
      git.createBranch(branch, base);
      // Every insert runs before any write, so a refused insert leaves the tree clean.
      const writes = pre.writes ?? composeLoadWrites(loadInserts(manifest, presenters, presenterFile, dataset), [], readCheckout(repoPath));
      for (const w of writes) {
        mkdirSync(dirname(join(repoPath, w.relFile)), { recursive: true });
        writeFileSync(join(repoPath, w.relFile), w.content);
      }
      git.add(writes.map((w) => w.relFile));
      // Stages nothing when the rebuild branch already has master's contacts.
      git.checkoutPath('origin/master', CONTACTS_RELATIVE_PATH);
      git.commit(loadMessage(proposalId, { presenterNames, project: homeProject(manifest), dataset, edits, held: pre.held }));
    }
    presenterNames ??= edits.length ? [] : presenterNamesFromCommit(git.headSubject());
    if (resume) dataset = await committedDataset(git, manifest, pre.settled, repoPath, relDir);
    git.push(branch, resume ? { force: git.remoteBranchExists(branch) } : {});

    const title = `Load ${proposalId} (${manifest.datasetType}, ${projectsOf(manifest).join(', ')}) into ${base} for build ${build}`;
    const body = [
      `Presenters: ${presenterNames?.length ? presenterNames.map((n) => `\`${n}\``).join(', ') : presenterNames ? 'none added' : 'see the commit on this branch'} in \`${presenterFileRelativePath(homeProject(manifest))}\``,
      ...editLines(edits, pre.held ?? [], (f) => `\`${f}\``),
      ...pre.settled.map((o) => `Organism \`${o.abbrev}\`${o.abbrev === o.proposed ? '' : ` (proposed \`${o.proposed}\`)`}${o.notes.length ? `: ${o.notes.join('; ')}` : ''}`),
      ...(dataset?.entries ?? []).map((e) => `Dataset: \`${entryLabel(e)}\` in ${dataset.organisms.filter((o) => o.entries.includes(e)).map((o) => `\`${o.relFile}\``).join(', ')}`),
      ...(dataset?.organisms ?? []).filter((o) => o.created).map((o) => `Organism file created: \`${o.relFile}\``),
      ...(dataset?.projectFiles ?? []).map((p) => `Organism \`${p.organism}\` added to \`${p.relFile}\``),
      ...(dataset?.organisms ?? []).filter((o) => o.constantsAdded?.length).map((o) => `Organism constants added to \`${o.relFile}\`: ${o.constantsAdded.join(', ')} (from the proposal or confirmed by the data loader)`),
      `Proposal: \`${relDir}\` on master (archived in its delivery's fromProvider)`,
      `Part of ${ticket.mention(manifest.ticket)}`,
      ...corpusLines
    ].join('\n');
    const openPr = git.findPullRequest(branch);
    prUrl = openPr ?? git.openPullRequest({ base, head: branch, title, body });

    await ticket.commentOnce(manifest.ticket, [`Loading into ${base}. Pull request: ${prUrl}`, ...corpusLines].join('\n'));
    await ticket.setStatus(manifest.ticket, 'loading');
  } catch (err) {
    throw new Error(`${err.message}\n${recoveryFooter({ git, repoPath, proposalId, base, branch })}`, { cause: err });
  }
  return { presenterNames, edits, manifest, prUrl, branch, base, warnings, corpusStep, settled: pre.settled, dryRun: false, resumed: Boolean(resume) };
}

/** A resume renders nothing up front, so its pull request recomputes the dataset entry the commit holds. */
async function committedDataset(git, manifest, settled, repoPath, relDir) {
  return withProposalFromRef(git, 'origin/master', relDir, (exported) => withSettledProposal(exported, manifest, settled, async (d, m) => {
    const type = await loadDatasetType(m.datasetType);
    return (await renderDatasetParts(m, d, repoPath, { check: false, amended: type.amendsEntries?.(d) ?? [] })).dataset;
  }));
}

// Past loading, people move the ticket on by hand: loaders to Final QA, outreach to Done.
export const LOADED_STATUSES = ['qa', 'finalqa', 'done'];

/**
 * After the load pull request has merged: moves the ticket of a loaded proposal
 * to `qa` (Post Load QA) and notes the pull request on it once. The proposal is
 * still on origin/master (clean-proposals removes it only after Post Load QA).
 * Re-running once the ticket is past loading changes nothing.
 * Returns { prUrl, base, ticket, alreadyLoaded }.
 */
export async function markLoaded({ git, ticket, proposalId }) {
  const branch = loadBranch(proposalId);
  git.fetch();
  const pr = git.findMergedPullRequest(branch);
  if (!pr) throw new Error(`No merged pull request from ${branch}; mark ${proposalId} loaded after its load pull request merges`);
  const manifest = readOnRef(git, 'origin/master', proposalId);
  if (!manifest) throw new Error(`${proposalRelativePath(proposalId)} is not on origin/master, so its ticket cannot be found; set its Status by hand`);
  announce(proposalId, manifest);
  if (!manifest.ticket) throw new Error(`The manifest of ${proposalId} on origin/master has no ticket`);
  // A proposal proposed and loaded again keeps the merged load PR of its earlier ticket.
  if (!pr.body.split(/\r?\n/).some((line) => line.trim() === `Part of ${ticket.mention(manifest.ticket)}`)) {
    throw new Error(`The merged pull request ${pr.url} from ${branch} is not for ${manifest.ticket.url}; mark it loaded after this ticket's load pull request merges`);
  }

  const status = await ticket.getStatus(manifest.ticket);
  const alreadyLoaded = LOADED_STATUSES.includes(status);
  if (status !== 'loading' && !alreadyLoaded) {
    throw new Error(`The ticket ${manifest.ticket.url} status is "${status}", not "loading"; only a loading ticket is marked loaded`);
  }
  if (alreadyLoaded) return { prUrl: pr.url, base: pr.base, ticket: manifest.ticket, alreadyLoaded };
  await ticket.commentOnce(manifest.ticket, `Loaded into ${pr.base}: ${pr.url}`);
  await ticket.setStatus(manifest.ticket, 'qa');
  return { prUrl: pr.url, base: pr.base, ticket: manifest.ticket, alreadyLoaded };
}
