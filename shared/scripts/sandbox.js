#!/usr/bin/env node
/**
 * sandbox.js - Lists this machine's sandbox containers, flagging those whose
 * proposals/<id>/ workspace is gone (orphans), and removes an orphan's by proposal id.
 *
 * Usage: node sandbox.js --workspace <root> --type <datasetType> [--all-users] list
 *        node sandbox.js --workspace <root> --type <datasetType> [--all-users] drop <proposalId>
 */
import { existsSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { listSandboxes, disposeSandbox } from './lib/sandbox-db.js';
import { hasSandbox } from './dataset-types/meta.js';
import { typeDirOf, workAreaOf, badProposalId } from './lib/validation-workspace.js';

const USAGE = `Usage: node sandbox.js --workspace <root> --type <datasetType> [--all-users] list
       node sandbox.js --workspace <root> --type <datasetType> [--all-users] drop <proposalId>`;

function assertPlainProposalId(proposalId) {
  if (badProposalId(proposalId)) throw new Error(`proposal id "${proposalId}" must be a plain directory name`);
}

const hasWorkspace = (typeDir, proposalId) => existsSync(dirname(workAreaOf(typeDir, proposalId)));

export function listWithStatus({ typeDir, user = userInfo().username, allUsers = false, exec }) {
  return listSandboxes({ user, allUsers, exec }).map((s) => ({
    ...s,
    status: hasWorkspace(typeDir, s.proposalId) ? 'workspace' : 'orphan',
  }));
}

export function dropOrphan({ typeDir, proposalId, user = userInfo().username, allUsers = false, exec }) {
  assertPlainProposalId(proposalId);
  if (hasWorkspace(typeDir, proposalId)) {
    throw new Error(`proposals/${proposalId}/ still exists under ${typeDir}; use mark-ready, request-revision or trial --undo to remove its sandbox`);
  }
  return listSandboxes({ user, allUsers, exec })
    .filter((s) => s.proposalId === proposalId)
    .map(({ container }) => ({ container, result: disposeSandbox({ typeDir, proposalId, container, exec }) }));
}

function main() {
  const { values, positionals } = parseArgs({
    options: { workspace: { type: 'string' }, type: { type: 'string' }, 'all-users': { type: 'boolean', default: false } },
    allowPositionals: true,
  });
  const [command, proposalId] = positionals;
  const valid = (command === 'list' && positionals.length === 1) || (command === 'drop' && positionals.length === 2);
  if (!values.workspace || !values.type || !valid) { console.error(USAGE); process.exit(1); }
  if (command === 'drop') assertPlainProposalId(proposalId);
  const t = typeDirOf(values.workspace, values.type);
  if (t.error) throw new Error(t.error);
  if (!hasSandbox(values.type)) throw new Error(`${values.type} has no sandboxes`);
  const { typeDir } = t;
  // A wrong root would make every sandbox look orphaned, and drop would remove a live proposal's.
  if (!existsSync(typeDir)) throw new Error(`${typeDir} does not exist; check --workspace`);
  const allUsers = values['all-users'];
  if (command === 'list') {
    for (const s of listWithStatus({ typeDir, allUsers })) {
      console.log([s.container, s.proposalId, s.user, s.createdAt, s.status, s.state].join('\t'));
    }
    return;
  }
  const dropped = dropOrphan({ typeDir, proposalId, allUsers });
  if (!dropped.length) console.log(`No sandbox listed for ${proposalId}${allUsers ? '' : ' for you (try --all-users)'}`);
  for (const { container, result } of dropped) console.log(`${result === 'removed' ? 'Removed' : 'Already absent'}: ${container}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try { main(); } catch (err) { console.error(`Error: ${err.message}`); process.exit(1); }
}
