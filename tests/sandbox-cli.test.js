import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listWithStatus, dropOrphan } from '../shared/scripts/sandbox.js';
import { sandboxName } from '../shared/scripts/lib/sandbox-db.js';
import { fakeContainers } from './sandbox-docker-fake.js';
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
