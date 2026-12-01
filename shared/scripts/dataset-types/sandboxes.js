import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hasSandbox } from './meta.js';
import { loadLazy } from './lazy.js';
import { typeDirOf, workAreaOf } from '../lib/validation-workspace.js';

// Literal path, so only a skill that carries sandbox-db reaches it; the others get a plain error.
const loadSandboxDb = () => import('../lib/sandbox-db.js');

/** Reads the type-agnostic part of trial/trial.json; the genome trial record schema is not imported. */
function recordedDatabase(root, datasetType, proposalId) {
  const t = typeDirOf(root, datasetType);
  if (t.error) throw new Error(t.error);
  const file = join(workAreaOf(t.typeDir, proposalId), 'trial', 'trial.json');
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf-8')).sandbox?.database ?? null;
}

export function sandboxDisposal({ root, proposalId, exec }) {
  const recorded = (datasetType) => (hasSandbox(datasetType) ? recordedDatabase(root, datasetType, proposalId) : null);
  const drop = async (datasetType) => {
    const database = recorded(datasetType);
    if (!database) return null;
    const { dropSandbox, openSandboxEnv } = await loadLazy(loadSandboxDb, import.meta.url, 'sandbox databases');
    const { sandbox } = openSandboxEnv({ root, datasetType });
    dropSandbox({ sandbox, database, proposalId, exec });
    return database;
  };
  return { applies: hasSandbox, recorded, drop };
}
