import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sourceOf } from '../shared/scripts/genome/commands/functional.js';
import { extractDatasets } from '../shared/scripts/genome/functional/classes.js';
import { resolveFeatures } from '../shared/scripts/genome/functional/ids.js';
import { ontologyTermValues } from '../shared/scripts/genome/functional/values.js';
import { fileText } from '../shared/scripts/genome/functional/writers.js';
import { providerFunctionalCounts } from '../shared/scripts/genome/report/functional-counts.js';
import { parseGff } from '../shared/scripts/genome/gff.js';
import { applyIdPolicy, readIdsTsv } from '../shared/scripts/genome/ids.js';
import { CM, gffLine, gffText } from './genome-helpers.js';

const CTX = { source: 'Lab', taxonId: 40199, date: '20261214' };
const extract = (provider, ...lines) => {
  const { features, codingTranscripts } = resolveFeatures(parseGff(gffText(...lines)));
  return extractDatasets(features, { source: provider ? 'Lab' : 'GenBank', codingTranscripts, provider });
};
const dataset = (result, datasetClass, name) => result.datasets.find((d) => d.datasetClass === datasetClass && d.name === name);
const checks = (result) => result.findings.map((f) => [f.severity, f.check, f.count]);

const makerGene = (id, rna) => [
  gffLine(CM, 'gene', 100, 900, '+', `ID=${id};locus_tag=${id}`),
  gffLine(CM, 'mRNA', 100, 900, '+', `ID=${id}.1;Parent=${id}${rna}`),
  gffLine(CM, 'exon', 100, 900, '+', `ID=${id}.1.exon.1;Parent=${id}.1`),
  gffLine(CM, 'CDS', 100, 900, '+', `ID=${id}.1.CDS.1;Parent=${id}.1`)
];

test('sourceOf names the provider for provider annotation, else GenBank or RefSeq', () => {
  assert.equal(sourceOf('GCA_025948275.1', { source: 'provider', provider: 'GottschalkLab', version: '2026-12-04' }), 'GottschalkLab');
  assert.equal(sourceOf('GCA_025948275.1', null), 'GenBank');
  assert.equal(sourceOf('GCF_000002765.6'), 'RefSeq');
});

test('a provider mRNA product is read; GenBank keeps reading products from the CDS only', () => {
  const lines = makerGene('OHN20_0010', ';product=Uncharacterized peptidase');
  const provider = extract(true, ...lines);
  assert.equal(fileText(dataset(provider, 'productNames', 'Lab'), CTX), 'OHN20_0010.1\tUncharacterized peptidase\t1\n');
  assert.ok(!checks(provider).some(([, check]) => check === 'noProducts'));
  const genbank = extract(false, ...lines);
  assert.ok(checks(genbank).some(([severity, check, count]) => severity === 'error' && check === 'noProducts' && count === 1));
});

test('provider Ontology_term GO terms become GAF rows with IEA and no aspect, with a goAspectMissing warning', () => {
  const r = extract(true, ...makerGene('OHN20_0010', ';product=p;Ontology_term=GO:0005524,GO:16887,SO:0000704'));
  const go = dataset(r, 'GeneOntologyAssociations', 'Lab');
  assert.deepEqual(go.rows, [['OHN20_0010.1', 'GO:0005524', '', 'IEA', ''], ['OHN20_0010.1', 'GO:0016887', '', 'IEA', '']]);
  assert.deepEqual(fileText(go, CTX).split('\n')[0].split('\t'),
    ['Lab', 'OHN20_0010.1', 'OHN20_0010.1', '', 'GO:0005524', '', 'IEA', '', '', '', '', 'transcript', 'taxon:40199', '20261214', 'Lab', '', '']);
  assert.deepEqual(checks(r).filter(([, check]) => check === 'goAspectMissing'), [['warning', 'goAspectMissing', 1]]);
});

test('Ontology_term is not read for GenBank annotation', () => {
  const r = extract(false, ...makerGene('OHN20_0010', ';Ontology_term=GO:0005524'));
  assert.equal(dataset(r, 'GeneOntologyAssociations', 'GenBank'), undefined);
});

test('ontologyTermValues skips other ontologies and reports malformed GO values', () => {
  const { features } = resolveFeatures(parseGff(gffText(...makerGene('g', ';Ontology_term=GO:12,GO:abc,SO:1'))));
  const mrna = features.find((f) => f.kind === 'rna');
  assert.deepEqual(ontologyTermValues(mrna.group),{ values: [{ goId: 'GO:0000012', reference: '', evidence: 'IEA' }], bad: ['GO:abc'] });
});

test('the report counts provider annotation the way functional extracts it', () => {
  const graph = parseGff(gffText(...makerGene('OHN20_0010', ';product=Uncharacterized peptidase;Ontology_term=GO:0006508')));
  const provider = providerFunctionalCounts(graph, { provider: true });
  assert.deepEqual([provider.productNames.ids, provider.GeneOntologyAssociations.rows], [1, 1]);
  const genbank = providerFunctionalCounts(graph);
  assert.deepEqual([genbank.productNames.ids, genbank.GeneOntologyAssociations.rows], [0, 0]);
});

const companionGene = (id, { name = null, product, go = null }) => [
  gffLine(CM, 'gene', 100, 900, '+', `ID=${id}${name ? `;Name=${name}` : ''}`),
  gffLine(CM, 'mRNA', 100, 900, '+', `ID=${id}.1;Parent=${id};Name=${id}.1`),
  gffLine(CM, 'exon', 100, 900, '+', `ID=${id}.1:exon:1;Parent=${id}.1`),
  gffLine(CM, 'CDS', 100, 900, '+', `ID=${id}.1:CDS:1;Parent=${id}.1`),
  gffLine(CM, 'polypeptide', 100, 900, '+', `ID=${id}.1:pep;Derives_from=${id}.1;product=${product}${go ? `;Ontology_term=${go}` : ''}`)
];

test('a Companion polypeptide gives its transcript GeneDB-decoded products, is_preferred first, and GO terms', () => {
  const product = [
    'term%3Dduffy binding protein%2C putative%3Bevidence%3DIEA%3Bwith%3DGeneDB:PcyM_1%3Brank%3D1',
    'term%3DDuffy receptor precursor%3Bevidence%3DIEA%3Bwith%3DGeneDB:PcyM_2|GeneDB:PcyM_3%3Bis_preferred%3Dtrue'
  ].join(',');
  const r = extract(true, ...companionGene('PcyBe_01', { product, go: 'GO:0016020' }));
  assert.equal(fileText(dataset(r, 'productNames', 'Lab'), CTX),
    'PcyBe_01.1\tDuffy receptor precursor\t1\nPcyBe_01.1\tduffy binding protein, putative\t0\n');
  assert.deepEqual(dataset(r, 'GeneOntologyAssociations', 'Lab').rows, [['PcyBe_01.1', 'GO:0016020', '', 'IEA', '']]);
  assert.ok(!checks(r).some(([, check]) => check === 'noProducts' || check === 'unresolvedFeature'));
});

test('polypeptides are not read for GenBank annotation', () => {
  const r = extract(false, ...companionGene('PcyBe_01', { product: 'term%3DPIR protein' }));
  assert.ok(checks(r).some(([severity, check, count]) => severity === 'error' && check === 'noProducts' && count === 1));
});

test('a provider gene Name is its symbol; Name on an RNA or one equal to the gene ID is not', () => {
  const r = extract(true,
    ...companionGene('PcyBe_01', { name: 'DBP2', product: 'term%3Dp' }),
    ...companionGene('PcyBe_02', { name: 'PcyBe_02', product: 'term%3Dp' }));
  assert.deepEqual(dataset(r, 'geneName', 'Lab').rows, [['PcyBe_01', 'DBP2']]);
  assert.equal(dataset(extract(false, ...companionGene('PcyBe_01', { name: 'DBP2', product: 'p' })), 'geneName', 'GenBank'), undefined);
});

test('a polypeptide deriving from no loaded transcript is unresolved', () => {
  const { features, unresolved } = resolveFeatures(parseGff(gffText(
    ...makerGene('g', ''),
    gffLine(CM, 'polypeptide', 100, 900, '+', 'ID=x:pep;Derives_from=nowhere.1;product=p'))));
  assert.ok(!features.some((f) => f.kind === 'polypeptide'));
  assert.deepEqual(unresolved, ['x:pep']);
});

test('the report counts Companion polypeptide annotation', () => {
  const graph = parseGff(gffText(...companionGene('PcyBe_01', { name: 'DBP2', product: 'term%3Dp', go: 'GO:0016020' })));
  const counts = providerFunctionalCounts(graph, { provider: true });
  assert.deepEqual([counts.productNames.ids, counts.GeneOntologyAssociations.rows, counts.geneName.ids], [1, 1, 1]);
});

test('after ids.tsv renames a Companion gene and transcript, its polypeptide still resolves and a Name repeating the old ID is no symbol', () => {
  const graph = parseGff(gffText(...companionGene('PcyBe_01', { name: 'PcyBe_01', product: 'term%3Dp' })));
  const { entries } = readIdsTsv('level\told\tnew\ngene\tPcyBe_01\tPCYB_01\ntranscript\tPcyBe_01.1\tPCYB_01.1\n');
  const { features, codingTranscripts, unresolved } = resolveFeatures(applyIdPolicy(graph, { policy: 'none', overrides: entries }).graph);
  const r = extractDatasets(features, { source: 'Lab', codingTranscripts, provider: true });
  assert.deepEqual(unresolved, []);
  assert.deepEqual(dataset(r, 'productNames', 'Lab').rows.map((row) => row.slice(0, 2)), [['PCYB_01.1', 'p']]);
  assert.equal(dataset(r, 'geneName', 'Lab'), undefined);
});
