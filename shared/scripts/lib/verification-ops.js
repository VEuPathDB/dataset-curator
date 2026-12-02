import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readOnRef, readWorkingTreeTicket, announce, proposalBranch, proposalRelativePath, MANIFEST_FILENAME, PROPOSALS_DIR } from './manifest.js';
import { hasValidators } from '../dataset-types/validators.js';
import { latestReport, verdictOf, verifiedComment, formatDeliveryComment } from './validation.js';
import { loadDatasetType } from '../dataset-types/index.js';
import { verifyBranch } from './validation-workspace.js';
import { assertValidEntries, readerOnRef, datasetsOf } from '../dataset-types/_common.js';
import { memoClassOf, readDatasetClassOnRef } from './dataset-classes.js';
import { hasSandbox } from '../dataset-types/meta.js';

// Verification is the human check between merge and load; its two outcomes are
// markReady and requestRevision.

// Review happens before loading starts; after that a revision is a new proposal.
// A ticket already sent back can take a further reason.
const REVIEWABLE_STATUSES = ['proposed', 'verifying', 'ready', 'revision'];
const UNVERIFIED_STATUSES = ['proposed', 'verifying'];

/**
 * A ticket still at `draft` whose proposal PR merged is treated as `proposed`
 * (whoever merged it did not move the card); one not merged is refused, since
 * its review happens on the PR. The merged-PR lookup fails closed.
 * Returns { status, notice }.
 */
function resolveDraft(git, ticket, proposalId, status, onMaster, refusal) {
  if (status !== 'draft') return { status, notice: null };
  const branch = proposalBranch(proposalId);
  let merged;
  try { merged = git.findMergedPullRequest(branch, { base: /^master$/ }); }
  catch (e) { throw new Error(`Cannot check whether the proposal PR from ${branch} merged, so ${refusal}: ${e.message}`); }
  const draft = ticket.statusOption('draft');
  if (onMaster && merged) {
    return { status: 'proposed', notice: `The proposal PR ${merged.url} is merged but the ticket was still at "${draft}"; continuing as ${ticket.statusOption('proposed')}.` };
  }
  let open = null;
  try { open = git.findPullRequest(branch, { strict: true }); } catch { open = null; }
  throw new Error(`The proposal PR ${open ?? `from ${branch}`} is not merged yet; the ticket is at "${draft}".`);
}

const sandboxRequired = (datasetType, command) =>
  new Error(`--workspace is required for ${datasetType}: ${command} removes the proposal's sandbox (ask the data loader which one)`);

/**
 * Removes the proposal's sandbox (sandboxDisposal); sandboxDrop is what its drop resolved to. A failure
 * comes back as dropFailure, naming the sandbox, or the trial record when that is unreadable, and how to remove it by hand.
 */
async function dropSandboxOf(sandbox, datasetType, ticketStatus) {
  if (!sandbox) return { sandboxDrop: null, dropFailure: null };
  try {
    return { sandboxDrop: await sandbox.drop(datasetType), dropFailure: null };
  } catch (e) {
    if (e.containerResult) return { sandboxDrop: null, dropFailure: e.message };
    let recorded = null;
    try { recorded = sandbox.recorded(datasetType); } catch { recorded = null; }
    const name = recorded ?? `the sandbox named in ${sandbox.recordPath(datasetType)}`;
    const dropFailure = `${name} was not removed: ${e.message}; the ticket is already ${ticketStatus}, so remove it by hand with scripts/genome/genome-pipeline.js trial --workDir ${sandbox.workArea(datasetType)} --undo`;
    return { sandboxDrop: null, dropFailure };
  }
}

/**
 * Sends a proposal back to its curator: notes the reason on its ticket once and
 * sets the ticket `revision` (one already there keeps it). The ticket comes from
 * the proposal on origin/master, else (an unmerged draft) from the working tree.
 * For a merged proposal whose type has a sandbox, sandbox (sandboxDisposal) is
 * required, and its root must hold the type directory, before any ticket call; it
 * drops the sandbox once the ticket is at revision; a failed drop comes back as
 * dropError. proposals/<id>/ stays.
 * Returns { ticket, status, notice, sandboxDrop, dropError }.
 */
export async function requestRevision({ git, ticket, repoPath, proposalId, reason, sandbox, warn = (m) => console.error(m) }) {
  const why = (reason ?? '').trim();
  if (!why) throw new Error('A reason is required: it tells the curator what to revise');
  git.fetch();
  const onMaster = readOnRef(git, 'origin/master', proposalId);
  if (onMaster) announce(proposalId, onMaster);
  if (onMaster && hasSandbox(onMaster.datasetType)) {
    if (!sandbox) throw sandboxRequired(onMaster.datasetType, 'request-revision');
    sandbox.assertWorkspace(onMaster.datasetType);
  }
  const ref = onMaster ? onMaster.ticket : readWorkingTreeTicket(join(repoPath, PROPOSALS_DIR, proposalId, MANIFEST_FILENAME), warn);
  if (!ref) throw new Error(`No ticket found for ${proposalId} in the working tree or on origin/master`);
  const { status, notice } = resolveDraft(git, ticket, proposalId, await ticket.getStatus(ref), Boolean(onMaster), 'no revision is requested');
  if (!REVIEWABLE_STATUSES.includes(status)) {
    throw new Error(`The ticket ${ref.url} status is "${status}"; only a ${REVIEWABLE_STATUSES.slice(0, -1).join(', ')} or ${REVIEWABLE_STATUSES.at(-1)} ticket can take a revision request`);
  }
  await ticket.commentOnce(ref, `Needs revision: ${why}`);
  if (status !== 'revision') await ticket.setStatus(ref, 'revision');
  const { sandboxDrop, dropFailure } = onMaster ? await dropSandboxOf(sandbox, onMaster.datasetType, 'at revision') : { sandboxDrop: null, dropFailure: null };
  return { ticket: ref, status: 'revision', notice, sandboxDrop, dropError: dropFailure };
}

/**
 * The ticket and manifest of a merged proposal with no update awaiting review: what is
 * verified is the proposal on origin/master. The open-update lookup fails closed.
 */
export function verifiableTicket(git, proposalId, refusal) {
  git.checkGhAuth();
  git.fetch();
  const manifest = readOnRef(git, 'origin/master', proposalId);
  if (!manifest) throw new Error(`Proposal ${proposalId} is not on origin/master; verify it after its proposal pull request merges`);
  announce(proposalId, manifest);
  if (!manifest.ticket) throw new Error(`Proposal ${proposalId} on origin/master has no ticket; record it in its manifest first`);
  const branch = proposalBranch(proposalId);
  let openPr;
  try { openPr = git.findPullRequest(branch, { strict: true }); }
  catch (e) { throw new Error(`Cannot check for an open update to ${proposalId} from ${branch}, so ${refusal}: ${e.message}`); }
  if (openPr) throw new Error(`An update to ${proposalId} is awaiting review in ${openPr}; verify it after that merges`);
  return { ticket: manifest.ticket, manifest };
}

const quoteOptions = (ticket, statuses) =>
  statuses.map(s => `"${ticket.statusOption(s)}"`).join(', ').replace(/, ([^,]*)$/, ' or $1');

/**
 * Claims a merged proposal for verification: assigns its issue to the current
 * gh user and sets the ticket `verifying`. Claiming is optional; mark-ready and
 * request-revision also accept a `proposed` ticket. Returns { ticket, status }.
 */
export async function startVerification({ git, ticket, proposalId }) {
  const { ticket: ref } = verifiableTicket(git, proposalId, 'verification is not started');
  const { status, notice } = resolveDraft(git, ticket, proposalId, await ticket.getStatus(ref), true, 'verification is not started');
  if (status !== 'proposed') {
    throw new Error(`The ticket ${ref.url} is at "${ticket.statusOption(status)}"; only a "${ticket.statusOption('proposed')}" proposal can start verification`);
  }
  await ticket.assign(ref);
  await ticket.setStatus(ref, 'verifying');
  return { ticket: ref, status: 'verifying', notice };
}

/** The latest report on the ticket, refused when absent, stale or failing. */
export async function currentReport(git, ticket, ref, proposalId) {
  const again = `run validate-proposal.js --workspace <root> ${proposalId}`;
  const latest = latestReport(await ticket.listComments(ref));
  if (!latest) throw new Error(`The ticket ${ref.url} has no verification report; ${again} first`);
  const { report } = latest;
  if (!report) throw new Error(`The latest verification report on ${ref.url} is unreadable; ${again} again`);
  if (report.proposalTree !== git.objectId('origin/master', proposalRelativePath(proposalId))) {
    throw new Error(`The latest verification report on ${ref.url} is for an earlier version of ${proposalId}; ${again} again`);
  }
  if (verdictOf(report.findings) === 'fail') {
    throw new Error(`The latest verification report on ${ref.url} failed; send it back with request-revision.js, or ${again} again once the validation workspace is fixed`);
  }
  return report;
}

/** The delivery prepare-delivery wrote for the proposal as origin/master has it, and for the build and release the ticket has now. */
async function currentDelivery(git, ticket, ref, delivery, datasetType, proposalId, report) {
  const again = `run prepare-delivery.js --workspace <root> --against origin/rebuild<RR> ${proposalId}`;
  if (!delivery) throw new Error(`--workspace is required for ${datasetType}: mark-ready reads the delivery under it (ask the data loader which one)`);
  const found = delivery.read(datasetType);
  if (!found) throw new Error(`No delivery for ${proposalId}; ${again} first`);
  if (found.record.proposalTree !== git.objectId('origin/master', proposalRelativePath(proposalId))) {
    throw new Error(`The delivery of ${proposalId} is for an earlier version of it; run prepare-delivery.js again`);
  }
  if (report?.preprocess && !isDeepStrictEqual(found.record.preprocess, report.preprocess)) {
    throw new Error(`The delivery of ${proposalId} was prepared from another validation; run prepare-delivery.js again`);
  }
  const { build, release } = found.record;
  const now = { build: await ticket.getBuild(ref), release: await ticket.getRelease(ref) };
  if (build !== now.build || release !== now.release) {
    throw new Error(`The delivery of ${proposalId} was prepared for build ${build} / release ${release}; the ticket now says build ${now.build} / release ${now.release}; run prepare-delivery.js again`);
  }
  return found;
}

/**
 * Records that a person verified a merged proposal and sets the ticket `ready`,
 * the only status load accepts. For a dataset type with validators it needs a
 * current, non-failing report on the ticket, and its comment carries that
 * report's verdict, tools and the warnings the person accepted. For such a
 * type, workspace (verifyWorkspaceDisposal) refuses before any ticket change
 * while the proposal's worktrees hold work, and removes them once ready; a
 * failed removal comes back as disposeError, since the ticket is already ready;
 * noWorkspaceUnder names the type directory when it held none for the proposal.
 * A type with a sandbox needs sandbox (sandboxDisposal); it is dropped after ready
 * and before the workspace goes. A failed drop is a disposeError and keeps the
 * workspace, whose trial record the undo needs.
 * For a proposal with dataset entries it also needs the current delivery
 * (delivery.read) and posts its record; entries are checked against classes.xml
 * at the delivery's againstCommit (its against ref for an older record; origin/master when there is no delivery).
 * Returns { ticket, status, notice, report, disposed, disposeError, noWorkspaceUnder, sandboxDrop }.
 */
export async function markReady({ git, ticket, proposalId, note, workspace, delivery, sandbox }) {
  const { ticket: ref, manifest } = verifiableTicket(git, proposalId, 'it is not marked ready');
  const { status, notice } = resolveDraft(git, ticket, proposalId, await ticket.getStatus(ref), true, 'it is not marked ready');
  if (!UNVERIFIED_STATUSES.includes(status)) {
    throw new Error(`The ticket ${ref.url} is at "${ticket.statusOption(status)}"; only a ${quoteOptions(ticket, UNVERIFIED_STATUSES)} proposal can be marked ready`);
  }
  const validated = hasValidators(manifest.datasetType);
  if (validated && !workspace) {
    throw new Error(`--workspace is required for ${manifest.datasetType}: mark-ready removes the proposal's validation workspace (ask the data loader which one)`);
  }
  if (hasSandbox(manifest.datasetType) && !sandbox) throw sandboxRequired(manifest.datasetType, 'mark-ready');
  const report = validated ? await currentReport(git, ticket, ref, proposalId) : null;
  if (report && (await loadDatasetType(manifest.datasetType)).loadEdits) {
    const again = `run validate-proposal.js --workspace <root> --against origin/rebuild<RR> ${proposalId} again`;
    if (!report.against) throw new Error(`The latest verification report on ${ref.url} was not validated against a rebuild branch; ${again}`);
    const now = await ticket.getBuild(ref);
    if (report.build !== now) throw new Error(`The latest verification report on ${ref.url} was made for build ${report.build ?? 'unknown'}; the ticket now says build ${now}; ${again}`);
  }
  const disposal = validated ? workspace : null;
  disposal?.assertDisposable(manifest.datasetType);
  const relDir = proposalRelativePath(proposalId);
  const read = readerOnRef(git, 'origin/master');
  const hasEntries = datasetsOf(relDir, manifest, { read }).length > 0;
  const prepared = hasEntries ? await currentDelivery(git, ticket, ref, delivery, manifest.datasetType, proposalId, report) : null;
  // Classes come from the commit prepare-delivery checked them at, so a moved rebuild branch can't disagree.
  const classRef = prepared?.record.againstCommit ?? prepared?.record.against ?? 'origin/master';
  if (!git.refExists(classRef)) {
    const where = prepared?.record.againstCommit ? `${prepared.record.against} at ${classRef}` : classRef;
    throw new Error(`The delivery of ${proposalId} was prepared against ${where}, which does not exist here; fetch it, or run prepare-delivery.js again`);
  }
  assertValidEntries(relDir, manifest, await loadDatasetType(manifest.datasetType), {
    read, classOf: memoClassOf(null, (_, className) => readDatasetClassOnRef(git, classRef, className))
  });
  const where = disposal?.where(manifest.datasetType);
  const why = (note ?? '').trim();
  const comment = report ? verifiedComment(report, why) : why ? `Verified: ${why}` : null;
  if (comment) await ticket.commentOnce(ref, comment);
  // Posted even when it repeats an earlier record: the latest one is what load reads.
  if (prepared) await ticket.comment(ref, formatDeliveryComment(prepared.record, prepared.sha));
  await ticket.setStatus(ref, 'ready');
  const byHand = `remove it by hand (git -C <base> worktree remove <path>, then git -C <base> branch -D ${verifyBranch(proposalId)})`;
  const { sandboxDrop, dropFailure } = await dropSandboxOf(sandbox, manifest.datasetType, 'ready');
  let disposed = null;
  let disposeError = dropFailure && (where ? `${dropFailure}; ${where.dir} was kept for that, so afterwards ${byHand}` : dropFailure);
  if (!dropFailure) {
    try {
      disposed = disposal ? disposal.dispose(manifest.datasetType) : null;
    } catch (e) {
      disposeError = `${where.dir} was not removed: ${e.message}; the ticket is already ready, so ${byHand}`;
    }
  }
  const noWorkspaceUnder = disposal && !disposed && !disposeError ? where.typeDir : null;
  return { ticket: ref, status: 'ready', notice, report, disposed, disposeError, noWorkspaceUnder, sandboxDrop };
}
