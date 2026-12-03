import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { dropTrial, runTrial } from '../shared/scripts/genome/commands/trial.js';
import { trialLines, undoLine } from '../shared/scripts/genome/genome-pipeline.js';
import { ACCESSION, fakeClock, fakeDocker, SANDBOX_USER, TAXON_ID, trialWorkDir, USER } from './genome-trial-helpers.js';

const SERVICE_FILE = `proposals/${ACCESSION}/sandbox/pg_service.conf`;
const GUS_CONFIG = `proposals/${ACCESSION}/sandbox/gus.config`;

const filesUnder = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile())
  .map((e) => join(e.parentPath, e.name));

test('the sandbox password stays in gus.config across a fresh trial, a resume, a restart and --undo', async () => {
  const ctx = trialWorkDir();
  const typeDir = join(ctx.root, 'annotated-genome-validation');
  const passwords = [];
  const newPassword = () => {
    const password = `S3cretForContainmentTest000000_${passwords.length}`;
    passwords.push(password);
    return password;
  };
  const printed = [];
  let failures = 2;
  const docker = fakeDocker({ ga: (call) => (call.directive === 'PRINT_TRANSCRIPT_IDS' && failures-- > 0 ? { exitCode: 255 } : undefined) });
  const run = () => runTrial({
    workDir: ctx.workDir, taxonId: TAXON_ID, exec: docker.exec, now: fakeClock(), user: USER, sandboxUser: SANDBOX_USER, newPassword, sleep: () => {}
  });
  const failing = () => assert.rejects(run(), (e) => {
    printed.push(e.message, e.stack ?? '');
    return /exited 255/.test(e.message);
  });

  const scan = ({ present = true } = {}) => {
    assert.ok(passwords.length > 0);
    const files = filesUnder(ctx.root);
    const rel = files.map((f) => relative(typeDir, f));
    if (present) {
      assert.ok(rel.some((f) => f.endsWith('trial/trial.json')), 'trial.json is scanned');
      assert.ok(rel.some((f) => /trial\/logs\/[^/]+\.log$/.test(f)), 'a step log is scanned');
      assert.ok(rel.includes(GUS_CONFIG), 'gus.config is scanned');
      assert.ok(rel.includes(SERVICE_FILE), 'pg_service.conf is scanned');
    }
    const text = (value) => JSON.stringify(value) ?? '';
    for (const password of passwords) {
      const strays = files.filter((f) => relative(typeDir, f) !== GUS_CONFIG && readFileSync(f).includes(password));
      assert.deepEqual(strays, [], `files holding ${password}`);
      const calls = docker.calls.filter((c) => text(c.args).includes(password) || text(c.input).includes(password) || text(c.env).includes(password));
      assert.deepEqual(calls, [], `calls holding ${password}`);
      assert.ok(!printed.join('\n').includes(password), `printed lines hold ${password}`);
    }
  };
  const holdsCurrentPassword = () => assert.ok(readFileSync(ctx.files.gusConfig, 'utf-8').includes(`databasePassword=${passwords.at(-1)}`));

  await failing();
  scan();
  holdsCurrentPassword();

  await failing();
  assert.deepEqual(docker.sandboxActions(), ['run']);
  scan();
  holdsCurrentPassword();

  docker.template.inspect = { ...docker.template.inspect, Id: `sha256:${'cd'.repeat(32)}` };
  const restarted = await run();
  assert.match(restarted.restarted, /template image changed/);
  printed.push(...trialLines(restarted, ctx.workDir));
  assert.ok(passwords.length >= 2);
  scan();
  holdsCurrentPassword();

  const { record } = restarted;
  const provenance = JSON.stringify({ database: record.sandbox.database, templateImage: record.sandbox.templateImage, release: record.release });
  assert.ok(passwords.every((p) => !provenance.includes(p)));

  printed.push(undoLine(await dropTrial({ workDir: ctx.workDir, exec: docker.exec }), ctx.workDir));
  scan({ present: false });

  const alter = docker.calls.filter((c) => typeof c.input === 'string' && /ALTER ROLE/.test(c.input));
  assert.ok(alter.length >= 2);
  for (const call of alter) {
    assert.match(call.input, /PASSWORD 'SCRAM-SHA-256\$4096:/);
    assert.ok(passwords.every((p) => !call.input.includes(p)));
  }
});
