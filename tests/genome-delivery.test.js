import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as genome from '../shared/scripts/dataset-types/genome-assembly.js';
import { entryDeliveries, datasetsOf, constantsOf } from '../shared/scripts/dataset-types/_common.js';
import { parseDatasetClass } from '../shared/scripts/lib/dataset-classes.js';
import { collectPreprocessed } from '../shared/scripts/lib/preprocessed.js';
import { copyStaging } from '../shared/scripts/lib/delivery-ops.js';
import { readPreprocessed } from '../shared/scripts/dataset-types/genome-assembly/preprocess.js';
import { fixtures } from './helpers.js';
import { genomeWorkArea, amendedProposal, editJson, FETCH_URLS, PARTITIONS, PROTEIN_URL, SANDBOX } from './genome-work-area.js';

const classes = readFileSync(join(fixtures, 'classes.xml'), 'utf-8');
const classOf = (className) => parseDatasetClass(classes, className);

/** An amended proposal's entry locations, and a report that validated its work area as it is now. */
function delivering(options) {
  const workArea = genomeWorkArea(options);
  const { dir, manifest } = amendedProposal(workArea);
  const locations = entryDeliveries(manifest, datasetsOf(dir, manifest), { classOf, constants: constantsOf(dir), datasetType: genome });
  return { workArea, dir, locations, report: { preprocess: readPreprocessed(workArea).sha256 } };
}
const collect = (d, report = d.report) => collectPreprocessed({ datasetType: genome, proposalDir: d.dir, proposalId: 'GCA_000001.1', locations: d.locations, workArea: d.workArea, report });
const G = 'FungiDB/tfakST-1/genome';

test('the genome hook delivers each partition\'s files and each functional file under its entry, with provenance', () => {
  const d = delivering();
  const { sources, provenance } = collect(d);
  const from = (rel) => realpathSync(join(d.workArea, rel));
  assert.deepEqual(sources, {
    [`${G}/chromosome_GenBank_fasta/2024-03-05/final/genome.fasta`]: from('final/primary_chromosome/genome.fasta'),
    [`${G}/chromosome_GenBank_fasta/2024-03-05/final/chromosomeMap.txt`]: from('final/primary_chromosome/chromosomeMap.txt'),
    [`${G}/contig_GenBank_fasta/2024-03-05/final/genome.fasta`]: from('final/secondary_contig/genome.fasta'),
    [`${G}/mitochondrial_chromosome_GenBank_fasta/2024-03-05/final/genome.fasta`]: from('final/organelle_mitochondrion/genome.fasta'),
    [`${G}/chromosome_GenBank_gff3/2024-03-05/final/genome.gff`]: from('final/primary_chromosome/genome.gff'),
    [`${G}/chromosome_GenBank_gff3/2024-03-05/final/transcriptInfoAndIds`]: from('final/primary_chromosome/transcriptInfoAndIds'),
    [`${G}/contig_GenBank_gff3/2024-03-05/final/genome.gff`]: from('final/secondary_contig/genome.gff'),
    [`${G}/contig_GenBank_gff3/2024-03-05/final/transcriptInfoAndIds`]: from('final/secondary_contig/transcriptInfoAndIds'),
    'FungiDB/tfakST-1/function/GenBank_product_names/2024-04-01/final/products.txt': from('final/function/productNames/GenBank/products.txt'),
    'FungiDB/tfakST-1/function/GenBank_gene_names/2024-04-01/final/geneName.txt': from('final/function/geneName/GenBank/geneName.txt'),
    'FungiDB/tfakST-1/dbxref/uniprot_from_annotation/2024-04-01/final/mapping.txt': from('final/function/dbxref_simple/uniprot_from_annotation/mapping.txt'),
    'FungiDB/tfakST-1/dbxref/ensemblgenomes_gn_from_annotation/2024-04-01/final/mapping.txt': from('final/function/dbxref_simple/ensemblgenomes_gn_from_annotation/mapping.txt')
  });
  const summary = { ...d.report.preprocess, database: SANDBOX.database, templateImage: SANDBOX.templateImage, release: '20261105T000000', generator: '4.0.0' };
  assert.deepEqual(Object.values(provenance), d.locations.map(() => summary));
});

test('the hook refuses a work area that changed since validation, naming it once per delivery, and a report without preprocessing', () => {
  const d = delivering();
  editJson(join(d.workArea, 'trial/trial.json'), (r) => ({ ...r, startedAt: '2026-11-06T00:00:00.000Z' }));
  assert.throws(() => collect(d), (e) => (e.message.match(/the work area changed since validation; validate again/g) ?? []).length === 1);
  assert.throws(() => collect(delivering(), { proposalTree: 't' }), /the verification report records no preprocessing; validate again/);
});

test('the hook refuses an undeliverable or unreadable work area under the entry label', () => {
  const failed = delivering();
  editJson(join(failed.workArea, 'trial/trial.json'), (r) => ({ ...r, result: 'failed' }));
  assert.throws(() => collect(failed, { preprocess: readPreprocessed(failed.workArea).sha256 }),
    /GCA_000001\.1: the preprocessing work area cannot be delivered:\n  - fasta_primary_genome_sequence \$\$genomeSource\$\$ \(chromosome\): trial\/trial\.json: the trial result is "failed"/);
  const d = delivering();
  rmSync(join(d.workArea, 'functional.json'));
  assert.throws(() => collect(d), /functional\.json: is missing/);
});

test('the hook refuses an entry with no partition, no features, no functional dataset, or another file name', () => {
  const d = delivering();
  const at = (className) => d.locations.find((l) => l.entry.datasetClass === className);
  const withEntry = (location, entry) => ({ ...location, entry: { ...location.entry, ...entry } });
  const strays = [
    withEntry(at('fasta_secondary_genome'), { props: { ...at('fasta_secondary_genome').entry.props, soTerm: 'supercontig' } }),
    withEntry(at('fasta_organelle_genome'), { datasetClass: 'NoPreprocess_organelle_genome_features' }),
    withEntry(at('productNames'), { name: 'RefSeq' }),
    { ...at('geneName'), file: 'names.txt' }
  ];
  assert.throws(() => collect({ ...d, locations: strays }), (e) => [
    /no partition in genome-build\.json is secondary with soTerm supercontig; re-run amend-proposal\.js/,
    /partition organelle_mitochondrion has no features to load; re-run amend-proposal\.js/,
    /functional\.json has no productNames dataset named RefSeq; re-run amend-proposal\.js/,
    /functional\.json gives final\/function\/geneName\/GenBank\/geneName\.txt, but the class loads names\.txt/
  ].every((re) => re.test(e.message)));
});

test('the hook keeps nothing between deliveries: a stale work area refuses every time, and a fixed one passes', () => {
  const d = delivering();
  const path = join(d.workArea, 'trial/trial.json');
  const original = readFileSync(path, 'utf-8');
  editJson(path, (r) => ({ ...r, startedAt: '2026-11-06T00:00:00.000Z' }));
  const stale = /the work area changed since validation; validate again/;
  assert.throws(() => collect(d), stale);
  assert.throws(() => collect(d), stale);
  writeFileSync(path, original);
  assert.ok(Object.keys(collect(d).sources).length > 0);
});

test('the hook names a features partition the trial produced no transcriptInfoAndIds for', () => {
  const d = delivering();
  editJson(join(d.workArea, 'trial/trial.json'), (r) => ({ ...r, outputs: {} }));
  assert.throws(() => collect(d, { preprocess: readPreprocessed(d.workArea).sha256 }), /primary_chromosome: the trial has no transcriptInfoAndIds for it/);
});

test('a second organelle maps to its own partition', () => {
  const apicoplast = {
    role: 'organelle', soTerm: 'apicoplast_chromosome', organelle: 'apicoplast', sequenceCount: 1, dir: 'final/organelle_apicoplast', featureCount: 0, gffLines: 0,
    final: { gff: null, fasta: 'genome.fasta', chromosomeMap: null }, featureTypes: {}, maxIntron: 0, fasta: '>AP1\nCCCC\n', transcripts: []
  };
  const d = delivering({ partitions: [...PARTITIONS, apicoplast] });
  const { sources } = collect(d);
  assert.equal(sources[`${G}/apicoplast_chromosome_GenBank_fasta/2024-03-05/final/genome.fasta`], realpathSync(join(d.workArea, 'final/organelle_apicoplast/genome.fasta')));
  assert.equal(sources[`${G}/mitochondrial_chromosome_GenBank_fasta/2024-03-05/final/genome.fasta`], realpathSync(join(d.workArea, 'final/organelle_mitochondrion/genome.fasta')));
});

test('the hook refuses a genome-build.json, functional.json or genome report that changed since validation, as it does a trial.json', () => {
  for (const file of ['genome-build.json', 'functional.json', 'report/genome-report.json']) {
    const d = delivering();
    appendFileSync(join(d.workArea, file), '\n');
    assert.throws(() => collect(d), /the work area changed since validation; validate again/, file);
  }
});

test('two organisms of one proposal deliver each partition under their own paths', () => {
  const d = delivering();
  const [first] = d.locations.filter((l) => l.entry.datasetClass === 'fasta_primary_genome_sequence');
  const second = { ...first, organism: 'tfakST-2', relative: first.relative.replace('tfakST-1', 'tfakST-2') };
  const { sources } = collect({ ...d, locations: [first, second] });
  assert.deepEqual(Object.keys(sources).filter((p) => p.endsWith('/genome.fasta')),
    [`${G}/chromosome_GenBank_fasta/2024-03-05/final/genome.fasta`, 'FungiDB/tfakST-2/genome/chromosome_GenBank_fasta/2024-03-05/final/genome.fasta']);
});

const PRIMARY = `${G}/chromosome_GenBank_fasta/2024-03-05`;
const PIPELINE = `${G}/chromosome_GenBank_gff3/2024-03-05`;
const NCBI_NAMES = Object.values(FETCH_URLS).map((url) => url.split('/').at(-1));
const RERUN_BUILD = /re-run genome-pipeline\.js build, finalize and trial, then validate again/;

test('the genome hook delivers the NCBI files to fromProvider and the pipeline files to the primary features workspace', () => {
  const d = delivering();
  const { fromProvider, workspace } = collect(d);
  assert.deepEqual(Object.keys(fromProvider).sort(), [...NCBI_NAMES].sort());
  for (const name of NCBI_NAMES) assert.equal(fromProvider[name], realpathSync(join(d.workArea, 'fetch', name)));
  const primary = Object.keys(workspace).filter((p) => p.startsWith(`${PIPELINE}/workspace/`)).map((p) => p.slice(`${PIPELINE}/workspace/`.length));
  assert.deepEqual(primary.sort(), [
    'build.json', 'commands.md', 'fetch.json', 'genome-build.json', 'genome-report.json', 'genome-report.md', 'ids.tsv', 'normalized.gff3',
    'primary_chromosome/genome.gff3', 'recipe.json', 'survey.json', 'trial.json'
  ]);
  const at = (rel) => workspace[`${PIPELINE}/workspace/${rel}`];
  assert.deepEqual(at('fetch.json'), { from: realpathSync(join(d.workArea, 'fetch/fetch.json')) });
  assert.deepEqual(at('normalized.gff3'), { from: realpathSync(join(d.workArea, 'build/normalized.gff3')) });
  assert.deepEqual(at('build.json'), { from: realpathSync(join(d.workArea, 'build/build.json')) });
  assert.deepEqual(at('trial.json'), { from: realpathSync(join(d.workArea, 'trial/trial.json')) });
  assert.equal(typeof at('commands.md').text, 'string');
});

test('delivery workspace includes the genome report', () => {
  const d = delivering();
  const { workspace } = collect(d);
  for (const name of ['genome-report.json', 'genome-report.md']) {
    assert.deepEqual(workspace[`${PIPELINE}/workspace/${name}`], { from: realpathSync(join(d.workArea, 'report', name)) });
  }
  assert.ok(!Object.keys(workspace).some((p) => p.endsWith('genome-report-summary.md')));
});

test('the genome hook delivers the protein file to fromProvider when fetch found one', () => {
  const fetched = collect(delivering({ protein: 'fetched' }));
  assert.equal(Object.keys(fetched.fromProvider).length, 4);
  assert.ok(Object.hasOwn(fetched.fromProvider, PROTEIN_URL.split('/').at(-1)));
  assert.ok(PROTEIN_URL.endsWith('_protein.faa.gz'));
  assert.equal(Object.keys(collect(delivering({ protein: 'none' })).fromProvider).length, 3);
  const old = delivering({ protein: 'absent' });
  assert.ok(!Object.hasOwn(JSON.parse(readFileSync(join(old.workArea, 'fetch/fetch.json'), 'utf-8')).files, 'protein'));
  assert.equal(Object.keys(collect(old).fromProvider).length, 3);
});

test('each features entry\'s workspace gets its partition\'s build GFF3, and functional entries get commands.md', () => {
  const d = delivering();
  const { workspace } = collect(d);
  assert.deepEqual(workspace[`${G}/chromosome_GenBank_gff3/2024-03-05/workspace/primary_chromosome/genome.gff3`], { from: realpathSync(join(d.workArea, 'build/primary_chromosome/genome.gff3')) });
  assert.deepEqual(workspace[`${G}/contig_GenBank_gff3/2024-03-05/workspace/secondary_contig/genome.gff3`], { from: realpathSync(join(d.workArea, 'build/secondary_contig/genome.gff3')) });
  const functional = Object.keys(workspace).filter((p) => !p.startsWith(`${G}/`));
  assert.deepEqual(functional.sort(), [
    'FungiDB/tfakST-1/dbxref/ensemblgenomes_gn_from_annotation/2024-04-01/workspace/commands.md',
    'FungiDB/tfakST-1/dbxref/uniprot_from_annotation/2024-04-01/workspace/commands.md',
    'FungiDB/tfakST-1/function/GenBank_gene_names/2024-04-01/workspace/commands.md',
    'FungiDB/tfakST-1/function/GenBank_product_names/2024-04-01/workspace/commands.md'
  ]);
  const genomeDirs = new Set(Object.keys(workspace).filter((p) => p.startsWith(`${G}/`)).map((p) => p.split('/workspace/')[0]));
  assert.deepEqual([...genomeDirs].sort(), [PIPELINE, `${G}/contig_GenBank_gff3/2024-03-05`].sort());
});

test('an NCBI file changed since fetch is refused, naming it', () => {
  const d = delivering();
  const [gffName] = NCBI_NAMES;
  writeFileSync(join(d.workArea, 'fetch', gffName), 'changed');
  assert.throws(() => collect(d), (e) => e.message.includes(`fetch/${gffName} does not match fetch/fetch.json; run genome-pipeline.js fetch again`)
    && e.message.split(`fetch/${gffName} does not match`).length === 2);
  const missing = delivering({ protein: 'fetched' });
  const proteinName = PROTEIN_URL.split('/').at(-1);
  rmSync(join(missing.workArea, 'fetch', proteinName));
  assert.throws(() => collect(missing), new RegExp(`fetch/${proteinName.replaceAll('.', '\\.')} does not match fetch/fetch\\.json`));
});

test('an ids file, recipe or normalized GFF3 changed since build is refused', () => {
  for (const file of ['ids.tsv', 'recipe.json', 'build/normalized.gff3']) {
    const d = delivering();
    appendFileSync(join(d.workArea, file), '\n');
    assert.throws(() => collect(d), (e) => e.message.includes(`${file} differs from the sha256 genome-build.json records for it`) && RERUN_BUILD.test(e.message), file);
  }
});

test('a build.json from a later build than genome-build.json is refused', () => {
  const d = delivering();
  editJson(join(d.workArea, 'build/build.json'), (r) => ({ ...r, builtAt: '2026-11-06T00:00:00.000Z' }));
  assert.throws(() => collect(d), (e) => e.message.includes('build/build.json\'s builtAt differs from genome-build.json\'s') && RERUN_BUILD.test(e.message));
});

test('a provider file the manifest stages reaches fromProvider through staging, copied from the work area', () => {
  const d = delivering();
  const gffName = FETCH_URLS.gff.split('/').at(-1);
  let gff;
  editJson(join(d.workArea, 'fetch/fetch.json'), (f) => {
    gff = { name: f.files.gff.name, origin: 'provider', source: 'yew:/data/GCA_000001.1/x', url: null, sha256: f.files.gff.sha256 };
    return { ...f, annotation: { source: 'provider', provider: 'Lab', version: '2026-12-04' }, files: { ...f.files, gff } };
  });
  editJson(join(d.dir, 'manifest.json'), (m) => ({ ...m, staging: [{ path: gffName, sha256: gff.sha256 }] }));
  const fetchSha = createHash('sha256').update(readFileSync(join(d.workArea, 'fetch/fetch.json'))).digest('hex');
  editJson(join(d.workArea, 'report/genome-report.json'), (r) => ({ ...r, inputs: { ...r.inputs, fetch: { ...r.inputs.fetch, sha256: fetchSha } } }));
  const { fromProvider } = collect(d, { preprocess: readPreprocessed(d.workArea).sha256 });
  assert.ok(!Object.hasOwn(fromProvider, gffName));
  assert.equal(Object.keys(fromProvider).length, NCBI_NAMES.length - 1);
  const copies = genome.stagedCopies(d.workArea);
  assert.deepEqual(copies, [{ path: gffName, from: join(d.workArea, 'fetch', gffName), sha256: gff.sha256 }]);

  const staging = { host: 'yew', root: '/data' };
  const dest = join(d.workArea, '..', 'staged');
  const listed = [{ path: gffName, sha256: gff.sha256 }];
  const summary = copyStaging({ copies, staging, proposalId: 'GCA_000001.1', listed, dest });
  assert.deepEqual(summary, { host: 'yew', path: '/data/GCA_000001.1', files: [gffName], copiedFrom: 'work area' });
  assert.equal(readFileSync(join(dest, gffName), 'utf-8'), readFileSync(copies[0].from, 'utf-8'));
  assert.equal(copyStaging({ copies, staging, proposalId: 'GCA_000001.1', listed: [...listed, { path: 'other.txt', sha256: gff.sha256 }], dest }), null);
  assert.equal(copyStaging({ copies, staging, proposalId: 'GCA_000001.1', listed: [{ path: gffName }], dest }), null);
});

test('a staged file the data loader copied into fetch/ is offered too, and taken only when its sha256 is the manifest\'s', () => {
  const d = delivering();
  writeFileSync(join(d.workArea, 'fetch', 'previous_ids.txt'), 'A_0010\tOLD_0010\n');
  const sha = createHash('sha256').update('A_0010\tOLD_0010\n').digest('hex');
  const copies = genome.stagedCopies(d.workArea);
  assert.deepEqual(copies.filter((c) => c.path === 'previous_ids.txt'), [{ path: 'previous_ids.txt', from: join(d.workArea, 'fetch', 'previous_ids.txt'), sha256: sha }]);
  assert.ok(!copies.some((c) => c.path === 'fetch.json'));

  const staging = { host: 'yew', root: '/data' };
  const dest = join(d.workArea, '..', 'staged');
  const summary = copyStaging({ copies, staging, proposalId: 'GCA_000001.1', listed: [{ path: 'previous_ids.txt', sha256: sha }], dest });
  assert.deepEqual(summary, { host: 'yew', path: '/data/GCA_000001.1', files: ['previous_ids.txt'], copiedFrom: 'work area' });
  assert.equal(copyStaging({ copies, staging, proposalId: 'GCA_000001.1', listed: [{ path: 'previous_ids.txt', sha256: '0'.repeat(64) }], dest }), null);
});

test('a provider file the manifest downloads by url reaches fromProvider from fetch/, not through staging', () => {
  const d = delivering();
  const gffName = FETCH_URLS.gff.split('/').at(-1);
  const url = `https://zenodo.org/records/1/files/${gffName}`;
  editJson(join(d.workArea, 'fetch/fetch.json'), (f) => ({
    ...f, annotation: { source: 'provider', provider: 'Lab', version: '2026-12-04' },
    files: { ...f.files, gff: { name: f.files.gff.name, origin: 'provider', source: url, url, sha256: f.files.gff.sha256 } }
  }));
  editJson(join(d.dir, 'manifest.json'), (m) => ({ ...m, annotation: { source: 'provider', provider: 'Lab', version: '2026-12-04' }, staging: [{ path: gffName, url }] }));
  const fetchSha = createHash('sha256').update(readFileSync(join(d.workArea, 'fetch/fetch.json'))).digest('hex');
  editJson(join(d.workArea, 'report/genome-report.json'), (r) => ({ ...r, inputs: { ...r.inputs, fetch: { ...r.inputs.fetch, sha256: fetchSha } } }));
  const { fromProvider } = collect(d, { preprocess: readPreprocessed(d.workArea).sha256 });
  assert.ok(Object.hasOwn(fromProvider, gffName));
  assert.equal(Object.keys(fromProvider).length, NCBI_NAMES.length);
});
