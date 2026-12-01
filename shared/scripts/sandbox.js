#!/usr/bin/env node
/**
 * sandbox.js - Lists the sandbox databases on the template's server, flagging those
 * whose proposals/<id>/ workspace is gone (orphans), and drops an orphan by proposal id.
 *
 * Usage: node sandbox.js --workspace <root> --type <datasetType> [--all-users] list
 *        node sandbox.js --workspace <root> --type <datasetType> [--all-users] drop <proposalId>
 */
import { existsSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { openSandboxEnv, listSandboxes, dropSandbox } from './lib/sandbox-db.js';
import { workAreaOf, badProposalId } from './lib/validation-workspace.js';

const USAGE = `Usage: node sandbox.js --workspace <root> --type <datasetType> [--all-users] list
       node sandbox.js --workspace <root> --type <datasetType> [--all-users] drop <proposalId>`;

function assertPlainProposalId(proposalId) {
  if (badProposalId(proposalId)) throw new Error(`proposal id "${proposalId}" must be a plain directory name`);
}

const hasWorkspace = (typeDir, proposalId) => existsSync(dirname(workAreaOf(typeDir, proposalId)));

export function listWithStatus({ typeDir, sandbox, user = userInfo().username, allUsers = false, exec }) {
  return listSandboxes({ sandbox, user, allUsers, exec }).map((s) => ({
    ...s,
    status: hasWorkspace(typeDir, s.proposalId) ? 'workspace' : 'orphan',
  }));
}

export function dropOrphan({ typeDir, sandbox, proposalId, user = userInfo().username, allUsers = false, exec }) {
  assertPlainProposalId(proposalId);
  if (hasWorkspace(typeDir, proposalId)) {
    throw new Error(`proposals/${proposalId}/ still exists under ${typeDir}; use mark-ready, request-revision or trial --undo to drop its sandbox`);
  }
  return listSandboxes({ sandbox, user, allUsers, exec })
    .filter((s) => s.proposalId === proposalId)
    .map(({ database }) => ({ database, result: dropSandbox({ sandbox, database, proposalId, exec }) }));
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
  const { typeDir, sandbox } = openSandboxEnv({ root: values.workspace, datasetType: values.type });
  const allUsers = values['all-users'];
  if (command === 'list') {
    for (const s of listWithStatus({ typeDir, sandbox, allUsers })) {
      console.log([s.database, s.proposalId, s.user, s.createdAt, s.status].join('\t'));
    }
    return;
  }
  const dropped = dropOrphan({ typeDir, sandbox, proposalId, allUsers });
  if (!dropped.length) console.log(`No sandbox listed for ${proposalId}${allUsers ? '' : ' for you (try --all-users)'}`);
  for (const { database, result } of dropped) console.log(`${result === 'dropped' ? 'Dropped' : 'Already absent'}: ${database}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try { main(); } catch (err) { console.error(`Error: ${err.message}`); process.exit(1); }
}
