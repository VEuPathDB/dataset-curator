import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  connectSandbox,
  disposeSandbox,
  dropSandbox,
  ensureSandbox,
  isSandboxName,
  listSandboxes,
  openSandboxEnv,
  SANDBOX_LABEL,
  sandboxName,
  TEMPLATE_LABEL,
  templateImageInfo,
} from '../shared/scripts/lib/sandbox-db.js';
import { sandboxFiles, sandboxGusConfigText, serviceFileText } from '../shared/scripts/lib/sandbox-files.js';
import { FAKE_TEMPLATE_ID, FAKE_TEMPLATE_LABELS, FAKE_TEMPLATE_REF, fakeContainers } from './sandbox-docker-fake.js';

describe('sandboxName', () => {
  it('matches the documented value', () => {
    assert.equal(sandboxName('jbrestel', 'GCA_000091225.2'), 'jbrestel_sbx_gca_000091225_2_c63a2779');
  });

  it('keeps ids that clean to the same text apart', () => {
    assert.equal(sandboxName('j', 'GCA_1.2'), 'j_sbx_gca_1_2_fe3385a9');
    assert.equal(sandboxName('j', 'GCA_1_2'), 'j_sbx_gca_1_2_2c1bff1c');
  });

  it('cleans the user', () => {
    assert.ok(sandboxName('J.Doe--x', 'A').startsWith('j_doe_x_sbx_a_'));
    assert.ok(sandboxName('9bob', 'A').startsWith('u9bob_sbx_'));
    assert.ok(sandboxName('', 'A').startsWith('u_sbx_'));
  });

  it('cuts only the id to fit 63 bytes', () => {
    const name = sandboxName('jbrestel', 'x'.repeat(100));
    assert.equal(name.length, 63);
    assert.ok(name.startsWith('jbrestel_sbx_'));
    assert.match(name, /_[0-9a-f]{8}$/);
    assert.equal(name.slice(-8), sandboxName('jbrestel', 'x'.repeat(100)).slice(-8));
  });

  it('throws when the user prefix alone exceeds the limit', () => {
    assert.throws(() => sandboxName('a'.repeat(60), 'x'), /60 characters.*63/);
  });

  it('always yields a valid sandbox name', () => {
    for (const [u, id] of [['jbrestel', 'A'], ['', ''], ['9', '!!!']]) {
      assert.ok(isSandboxName(sandboxName(u, id)), `${u}/${id}`);
    }
  });
});

describe('isSandboxName', () => {
  it('rejects other databases', () => {
    assert.equal(isSandboxName('unidb_rebuild02_isftest'), false);
    assert.equal(isSandboxName('x_sbx_a_ABCDEF12'), false);
    assert.equal(isSandboxName(`j_sbx_${'a'.repeat(60)}_abcdef12`), false);
  });
});

describe('openSandboxEnv', () => {
  const ENV = { schemaVersion: 2, repos: {}, executables: {} };
  const workspace = (env) => {
    const root = mkdtempSync(join(tmpdir(), 'sbx-root-'));
    const typeDir = join(root, 'annotated-genome-validation');
    mkdirSync(typeDir);
    writeFileSync(join(typeDir, 'env.json'), JSON.stringify(env));
    return { root, typeDir };
  };

  it('returns the type dir and sandbox block', () => {
    const sandbox = { image: 'gus_isf:local', templateImage: 'isf-template:rebuild02' };
    const { root, typeDir } = workspace({ ...ENV, sandbox });
    assert.deepEqual(openSandboxEnv({ root, datasetType: 'genome-assembly' }), { typeDir, sandbox });
  });

  it('names env.json and the new shape when there is no sandbox block', () => {
    const { root, typeDir } = workspace(ENV);
    assert.throws(() => openSandboxEnv({ root, datasetType: 'genome-assembly' }),
      (err) => err.message.includes(join(typeDir, 'env.json')) && err.message.includes('{ "image", "templateImage" }'));
  });
});

describe('templateImageInfo', () => {
  const labels = (over = {}) => ({
    [`${TEMPLATE_LABEL}database`]: 'unidb', [`${TEMPLATE_LABEL}login`]: 'isf_user',
    [`${TEMPLATE_LABEL}gusUser`]: 'gus_user', [`${TEMPLATE_LABEL}project`]: 'PlasmoDB', ...over,
  });
  const inspecting = (l) => () => JSON.stringify([{ Id: 'sha256:abc', Config: { Env: [], Labels: l } }]);
  const REBUILD = 'rebuild it with scripts/isf-template/buildIsfTemplateImage.bash';

  it('reads the four labels and the image id', () => {
    assert.deepEqual(templateImageInfo('tpl:1', { exec: inspecting(labels()) }),
      { id: 'sha256:abc', database: 'unidb', login: 'isf_user', gusUser: 'gus_user', project: 'PlasmoDB' });
  });

  it('refuses a missing image, naming the build script and env.json key', () => {
    const exec = () => { throw Object.assign(new Error('x'), { stderr: 'Error: No such image: tpl:1' }); };
    assert.throws(() => templateImageInfo('tpl:1', { exec }),
      { message: 'Docker image tpl:1 not found; build it with scripts/isf-template/buildIsfTemplateImage.bash, or fix "sandbox.templateImage" in env.json' });
  });

  for (const name of ['database', 'login', 'gusUser', 'project']) {
    it(`refuses an image without the ${name} label`, () => {
      const l = labels();
      delete l[`${TEMPLATE_LABEL}${name}`];
      assert.throws(() => templateImageInfo('tpl:1', { exec: inspecting(l) }),
        { message: `Docker image tpl:1 has no label ${TEMPLATE_LABEL}${name}; ${REBUILD}` });
    });
  }

  for (const login of ['gus_r', 'gus_w']) {
    it(`refuses the shared login ${login}`, () => {
      assert.throws(() => templateImageInfo('tpl:1', { exec: inspecting(labels({ [`${TEMPLATE_LABEL}login`]: login })) }),
        { message: `Docker image tpl:1 labels its login as ${login}; the login must be its own role, not gus_r or gus_w; ${REBUILD}` });
    });
  }
});

const PROPOSAL = 'GCA_000091225.2';
const USER = 'jbrestel';
const HOST = 'loader-host';
const CONTAINER = sandboxName(USER, PROPOSAL);
const NOW = () => '2026-12-01T00:00:00.000Z';
const PASSWORD = 'PASSWORD-SENTINEL-0123456789';
const SANDBOX = { image: 'gus_isf:local', templateImage: FAKE_TEMPLATE_REF };
const DATABASE = FAKE_TEMPLATE_LABELS[`${TEMPLATE_LABEL}database`];
const LOGIN = FAKE_TEMPLATE_LABELS[`${TEMPLATE_LABEL}login`];
const GUS_USER = FAKE_TEMPLATE_LABELS[`${TEMPLATE_LABEL}gusUser`];

const ourLabels = (over = {}) => ({
  ...FAKE_TEMPLATE_LABELS,
  [`${SANDBOX_LABEL}sandbox`]: '1',
  [`${SANDBOX_LABEL}proposalId`]: PROPOSAL,
  [`${SANDBOX_LABEL}user`]: USER,
  [`${SANDBOX_LABEL}createdAt`]: '2026-11-30T00:00:00.000Z',
  [`${SANDBOX_LABEL}templateImage`]: FAKE_TEMPLATE_ID,
  ...over,
});

const typeDirFor = () => mkdtempSync(join(tmpdir(), 'sbx-type-'));
const verbs = (calls) => calls.map(({ args }) => (args[0] === 'exec' ? `exec ${args.find((a) => ['pg_isready', 'psql'].includes(a))}` : args[0]));
const noSleep = () => {};

function ensure(fake, over = {}) {
  return ensureSandbox({
    typeDir: over.typeDir ?? typeDirFor(), sandbox: SANDBOX, proposalId: PROPOSAL, user: USER, host: HOST,
    exec: fake.exec, now: NOW, newPassword: () => PASSWORD, sleep: noSleep, ...over,
  });
}

describe('ensureSandbox', () => {
  it('runs a labelled loopback container from the template image id, sets the password and writes the files', () => {
    const fake = fakeContainers();
    const typeDir = typeDirFor();
    const result = ensure(fake, { typeDir });

    const run = fake.calls.find(({ args }) => args[0] === 'run').args;
    const labelArgs = run.flatMap((a, i) => (run[i - 1] === '--label' ? [a] : []));
    assert.deepEqual(labelArgs, [
      `${SANDBOX_LABEL}sandbox=1`,
      `${SANDBOX_LABEL}proposalId=${PROPOSAL}`,
      `${SANDBOX_LABEL}user=${USER}`,
      `${SANDBOX_LABEL}createdAt=${NOW()}`,
      `${SANDBOX_LABEL}templateImage=${FAKE_TEMPLATE_ID}`,
    ]);
    assert.deepEqual(run.slice(0, 6), ['run', '-d', '--pull', 'never', '--name', CONTAINER]);
    assert.deepEqual(run.slice(-5), ['-p', '127.0.0.1::5432', '--shm-size', '1g', FAKE_TEMPLATE_ID]);
    for (const flag of ['-e', '-v', '--mount', '--env', '--volume']) assert.ok(!run.includes(flag), flag);

    assert.deepEqual(verbs(fake.calls), ['image', 'inspect', 'run', 'exec pg_isready', 'exec psql', 'exec psql', 'exec psql', 'port']);
    const ready = fake.calls[3].args;
    assert.deepEqual(ready, ['exec', CONTAINER, 'pg_isready', '-U', 'postgres', '-d', DATABASE]);

    const password = fake.calls[4];
    assert.deepEqual(password.args, ['exec', '-i', CONTAINER, 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'postgres']);
    assert.match(password.opts.input, /^SET pg_stat_statements\.track_utility = off;\nALTER ROLE "isf_login" PASSWORD 'SCRAM-SHA-256\$4096:[^']+';\n$/);
    assert.ok(fake.state.containers[CONTAINER].roles[LOGIN].startsWith('SCRAM-SHA-256$4096:'));

    assert.deepEqual(fake.calls[5].args, ['exec', CONTAINER, 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', DATABASE,
      '-c', 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements']);
    const group = fake.calls[6];
    assert.deepEqual(group.args, ['exec', '-i', CONTAINER, 'psql', '-X', '-tA', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', DATABASE,
      '-v', `u=${GUS_USER}`]);
    assert.equal(group.opts.input, "SELECT g.name FROM core.usergroup ug JOIN core.userinfo u ON u.user_id = ug.user_id "
      + "JOIN core.groupinfo g ON g.group_id = ug.group_id WHERE u.login = :'u' ORDER BY g.name\n");
    assert.deepEqual(fake.calls[7].args, ['port', CONTAINER, '5432/tcp']);

    const files = sandboxFiles(typeDir, PROPOSAL);
    const port = fake.state.containers[CONTAINER].port;
    assert.deepEqual(result, {
      container: CONTAINER, host: HOST, database: DATABASE, templateImage: FAKE_TEMPLATE_ID, templateImageRef: FAKE_TEMPLATE_REF,
      createdAt: NOW(), files: { serviceFile: files.serviceFile, gusConfig: files.gusConfig }, port, login: LOGIN,
    });
    assert.equal(readFileSync(files.serviceFile, 'utf8'),
      serviceFileText({ service: CONTAINER, port, database: DATABASE, login: LOGIN }));
    assert.equal(statSync(files.serviceFile).mode & 0o777, 0o600);
    assert.ok(!readFileSync(files.serviceFile, 'utf8').includes(PASSWORD));
    assert.equal(readFileSync(files.gusConfig, 'utf8'), sandboxGusConfigText({
      service: CONTAINER, login: LOGIN, password: PASSWORD, gusUser: GUS_USER, group: 'UniDB',
      project: FAKE_TEMPLATE_LABELS[`${TEMPLATE_LABEL}project`],
    }));
    assert.match(readFileSync(files.gusConfig, 'utf8'), /^group=UniDB$/m);
    assert.equal(statSync(files.gusConfig).mode & 0o777, 0o600);
  });

  it('never passes the password to docker, only its verifier', () => {
    const fake = fakeContainers();
    ensure(fake);
    for (const { args, opts } of fake.calls) {
      assert.ok(!JSON.stringify(args).includes(PASSWORD));
      assert.ok(!String(opts?.input ?? '').includes(PASSWORD));
    }
  });

  it('polls readiness every second until it is ready', () => {
    let attempts = 0;
    const fake = fakeContainers({ fail: (args) => (args.includes('pg_isready') && ++attempts < 3 ? Object.assign(new Error('x'), { status: 2 }) : null) });
    const sleeps = [];
    ensure(fake, { sleep: (ms) => sleeps.push(ms) });
    assert.deepEqual(sleeps, [1000, 1000]);
  });

  it('on a readiness timeout reports the last log lines and removes the container and files', () => {
    const fake = fakeContainers({ neverReady: true, logs: 'FATAL: could not map anonymous shared memory\n' });
    const typeDir = typeDirFor();
    const sleeps = [];
    assert.throws(() => ensure(fake, { typeDir, readyTimeoutMs: 3000, sleep: (ms) => sleeps.push(ms) }),
      (err) => err.message.includes(`sandbox ${CONTAINER} was not ready within 3 s`) && err.message.includes('could not map anonymous shared memory'));
    assert.deepEqual(sleeps, [1000, 1000, 1000]);
    assert.ok(fake.calls.some(({ args }) => args.join(' ') === `rm -f -v ${CONTAINER}`));
    assert.equal(fake.state.containers[CONTAINER], undefined);
    assert.equal(existsSync(sandboxFiles(typeDir, PROPOSAL).dir), false);
  });

  it('stops waiting at once when the container exits during startup', () => {
    const fake = fakeContainers({ exitOnRun: true, logs: 'FATAL: invalid value for parameter\n' });
    const typeDir = typeDirFor();
    const sleeps = [];
    assert.throws(() => ensure(fake, { typeDir, sleep: (ms) => sleeps.push(ms) }),
      (err) => err.message.includes(`sandbox ${CONTAINER} was not ready: it is exited`) && err.message.includes('invalid value for parameter'));
    assert.deepEqual(sleeps, []);
    assert.ok(fake.calls.some(({ args }) => args.join(' ') === `inspect --type container -f {{.State.Status}} ${CONTAINER}`));
    assert.equal(fake.state.containers[CONTAINER], undefined);
    assert.equal(existsSync(sandboxFiles(typeDir, PROPOSAL).dir), false);
  });

  it('removes this proposal\'s earlier container before creating a fresh one', () => {
    const fake = fakeContainers({ containers: { [CONTAINER]: { labels: ourLabels(), status: 'exited' } } });
    const result = ensure(fake);
    const rm = fake.calls.findIndex(({ args }) => args.join(' ') === `rm -f -v ${CONTAINER}`);
    const run = fake.calls.findIndex(({ args }) => args[0] === 'run');
    assert.ok(rm >= 0 && rm < run);
    assert.equal(result.createdAt, NOW());
    assert.equal(fake.state.containers[CONTAINER].labels[`${SANDBOX_LABEL}createdAt`], NOW());
  });

  for (const [label, labels] of [['without our labels', {}], ['of another proposal', ourLabels({ [`${SANDBOX_LABEL}proposalId`]: 'GCA_OTHER.1' })]]) {
    it(`refuses a same-named container ${label} and leaves it`, () => {
      const fake = fakeContainers({ containers: { [CONTAINER]: { labels } } });
      assert.throws(() => ensure(fake), { message: `container ${CONTAINER} exists and is not this proposal's sandbox; remove or rename it` });
      assert.ok(!fake.calls.some(({ args }) => ['rm', 'run'].includes(args[0])));
      assert.ok(fake.state.containers[CONTAINER]);
    });
  }

  it('reports a failed password with fixed text, then removes the container and files', () => {
    const fake = fakeContainers({
      fail: (args, opts) => (opts?.input ? Object.assign(new Error(`Command failed: ${opts.input}`), { status: 1, stdout: opts.input, stderr: `ERROR: ${opts.input}` }) : null),
    });
    const typeDir = typeDirFor();
    assert.throws(() => ensure(fake, { typeDir }), (err) => err.message === "setting the sandbox login's password failed");
    assert.equal(fake.state.containers[CONTAINER], undefined);
    assert.equal(existsSync(sandboxFiles(typeDir, PROPOSAL).dir), false);
  });

  it('names the action and docker\'s output when a later step fails, and cleans up', () => {
    const fake = fakeContainers({ fail: (args) => (args.includes('-c') ? Object.assign(new Error('x'), { status: 1, stderr: 'ERROR: extension missing' }) : null) });
    assert.throws(() => ensure(fake), (err) => err.message.startsWith(`creating the extension of sandbox ${CONTAINER} failed: ERROR: extension missing`));
    assert.equal(fake.state.containers[CONTAINER], undefined);
  });

  it('rethrows the original failure when its sandbox/ cannot be removed, naming the directory and code', (t) => {
    const fake = fakeContainers({ fail: (args) => (args.includes('-c') ? Object.assign(new Error('x'), { status: 1, stderr: 'ERROR: extension missing' }) : null) });
    const typeDir = typeDirFor();
    const { dir } = sandboxFiles(typeDir, PROPOSAL);
    mkdirSync(dir, { recursive: true });
    chmodSync(join(dir, '..'), 0o500);
    t.after(() => chmodSync(join(dir, '..'), 0o700));
    assert.throws(() => ensure(fake, { typeDir }),
      (err) => err.message.startsWith(`creating the extension of sandbox ${CONTAINER} failed: ERROR: extension missing`)
        && err.message.endsWith(`; also could not remove ${dir}: EACCES`));
    assert.equal(fake.state.containers[CONTAINER], undefined);
  });

  for (const [label, groups, problem] of [
    ['no group', [], `template user ${GUS_USER} belongs to no group in core.usergroup`],
    ['several groups', ['UniDB', 'dba'], `template user ${GUS_USER} belongs to several groups (UniDB, dba)`],
  ]) {
    it(`refuses a template user in ${label}, then removes the container and files`, () => {
      const fake = fakeContainers({ groups });
      const typeDir = typeDirFor();
      assert.throws(() => ensure(fake, { typeDir }), (err) => err.problem === problem
        && err.hint === 'rebuild the template image with a user that does' && err.message === `${problem}; ${err.hint}`);
      assert.equal(fake.state.containers[CONTAINER], undefined);
      assert.equal(existsSync(sandboxFiles(typeDir, PROPOSAL).dir), false);
    });
  }

  for (const [label, output] of [['0.0.0.0', '0.0.0.0:5000\n'], ['two lines', '127.0.0.1:5000\n127.0.0.1:5001\n']]) {
    it(`refuses a published port of ${label}`, () => {
      const fake = fakeContainers({ portOutput: output });
      assert.throws(() => ensure(fake), (err) => err.message.includes(`sandbox ${CONTAINER} publishes 5432/tcp as`));
      assert.equal(fake.state.containers[CONTAINER], undefined);
    });
  }

  it('says docker is not on PATH', () => {
    const enoent = (args) => (args[0] === 'image' ? null : Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }));
    assert.throws(() => ensure(fakeContainers({ fail: enoent })), { message: 'docker is not on PATH; install Docker or put it on PATH' });
    assert.throws(() => listSandboxes({ user: USER, exec: fakeContainers({ fail: enoent }).exec }), /docker is not on PATH/);
  });

  it('refuses a proposal id that is not a plain name before any docker call', () => {
    const fake = fakeContainers();
    assert.throws(() => ensure(fake, { proposalId: '../x' }), /plain directory name/);
    assert.equal(fake.calls.length, 0);
  });
});

describe('connectSandbox', () => {
  const GUS_CONFIG_TEXT = sandboxGusConfigText({ service: CONTAINER, login: LOGIN, password: PASSWORD, gusUser: 'gus_user', group: 'UniDB', project: 'PlasmoDB' });
  const seeded = (status) => {
    const typeDir = typeDirFor();
    const fake = fakeContainers({ containers: { [CONTAINER]: { labels: ourLabels(), status, port: 40000 } } });
    const files = sandboxFiles(typeDir, PROPOSAL);
    mkdirSync(files.dir, { recursive: true });
    writeFileSync(files.serviceFile, serviceFileText({ service: CONTAINER, port: 40000, database: DATABASE, login: LOGIN }), { mode: 0o600 });
    writeFileSync(files.gusConfig, GUS_CONFIG_TEXT, { mode: 0o600 });
    const connect = (over = {}) => connectSandbox({ typeDir, proposalId: PROPOSAL, container: CONTAINER, exec: fake.exec, sleep: noSleep, ...over });
    return { fake, files, connect };
  };

  it('reads the port of a running container', () => {
    const { fake, files, connect } = seeded('running');
    assert.deepEqual(connect(), {
      port: 40000, files: { serviceFile: files.serviceFile, gusConfig: files.gusConfig }, started: null, login: LOGIN, database: DATABASE,
    });
    assert.ok(!verbs(fake.calls).includes('start'));
  });

  it('starts an exited container, waits, and rewrites only the port', () => {
    const { fake, files, connect } = seeded('exited');
    const result = connect();
    assert.deepEqual(verbs(fake.calls), ['inspect', 'start', 'exec pg_isready', 'port']);
    assert.deepEqual(fake.calls.find(({ args }) => args.includes('pg_isready')).args, ['exec', CONTAINER, 'pg_isready', '-U', 'postgres', '-d', DATABASE]);
    const port = fake.state.containers[CONTAINER].port;
    assert.notEqual(port, 40000);
    assert.equal(result.port, port);
    assert.equal(result.started, 'exited');
    assert.equal(readFileSync(files.serviceFile, 'utf8'),
      serviceFileText({ service: CONTAINER, port, database: DATABASE, login: LOGIN }));
  });

  it('reports a missing container', () => {
    const { fake, connect } = seeded('running');
    delete fake.state.containers[CONTAINER];
    assert.deepEqual(connect(), { missing: 'container' });
  });

  it('reports a missing gus.config, which alone holds the password', () => {
    const { fake, files, connect } = seeded('exited');
    rmSync(files.gusConfig);
    assert.deepEqual(connect(), { missing: 'gusConfig' });
    assert.ok(!verbs(fake.calls).includes('start'));
  });

  it('regenerates a missing service file from the container labels and port, leaving gus.config alone', () => {
    const { fake, files, connect } = seeded('exited');
    rmSync(files.serviceFile);
    const result = connect();
    const port = fake.state.containers[CONTAINER].port;
    assert.equal(result.port, port);
    assert.equal(result.started, 'exited');
    assert.equal(readFileSync(files.serviceFile, 'utf8'), serviceFileText({ service: CONTAINER, port, database: DATABASE, login: LOGIN }));
    assert.equal(statSync(files.serviceFile).mode & 0o777, 0o600);
    assert.equal(readFileSync(files.gusConfig, 'utf8'), GUS_CONFIG_TEXT);
  });

  it('refuses a container without the template login label', () => {
    const { fake, connect } = seeded('running');
    delete fake.state.containers[CONTAINER].labels[`${TEMPLATE_LABEL}login`];
    assert.throws(() => connect(), (err) => err.message.includes(`${TEMPLATE_LABEL}login`));
  });

  it('refuses a published port that is not one loopback line', () => {
    const typeDir = typeDirFor();
    const files = sandboxFiles(typeDir, PROPOSAL);
    mkdirSync(files.dir, { recursive: true });
    writeFileSync(files.serviceFile, serviceFileText({ service: CONTAINER, port: 1, database: DATABASE, login: LOGIN }));
    writeFileSync(files.gusConfig, GUS_CONFIG_TEXT);
    const fake = fakeContainers({ containers: { [CONTAINER]: { labels: ourLabels() } }, portOutput: '0.0.0.0:5000\n' });
    assert.throws(() => connectSandbox({ typeDir, proposalId: PROPOSAL, container: CONTAINER, exec: fake.exec, sleep: noSleep }),
      (err) => err.message.includes('0.0.0.0:5000'));
  });

  it('refuses a same-named container labelled for another proposal', () => {
    const { fake, connect } = seeded('exited');
    fake.state.containers[CONTAINER].labels = ourLabels({ [`${SANDBOX_LABEL}proposalId`]: 'GCA_OTHER.1' });
    assert.throws(() => connect(), { message: `container ${CONTAINER} exists and is not this proposal's sandbox; remove or rename it` });
    assert.ok(!verbs(fake.calls).includes('start'));
  });
});

describe('dropSandbox', () => {
  it('refuses a name that is not a sandbox before any docker call', () => {
    const fake = fakeContainers();
    assert.throws(() => dropSandbox({ container: 'unidb_rebuild02_isftest', proposalId: PROPOSAL, exec: fake.exec }),
      (err) => err.problem.includes('unidb_rebuild02_isftest') && err.hint === `use sandbox.js drop ${PROPOSAL} for that proposal`
        && err.message === `${err.problem}; ${err.hint}`);
    assert.equal(fake.calls.length, 0);
  });

  it('refuses a container labelled for another proposal and leaves it', () => {
    const fake = fakeContainers({ containers: { [CONTAINER]: { labels: ourLabels({ [`${SANDBOX_LABEL}proposalId`]: 'GCA_OTHER.1' }) } } });
    assert.throws(() => dropSandbox({ container: CONTAINER, proposalId: PROPOSAL, exec: fake.exec }),
      (err) => err.problem.includes('GCA_OTHER.1') && err.hint === 'use sandbox.js drop GCA_OTHER.1 for that proposal'
        && err.message === `${err.problem}; ${err.hint}`);
    assert.ok(fake.state.containers[CONTAINER]);
    assert.ok(!verbs(fake.calls).includes('rm'));
  });

  it('returns absent when there is no such container', () => {
    const fake = fakeContainers();
    assert.equal(dropSandbox({ container: CONTAINER, proposalId: PROPOSAL, exec: fake.exec }), 'absent');
  });

  it('removes it with its volumes', () => {
    const fake = fakeContainers({ containers: { [CONTAINER]: { labels: ourLabels() } } });
    assert.equal(dropSandbox({ container: CONTAINER, proposalId: PROPOSAL, exec: fake.exec }), 'removed');
    assert.deepEqual(fake.calls.at(-1).args, ['rm', '-f', '-v', CONTAINER]);
    assert.equal(fake.state.containers[CONTAINER], undefined);
  });
});

describe('disposeSandbox', () => {
  it('removes the container and sandbox/', () => {
    const typeDir = typeDirFor();
    const { dir } = sandboxFiles(typeDir, PROPOSAL);
    mkdirSync(dir, { recursive: true });
    const fake = fakeContainers({ containers: { [CONTAINER]: { labels: ourLabels() } } });
    assert.equal(disposeSandbox({ typeDir, proposalId: PROPOSAL, container: CONTAINER, exec: fake.exec }), 'removed');
    assert.equal(existsSync(dir), false);
  });

  for (const [present, done] of [[true, `removed sandbox ${CONTAINER}`], [false, `sandbox ${CONTAINER} was already gone`]]) {
    it(`says ${present ? 'the container was removed' : 'it was already gone'} when sandbox/ cannot be removed`, (t) => {
      const typeDir = typeDirFor();
      const { dir } = sandboxFiles(typeDir, PROPOSAL);
      mkdirSync(dir, { recursive: true });
      chmodSync(join(dir, '..'), 0o500);
      t.after(() => chmodSync(join(dir, '..'), 0o700));
      const fake = fakeContainers({ containers: present ? { [CONTAINER]: { labels: ourLabels() } } : {} });
      assert.throws(() => disposeSandbox({ typeDir, proposalId: PROPOSAL, container: CONTAINER, exec: fake.exec }),
        (err) => err.message === `${done}, but could not remove ${dir}: EACCES; delete it by hand`
          && err.containerResult === (present ? 'removed' : 'absent'));
      assert.equal(fake.state.containers[CONTAINER], undefined);
    });
  }
});

describe('listSandboxes', () => {
  const other = sandboxName('alice', 'P2');
  const containers = {
    [CONTAINER]: { labels: ourLabels(), status: 'running' },
    [other]: { labels: ourLabels({ [`${SANDBOX_LABEL}proposalId`]: 'P2', [`${SANDBOX_LABEL}user`]: 'alice' }), status: 'exited' },
    unrelated: { labels: {}, status: 'running' },
  };

  it('keeps only the caller\'s sandboxes by default, mapping labels and state', () => {
    const fake = fakeContainers({ containers });
    assert.deepEqual(listSandboxes({ user: USER, exec: fake.exec }), [
      { container: CONTAINER, proposalId: PROPOSAL, user: USER, createdAt: '2026-11-30T00:00:00.000Z', templateImage: FAKE_TEMPLATE_ID, state: 'running' },
    ]);
    assert.deepEqual(fake.calls[0].args, ['ps', '-a', '-q', '--filter', `label=${SANDBOX_LABEL}sandbox=1`]);
  });

  it('keeps every user\'s with allUsers', () => {
    const fake = fakeContainers({ containers });
    assert.deepEqual(listSandboxes({ user: USER, allUsers: true, exec: fake.exec }).map((s) => [s.container, s.state]),
      [[CONTAINER, 'running'], [other, 'exited']]);
  });

  it('skips a container removed between listing and inspecting', () => {
    const fake = fakeContainers({
      containers,
      fail: (args) => {
        if (args[0] === 'inspect') delete fake.state.containers[other];
        return null;
      },
    });
    assert.deepEqual(listSandboxes({ user: USER, allUsers: true, exec: fake.exec }).map((s) => s.container), [CONTAINER]);
    assert.deepEqual(fake.calls.filter(({ args }) => args[0] === 'inspect').map(({ args }) => args.length), [3, 2, 2]);
  });

  it('returns nothing, without inspecting, when there are no sandboxes', () => {
    const fake = fakeContainers();
    assert.deepEqual(listSandboxes({ user: USER, exec: fake.exec }), []);
    assert.deepEqual(verbs(fake.calls), ['ps']);
  });
});
