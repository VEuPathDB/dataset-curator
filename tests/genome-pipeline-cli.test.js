import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { runTrial } from '../shared/scripts/genome/commands/trial.js';
import { trialLines, undoLine } from '../shared/scripts/genome/genome-pipeline.js';
import { FUNCTIONAL_GFF3, functionalWorkDir } from './genome-functional-helpers.js';
import { CM, fakeApiCommonData, fetchedWorkDir, gffLine, perlMissing, tempDir, writeRecipe } from './genome-helpers.js';
import { FAKE_PASSWORD, FAKE_TEMPLATE_REF, fakeClock, fakeDocker, SANDBOX, SANDBOX_USER, TAXON_ID, TEMPLATE, trialWorkDir, USER } from './genome-trial-helpers.js';

const CLI = new URL('../shared/scripts/genome/genome-pipeline.js', import.meta.url).pathname;
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf-8' });

test('no command prints usage and exits 1', () => {
  const r = cli();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Usage: node genome-pipeline\.js fetch <assemblyAccession> --workDir <dir>/);
});

test('--workDir is required, and fetch takes exactly one accession', () => {
  assert.match(cli('survey').stderr, /--workDir is required/);
  const r = cli('fetch', '--workDir', tempDir('cli-'));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /fetch takes one assembly accession/);
});

test('an option the command does not take is a usage error', () => {
  const dir = tempDir('cli-');
  for (const args of [['fetch', 'GCA_000000001.1', '--apiCommonData', '/x'], ['survey', '--preprocessGFF3', '/x'], ['build', '--preprocessGFF3', '/x']]) {
    const r = cli(...args, '--workDir', dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, new RegExp(`${args[0]} does not take --(apiCommonData|preprocessGFF3)\\.\\nUsage:`));
  }
});

test('a command failure prints the PipelineError and exits 1', () => {
  const r = cli('survey', '--workDir', tempDir('cli-'));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^Error: survey: --apiCommonData: is required\nNext: pass --apiCommonData <an ApiCommonData checkout>/);
});

test('survey, build and finalize run from the command line', { skip: perlMissing }, async () => {
  const workDir = await fetchedWorkDir();
  const apiCommonData = fakeApiCommonData();
  let r = cli('survey', '--workDir', workDir, '--apiCommonData', apiCommonData);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^suggested error attributes\/attributeNotInMap \(1\): gene \(ISF coding_gene\) carries keys the map does not list: is_ordered \[TST_0020\]$/m);
  assert.match(r.stdout, /^Wrote .*survey\.json$/m);
  writeRecipe(workDir);
  r = cli('build', '--workDir', workDir, '--apiCommonData', apiCommonData);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^ {2}addMrnaToGeneCds: 3$/m);
  r = cli('finalize', '--workDir', workDir, '--apiCommonData', apiCommonData);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^ {2}final\/primary_chromosome: 1 sequences$/m);
  assert.match(r.stdout, /^Wrote .*genome-build\.json$/m);
});

test('trial takes --taxonId, or --undo; the sandbox replaces --image, --gusConfig and --keep', () => {
  const dir = tempDir('cli-');
  let r = cli('trial', '--workDir', dir, '--undo', '--taxonId', '284813');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /trial --undo takes no --taxonId\.\nUsage:/);
  for (const retired of [['--image', 'x'], ['--gusConfig', 'x'], ['--keep']]) {
    r = cli('trial', '--workDir', dir, '--taxonId', '284813', ...retired);
    assert.equal(r.status, 1, retired[0]);
    assert.match(r.stderr, new RegExp(`trial does not take ${retired[0]}\\.\\nUsage:`));
  }
  r = cli('fetch', 'GCA_000000001.1', '--workDir', dir, '--image', 'gus_isf:local');
  assert.match(r.stderr, /fetch does not take --image\.\nUsage:/);
  r = cli('trial', '--workDir', dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^Error: trial: --taxonId: must be an NCBI taxon id/);
  r = cli('trial', '--workDir', dir, '--taxonId', '284813');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^Error: trial: .*: is not a proposal work area/);
  r = cli('trial', '--workDir', dir, '--undo');
  assert.match(r.stderr, /^Error: trial: .*: is not a proposal work area/);
  assert.match(cli().stderr, /node genome-pipeline\.js trial --workDir <dir> --taxonId <ncbi taxon id>\n/);
  assert.match(cli().stderr, /node genome-pipeline\.js trial --workDir <dir> --undo/);
  assert.doesNotMatch(cli().stderr, /--gusConfig|--keep|--image/);
});

test('functional takes only --workDir, prints a line per dataset, and exits 1 on an error finding', () => {
  let r = cli('functional', '--workDir', tempDir('cli-'), '--image', 'gus_isf:local');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /functional does not take --image\.\nUsage:/);
  r = cli('functional', '--workDir', functionalWorkDir());
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^ {2}productNames GenBank: 2$/m);
  assert.match(r.stdout, /^ {2}dbxref_simple interpro_from_annotation: 1$/m);
  assert.match(r.stdout, /^info functional\/emptyClass \(1\): datasets with no rows; no file is written for them \[comments\/GenBank_gene\]$/m);
  assert.match(r.stdout, /^Wrote .*functional\.json$/m);
  const orphan = functionalWorkDir({ gff3: `${FUNCTIONAL_GFF3}${gffLine(CM, 'ncRNA', 2000, 2072, '+', 'ID=rna-orphan;product=orphan ncRNA')}\n` });
  r = cli('functional', '--workDir', orphan);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^error functional\/unresolvedFeature \(1\): .* \[rna-orphan\]$/m);
  assert.match(cli().stderr, /node genome-pipeline\.js functional --workDir <dir>/);
});

test('after a trial the CLI names the sandbox and how to connect to it, and never prints the password', async () => {
  const ctx = trialWorkDir();
  const docker = fakeDocker();
  const result = await runTrial({
    workDir: ctx.workDir, taxonId: TAXON_ID, exec: docker.exec, now: fakeClock(), user: USER, sandboxUser: SANDBOX_USER,
    newPassword: () => FAKE_PASSWORD, sleep: () => {}
  });
  const lines = trialLines(result, ctx.workDir);
  assert.equal(lines[0], `Sandbox: ${SANDBOX} (${FAKE_TEMPLATE_REF}, ${'ab'.repeat(6)})`);
  assert.equal(lines[1], `Connect: docker exec -it ${SANDBOX} psql -U isf_login -d ${TEMPLATE}`);
  assert.ok(lines.includes(`Wrote ${join(ctx.workDir, 'trial', 'trial.json')}`));
  assert.ok(lines.every((line) => !line.includes(FAKE_PASSWORD)));
  const restarted = trialLines({ ...result, restarted: 'trial already finished' }, ctx.workDir);
  assert.equal(restarted[2], 'Restarted: trial already finished');
  const started = trialLines({ ...result, connect: { ...result.connect, started: { was: 'exited', port: 49999 } } }, ctx.workDir);
  assert.deepEqual(started.slice(1, 3), [lines[1], `Started sandbox ${SANDBOX} again (it was exited); port 49999`]);
});

test('trial --undo reports the removed container, a legacy server sandbox, or that there was nothing', () => {
  const trialJson = join('/w', 'trial', 'trial.json');
  assert.equal(undoLine({ dropped: SANDBOX }, '/w'), `Removed sandbox ${SANDBOX}; removed ${trialJson}`);
  assert.equal(undoLine({ legacy: 'old_sbx' }, '/w'), `Server sandbox old_sbx was not dropped: drop it by hand; removed ${trialJson}`);
  assert.equal(undoLine({ dropped: null }, '/w'), 'No trial.json; nothing to drop');
  assert.equal(undoLine({ dropped: SANDBOX, absent: true }, '/w'), `Sandbox ${SANDBOX} was already gone; removed ${trialJson}`);
  assert.equal(undoLine({ legacy: null }, '/w'), `No server sandbox recorded; removed ${trialJson}`);
});

test('report takes only --workDir and runs the report command', () => {
  const dir = tempDir('cli-');
  let r = cli('report', '--workDir', dir, '--apiCommonData', '/x');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /report does not take --apiCommonData\.\nUsage:/);
  r = cli('report', '--workDir', dir);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^Error: report: .*genome-build\.json: is missing\nNext: run finalize first/);
  assert.match(cli().stderr, /node genome-pipeline\.js report --workDir <dir>/);
});
