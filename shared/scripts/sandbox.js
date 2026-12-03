#!/usr/bin/env node
/**
 * sandbox.js - Lists this machine's sandbox containers, flagging those whose
 * proposals/<id>/ workspace is gone (orphans), removes an orphan's by proposal id,
 * and starts a proposal's kept sandbox again (after a reboot), printing its Connect line.
 *
 * Usage: node sandbox.js --workspace <root> --type <datasetType> [--all-users] list
 *        node sandbox.js --workspace <root> --type <datasetType> [--all-users] drop <proposalId>
 *        node sandbox.js --workspace <root> --type <datasetType> [--all-users] connect <proposalId>
 */
import { existsSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { connectSandbox, listSandboxes, disposeSandbox } from './lib/sandbox-db.js';
import { connectLine, sandboxFiles, startedLine } from './lib/sandbox-files.js';
import { hasSandbox } from './dataset-types/meta.js';
import { typeDirOf, workAreaOf, badProposalId } from './lib/validation-workspace.js';

const USAGE = `Usage: node sandbox.js --workspace <root> --type <datasetType> [--all-users] list
       node sandbox.js --workspace <root> --type <datasetType> [--all-users] drop <proposalId>
       node sandbox.js --workspace <root> --type <datasetType> [--all-users] connect <proposalId>`;
const RUN_TRIAL = 'Next: run trial again';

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

/** Starts the proposal's listed sandbox if it stopped and rewrites its port: { ok, lines } to print. */
export function connectProposal({ typeDir, proposalId, user = userInfo().username, allUsers = false, exec, sleep }) {
  assertPlainProposalId(proposalId);
  const listed = listSandboxes({ user, allUsers, exec }).filter((s) => s.proposalId === proposalId);
  if (listed.length === 0) return { ok: false, lines: [`No sandbox listed for ${proposalId}${allUsers ? '' : ' for you (try --all-users)'}`, RUN_TRIAL] };
  if (listed.length > 1) {
    throw new Error(`several sandboxes are listed for ${proposalId} (${listed.map((s) => s.container).join(', ')}); drop the ones the trial record does not name`);
  }
  const [{ container }] = listed;
  const connected = connectSandbox({ typeDir, proposalId, container, exec, ...(sleep ? { sleep } : {}) });
  if (connected.missing === 'container') return { ok: false, lines: [`sandbox ${container} no longer exists`, RUN_TRIAL] };
  if (connected.missing === 'gusConfig') {
    return { ok: false, lines: [`${sandboxFiles(typeDir, proposalId).gusConfig} is missing; the sandbox password cannot be recovered`, RUN_TRIAL] };
  }
  return {
    ok: true,
    lines: [
      connectLine(container, connected.login, connected.database),
      ...(connected.started ? [startedLine(container, { was: connected.started, port: connected.port })] : []),
    ],
  };
}

function main() {
  const { values, positionals } = parseArgs({
    options: { workspace: { type: 'string' }, type: { type: 'string' }, 'all-users': { type: 'boolean', default: false } },
    allowPositionals: true,
  });
  const [command, proposalId] = positionals;
  const valid = (command === 'list' && positionals.length === 1) || (['drop', 'connect'].includes(command) && positionals.length === 2);
  if (!values.workspace || !values.type || !valid) { console.error(USAGE); process.exit(1); }
  if (command !== 'list') assertPlainProposalId(proposalId);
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
  if (command === 'connect') {
    const { ok, lines } = connectProposal({ typeDir: realpathSync(typeDir), proposalId, allUsers });
    console.log(lines.join('\n'));
    if (!ok) process.exit(1);
    return;
  }
  const dropped = dropOrphan({ typeDir, proposalId, allUsers });
  if (!dropped.length) console.log(`No sandbox listed for ${proposalId}${allUsers ? '' : ' for you (try --all-users)'}`);
  for (const { container, result } of dropped) console.log(`${result === 'removed' ? 'Removed' : 'Already absent'}: ${container}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try { main(); } catch (err) { console.error(`Error: ${err.message}`); process.exit(1); }
}
