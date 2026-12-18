import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, cpSync, rmSync } from 'node:fs';
import { join, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { alignTo } from './helpers.js';

const cli = new URL('../shared/scripts/render-proposal.js', import.meta.url).pathname;
const fixtures = new URL('./fixtures/proposals/', import.meta.url).pathname;

function run(args) {
  const result = spawnSync('node', [cli, ...args], { encoding: 'utf-8' });
  return { stdout: result.stdout, stderr: result.stderr, status: result.status };
}

test('prints XML for a proposal directory', () => {
  const out = execFileSync('node', [cli, fixtures + 'GCA_000001.1'], { encoding: 'utf-8' });
  assert.match(out, /<datasetPresenter name="tfakST-1_primary_genome_RSRC"/);
});

test('--name prints only the presenter name', () => {
  const out = execFileSync('node', [cli, '--name', fixtures + 'PRJNA000002'], { encoding: 'utf-8' });
  assert.equal(out.trim(), 'tfakST1_Doe_heat_shock_2024_rnaSeq_RSRC');
});

test('--name prints the one presenter name of a multi-organism proposal', (t) => {
  const dir = join(mkdtempSync(join(tmpdir(), 'render-names-')), 'PRJNA000002');
  t.after(() => rmSync(join(dir, '..'), { recursive: true, force: true }));
  cpSync(fixtures + 'PRJNA000002', dir, { recursive: true });
  alignTo(dir, [{ abbrev: 'tfakST1' }, { abbrev: 'tfakST2' }], { SAMN1: ['tfakST1', 'tfakST2'], SAMN2: ['tfakST1', 'tfakST2'] });
  assert.equal(run(['--name', dir]).stdout, 'Doe_heat_shock_2024_rnaSeq_RSRC\n');
});

test('a type that amends presenters has no presenter to render', () => {
  const result = run([fixtures + 'tfakST1_productNames_20261111']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /functional-update proposals have no presenter; they add a history row to tfakST1_primary_genome_RSRC at load/);
  assert.equal(run(['--name', fixtures + 'tfakST1_productNames_20261111']).stdout, 'tfakST1_primary_genome_RSRC\n');
});

test('fails with a clear message for a missing directory', () => {
  assert.throws(
    () => execFileSync('node', [cli, '/no/such/dir'], { encoding: 'utf-8', stdio: 'pipe' }),
    (err) => /No manifest\.json/.test(err.stderr)
  );
});

test('prints no warning when overrides only use known injector prop keys', () => {
  const { stdout, stderr, status } = run([fixtures + 'PRJNA000002']);
  assert.equal(status, 0);
  assert.doesNotMatch(stderr, /Warning:/);
  assert.match(stdout, /<datasetPresenter/);
});

test('warns on stderr about injector props absent from the renderer defaults', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'render-cli-warn-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const src = fixtures + 'PRJNA000002';
  const dest = join(tmp, basename(src));
  cpSync(src, dest, { recursive: true });
  const presenterPath = join(dest, 'curated', 'presenter.json');
  const presenter = JSON.parse(readFileSync(presenterPath, 'utf-8'));
  presenter.injectorProps = { graphType: 'line', graphXAxisSamplesDescription: 'condition', notARealDefault: 'x', alsoUnknown: 'y' };
  writeFileSync(presenterPath, JSON.stringify(presenter));
  const { stderr, status } = run([dest]);
  assert.equal(status, 0);
  assert.match(stderr, /Warning: injector props not in defaults: notARealDefault, alsoUnknown/);
});

test('--dataset prints the organism-file entry, checked against the checkout classes.xml', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'render-cli-dataset-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', repo]);
  mkdirSync(join(repo, 'Model/lib/xml/datasetPresenters'), { recursive: true });
  mkdirSync(join(repo, 'Model/lib/xml/datasetClass'), { recursive: true });
  cpSync(join(fixtures, '..', 'classes.xml'), join(repo, 'Model/lib/xml/datasetClass/classes.xml'));
  cpSync(fixtures + 'PRJNA000002', join(repo, 'Proposals/PRJNA000002'), { recursive: true });
  const { stdout, status } = run(['--dataset', join(repo, 'Proposals/PRJNA000002')]);
  assert.equal(status, 0);
  assert.equal(stdout, readFileSync(fixtures + 'PRJNA000002/expected-dataset.xml', 'utf-8'));
});

test('--dataset refuses a proposal without dataset entries', () => {
  const { stderr, status } = run(['--dataset', fixtures + 'GCA_000001.1']);
  assert.equal(status, 1);
  assert.match(stderr, /Error: GCA_000001\.1 has no dataset entries, so there is no dataset entry or artifact to render/);
});

function genomeCheckout(t) {
  const repo = mkdtempSync(join(tmpdir(), 'render-cli-genome-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', repo]);
  mkdirSync(join(repo, 'Model/lib/xml/datasetPresenters'), { recursive: true });
  mkdirSync(join(repo, 'Model/lib/xml/datasetClass'), { recursive: true });
  cpSync(join(fixtures, '..', 'classes.xml'), join(repo, 'Model/lib/xml/datasetClass/classes.xml'));
  const dir = join(repo, 'Proposals/GCA_000001.1');
  cpSync(fixtures + 'GCA_000001.1', dir, { recursive: true });
  const entry = (soTerm) => ({
    datasetClass: 'fasta_secondary_genome', name: 'scaffolds', version: '2026-09-18',
    props: { ncbiTaxonId: '$$ncbiTaxonId$$', table: '', soTerm, sourceIdRegex: '^(\\S+)' },
    source: { type: 'url', urls: ['https://example.org/scaffolds.fasta.gz'] }
  });
  writeFileSync(join(dir, 'curated', 'datasets.json'), JSON.stringify({ schemaVersion: 2, datasets: [entry('supercontig'), entry('contig')] }));
  return dir;
}

test('--dataset prints one dataset element per entry, in entry order', (t) => {
  const { stdout, status, stderr } = run(['--dataset', genomeCheckout(t)]);
  assert.equal(status, 0, stderr);
  assert.equal(stdout.match(/<dataset class=/g).length, 2);
  assert.ok(stdout.indexOf('>supercontig<') < stdout.indexOf('>contig<'));
});

test('--artifacts refuses a type with no loading artifacts', (t) => {
  const { stderr, status } = run(['--artifacts', join(tmpdir(), 'render-cli-unused'), genomeCheckout(t)]);
  assert.equal(status, 1);
  assert.match(stderr, /genome-assembly proposals have no loading artifacts to preview/);
});

test('--artifacts names the type before validating entries it can never render', () => {
  const { stderr, status } = run(['--artifacts', join(tmpdir(), 'render-cli-unused'), fixtures + 'GCA_000001.1']);
  assert.equal(status, 1);
  assert.match(stderr, /genome-assembly proposals have no loading artifacts to preview/);
});

test('previews the build as NN unless --build gives one', (t) => {
  const dir = join(mkdtempSync(join(tmpdir(), 'render-build-')), 'PRJNA000002');
  t.after(() => rmSync(join(dir, '..'), { recursive: true, force: true }));
  cpSync(fixtures + 'PRJNA000002', dir, { recursive: true });
  assert.match(run([dir]).stdout, /<history buildNumber="NN"\/>/);
  assert.match(run(['--build', '73', dir]).stdout, /<history buildNumber="73"\/>/);
});

test('a type with renderPresenters prints each presenter, separated by a blank line', () => {
  const hook = new URL('./fixtures/two-presenters-hook.js', import.meta.url).pathname;
  const result = spawnSync('node', ['--import', hook, cli, fixtures + 'GCA_000001.1'], { encoding: 'utf-8', env: { ...process.env, TWO_PRESENTERS_TYPE: '1' } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^ {2}<datasetPresenter name="A_RSRC"/);
  assert.match(result.stdout, /<\/datasetPresenter>\n\n {2}<datasetPresenter name="B_RSRC"/);
  assert.equal(result.stdout.match(/<datasetPresenter /g).length, 2);
});
