import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hasSandbox } from './meta.js';
import { loadLazy } from './lazy.js';
import { typeDirOf, workAreaOf } from '../lib/validation-workspace.js';

// Literal path, so only a skill that carries sandbox-db reaches it; the others get a plain error.
const loadSandboxDb = () => import('../lib/sandbox-db.js');

function workAreaFor(root, datasetType, proposalId) {
  const t = typeDirOf(root, datasetType);
  if (t.error) throw new Error(t.error);
  return workAreaOf(t.typeDir, proposalId);
}

const recordPathFor = (root, datasetType, proposalId) => join(workAreaFor(root, datasetType, proposalId), 'trial', 'trial.json');

/** Reads the type-agnostic part of trial/trial.json; the genome trial record schema is not imported. */
function recordedDatabase(file) {
  if (!existsSync(file)) return null;
  let record;
  try { record = JSON.parse(readFileSync(file, 'utf-8')); } catch (e) { throw new Error(`${file} is not valid JSON: ${e.message}`); }
  if (record === null || typeof record !== 'object' || Array.isArray(record)) throw new Error(`${file} is not a trial record: expected a JSON object`);
  return record.sandbox?.database ?? null;
}

export function sandboxDisposal({ root, proposalId, exec }) {
  const workArea = (datasetType) => workAreaFor(root, datasetType, proposalId);
  const recordPath = (datasetType) => recordPathFor(root, datasetType, proposalId);
  const recorded = (datasetType) => (hasSandbox(datasetType) ? recordedDatabase(recordPath(datasetType)) : null);
  const drop = async (datasetType) => {
    const database = recorded(datasetType);
    if (!database) return null;
    const { dropSandbox, openSandboxEnv } = await loadLazy(loadSandboxDb, import.meta.url, 'sandbox databases');
    const { sandbox } = openSandboxEnv({ root, datasetType });
    dropSandbox({ sandbox, database, proposalId, exec });
    return database;
  };
  return { applies: hasSandbox, workArea, recordPath, recorded, drop };
}
