import { writeSync } from 'node:fs';

export const FAKE_TEMPLATE_REF = 'isf-template:latest';
export const FAKE_TEMPLATE_ID = `sha256:${'ab'.repeat(32)}`;
export const FAKE_TEMPLATE_LABELS = {
  'org.veupathdb.isf-template.database': 'unidb_template',
  'org.veupathdb.isf-template.login': 'isf_login',
  'org.veupathdb.isf-template.gusUser': 'gus_user',
  'org.veupathdb.isf-template.project': 'PlasmoDB',
};
const FIRST_PORT = 49153;

const failure = (stderr, status = 1) => Object.assign(new Error(`Command failed: ${stderr}`), { status, stdout: '', stderr });

/**
 * A fake `exec` that answers the docker commands sandbox-db.js issues.
 * containers: name -> { labels, status, port, database, roles }, seeded into state.containers.
 * templateImage: { ref, inspect } where inspect is one `docker image inspect` entry.
 * exitOnRun: a container stops as soon as it is run, as when its server fails to start.
 * groups: the names the template's core.usergroup query returns for the GUS user.
 * fail(args, opts): return an error to throw it instead of answering.
 */
export function fakeContainers({
  containers = {},
  templateImage = { ref: FAKE_TEMPLATE_REF, inspect: { Id: FAKE_TEMPLATE_ID, Config: { Env: [], Labels: FAKE_TEMPLATE_LABELS } } },
  neverReady = false,
  exitOnRun = false,
  portOutput,
  logs = '',
  groups = ['UniDB'],
  fail,
} = {}) {
  let nextPort = FIRST_PORT;
  const state = { containers: {} };
  for (const [name, c] of Object.entries(containers)) {
    state.containers[name] = { labels: {}, status: 'running', port: nextPort++, database: 'unidb_template', roles: {}, ...c };
  }
  const calls = [];
  const imageFor = (ref) => ([templateImage.ref, templateImage.inspect.Id].includes(ref) ? templateImage.inspect : null);
  const running = (name) => {
    const c = state.containers[name];
    if (!c) throw failure(`Error response from daemon: No such container: ${name}`);
    if (c.status !== 'running') throw failure(`Error response from daemon: container ${name} is not running`);
    return c;
  };
  const inspectEntry = (name) => ({ Id: `id-${name}`, Name: `/${name}`, Config: { Labels: state.containers[name].labels }, State: { Status: state.containers[name].status } });

  const commands = {
    run(args) {
      const flags = { labels: {} };
      let i = 0;
      while (args[i].startsWith('-')) {
        const flag = args[i];
        if (flag === '-d') { i += 1; continue; }
        const value = args[i + 1];
        if (flag === '--label') {
          const eq = value.indexOf('=');
          flags.labels[value.slice(0, eq)] = value.slice(eq + 1);
        } else {
          flags[flag] = value;
        }
        i += 2;
      }
      const image = imageFor(args[i]);
      if (!image) throw failure(`Unable to find image '${args[i]}' locally`, 125);
      const name = flags['--name'];
      if (state.containers[name]) throw failure(`docker: Error response from daemon: Conflict. The container name "/${name}" is already in use`, 125);
      state.containers[name] = {
        labels: { ...image.Config.Labels, ...flags.labels },
        status: exitOnRun ? 'exited' : 'running',
        port: nextPort++,
        database: image.Config.Labels['org.veupathdb.isf-template.database'],
        roles: {},
      };
      return `id-${name}\n`;
    },
    exec(args, opts) {
      const rest = args[0] === '-i' ? args.slice(1) : args;
      const [name, tool] = rest;
      const c = running(name);
      if (tool === 'pg_isready') {
        if (neverReady) throw Object.assign(failure(''), { status: 2, stdout: '/var/run/postgresql:5432 - no response\n' });
        return '/var/run/postgresql:5432 - accepting connections\n';
      }
      if (/core\.usergroup/.test(opts?.input ?? '')) return groups.map((g) => `${g}\n`).join('');
      const alter = /ALTER ROLE "([^"]+)" PASSWORD '([^']+)'/.exec(opts?.input ?? '');
      if (alter) c.roles[alter[1]] = alter[2];
      return '';
    },
    port([name]) {
      const c = running(name);
      if (portOutput !== undefined) return typeof portOutput === 'function' ? portOutput(name, c) : portOutput;
      return `127.0.0.1:${c.port}\n`;
    },
    ps(args) {
      const [key, value] = args[args.indexOf('--filter') + 1].replace(/^label=/, '').split('=');
      return Object.entries(state.containers).filter(([, c]) => c.labels[key] === value).map(([name]) => `id-${name}\n`).join('');
    },
    inspect(args) {
      const flagged = new Set(['--type', '-f']);
      const names = args.filter((a, i) => !flagged.has(a) && !flagged.has(args[i - 1])).map((a) => a.replace(/^id-/, ''));
      const missing = names.filter((n) => !state.containers[n]);
      if (missing.length) throw failure(missing.map((n) => `Error: No such container: ${n}`).join('\n'));
      if (args.includes('-f')) return names.map((n) => `${state.containers[n].status}\n`).join('');
      return JSON.stringify(names.map(inspectEntry));
    },
    start([name]) {
      const c = state.containers[name];
      if (!c) throw failure(`Error response from daemon: No such container: ${name}`);
      c.status = 'running';
      c.port = nextPort++;
      return `${name}\n`;
    },
    rm(args) {
      for (const name of args.filter((a) => !a.startsWith('-'))) delete state.containers[name];
      return '';
    },
    image(args) {
      const ref = args.at(-1);
      const image = imageFor(ref);
      if (!image) throw failure(`Error: No such image: ${ref}`);
      return JSON.stringify([image]);
    },
    logs(args, opts) {
      if (!state.containers[args.at(-1)]) throw failure(`Error: No such container: ${args.at(-1)}`);
      if (typeof opts?.stdio?.[1] === 'number') {
        writeSync(opts.stdio[1], logs);
        return null;
      }
      return logs;
    },
  };

  const exec = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (cmd !== 'docker') throw new Error(`fake exec: unexpected command ${cmd}`);
    const error = fail?.(args, opts);
    if (error) throw error;
    const handler = commands[args[0]];
    if (!handler) throw new Error(`fake exec: unexpected docker ${args[0]}`);
    return handler(args.slice(1), opts);
  };
  return { exec, calls, state };
}
