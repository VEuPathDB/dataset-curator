import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bindMount, hostUser, inspectImage } from '../genome/trial/gus.js';
import { defaultExec } from './tools/exec.js';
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

const configTextFor = (sourcePath, database) => sandboxGusConfigText(readFileSync(sourcePath, 'utf8'), database, sourcePath);

export function writeSandboxGusConfig(sourcePath, destPath, database) {
  writeConfigText(configTextFor(sourcePath, database), destPath);
}

function writeConfigText(text, destPath) {
  mkdirSync(dirname(destPath), { recursive: true });
  const temp = `${destPath}.tmp-${process.pid}`;
  try {
    writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
    renameSync(temp, destPath);
  } finally {
    rmSync(temp, { force: true });
  }
}

export const SANDBOX_ADMIN_SCRIPT = fileURLToPath(new URL('./tools/sandboxAdmin.pl', import.meta.url));
export const SANDBOX_ADMIN_MOUNT = '/opt/curator/sandboxAdmin.pl';
const REFUSED = "the database refused the connection; check the sandbox gus.config's server and login";
const NO_CONTAINER = 'docker could not start the sandbox admin container; check sandbox.image and sandbox.gusConfig';
// docker run exits 125 when the daemon refuses the run, 126/127 when the command cannot be invoked or found.
const DOCKER_FAILURES = new Set([125, 126, 127]);
const ADMIN_PREFIX = 'sandboxAdmin: ';
const HINTS = [
  [/open session\(s\)/, 'close its sessions (psql, DBeaver, a running load) and run again'],
  [/session\(s\) connected to/, 'close those sessions and run again'],
  [/permission denied to create database/, 'set "sandbox.role" in env.json to a role with CREATEDB that the gus.config login is a member of'],
];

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

function adminContext(sandbox, exec) {
  const info = inspectImage(sandbox.image, { exec });
  if (!info) throw new Error(`Docker image ${sandbox.image} not found; build or load it, or fix "sandbox.image" in env.json`);
  if (!info.gusHome) throw new Error(`Docker image ${sandbox.image} sets no GUS_HOME`);
  return { sandbox, gusHome: info.gusHome, exec };
}

/** Only `sandboxAdmin:` lines leave a failure: anything else (a DBI message) could hold the dsn or login. */
function runAdmin({ sandbox, gusHome, exec }, action, ...args) {
  const dockerArgs = [
    'run', '--rm', '--pull', 'never', '--network', 'host', '-u', hostUser(), '-e', 'HOME=/tmp',
    '--mount', bindMount(sandbox.gusConfig, `${gusHome}/config/gus.config`, { readonly: true }),
    '--mount', bindMount(SANDBOX_ADMIN_SCRIPT, SANDBOX_ADMIN_MOUNT, { readonly: true }),
    sandbox.image, 'perl', SANDBOX_ADMIN_MOUNT, action, ...args,
  ];
  try {
    return exec('docker', dockerArgs);
  } catch (e) {
    if (e.code === 'ENOENT') throw new Error('docker is not on PATH; install Docker or put it on PATH');
    const lines = String(e.stderr ?? '').split('\n').filter((line) => line.startsWith(ADMIN_PREFIX)).map((line) => line.slice(ADMIN_PREFIX.length));
    const reason = lines.length ? lines.join('; ') : DOCKER_FAILURES.has(e.status) ? NO_CONTAINER : REFUSED;
    const problem = `sandbox ${action} failed: ${reason}`;
    const hint = HINTS.find(([pattern]) => pattern.test(reason))?.[1];
    throw Object.assign(new Error(hint ? `${problem}; ${hint}` : problem), hint ? { problem, hint } : {});
  }
}

const roleArg = (sandbox) => (sandbox.role ? [sandbox.role] : []);

function parseList(stdout) {
  return stdout.split('\n').filter(Boolean).map((line) => {
    const tab = line.indexOf('\t');
    const comment = JSON.parse(line.slice(tab + 1));
    return { database: line.slice(0, tab), proposalId: comment.proposalId, user: comment.user, createdAt: comment.createdAt };
  });
}

function dropIn(ctx, database, proposalId) {
  if (!isSandboxName(database)) throw new Error(`Refusing to drop ${database}: it is not a sandbox name`);
  const out = runAdmin(ctx, 'drop', database, proposalId, ...roleArg(ctx.sandbox)).trim();
  if (out !== 'dropped' && out !== 'absent') throw new Error(`sandbox drop of ${database} printed unexpected output`);
  return out;
}

function checkTemplate(ctx) {
  const { template } = ctx.sandbox;
  const flag = runAdmin(ctx, 'istemplate', template).trim();
  if (flag === 'missing') throw new Error(`Template database ${template} does not exist on the sandbox server; fix "sandbox.template" in env.json`);
  if (flag === 'f') {
    throw new Error(`Template database ${template} cannot be copied: its IS_TEMPLATE flag is off; ask someone with the rights to run ALTER DATABASE ${template} IS_TEMPLATE true`);
  }
  if (flag !== 't') throw new Error(`sandbox istemplate of ${template} printed unexpected output`);
}

export function ensureSandbox({ typeDir, sandbox, proposalId, fresh, user = userInfo().username, exec = defaultExec, now = () => new Date().toISOString() }) {
  const database = sandboxName(user, proposalId);
  const gusConfig = sandboxGusConfigPath(typeDir, proposalId);
  const configText = configTextFor(sandbox.gusConfig, database);
  const ctx = adminContext(sandbox, exec);
  const done = (createdAt, created) => {
    writeConfigText(configText, gusConfig);
    return { database, gusConfig, template: sandbox.template, createdAt, created };
  };

  if (!fresh) {
    const existing = parseList(runAdmin(ctx, 'list')).find((s) => s.database === database);
    if (existing && existing.proposalId !== proposalId) {
      throw new Error(`Sandbox ${database} belongs to proposal ${existing.proposalId}, not ${proposalId}`);
    }
    if (existing) return done(existing.createdAt, false);
  }
  checkTemplate(ctx);
  if (fresh) dropIn(ctx, database, proposalId);
  const createdAt = now();
  const comment = JSON.stringify({ curator: 'sandbox', proposalId, user, createdAt });
  runAdmin(ctx, 'create', database, sandbox.template, comment, ...roleArg(sandbox));
  return done(createdAt, true);
}

export function dropSandbox({ sandbox, database, proposalId, exec = defaultExec }) {
  if (!isSandboxName(database)) throw new Error(`Refusing to drop ${database}: it is not a sandbox name`);
  return dropIn(adminContext(sandbox, exec), database, proposalId);
}

export function listSandboxes({ sandbox, user = userInfo().username, allUsers = false, exec = defaultExec }) {
  const all = parseList(runAdmin(adminContext(sandbox, exec), 'list'));
  return allUsers ? all : all.filter((s) => s.user === user);
}
