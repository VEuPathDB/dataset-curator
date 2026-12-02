import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listWithStatus, dropOrphan } from '../shared/scripts/sandbox.js';
import { sandboxName, SANDBOX_ADMIN_MOUNT } from '../shared/scripts/lib/sandbox-db.js';

const IMAGE_JSON = JSON.stringify([{ Id: 'sha256:abc', Config: { Env: ['GUS_HOME=/gus'] } }]);
const comment = (proposalId, user) => JSON.stringify({ curator: 'sandbox', proposalId, user, createdAt: '2026-11-30T00:00:00.000Z' });

function fakeExec(sandboxes, dropReply = 'dropped\n') {
  const calls = [];
  const exec = (cmd, args) => {
    calls.push(args);
    if (args[0] === 'image') return IMAGE_JSON;
    const action = args[args.indexOf(SANDBOX_ADMIN_MOUNT) + 1];
    if (action === 'list') return sandboxes.map(([id, user]) => `${sandboxName(user, id)}\t${comment(id, user)}\n`).join('');
    return dropReply;
  };
  return { exec, calls };
}

const adminCalls = (calls) => calls.filter((a) => a[0] === 'run').map((a) => a.slice(a.indexOf(SANDBOX_ADMIN_MOUNT) + 1));

function setup(presentIds = []) {
  const typeDir = mkdtempSync(join(tmpdir(), 'sbx-cli-'));
  for (const id of presentIds) mkdirSync(join(typeDir, 'proposals', id), { recursive: true });
  return { typeDir, sandbox: { image: 'gus_isf:local', gusConfig: '/abs/gus.config', template: 'tpl' } };
}

describe('listWithStatus', () => {
  it('marks a sandbox workspace when proposals/<id>/ exists and orphan when it does not', () => {
    const { typeDir, sandbox } = setup(['A']);
    const { exec } = fakeExec([['A', 'bob'], ['B', 'bob']]);
    const rows = listWithStatus({ typeDir, sandbox, user: 'bob', exec });
    assert.deepEqual(rows.map((r) => [r.proposalId, r.status]), [['A', 'workspace'], ['B', 'orphan']]);
  });

  it('only the caller unless allUsers', () => {
    const { typeDir, sandbox } = setup();
    const { exec } = fakeExec([['A', 'bob'], ['A', 'amy']]);
    assert.equal(listWithStatus({ typeDir, sandbox, user: 'bob', exec }).length, 1);
    assert.equal(listWithStatus({ typeDir, sandbox, user: 'bob', allUsers: true, exec }).length, 2);
  });
});

describe('dropOrphan', () => {
  it('refuses while proposals/<id>/ exists', () => {
    const { typeDir, sandbox } = setup(['A']);
    const { exec, calls } = fakeExec([['A', 'bob']]);
    assert.throws(() => dropOrphan({ typeDir, sandbox, proposalId: 'A', user: 'bob', exec }), /proposals\/A\/ still exists/);
    assert.ok(!adminCalls(calls).some((c) => c[0] === 'drop'));
  });

  it('drops an orphan with the drop <name> <id> action', () => {
    const { typeDir, sandbox } = setup();
    const { exec, calls } = fakeExec([['A', 'bob']]);
    const out = dropOrphan({ typeDir, sandbox, proposalId: 'A', user: 'bob', exec });
    assert.deepEqual(out, [{ database: sandboxName('bob', 'A'), result: 'dropped' }]);
    assert.deepEqual(adminCalls(calls).filter((c) => c[0] === 'drop'), [['drop', sandboxName('bob', 'A'), 'A']]);
  });

  it('passes sandbox.role to the drop', () => {
    const { typeDir, sandbox } = setup();
    const { exec, calls } = fakeExec([['A', 'bob']]);
    dropOrphan({ typeDir, sandbox: { ...sandbox, role: 'gus_w' }, proposalId: 'A', user: 'bob', exec });
    assert.deepEqual(adminCalls(calls).filter((c) => c[0] === 'drop'), [['drop', sandboxName('bob', 'A'), 'A', 'gus_w']]);
  });

  it('reports absent honestly', () => {
    const { typeDir, sandbox } = setup();
    const { exec } = fakeExec([['A', 'bob']], 'absent\n');
    assert.equal(dropOrphan({ typeDir, sandbox, proposalId: 'A', user: 'bob', exec })[0].result, 'absent');
  });

  it('returns nothing when no sandbox carries the id', () => {
    const { typeDir, sandbox } = setup();
    const { exec } = fakeExec([['B', 'bob']]);
    assert.deepEqual(dropOrphan({ typeDir, sandbox, proposalId: 'A', user: 'bob', exec }), []);
  });

  it('drops another user only with allUsers', () => {
    const { typeDir, sandbox } = setup();
    const sandboxes = [['A', 'bob'], ['A', 'amy']];
    const own = fakeExec(sandboxes);
    assert.equal(dropOrphan({ typeDir, sandbox, proposalId: 'A', user: 'bob', exec: own.exec }).length, 1);
    const all = fakeExec(sandboxes);
    const out = dropOrphan({ typeDir, sandbox, proposalId: 'A', user: 'bob', allUsers: true, exec: all.exec });
    assert.deepEqual(out.map((r) => r.database).sort(), [sandboxName('amy', 'A'), sandboxName('bob', 'A')].sort());
  });
});

describe('dropOrphan proposal id', () => {
  for (const bad of ['', 'a/b', 'a\\b', '..', '.']) {
    it(`rejects ${JSON.stringify(bad)}`, () => {
      const { typeDir, sandbox } = setup();
      const { exec, calls } = fakeExec([]);
      assert.throws(() => dropOrphan({ typeDir, sandbox, proposalId: bad, user: 'bob', exec }), /plain directory name/);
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

  it('names env.json when there is no sandbox block', () => {
    const root = mkdtempSync(join(tmpdir(), 'sbx-cli-root-'));
    const typeDir = join(root, 'annotated-genome-validation');
    mkdirSync(typeDir);
    writeFileSync(join(typeDir, 'env.json'), JSON.stringify({ schemaVersion: 2, repos: {}, executables: {} }));
    const r = run('--workspace', root, '--type', 'genome-assembly', 'list');
    assert.equal(r.status, 1);
    assert.ok(r.stderr.includes(join(typeDir, 'env.json')) && /"sandbox" block/.test(r.stderr));
  });

  it('rejects a bad proposal id before reading the workspace', () => {
    const r = run('--workspace', tmpdir(), '--type', 'genome-assembly', 'drop', '../x');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /plain directory name/);
  });
});
