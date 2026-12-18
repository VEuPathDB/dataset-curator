import { existsSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { hasSandbox } from './meta.js';
import { loadLazy } from './lazy.js';
import { typeDirOf, workAreaOf } from '../lib/validation-workspace.js';

// Literal path, so only a skill that carries sandbox-db reaches it; the others get a plain error.
const loadSandboxDb = () => import('../lib/sandbox-db.js');

const CONTAINER_SCHEMA_VERSION = 4;

function typeDirFor(root, datasetType) {
  const t = typeDirOf(root, datasetType);
  if (t.error) throw new Error(t.error);
  return t.typeDir;
}

const workAreaFor = (root, datasetType, proposalId) => workAreaOf(typeDirFor(root, datasetType), proposalId);

const recordPathFor = (root, datasetType, proposalId) => join(workAreaFor(root, datasetType, proposalId), 'trial', 'trial.json');

/**
 * Reads the type-agnostic part of trial/trial.json; the genome trial record schema is not imported.
 * Returns null, { container, host }, or { legacy: true, database } for a record from server sandboxes.
 */
function recordedSandbox(file) {
  if (!existsSync(file)) return null;
  let record;
  try { record = JSON.parse(readFileSync(file, 'utf-8')); } catch (e) { throw new Error(`${file} is not valid JSON: ${e.message}`); }
  if (record === null || typeof record !== 'object' || Array.isArray(record)) throw new Error(`${file} is not a trial record: expected a JSON object`);
  if (typeof record.schemaVersion === 'number' && record.schemaVersion < CONTAINER_SCHEMA_VERSION) {
    const database = record.sandbox?.database;
    return { legacy: true, database: typeof database === 'string' ? database : null };
  }
  const container = record.sandbox?.container;
  const host = record.sandbox?.host;
  return typeof container === 'string' && typeof host === 'string' ? { container, host } : null;
}

/**
 * drop resolves to null for a type without a sandbox, else one of
 * { container, result: 'removed' | 'absent' }, { container, host, result: 'elsewhere' } (another machine's; nothing removed),
 * { database, result: 'legacy' } (a server sandbox, not dropped), { database: null, result: 'unrecorded', recordPath }
 * or { database: null, result: 'noWorkspace', typeDir, proposalId }. removed, absent and legacy also delete proposals/<id>/sandbox/.
 */
export function sandboxDisposal({ root, proposalId, exec, host = hostname() }) {
  const workArea = (datasetType) => workAreaFor(root, datasetType, proposalId);
  const recordPath = (datasetType) => recordPathFor(root, datasetType, proposalId);
  const sandboxOf = (datasetType) => (hasSandbox(datasetType) ? recordedSandbox(recordPath(datasetType)) : null);
  const recorded = (datasetType) => {
    const sandbox = sandboxOf(datasetType);
    return sandbox?.legacy ? sandbox.database : sandbox?.container ?? null;
  };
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
    const sandbox = sandboxOf(datasetType);
    if (!sandbox) return { database: null, result: 'unrecorded', recordPath: recordPath(datasetType) };
    if (!sandbox.legacy && sandbox.host !== host) return { container: sandbox.container, host: sandbox.host, result: 'elsewhere' };
    const { disposeSandbox, removeSandboxFiles } = await loadLazy(loadSandboxDb, import.meta.url, 'sandboxes');
    if (sandbox.legacy) {
      removeSandboxFiles(typeDir, proposalId);
      return { database: sandbox.database, result: 'legacy' };
    }
    const { container } = sandbox;
    return { container, result: disposeSandbox({ typeDir, proposalId, container, exec }) };
  };
  return { applies: hasSandbox, workArea, recordPath, recorded, assertWorkspace, drop };
}

/** What mark-ready and request-revision print for a drop: a stdout line, or a note. */
export function describeSandboxDrop(drop) {
  if (!drop) return null;
  if (drop.result === 'removed') return { line: `Removed sandbox: ${drop.container}` };
  if (drop.result === 'absent') return { line: `Sandbox ${drop.container} was already gone` };
  if (drop.result === 'elsewhere') return { note: `sandbox ${drop.container} is on host ${drop.host}; run trial --undo on ${drop.host}, or drop it there with sandbox.js drop` };
  if (drop.result === 'legacy') {
    return { note: drop.database ? `server sandbox ${drop.database} was not dropped: drop it by hand` : 'no server sandbox recorded; nothing dropped' };
  }
  if (drop.result === 'noWorkspace') return { note: `no workspace for ${drop.proposalId} under ${drop.typeDir}; no sandbox to drop` };
  return { note: `no trial record at ${drop.recordPath}; no sandbox dropped` };
}
