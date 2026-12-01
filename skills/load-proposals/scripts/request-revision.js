#!/usr/bin/env node
/**
 * request-revision.js - Sends a proposal that fails review or the loading
 * requirements back to its curator: comments the reason on the ticket and sets
 * its Status to Needs revision, then drops the proposal's sandbox database when
 * its type has one. --workspace is required for such a type once merged.
 *
 * Usage: node request-revision.js [--workspace <root>] <proposal> "<reason>"
 */
import { parseArgs } from 'node:util';
import { loadConfig } from './lib/config.js';
import { createGit } from './lib/git-ops.js';
import { createTicketClient } from './lib/ticket/index.js';
import { requestRevision } from './lib/verification-ops.js';
import { sandboxDisposal } from './dataset-types/sandboxes.js';

const USAGE = 'Usage: node request-revision.js [--workspace <root>] <proposal> "<reason>"';

async function main() {
  const { values, positionals } = parseArgs({ options: { workspace: { type: 'string' } }, allowPositionals: true });
  const [proposalId, reason] = positionals;
  if (!proposalId || positionals.length !== 2) { console.error(USAGE); process.exit(1); }
  const config = loadConfig();
  const sandbox = values.workspace ? sandboxDisposal({ root: values.workspace, proposalId }) : undefined;
  const result = await requestRevision({
    git: createGit(config.repoPath), ticket: createTicketClient(config), repoPath: config.repoPath, proposalId, reason, sandbox
  });
  if (result.notice) console.error(`Note: ${result.notice}`);
  console.log(`Ticket: ${result.ticket.url} (revision)`);
  if (result.droppedSandbox) console.log(`Dropped sandbox: ${result.droppedSandbox}`);
  if (result.dropError) console.error(`Warning: ${result.dropError}`);
}

main().catch(err => { console.error(`Error: ${err.message}`); process.exit(1); });
