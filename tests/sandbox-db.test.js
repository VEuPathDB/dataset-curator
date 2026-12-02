import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  dropSandbox,
  ensureSandbox,
  isSandboxName,
  listSandboxes,
  openSandboxEnv,
  SANDBOX_ADMIN_MOUNT,
  SANDBOX_ADMIN_SCRIPT,
  sandboxGusConfigPath,
  sandboxGusConfigText,
  sandboxName,
  TEMPLATE_LABEL,
  templateImageInfo,
  writeSandboxGusConfig,
} from '../shared/scripts/lib/sandbox-db.js';

const TEMPLATE =
  'dbVendor=Postgres\ndbiDsn=dbi:Pg:dbname=unidb_rebuild02_isftest;host=localhost;port=5432\ndatabasePassword=SENTINEL\n';
const SRC = '/somewhere/gus.config';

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

describe('sandboxGusConfigText', () => {
  it('rewrites only dbname', () => {
    const out = sandboxGusConfigText(TEMPLATE, 'jbrestel_sbx_a_x', SRC);
    assert.equal(out, TEMPLATE.replace('unidb_rebuild02_isftest', 'jbrestel_sbx_a_x'));
  });

  const refusals = {
    'no dbiDsn': 'dbVendor=Postgres\ndatabasePassword=SENTINEL\n',
    'commented dbiDsn': '#dbiDsn=dbi:Pg:dbname=a;host=h\ndatabasePassword=SENTINEL\n',
    'no dbname': 'dbiDsn=dbi:Pg:host=localhost\ndatabasePassword=SENTINEL\n',
    'two dbiDsn': 'dbiDsn=dbi:Pg:dbname=a\ndbiDsn=dbi:Pg:dbname=b\ndatabasePassword=SENTINEL\n',
  };
  for (const [label, text] of Object.entries(refusals)) {
    it(`refuses ${label} without leaking the text`, () => {
      assert.throws(
        () => sandboxGusConfigText(text, 'db', SRC),
        (err) => err.message.includes(SRC) && /dbiDsn|dbname/.test(err.message) && !err.message.includes('SENTINEL'),
      );
    });
  }
});

describe('sandboxGusConfigPath', () => {
  it('places it under the proposal', () => {
    assert.equal(sandboxGusConfigPath('/t', 'P1'), '/t/proposals/P1/sandbox/gus.config');
  });
});

describe('writeSandboxGusConfig', () => {
  it('writes the rewritten config with mode 0600', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sbx-'));
    const src = join(dir, 'src.config');
    const dest = join(dir, 'nested', 'sandbox', 'gus.config');
    writeFileSync(src, TEMPLATE);
    writeSandboxGusConfig(src, dest, 'j_sbx_a_x');
    assert.equal(statSync(dest).mode & 0o777, 0o600);
    assert.match(readFileSync(dest, 'utf8'), /dbname=j_sbx_a_x;/);
  });

  it('keeps mode 0600 when overwriting a looser existing file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sbx-'));
    const src = join(dir, 'src.config');
    const dest = join(dir, 'gus.config');
    writeFileSync(src, TEMPLATE);
    writeFileSync(dest, 'old', { mode: 0o644 });
    writeSandboxGusConfig(src, dest, 'j_sbx_a_x');
    assert.equal(statSync(dest).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dir).sort(), ['gus.config', 'src.config']);
  });
});

const GUS_HOME = '/gus';
const NOW = () => '2026-12-01T00:00:00.000Z';
const PROPOSAL = 'GCA_000091225.2';
const USER = 'jbrestel';
const DATABASE = sandboxName(USER, PROPOSAL);
const IMAGE_JSON = JSON.stringify([{ Id: 'sha256:abc', Config: { Env: [`GUS_HOME=${GUS_HOME}`] } }]);

function commentOf(proposalId, user) {
  return JSON.stringify({ curator: 'sandbox', proposalId, user, createdAt: '2026-11-30T00:00:00.000Z' });
}

const execError = (stderr) => Object.assign(new Error('Command failed'), { status: 1, stdout: '', stderr });

/** replies maps an action to stdout, or to a function that may throw. */
function fakeExec(replies = {}) {
  const calls = [];
  const exec = (cmd, args) => {
    calls.push({ cmd, args });
    if (args[0] === 'image') return IMAGE_JSON;
    const action = args[args.indexOf(SANDBOX_ADMIN_MOUNT) + 1];
    const reply = replies[action] ?? '';
    return typeof reply === 'function' ? reply(args) : reply;
  };
  return { exec, calls };
}

const actionOf = ({ args }) => (args[0] === 'image' ? 'inspect' : args[args.indexOf(SANDBOX_ADMIN_MOUNT) + 1]);

function setup() {
  const typeDir = mkdtempSync(join(tmpdir(), 'sbx-type-'));
  const gusConfig = join(typeDir, 'template.gus.config');
  writeFileSync(gusConfig, TEMPLATE);
  return { typeDir, sandbox: { image: 'gus_isf:local', gusConfig, template: 'unidb_rebuild02_isftest' } };
}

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

describe('ensureSandbox', () => {
  it('fresh: checks the template, drops any old sandbox, creates, and writes the gus.config', () => {
    const { typeDir, sandbox } = setup();
    const { exec, calls } = fakeExec({ istemplate: 't\n', drop: 'absent\n', create: '' });
    const result = ensureSandbox({ typeDir, sandbox, proposalId: PROPOSAL, fresh: true, user: USER, exec, now: NOW });

    assert.deepEqual(calls.map(actionOf), ['inspect', 'istemplate', 'drop', 'create']);
    for (const { args } of calls.slice(1)) {
      assert.equal(args[0], 'run');
      assert.ok(args.join(' ').includes('--pull never'));
      assert.ok(args.join(' ').includes('--network host'));
      assert.ok(args.includes(`type=bind,src=${sandbox.gusConfig},dst=${GUS_HOME}/config/gus.config,readonly`));
      assert.ok(args.includes(`type=bind,src=${SANDBOX_ADMIN_SCRIPT},dst=${SANDBOX_ADMIN_MOUNT},readonly`));
    }
    const create = calls[3].args.slice(calls[3].args.indexOf(SANDBOX_ADMIN_MOUNT) + 1);
    assert.deepEqual(create.slice(0, 3), ['create', DATABASE, sandbox.template]);
    assert.deepEqual(JSON.parse(create[3]), { curator: 'sandbox', proposalId: PROPOSAL, user: USER, createdAt: NOW() });
    const drop = calls[2].args.slice(calls[2].args.indexOf(SANDBOX_ADMIN_MOUNT) + 1);
    assert.deepEqual(drop, ['drop', DATABASE, PROPOSAL]);

    const gusConfig = join(typeDir, 'proposals', PROPOSAL, 'sandbox', 'gus.config');
    assert.deepEqual(result, { database: DATABASE, gusConfig, template: sandbox.template, createdAt: NOW(), created: true });
    assert.match(readFileSync(gusConfig, 'utf8'), new RegExp(`dbname=${DATABASE};`));
  });

  it('refuses a template whose IS_TEMPLATE flag is off, without creating', () => {
    const { typeDir, sandbox } = setup();
    const { exec, calls } = fakeExec({ istemplate: 'f\n' });
    assert.throws(
      () => ensureSandbox({ typeDir, sandbox, proposalId: PROPOSAL, fresh: true, user: USER, exec, now: NOW }),
      (err) => err.message.includes('IS_TEMPLATE true') && err.message.includes(sandbox.template),
    );
    assert.ok(!calls.map(actionOf).includes('create'));
  });

  it('refuses a missing template, naming it', () => {
    const { typeDir, sandbox } = setup();
    const { exec, calls } = fakeExec({ istemplate: 'missing\n' });
    assert.throws(
      () => ensureSandbox({ typeDir, sandbox, proposalId: PROPOSAL, fresh: true, user: USER, exec, now: NOW }),
      (err) => err.message.includes(sandbox.template),
    );
    assert.ok(!calls.map(actionOf).includes('create'));
  });

  it('not fresh: reuses a listed sandbox', () => {
    const { typeDir, sandbox } = setup();
    const { exec, calls } = fakeExec({ list: `${DATABASE}\t${commentOf(PROPOSAL, USER)}\n` });
    const result = ensureSandbox({ typeDir, sandbox, proposalId: PROPOSAL, fresh: false, user: USER, exec, now: NOW });
    assert.ok(!calls.map(actionOf).includes('create'));
    assert.ok(!calls.map(actionOf).includes('drop'));
    assert.equal(result.created, false);
    assert.equal(result.database, DATABASE);
    assert.equal(result.createdAt, '2026-11-30T00:00:00.000Z');
  });

  it('not fresh: creates when none is listed', () => {
    const { typeDir, sandbox } = setup();
    const { exec, calls } = fakeExec({ list: '', istemplate: 't\n' });
    const result = ensureSandbox({ typeDir, sandbox, proposalId: PROPOSAL, fresh: false, user: USER, exec, now: NOW });
    assert.deepEqual(calls.map(actionOf), ['inspect', 'list', 'istemplate', 'create']);
    assert.equal(result.created, true);
  });

  it('reports a template with open sessions and how to fix it, without a doubled prefix', () => {
    const { typeDir, sandbox } = setup();
    const line = 'template unidb_rebuild02_isftest has 1 open session(s)';
    const { exec } = fakeExec({ istemplate: 't\n', drop: 'absent\n', create: () => { throw execError(`sandboxAdmin: ${line}\n`); } });
    assert.throws(
      () => ensureSandbox({ typeDir, sandbox, proposalId: PROPOSAL, fresh: true, user: USER, exec, now: NOW }),
      (err) => err.message.startsWith(`sandbox create failed: ${line}`) && !err.message.includes('sandboxAdmin:') && err.message.includes('close its sessions'),
    );
  });

  it('appends sandbox.role to the create and drop actions', () => {
    const { typeDir, sandbox } = setup();
    const { exec, calls } = fakeExec({ istemplate: 't\n', drop: 'absent\n', create: '' });
    ensureSandbox({ typeDir, sandbox: { ...sandbox, role: 'gus_w' }, proposalId: PROPOSAL, fresh: true, user: USER, exec, now: NOW });
    const argsOf = (action) => calls.filter((c) => actionOf(c) === action).map(({ args }) => args.slice(args.indexOf(SANDBOX_ADMIN_MOUNT) + 1));
    assert.deepEqual(argsOf('istemplate'), [['istemplate', sandbox.template]]);
    assert.deepEqual(argsOf('drop'), [['drop', DATABASE, PROPOSAL, 'gus_w']]);
    assert.equal(argsOf('create')[0].length, 5);
    assert.equal(argsOf('create')[0][4], 'gus_w');
  });

  it('tells a login without CREATEDB to set sandbox.role, as a separate hint', () => {
    const { typeDir, sandbox } = setup();
    const reason = 'create failed: ERROR: permission denied to create database';
    const { exec } = fakeExec({ istemplate: 't\n', drop: 'absent\n', create: () => { throw execError(`sandboxAdmin: ${reason}\n`); } });
    assert.throws(
      () => ensureSandbox({ typeDir, sandbox, proposalId: PROPOSAL, fresh: true, user: USER, exec, now: NOW }),
      (err) => err.problem === `sandbox create failed: ${reason}`
        && err.hint === 'set "sandbox.role" in env.json to a role with CREATEDB that the gus.config login is a member of'
        && err.message === `${err.problem}; ${err.hint}`,
    );
  });

  it('validates the template gus.config before it runs anything, so no database is created', () => {
    const { typeDir, sandbox } = setup();
    writeFileSync(sandbox.gusConfig, 'dbVendor=Postgres\ndatabasePassword=SENTINEL\n');
    const { exec, calls } = fakeExec({ list: '', istemplate: 't\n', drop: 'absent\n' });
    for (const fresh of [true, false]) {
      assert.throws(
        () => ensureSandbox({ typeDir, sandbox, proposalId: PROPOSAL, fresh, user: USER, exec, now: NOW }),
        (err) => err.message.includes(sandbox.gusConfig) && /dbiDsn/.test(err.message) && !err.message.includes('SENTINEL'),
      );
    }
    assert.deepEqual(calls, []);
  });

  it('says docker could not start the container when docker itself fails (exit 125-127)', () => {
    for (const status of [125, 126, 127]) {
      const { typeDir, sandbox } = setup();
      const { exec } = fakeExec({ list: () => { throw Object.assign(execError('docker: Error response from daemon: SENTINEL\n'), { status }); } });
      assert.throws(
        () => ensureSandbox({ typeDir, sandbox, proposalId: PROPOSAL, fresh: false, user: USER, exec, now: NOW }),
        (err) => err.message === 'sandbox list failed: docker could not start the sandbox admin container; check sandbox.image and sandbox.gusConfig',
      );
    }
  });

  it('never leaks what a failed connection printed', () => {
    const { typeDir, sandbox } = setup();
    writeFileSync(sandbox.gusConfig, TEMPLATE);
    assert.ok(readFileSync(sandbox.gusConfig, 'utf8').includes('SENTINEL'));
    const { exec } = fakeExec({ istemplate: () => { throw execError('DBI connect(dbname=postgres;host=h) failed: SENTINEL\nat line 3\n'); } });
    assert.throws(
      () => ensureSandbox({ typeDir, sandbox, proposalId: PROPOSAL, fresh: true, user: USER, exec, now: NOW }),
      (err) => !err.message.includes('SENTINEL') && !err.message.includes('dbname=')
        && err.message.includes("the database refused the connection; check the sandbox gus.config's server and login"),
    );
  });
});

describe('dropSandbox', () => {
  it('returns what the script printed', () => {
    const { sandbox } = setup();
    for (const out of ['absent', 'dropped']) {
      const { exec, calls } = fakeExec({ drop: `${out}\n` });
      assert.equal(dropSandbox({ sandbox, database: DATABASE, proposalId: PROPOSAL, exec }), out);
      assert.deepEqual(calls.at(-1).args.slice(-3), ['drop', DATABASE, PROPOSAL]);
    }
  });

  it('refuses a name that is not a sandbox before running anything', () => {
    const { sandbox } = setup();
    const { exec, calls } = fakeExec();
    assert.throws(() => dropSandbox({ sandbox, database: 'unidb_rebuild02_isftest', proposalId: PROPOSAL, exec }), /unidb_rebuild02_isftest/);
    assert.equal(calls.length, 0);
  });

  it('refuses unexpected output', () => {
    const { sandbox } = setup();
    const { exec } = fakeExec({ drop: 'maybe\n' });
    assert.throws(() => dropSandbox({ sandbox, database: DATABASE, proposalId: PROPOSAL, exec }), /unexpected/);
  });
});

describe('listSandboxes', () => {
  const other = sandboxName('alice', 'P2');
  const out = `${DATABASE}\t${commentOf(PROPOSAL, USER)}\n${other}\t${commentOf('P2', 'alice')}\n`;

  it('keeps only the caller\'s sandboxes by default', () => {
    const { sandbox } = setup();
    const { exec } = fakeExec({ list: out });
    assert.deepEqual(listSandboxes({ sandbox, user: USER, exec }), [
      { database: DATABASE, proposalId: PROPOSAL, user: USER, createdAt: '2026-11-30T00:00:00.000Z' },
    ]);
  });

  it('keeps every user\'s with allUsers', () => {
    const { sandbox } = setup();
    const { exec } = fakeExec({ list: out });
    assert.deepEqual(listSandboxes({ sandbox, user: USER, allUsers: true, exec }).map((s) => s.database), [DATABASE, other]);
  });

  it('returns nothing for empty output', () => {
    const { sandbox } = setup();
    const { exec } = fakeExec({ list: '' });
    assert.deepEqual(listSandboxes({ sandbox, user: USER, exec }), []);
  });
});
