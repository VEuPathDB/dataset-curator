import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const MAX_NAME_LENGTH = 63;
const SANDBOX_NAME = /^[a-z][a-z0-9_]*_sbx_[a-z0-9_]*_[0-9a-f]{8}$/;

function clean(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
}

export function sandboxName(user, proposalId) {
  let owner = clean(user);
  if (owner === '' || /^[0-9]/.test(owner)) owner = `u${owner}`;
  const hash = createHash('sha256').update(String(proposalId)).digest('hex').slice(0, 8);
  const fixed = `${owner}_sbx_`.length + `_${hash}`.length;
  if (fixed > MAX_NAME_LENGTH) {
    throw new Error(`Sandbox user prefix is ${owner.length} characters; the name limit is ${MAX_NAME_LENGTH} bytes`);
  }
  const id = clean(proposalId).slice(0, MAX_NAME_LENGTH - fixed);
  const name = `${owner}_sbx_${id}_${hash}`;
  if (!isSandboxName(name)) throw new Error(`Cannot build a valid sandbox name (${name.length} bytes)`);
  return name;
}

export function isSandboxName(name) {
  return typeof name === 'string' && name.length <= MAX_NAME_LENGTH && SANDBOX_NAME.test(name);
}

export function sandboxGusConfigText(templateText, database, sourcePath) {
  const lines = templateText.split('\n');
  const matches = lines.flatMap((line, i) => (/^\s*dbiDsn\s*=/.test(line) ? [i] : []));
  if (matches.length === 0) throw new Error(`${sourcePath}: no dbiDsn line`);
  if (matches.length > 1) throw new Error(`${sourcePath}: more than one dbiDsn line`);
  const i = matches[0];
  if (!/dbname=/.test(lines[i])) throw new Error(`${sourcePath}: dbiDsn has no dbname=`);
  lines[i] = lines[i].replace(/(dbname=)[^;]*/, () => `dbname=${database}`);
  return lines.join('\n');
}

export function sandboxGusConfigPath(typeDir, proposalId) {
  return join(typeDir, 'proposals', proposalId, 'sandbox', 'gus.config');
}

export function writeSandboxGusConfig(sourcePath, destPath, database) {
  const text = sandboxGusConfigText(readFileSync(sourcePath, 'utf8'), database, sourcePath);
  mkdirSync(dirname(destPath), { recursive: true });
  const temp = `${destPath}.tmp-${process.pid}`;
  try {
    writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
    renameSync(temp, destPath);
  } finally {
    rmSync(temp, { force: true });
  }
}
