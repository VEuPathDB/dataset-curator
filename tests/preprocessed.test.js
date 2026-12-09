import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectPreprocessed } from '../shared/scripts/lib/preprocessed.js';
import { workAreaOf } from '../shared/scripts/lib/validation-workspace.js';

const LOC = { label: 'productNames GenBank', organism: 'o1', relative: 'P/o1/function/p/v/final', file: 'products.txt', datasetName: 'o1_p_RSRC' };

function area() {
  const workArea = mkdtempSync(join(tmpdir(), 'preprocess-'));
  mkdirSync(join(workArea, 'final'));
  writeFileSync(join(workArea, 'final/products.txt'), 'g1\tkinase\n');
  return workArea;
}
const typeReturning = (result) => ({ preprocessedFiles: (proposalDir, location, { workArea }) => result(workArea, location) });
const collect = (workArea, result, extra = {}) =>
  collectPreprocessed({ datasetType: typeReturning(result), proposalDir: '/p', proposalId: 'GCA_1', locations: [LOC], workArea, ...extra });

test('a work area that is a symbolic link is refused, even to a real directory', () => {
  const link = join(mkdtempSync(join(tmpdir(), 'linked-')), 'preprocess');
  symlinkSync(area(), link);
  assert.throws(() => collect(link, () => ({ files: [] })), /The preprocessing work area .*linked-[^/]*\/preprocess is a symbolic link; preprocess in the directory itself/);
});

test('collectPreprocessed hands the type the report it is given', () => {
  const workArea = area();
  const seen = [];
  const datasetType = { preprocessedFiles: (proposalDir, location, ctx) => { seen.push(ctx); return { files: [] }; } };
  const report = { proposalTree: 't' };
  collectPreprocessed({ datasetType, proposalDir: '/p', proposalId: 'GCA_1', locations: [LOC], workArea, report });
  assert.deepEqual(seen, [{ workArea, report, cache: {} }]);
});

test('collectPreprocessed gives the type one cache per call and names a problem every location reports once', () => {
  const workArea = area();
  const caches = [];
  const datasetType = { preprocessedFiles: (proposalDir, location, { cache }) => { caches.push(cache); return { files: [], problems: ['shared trouble'] }; } };
  const run = () => collectPreprocessed({ datasetType, proposalDir: '/p', proposalId: 'GCA_1', locations: [LOC, { ...LOC, label: 'geneName GenBank', relative: 'P/o1/other/final' }], workArea });
  assert.throws(run, (e) => (e.message.match(/shared trouble/g) ?? []).length === 1 && /productNames GenBank: shared trouble/.test(e.message));
  assert.equal(caches[0], caches[1]);
  assert.throws(run);
  assert.notEqual(caches[2], caches[0]);
});

test('workAreaOf is proposals/<id>/preprocess under the type directory', () => {
  assert.equal(workAreaOf('/root/annotated-genome-validation', 'GCA_1'), '/root/annotated-genome-validation/proposals/GCA_1/preprocess');
});

test('collectPreprocessed maps each file to its delivery path and keeps provenance by delivery directory', () => {
  const workArea = area();
  const { sources, provenance } = collect(workArea, (w) => ({ files: [{ path: 'products.txt', from: join(w, 'final/products.txt') }], problems: [], provenance: { build: 'abc' } }));
  assert.deepEqual(sources, { 'P/o1/function/p/v/final/products.txt': realpathSync(join(workArea, 'final/products.txt')) });
  assert.deepEqual(provenance, { 'P/o1/function/p/v/final': { build: 'abc' } });
});

test('a missing work area is refused, naming it', () => {
  assert.throws(() => collect(join(tmpdir(), 'no-such-work-area'), () => ({ files: [] })),
    /No preprocessing work area for GCA_1 at .*no-such-work-area; run preprocessing there first/);
});

test('the type\'s problems are refused under the entry label', () => {
  const workArea = area();
  assert.throws(() => collect(workArea, () => ({ files: [], problems: ['genome-build.json is stale; run genome-pipeline.js build'] })),
    /GCA_1: the preprocessing work area cannot be delivered:\n  - productNames GenBank: genome-build\.json is stale/);
});

test('bad paths and sources are each refused', () => {
  const workArea = area();
  const outside = mkdtempSync(join(tmpdir(), 'outside-'));
  writeFileSync(join(outside, 'x.txt'), 'x');
  symlinkSync(join(outside, 'x.txt'), join(workArea, 'final/link.txt'));
  const cases = [
    [{ path: '../escape.txt', from: join(workArea, 'final/products.txt') }, /\.\.\/escape\.txt is not a relative path inside the delivery directory/],
    [{ path: '/abs.txt', from: join(workArea, 'final/products.txt') }, /\/abs\.txt is not a relative path inside the delivery directory/],
    [{ path: 'x.txt', from: join(outside, 'x.txt') }, /is outside the work area/],
    [{ path: 'link.txt', from: join(workArea, 'final/link.txt') }, /is outside the work area/],
    [{ path: 'dir', from: join(workArea, 'final') }, /is not a regular file/],
    [{ path: 'none.txt', from: join(workArea, 'final/none.txt') }, /does not exist/],
    [{ path: '.', from: join(workArea, 'final/products.txt') }, /: \. is not a relative path inside the delivery directory/],
    [{ path: 'sub/', from: join(workArea, 'final/products.txt') }, /sub\/ is not a relative path inside the delivery directory/],
    [{ path: 'x.txt', from: 'final/products.txt' }, /`from` must be an absolute path/]
  ];
  for (const [file, message] of cases) {
    assert.throws(() => collect(workArea, () => ({ files: [file] })), message, file.path);
  }
});

test('a work area that is a file is refused as missing', () => {
  const workArea = area();
  assert.throws(() => collect(join(workArea, 'final/products.txt'), () => ({ files: [] })), /No preprocessing work area for GCA_1/);
});

test('a delivery path that is a directory prefix of another, delivered or rendered, is refused', () => {
  const workArea = area();
  const from = join(workArea, 'final/products.txt');
  assert.throws(() => collect(workArea, () => ({ files: [{ path: 'a', from }, { path: 'a/b.txt', from }] })),
    /productNames GenBank: a\/b\.txt: P\/o1\/function\/p\/v\/final\/a\/b\.txt clashes with P\/o1\/function\/p\/v\/final\/a$/m);
  assert.throws(() => collect(workArea, () => ({ files: [{ path: 'a/b.txt', from }, { path: 'a', from }] })),
    /final\/a clashes with .*final\/a\/b\.txt/);
  assert.throws(() => collect(workArea, () => ({ files: [{ path: 'a/b.txt', from }] }), { rendered: { 'P/o1/function/p/v/final/a': 'text' } }),
    /final\/a\/b\.txt clashes with .*final\/a$/m);
});

test('a delivery path given twice, or also rendered as text, is refused', () => {
  const workArea = area();
  const from = join(workArea, 'final/products.txt');
  assert.throws(() => collect(workArea, () => ({ files: [{ path: 'products.txt', from }, { path: 'products.txt', from }] })), /products\.txt is delivered twice/);
  assert.throws(() => collect(workArea, () => ({ files: [{ path: 'products.txt', from }] }), { rendered: { 'P/o1/function/p/v/final/products.txt': 'text' } }),
    /products\.txt is delivered twice/);
});

const LOC2 = { ...LOC, label: 'geneName GenBank', relative: 'P/o1/other/final' };
const collectTwo = (workArea, first, second) => {
  const datasetType = { preprocessedFiles: (proposalDir, location, { workArea: w }) => (location === LOC ? first : second)(w) };
  return collectPreprocessed({ datasetType, proposalDir: '/p', proposalId: 'GCA_1', locations: [LOC, LOC2], workArea });
};

test('collectPreprocessed maps fromProvider and workspace files', () => {
  const workArea = area();
  const from = join(workArea, 'final/products.txt');
  const real = realpathSync(from);
  const { fromProvider, workspace } = collectTwo(workArea,
    () => ({ fromProvider: [{ path: 'a.gz', from }], workspace: [{ path: 'x/build.gff3', from }, { path: 'commands.md', text: 'c' }] }),
    () => ({ fromProvider: [{ path: 'a.gz', from }] }));
  assert.deepEqual(fromProvider, { 'a.gz': real });
  assert.deepEqual(workspace, {
    'P/o1/function/p/v/workspace/x/build.gff3': { from: real },
    'P/o1/function/p/v/workspace/commands.md': { text: 'c' }
  });
});

test('a type that returns no fromProvider or workspace gets empty maps', () => {
  const workArea = area();
  const { fromProvider, workspace } = collect(workArea, () => ({ files: [] }));
  assert.deepEqual(fromProvider, {});
  assert.deepEqual(workspace, {});
});

test('a fromProvider path given with two different sources is refused', () => {
  const workArea = area();
  writeFileSync(join(workArea, 'final/other.txt'), 'o');
  assert.throws(() => collectTwo(workArea,
    (w) => ({ fromProvider: [{ path: 'a.gz', from: join(w, 'final/products.txt') }] }),
    (w) => ({ fromProvider: [{ path: 'a.gz', from: join(w, 'final/other.txt') }] })),
  /geneName GenBank: a\.gz: a\.gz is given two different sources/);
});

test('bad workspace and fromProvider paths and sources are refused', () => {
  const workArea = area();
  const outside = mkdtempSync(join(tmpdir(), 'outside-'));
  writeFileSync(join(outside, 'x.txt'), 'x');
  const good = join(workArea, 'final/products.txt');
  const cases = [
    [{ path: '../x', from: good }, /productNames GenBank: \.\.\/x is not a relative path inside the delivery directory/],
    [{ path: '/abs.txt', from: good }, /productNames GenBank: \/abs\.txt is not a relative path inside the delivery directory/],
    [{ path: 'x.txt', from: join(outside, 'x.txt') }, /productNames GenBank: x\.txt: .* is outside the work area/],
    [{ path: 'dir', from: join(workArea, 'final') }, /productNames GenBank: dir: .* is not a regular file/]
  ];
  for (const key of ['fromProvider', 'workspace']) {
    for (const [file, message] of cases) {
      assert.throws(() => collect(workArea, () => ({ [key]: [file] })), message, `${key} ${file.path}`);
    }
  }
  assert.throws(() => collect(workArea, () => ({ workspace: [{ path: 'y.txt' }] })), /productNames GenBank: y\.txt: needs `from` or `text`/);
  assert.throws(() => collect(workArea, () => ({ fromProvider: [{ path: 'y.txt' }] })), /productNames GenBank: y\.txt: `from` must be an absolute path/);
});

test('a workspace path given twice in one location is refused', () => {
  const workArea = area();
  const from = join(workArea, 'final/products.txt');
  assert.throws(() => collect(workArea, () => ({ workspace: [{ path: 'b.gff3', from }, { path: 'b.gff3', text: 't' }] })),
    /productNames GenBank: b\.gff3: P\/o1\/function\/p\/v\/workspace\/b\.gff3 is delivered twice/);
});
