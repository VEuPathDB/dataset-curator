import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { inspectImage } from '../genome/trial/gus.js';
import { sandboxFiles, sandboxGusConfigText, serviceFileText, removeSandboxFiles, withServicePort, writePrivateFile } from './sandbox-files.js';
import { scramSha256Verifier } from './scram.js';
import { defaultExec, failureOutput } from './tools/exec.js';
import { ENV_FILENAME, readEnvJson } from './validation-env.js';
import { typeDirOf } from './validation-workspace.js';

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

export function openSandboxEnv({ root, datasetType }) {
  const t = typeDirOf(root, datasetType);
  if (t.error) throw new Error(t.error);
  const env = readEnvJson(t.typeDir);
  if (env.error) throw new Error(env.error);
  const envPath = join(t.typeDir, ENV_FILENAME);
  if (!env.values.sandbox) throw new Error(`${envPath} has no "sandbox" block; add { "image", "templateImage" }`);
  return { typeDir: t.typeDir, sandbox: env.values.sandbox };
}

export const TEMPLATE_LABEL = 'org.veupathdb.isf-template.';
const TEMPLATE_LABEL_NAMES = ['database', 'login', 'gusUser', 'project'];
const REBUILD_TEMPLATE = 'rebuild it with scripts/isf-template/buildIsfTemplateImage.bash';

export function templateImageInfo(ref, { exec }) {
  const info = inspectImage(ref, { exec });
  if (!info) throw new Error(`Docker image ${ref} not found; build it with scripts/isf-template/buildIsfTemplateImage.bash, or fix "sandbox.templateImage" in env.json`);
  const values = {};
  for (const name of TEMPLATE_LABEL_NAMES) {
    values[name] = info.labels[`${TEMPLATE_LABEL}${name}`];
    if (!values[name]) throw new Error(`Docker image ${ref} has no label ${TEMPLATE_LABEL}${name}; ${REBUILD_TEMPLATE}`);
  }
  if (['gus_r', 'gus_w'].includes(values.login)) {
    throw new Error(`Docker image ${ref} labels its login as ${values.login}; the login must be its own role, not gus_r or gus_w; ${REBUILD_TEMPLATE}`);
  }
  return { id: info.id, ...values };
}

export const SANDBOX_LABEL = 'org.veupathdb.curator.';
const POSTGRES_PORT = '5432/tcp';
const POLL_MS = 1000;
const LOG_LINES = 20;
const PASSWORD_FAILED = "setting the sandbox login's password failed";
const NOT_READY_HINT = "check Docker's free memory and disk, then run again";
const PSQL = ['psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres'];

const defaultPassword = () => randomBytes(24).toString('base64url');
const defaultSleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function sandboxError(problem, hint) {
  return Object.assign(new Error(hint ? `${problem}; ${hint}` : problem), { problem }, hint ? { hint } : {});
}

const dockerMissing = () => sandboxError('docker is not on PATH', 'install Docker or put it on PATH');

function docker(exec, args, action, opts) {
  try {
    return exec('docker', args, opts);
  } catch (e) {
    if (e.code === 'ENOENT') throw dockerMissing();
    throw sandboxError(`${action} failed: ${failureOutput(e)}`);
  }
}

function inspectContainer(exec, container) {
  let out;
  try {
    out = exec('docker', ['inspect', '--type', 'container', container]);
  } catch (e) {
    if (e.code === 'ENOENT') throw dockerMissing();
    if (/No such (container|object)/i.test(failureOutput(e))) return null;
    throw sandboxError(`inspection of sandbox ${container} failed: ${failureOutput(e)}`);
  }
  const [info] = JSON.parse(out);
  return { labels: info.Config?.Labels ?? {}, status: info.State?.Status };
}

const isProposals = (labels, proposalId) => labels[`${SANDBOX_LABEL}sandbox`] === '1' && labels[`${SANDBOX_LABEL}proposalId`] === proposalId;
const notOurs = (container) => sandboxError(`container ${container} exists and is not this proposal's sandbox`, 'remove or rename it');
const removeContainer = (exec, container) => docker(exec, ['rm', '-f', '-v', container], `removal of sandbox ${container}`);

/** docker logs replays the container's stderr on stderr, so both streams go to one file. */
function lastLogLines(exec, container) {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-logs-'));
  const path = join(dir, 'logs');
  const fd = openSync(path, 'w');
  try {
    exec('docker', ['logs', '--tail', String(LOG_LINES), container], { stdio: ['ignore', fd, fd] });
    return readFileSync(path, 'utf8').trimEnd();
  } catch (e) {
    return `(docker logs failed: ${failureOutput(e)})`;
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
}

function notReady(exec, container, why) {
  const problem = `sandbox ${container} was not ready${why}; its last log lines:\n${lastLogLines(exec, container)}`;
  return Object.assign(new Error(`${problem}\n${NOT_READY_HINT}`), { problem, hint: NOT_READY_HINT });
}

function waitUntilReady({ exec, container, database, sleep, readyTimeoutMs }) {
  for (let waited = 0; ; waited += POLL_MS) {
    try {
      exec('docker', ['exec', container, 'pg_isready', '-U', 'postgres', '-d', database]);
      return;
    } catch (e) {
      if (e.code === 'ENOENT') throw dockerMissing();
      const status = String(docker(exec, ['inspect', '--type', 'container', '-f', '{{.State.Status}}', container], `inspection of sandbox ${container}`)).trim();
      if (status !== 'running') throw notReady(exec, container, `: it is ${status}`);
      if (waited >= readyTimeoutMs) throw notReady(exec, container, ` within ${readyTimeoutMs / 1000} s`);
    }
    sleep(POLL_MS);
  }
}

function publishedPort(exec, container) {
  const out = String(docker(exec, ['port', container, POSTGRES_PORT], `port lookup of sandbox ${container}`)).trim();
  const match = /^127\.0\.0\.1:(\d+)$/.exec(out);
  if (!match) {
    throw sandboxError(`sandbox ${container} publishes ${POSTGRES_PORT} as "${out}", not one 127.0.0.1 port`, 'remove it with sandbox.js drop and run again');
  }
  return Number(match[1]);
}

function setPassword(exec, container, login, password) {
  const verifier = scramSha256Verifier(password);
  const input = `SET pg_stat_statements.track_utility = off;\nALTER ROLE "${login.replaceAll('"', '""')}" PASSWORD '${verifier}';\n`;
  try {
    exec('docker', ['exec', '-i', container, ...PSQL, '-d', 'postgres'], { input, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e) {
    if (e.code === 'ENOENT') throw dockerMissing();
    throw sandboxError(PASSWORD_FAILED);
  }
}

const GROUP_QUERY = 'SELECT g.name FROM core.usergroup ug JOIN core.userinfo u ON u.user_id = ug.user_id '
  + "JOIN core.groupinfo g ON g.group_id = ug.group_id WHERE u.login = :'u' ORDER BY g.name\n";
const GROUP_HINT = 'rebuild the template image with a user that does';

/** psql interpolates :'u' only in stdin, not in -c. */
function templateUserGroup(exec, container, database, gusUser) {
  const out = docker(exec, ['exec', '-i', container, 'psql', '-X', '-tA', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', database, '-v', `u=${gusUser}`],
    `reading the group of template user ${gusUser} in sandbox ${container}`, { input: GROUP_QUERY, stdio: ['pipe', 'pipe', 'pipe'] });
  const groups = String(out).split('\n').filter(Boolean);
  if (groups.length === 0) throw sandboxError(`template user ${gusUser} belongs to no group in core.usergroup`, GROUP_HINT);
  if (groups.length > 1) throw sandboxError(`template user ${gusUser} belongs to several groups (${groups.join(', ')})`, GROUP_HINT);
  return groups[0];
}

export function ensureSandbox({
  typeDir, sandbox, proposalId, user = userInfo().username, host = hostname(), exec = defaultExec,
  now = () => new Date().toISOString(), newPassword = defaultPassword, sleep = defaultSleep, readyTimeoutMs = 120000,
}) {
  const container = sandboxName(user, proposalId);
  const files = sandboxFiles(typeDir, proposalId);
  const template = templateImageInfo(sandbox.templateImage, { exec });
  const existing = inspectContainer(exec, container);
  if (existing && !isProposals(existing.labels, proposalId)) throw notOurs(container);
  if (existing) removeContainer(exec, container);

  const createdAt = now();
  const labels = { sandbox: '1', proposalId, user, createdAt, templateImage: template.id };
  docker(exec, [
    'run', '-d', '--pull', 'never', '--name', container,
    ...Object.entries(labels).flatMap(([k, v]) => ['--label', `${SANDBOX_LABEL}${k}=${v}`]),
    '-p', '127.0.0.1::5432', '--shm-size', '1g', template.id,
  ], `creation of sandbox ${container}`);

  try {
    const { database, login } = template;
    waitUntilReady({ exec, container, database, sleep, readyTimeoutMs });
    const password = newPassword();
    setPassword(exec, container, login, password);
    docker(exec, ['exec', container, ...PSQL, '-d', database, '-c', 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements'],
      `creating the extension of sandbox ${container}`);
    const group = templateUserGroup(exec, container, database, template.gusUser);
    const port = publishedPort(exec, container);
    writePrivateFile(files.gusConfig, sandboxGusConfigText({ service: container, login, password, gusUser: template.gusUser, group, project: template.project }));
    writePrivateFile(files.serviceFile, serviceFileText({ service: container, port, database, login }));
    return {
      container, host, database, templateImage: template.id, templateImageRef: sandbox.templateImage, createdAt,
      files: { serviceFile: files.serviceFile, gusConfig: files.gusConfig }, port, login,
    };
  } catch (e) {
    try { removeContainer(exec, container); } catch { /* the original failure matters more */ }
    try {
      removeSandboxFiles(typeDir, proposalId);
    } catch (cleanup) {
      const also = `; also could not remove ${files.dir}: ${cleanup.code ?? cleanup.message}`;
      e.message += also;
      if (e.problem) e.problem += also;
    }
    throw e;
  }
}

/** Docker merges the template image's labels into the container's. */
function containerTemplateLabel(labels, container, name) {
  const value = labels[`${TEMPLATE_LABEL}${name}`];
  if (!value) throw sandboxError(`sandbox ${container} has no label ${TEMPLATE_LABEL}${name}`, 'remove it with sandbox.js drop and run trial again');
  return value;
}

/** gus.config alone holds the password, so only its loss is unrecoverable; a lost service file is written again. */
export function connectSandbox({ typeDir, proposalId, container, exec = defaultExec, sleep = defaultSleep, readyTimeoutMs = 120000 }) {
  const files = sandboxFiles(typeDir, proposalId);
  const existing = inspectContainer(exec, container);
  if (!existing) return { missing: 'container' };
  if (!isProposals(existing.labels, proposalId)) throw notOurs(container);
  if (!existsSync(files.gusConfig)) return { missing: 'gusConfig' };
  const database = containerTemplateLabel(existing.labels, container, 'database');
  const login = containerTemplateLabel(existing.labels, container, 'login');
  const started = existing.status === 'running' ? null : existing.status ?? 'stopped';
  if (started) {
    docker(exec, ['start', container], `start of sandbox ${container}`);
    waitUntilReady({ exec, container, database, sleep, readyTimeoutMs });
  }
  const port = publishedPort(exec, container);
  const text = existsSync(files.serviceFile)
    ? withServicePort(readFileSync(files.serviceFile, 'utf8'), port)
    : serviceFileText({ service: container, port, database, login });
  writePrivateFile(files.serviceFile, text);
  return { port, files: { serviceFile: files.serviceFile, gusConfig: files.gusConfig }, started, login, database };
}

export function dropSandbox({ container, proposalId, exec = defaultExec }) {
  const dropHint = (id) => `use sandbox.js drop ${id} for that proposal`;
  if (!isSandboxName(container)) throw sandboxError(`Refusing to remove ${container}: it is not a sandbox name`, dropHint(proposalId));
  const existing = inspectContainer(exec, container);
  if (!existing) return 'absent';
  if (!isProposals(existing.labels, proposalId)) {
    const owner = existing.labels[`${SANDBOX_LABEL}proposalId`];
    throw sandboxError(`Refusing to remove ${container}: it is ${owner ? `proposal ${owner}'s sandbox` : 'not a sandbox'}, not ${proposalId}'s`,
      dropHint(owner ?? proposalId));
  }
  removeContainer(exec, container);
  return 'removed';
}

/**
 * Removes the proposal's container, then its sandbox/ files; dropSandbox's result. When only the files cannot go, the error
 * carries containerResult, so a caller does not report the container as kept.
 */
export function disposeSandbox({ typeDir, proposalId, container, exec = defaultExec }) {
  const result = dropSandbox({ container, proposalId, exec });
  try {
    removeSandboxFiles(typeDir, proposalId);
  } catch (e) {
    const done = result === 'removed' ? `removed sandbox ${container}` : `sandbox ${container} was already gone`;
    const { dir } = sandboxFiles(typeDir, proposalId);
    throw Object.assign(sandboxError(`${done}, but could not remove ${dir}: ${e.code ?? e.message}`, 'delete it by hand'), { containerResult: result });
  }
  return result;
}

export { removeSandboxFiles };

/** A container removed between `ps` and `inspect` fails the whole batch; then inspect one at a time and skip the gone. */
function inspectListed(exec, ids) {
  try {
    return JSON.parse(exec('docker', ['inspect', ...ids]));
  } catch (e) {
    if (e.code === 'ENOENT') throw dockerMissing();
    if (!/No such/i.test(failureOutput(e))) throw sandboxError(`inspection of sandboxes failed: ${failureOutput(e)}`);
  }
  return ids.flatMap((id) => {
    try {
      return JSON.parse(exec('docker', ['inspect', id]));
    } catch (e) {
      if (e.code === 'ENOENT') throw dockerMissing();
      if (/No such/i.test(failureOutput(e))) return [];
      throw sandboxError(`inspection of sandbox ${id} failed: ${failureOutput(e)}`);
    }
  });
}

export function listSandboxes({ user = userInfo().username, allUsers = false, exec = defaultExec }) {
  const ids = String(docker(exec, ['ps', '-a', '-q', '--filter', `label=${SANDBOX_LABEL}sandbox=1`], 'listing of sandboxes')).split('\n').filter(Boolean);
  if (ids.length === 0) return [];
  const all = inspectListed(exec, ids).map((info) => {
    const label = (k) => info.Config?.Labels?.[`${SANDBOX_LABEL}${k}`];
    return {
      container: info.Name.replace(/^\//, ''), proposalId: label('proposalId'), user: label('user'),
      createdAt: label('createdAt'), templateImage: label('templateImage'), state: info.State?.Status,
    };
  });
  return allUsers ? all : all.filter((s) => s.user === user);
}
