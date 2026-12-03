import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listWithStatus, dropOrphan, connectProposal } from '../shared/scripts/sandbox.js';
import { sandboxName } from '../shared/scripts/lib/sandbox-db.js';
import { sandboxFiles, sandboxGusConfigText, serviceFileText } from '../shared/scripts/lib/sandbox-files.js';
import { FAKE_TEMPLATE_LABELS, fakeContainers } from './sandbox-docker-fake.js';
import { sandboxLabels } from './genome-trial-helpers.js';

/** Containers for [proposalId, user, state?] triples, labelled as ensureSandbox labels them. */
function docker(sandboxes) {
  const containers = Object.fromEntries(sandboxes.map(([id, user, status = 'running']) =>
    [sandboxName(user, id), { labels: sandboxLabels(id, user), status }]));
  return fakeContainers({ containers });
}

const removals = (calls) => calls.filter((c) => c.args[0] === 'rm').map((c) => c.args.at(-1));

function setup(presentIds = []) {
  const typeDir = mkdtempSync(join(tmpdir(), 'sbx-cli-'));
  for (const id of presentIds) mkdirSync(join(typeDir, 'proposals', id), { recursive: true });
  return { typeDir };
}

describe('listWithStatus', () => {
  it('marks a sandbox workspace when proposals/<id>/ exists and orphan when it does not, with its state', () => {
    const { typeDir } = setup(['A']);
    const { exec } = docker([['A', 'bob'], ['B', 'bob', 'exited']]);
    const rows = listWithStatus({ typeDir, user: 'bob', exec });
    assert.deepEqual(rows.map((r) => [r.container, r.proposalId, r.status, r.state]),
      [[sandboxName('bob', 'A'), 'A', 'workspace', 'running'], [sandboxName('bob', 'B'), 'B', 'orphan', 'exited']]);
  });

  it('only the caller unless allUsers', () => {
    const { typeDir } = setup();
    const { exec } = docker([['A', 'bob'], ['A', 'amy']]);
    assert.equal(listWithStatus({ typeDir, user: 'bob', exec }).length, 1);
    assert.equal(listWithStatus({ typeDir, user: 'bob', allUsers: true, exec }).length, 2);
  });
});

describe('dropOrphan', () => {
  it('refuses while proposals/<id>/ exists', () => {
    const { typeDir } = setup(['A']);
    const { exec, calls } = docker([['A', 'bob']]);
    assert.throws(() => dropOrphan({ typeDir, proposalId: 'A', user: 'bob', exec }), /proposals\/A\/ still exists/);
    assert.deepEqual(calls, []);
  });

  it('removes an orphan container', () => {
    const { typeDir } = setup();
    const { exec, calls, state } = docker([['A', 'bob'], ['B', 'bob']]);
    const out = dropOrphan({ typeDir, proposalId: 'A', user: 'bob', exec });
    assert.deepEqual(out, [{ container: sandboxName('bob', 'A'), result: 'removed' }]);
    assert.deepEqual(removals(calls), [sandboxName('bob', 'A')]);
    assert.deepEqual(Object.keys(state.containers), [sandboxName('bob', 'B')]);
    assert.equal(existsSync(join(typeDir, 'proposals')), false);
  });

  it('reports a container gone between list and removal as absent', () => {
    const { typeDir } = setup();
    const fake = docker([['A', 'bob']]);
    const exec = (cmd, args, opts) => {
      if (args[0] === 'inspect' && args.includes('container')) delete fake.state.containers[sandboxName('bob', 'A')];
      return fake.exec(cmd, args, opts);
    };
    assert.deepEqual(dropOrphan({ typeDir, proposalId: 'A', user: 'bob', exec }), [{ container: sandboxName('bob', 'A'), result: 'absent' }]);
  });

  it('returns nothing when no sandbox carries the id', () => {
    const { typeDir } = setup();
    const { exec, calls } = docker([['B', 'bob']]);
    assert.deepEqual(dropOrphan({ typeDir, proposalId: 'A', user: 'bob', exec }), []);
    assert.deepEqual(removals(calls), []);
  });

  it('removes another user\'s only with allUsers', () => {
    const { typeDir } = setup();
    const sandboxes = [['A', 'bob'], ['A', 'amy']];
    const own = docker(sandboxes);
    assert.equal(dropOrphan({ typeDir, proposalId: 'A', user: 'bob', exec: own.exec }).length, 1);
    const all = docker(sandboxes);
    const out = dropOrphan({ typeDir, proposalId: 'A', user: 'bob', allUsers: true, exec: all.exec });
    assert.deepEqual(out.map((r) => r.container).sort(), [sandboxName('amy', 'A'), sandboxName('bob', 'A')].sort());
    assert.deepEqual(Object.keys(all.state.containers), []);
  });
});

describe('dropOrphan proposal id', () => {
  for (const bad of ['', 'a/b', 'a\\b', '..', '.']) {
    it(`rejects ${JSON.stringify(bad)}`, () => {
      const { typeDir } = setup();
      const { exec, calls } = docker([]);
      assert.throws(() => dropOrphan({ typeDir, proposalId: bad, user: 'bob', exec }), /plain directory name/);
      assert.equal(calls.length, 0);
    });
  }
});

describe('sandbox.js command line', () => {
  const script = fileURLToPath(new URL('../shared/scripts/sandbox.js', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });

  it('prints usage and exits 1 without arguments', () => {
    const r = run();
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Usage: node sandbox\.js/);
  });

  it('names an unknown type', () => {
    const r = run('--workspace', tmpdir(), '--type', 'no-such-type', 'list');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no-such-type/);
  });

  it('refuses a root without the type directory before calling docker, for list and drop', () => {
    const root = mkdtempSync(join(tmpdir(), 'sbx-cli-root-'));
    const noDocker = mkdtempSync(join(tmpdir(), 'sbx-cli-path-'));
    const env = { ...process.env, PATH: noDocker };
    for (const command of [['list'], ['drop', 'P']]) {
      const r = spawnSync(process.execPath, [script, '--workspace', root, '--type', 'genome-assembly', ...command], { encoding: 'utf8', env });
      assert.equal(r.status, 1);
      assert.equal(r.stderr.trim(), `Error: ${join(root, 'annotated-genome-validation')} does not exist; check --workspace`);
    }
  });

  it('refuses a type without sandboxes', () => {
    const r = run('--workspace', tmpdir(), '--type', 'bulk-rnaseq', 'list');
    assert.equal(r.status, 1);
    assert.equal(r.stderr.trim(), 'Error: bulk-rnaseq has no sandboxes');
  });

  it('rejects a bad proposal id before reading the workspace', () => {
    const r = run('--workspace', tmpdir(), '--type', 'genome-assembly', 'drop', '../x');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /plain directory name/);
  });
});

describe('connectProposal', () => {
  const PASSWORD = 'PASSWORD-SENTINEL-connect';
  const LOGIN = FAKE_TEMPLATE_LABELS['org.veupathdb.isf-template.login'];
  const DATABASE = FAKE_TEMPLATE_LABELS['org.veupathdb.isf-template.database'];
  function seeded(sandboxes, { serviceFile = true, gusConfig = true } = {}) {
    const { typeDir } = setup(['A']);
    const fake = docker(sandboxes);
    const files = sandboxFiles(typeDir, 'A');
    mkdirSync(files.dir, { recursive: true });
    const service = sandboxName('bob', 'A');
    if (serviceFile) writeFileSync(files.serviceFile, serviceFileText({ service, port: 1, database: DATABASE, login: LOGIN }));
    if (gusConfig) writeFileSync(files.gusConfig, sandboxGusConfigText({ service, login: LOGIN, password: PASSWORD, gusUser: 'g', group: 'G', project: 'p' }));
    return { typeDir, fake, serviceFile: files.serviceFile, gusConfig: files.gusConfig };
  }
  const connect = ({ typeDir, fake }, over = {}) => connectProposal({ typeDir, proposalId: 'A', user: 'bob', exec: fake.exec, sleep: () => {}, ...over });

  it('prints the Connect line for a running sandbox, without starting it', () => {
    const ctx = seeded([['A', 'bob']]);
    const out = connect(ctx);
    assert.deepEqual(out, { ok: true, lines: [`Connect: docker exec -it ${sandboxName('bob', 'A')} psql -U ${LOGIN} -d ${DATABASE}`] });
    assert.ok(!ctx.fake.calls.some((c) => c.args[0] === 'start'));
  });

  it('starts an exited sandbox, rewrites its port and says so, never printing the password', () => {
    const ctx = seeded([['A', 'bob', 'exited']]);
    const out = connect(ctx);
    const container = sandboxName('bob', 'A');
    const { port } = ctx.fake.state.containers[container];
    assert.deepEqual(out.lines, [`Connect: docker exec -it ${container} psql -U ${LOGIN} -d ${DATABASE}`, `Started sandbox ${container} again (it was exited); port ${port}`]);
    assert.equal(ctx.fake.state.containers[container].status, 'running');
    assert.match(readFileSync(ctx.serviceFile, 'utf8'), new RegExp(`^port=${port}$`, 'm'));
    assert.ok(out.lines.every((l) => !l.includes(PASSWORD)));
  });

  it('says why and to run trial again when gus.config is gone', () => {
    const ctx = seeded([['A', 'bob']], { gusConfig: false });
    assert.deepEqual(connect(ctx), { ok: false, lines: [`${ctx.gusConfig} is missing; the sandbox password cannot be recovered`, 'Next: run trial again'] });
  });

  it('regenerates a missing service file and connects', () => {
    const ctx = seeded([['A', 'bob']], { serviceFile: false });
    const container = sandboxName('bob', 'A');
    const out = connect(ctx);
    assert.deepEqual(out, { ok: true, lines: [`Connect: docker exec -it ${container} psql -U ${LOGIN} -d ${DATABASE}`] });
    assert.match(readFileSync(ctx.serviceFile, 'utf8'), new RegExp(`^port=${ctx.fake.state.containers[container].port}$`, 'm'));
    assert.ok(!readFileSync(ctx.serviceFile, 'utf8').includes(PASSWORD));
  });

  it('says why and to run trial again when the container goes between list and connect', () => {
    const ctx = seeded([['A', 'bob']]);
    const container = sandboxName('bob', 'A');
    const exec = (cmd, args, opts) => {
      if (args[0] === 'inspect' && args.includes('container')) delete ctx.fake.state.containers[container];
      return ctx.fake.exec(cmd, args, opts);
    };
    assert.deepEqual(connect(ctx, { exec }), { ok: false, lines: [`sandbox ${container} no longer exists`, 'Next: run trial again'] });
  });

  it('finds another user\'s sandbox only with allUsers', () => {
    const ctx = seeded([['A', 'amy']]);
    assert.deepEqual(connect(ctx), { ok: false, lines: ['No sandbox listed for A for you (try --all-users)', 'Next: run trial again'] });
    assert.equal(connect(ctx, { allUsers: true }).ok, true);
  });

  it('refuses a proposal with several sandboxes listed', () => {
    const ctx = seeded([['A', 'bob'], ['A', 'amy']]);
    assert.throws(() => connect(ctx, { allUsers: true }), /several sandboxes are listed for A/);
    assert.ok(!ctx.fake.calls.some((c) => c.args[0] === 'start'));
  });

  it('rejects a bad proposal id before calling docker', () => {
    const ctx = seeded([]);
    assert.throws(() => connect(ctx, { proposalId: '../x' }), /plain directory name/);
    assert.equal(ctx.fake.calls.length, 0);
  });
});

describe('sandbox.js connect command line', () => {
  const script = fileURLToPath(new URL('../shared/scripts/sandbox.js', import.meta.url));

  it('refuses a bad id, and a root without the type directory, before calling docker', () => {
    const root = mkdtempSync(join(tmpdir(), 'sbx-cli-root-'));
    const env = { ...process.env, PATH: mkdtempSync(join(tmpdir(), 'sbx-cli-path-')) };
    const run = (...args) => spawnSync(process.execPath, [script, '--workspace', root, '--type', 'genome-assembly', ...args], { encoding: 'utf8', env });
    let r = run('connect', '../x');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /plain directory name/);
    r = run('connect', 'P');
    assert.equal(r.status, 1);
    assert.equal(r.stderr.trim(), `Error: ${join(root, 'annotated-genome-validation')} does not exist; check --workspace`);
    r = run('connect');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /sandbox\.js .* connect <proposalId>/);
  });
});
