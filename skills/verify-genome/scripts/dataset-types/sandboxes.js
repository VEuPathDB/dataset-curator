import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hasSandbox } from './meta.js';
import { loadLazy } from './lazy.js';
import { typeDirOf, workAreaOf } from '../lib/validation-workspace.js';

// Literal path, so only a skill that carries sandbox-db reaches it; the others get a plain error.
const loadSandboxDb = () => import('../lib/sandbox-db.js');

function typeDirFor(root, datasetType) {
  const t = typeDirOf(root, datasetType);
  if (t.error) throw new Error(t.error);
  return t.typeDir;
}

const workAreaFor = (root, datasetType, proposalId) => workAreaOf(typeDirFor(root, datasetType), proposalId);

const recordPathFor = (root, datasetType, proposalId) => join(workAreaFor(root, datasetType, proposalId), 'trial', 'trial.json');

/** Reads the type-agnostic part of trial/trial.json; the genome trial record schema is not imported. */
function recordedDatabase(file) {
  if (!existsSync(file)) return null;
  let record;
  try { record = JSON.parse(readFileSync(file, 'utf-8')); } catch (e) { throw new Error(`${file} is not valid JSON: ${e.message}`); }
  if (record === null || typeof record !== 'object' || Array.isArray(record)) throw new Error(`${file} is not a trial record: expected a JSON object`);
  return record.sandbox?.database ?? null;
}

/**
 * drop resolves to null for a type without a sandbox, else { database, result }: result is 'dropped',
 * 'absent' (already gone), 'unrecorded' (no trial record; recordPath) or 'noWorkspace' (no proposals/<id>/; typeDir).
 */
export function sandboxDisposal({ root, proposalId, exec }) {
  const workArea = (datasetType) => workAreaFor(root, datasetType, proposalId);
  const recordPath = (datasetType) => recordPathFor(root, datasetType, proposalId);
  const recorded = (datasetType) => (hasSandbox(datasetType) ? recordedDatabase(recordPath(datasetType)) : null);
  // A missing type directory is a wrong root; a missing proposals/<id>/ is normal after mark-ready.
  const assertWorkspace = (datasetType) => {
    if (!hasSandbox(datasetType)) return;
    const typeDir = typeDirFor(root, datasetType);
    if (!existsSync(typeDir)) throw new Error(`${typeDir} does not exist; check --workspace`);
  };
  const drop = async (datasetType) => {
    if (!hasSandbox(datasetType)) return null;
    const typeDir = typeDirFor(root, datasetType);
    if (!existsSync(join(typeDir, 'proposals', proposalId))) return { database: null, result: 'noWorkspace', typeDir, proposalId };
    if (existsSync(join(workArea(datasetType), 'trial', '.lock'))) {
      throw new Error(`a trial is running for ${proposalId} (trial/.lock); wait for it or remove a stale lock`);
    }
    const database = recorded(datasetType);
    if (!database) return { database: null, result: 'unrecorded', recordPath: recordPath(datasetType) };
    const { dropSandbox, openSandboxEnv } = await loadLazy(loadSandboxDb, import.meta.url, 'sandbox databases');
    const { sandbox } = openSandboxEnv({ root, datasetType });
    return { database, result: dropSandbox({ sandbox, database, proposalId, exec }) };
  };
  return { applies: hasSandbox, workArea, recordPath, recorded, assertWorkspace, drop };
}

/** What mark-ready and request-revision print for a drop: a stdout line, or a note. */
export function describeSandboxDrop(drop) {
  if (!drop) return null;
  if (drop.result === 'dropped') return { line: `Dropped sandbox: ${drop.database}` };
  if (drop.result === 'absent') return { line: `Sandbox ${drop.database} was already gone` };
  if (drop.result === 'noWorkspace') return { note: `no workspace for ${drop.proposalId} under ${drop.typeDir}; no sandbox to drop` };
  return { note: `no trial record at ${drop.recordPath}; no sandbox dropped` };
}
