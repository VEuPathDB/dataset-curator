import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { proposalRelativePath } from './manifest.js';
import { verifiableTicket } from './verification-ops.js';
import { validatorsFor } from '../dataset-types/validators.js';
import { loadDatasetType } from '../dataset-types/index.js';
import { runValidators, verdictOf, formatReportComment, REPORT_SCHEMA_VERSION } from './validation.js';
import { createToolResolver, ASK } from './validation-env.js';
import { openVerifyWorkspace, openLoadWorkspace, typeDirOf, workAreaOf } from './validation-workspace.js';
import { buildFitnessValidator } from './build-fitness.js';
import { excludeScratch, SCRATCH_DIR } from './config.js';

export const reportPath = (repoPath, proposalId) => join(repoPath, SCRATCH_DIR, 'tmp', 'verify', `${proposalId}.json`);

/**
 * Validates a merged proposal as origin/master has it, with the tools of its
 * verify workspace under the root the data loader named, plus buildFitness when
 * against names a ref. refresh moves that workspace to the current refs and
 * rebuild reruns its build. Validators that read the preprocessing work area get it as ctx.workArea
 * (<type>-validation/proposals/<id>/preprocess/); a validator may add report fields through ctx.extras,
 * and ticket-comment-only markdown as extras.commentSections [{ title, markdown }].
 * Writes the report under .curation/tmp/verify/ and, unless post is false, posts it on the ticket. Returns { report, path, ticket }.
 */
export async function validateProposal({ git, ticket, repoPath, proposalId, workspace, refresh = false, rebuild = false, against = null, post = true, exec, validators }) {
  const { ticket: ref, manifest } = verifiableTicket(git, proposalId, 'it is not validated');
  const chosen = validators ?? await validatorsFor(manifest.datasetType);
  if (!chosen.length) throw new Error(`No validators for datasetType "${manifest.datasetType}"; verify ${proposalId} by hand`);
  const hasLoadEdits = Boolean((await loadDatasetType(manifest.datasetType)).loadEdits);
  if (!against && hasLoadEdits) {
    throw new Error(`${manifest.datasetType} needs --against origin/rebuild<RR>: its entries and presenters are checked on the rebuild branch`);
  }
  if (against && !git.refExists(against)) throw new Error(`${against} does not exist; fetch it or name another ref`);
  const tools = createToolResolver(openVerifyWorkspace({ root: workspace, datasetType: manifest.datasetType, proposalId, refresh, rebuild, exec }), { exec });
  const t = typeDirOf(workspace, manifest.datasetType);
  const workArea = t.error ? null : workAreaOf(t.typeDir, proposalId);
  const extras = {};
  const relDir = proposalRelativePath(proposalId);
  const build = against && hasLoadEdits ? await ticket.getBuild(ref) : null;
  const scratch = mkdtempSync(join(tmpdir(), 'validate-'));
  let findings;
  try {
    git.exportTree('origin/master', relDir, scratch);
    const ctx = { proposalDir: join(scratch, relDir), manifest, git, against, build, exec, workArea, extras };
    findings = await runValidators([...chosen, ...(against ? [buildFitnessValidator] : [])], ctx, tools.resolveTool);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  const { commentSections = [], ...stored } = extras;
  const report = {
    schemaVersion: REPORT_SCHEMA_VERSION, accession: manifest.accession, proposalId, datasetType: manifest.datasetType,
    proposalTree: git.objectId('origin/master', relDir), against, ...(build ? { build } : {}), workspace: tools.workspace,
    tools: tools.versions(), repos: tools.repos(), ...stored, findings, verdict: verdictOf(findings)
  };
  excludeScratch(repoPath);
  const path = reportPath(repoPath, proposalId);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(report, null, 2) + '\n');
  if (post) await ticket.comment(ref, formatReportComment(report, commentSections));
  return { report, path, ticket: ref };
}

/** For load: validate({ proposalDir, manifest }) runs the content validators of the proposal's type. */
export function contentValidation({ workspace, rebuildBranch, refresh = false, exec }) {
  const resolvers = new Map();
  const toolsFor = (datasetType) => {
    if (!resolvers.has(datasetType)) {
      resolvers.set(datasetType, createToolResolver(openLoadWorkspace({ root: workspace, datasetType, rebuildBranch, refresh, exec }), { exec }));
    }
    return resolvers.get(datasetType);
  };
  return async ({ proposalDir, manifest }) => {
    const validators = (await validatorsFor(manifest.datasetType)).filter((v) => v.kind === 'content');
    if (!validators.length) return [];
    if (!workspace) throw new Error(`--workspace is required for ${manifest.datasetType}: ${ASK}`);
    return runValidators(validators, { proposalDir, manifest, exec }, toolsFor(manifest.datasetType).resolveTool);
  };
}
