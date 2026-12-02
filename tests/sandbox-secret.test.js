import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { dropTrial, runTrial } from '../shared/scripts/genome/commands/trial.js';
import { trialLines, undoLine } from '../shared/scripts/genome/genome-pipeline.js';
import { ACCESSION, fakeClock, fakeDocker, SANDBOX_USER, TAXON_ID, trialWorkDir, USER } from './genome-trial-helpers.js';

const SECRET = 'S3cretForContainmentTest0000000x';
const SERVICE_FILE = `proposals/${ACCESSION}/sandbox/pg_service.conf`;

const filesUnder = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile())
  .map((e) => join(e.parentPath, e.name));

const run = (ctx, docker) => runTrial({
  workDir: ctx.workDir, taxonId: TAXON_ID, exec: docker.exec, now: fakeClock(), user: USER, sandboxUser: SANDBOX_USER, newPassword: () => SECRET, sleep: () => {}
});

test('the sandbox password stays in its service file across a fresh trial, a resume, a restart and --undo', async () => {
  const ctx = trialWorkDir();
  const printed = [];
  let failures = 2;
  const docker = fakeDocker({ ga: (call) => (call.directive === 'PRINT_TRANSCRIPT_IDS' && failures-- > 0 ? { exitCode: 255 } : undefined) });

  await assert.rejects(run(ctx, docker), (e) => {
    printed.push(e.message, e.stack ?? '');
    return /exited 255/.test(e.message);
  });
  await assert.rejects(run(ctx, docker), (e) => {
    printed.push(e.message, e.stack ?? '');
    return /exited 255/.test(e.message);
  });
  assert.deepEqual(docker.sandboxActions(), ['run']);

  docker.template.inspect = { ...docker.template.inspect, Id: `sha256:${'cd'.repeat(32)}` };
  const restarted = await run(ctx, docker);
  assert.match(restarted.restarted, /template image changed/);
  printed.push(...trialLines(restarted, ctx.workDir));

  assert.ok(readFileSync(ctx.files.serviceFile, 'utf-8').includes(SECRET));
  const strays = filesUnder(ctx.root).filter((f) => relative(join(ctx.root, 'annotated-genome-validation'), f) !== SERVICE_FILE)
    .filter((f) => readFileSync(f).includes(SECRET));
  assert.deepEqual(strays, []);

  const { record } = restarted;
  const provenance = JSON.stringify({ database: record.sandbox.database, templateImage: record.sandbox.templateImage, release: record.release });
  assert.ok(!provenance.includes(SECRET));

  printed.push(undoLine(await dropTrial({ workDir: ctx.workDir, exec: docker.exec }), ctx.workDir));

  const alter = docker.calls.filter((c) => typeof c.input === 'string' && /ALTER ROLE/.test(c.input));
  assert.ok(alter.length > 0);
  assert.ok(alter.every((c) => /PASSWORD 'SCRAM-SHA-256\$4096:/.test(c.input)));
  const leakedCalls = docker.calls.filter((c) => JSON.stringify(c.args).includes(SECRET) || String(c.input ?? '').includes(SECRET));
  assert.deepEqual(leakedCalls, []);
  assert.ok(printed.length > 0);
  assert.ok(!printed.join('\n').includes(SECRET));
});
