import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sourceOf } from '../shared/scripts/genome/commands/functional.js';
import { extractDatasets } from '../shared/scripts/genome/functional/classes.js';
import { resolveFeatures } from '../shared/scripts/genome/functional/ids.js';
import { ontologyTermValues } from '../shared/scripts/genome/functional/values.js';
import { fileText } from '../shared/scripts/genome/functional/writers.js';
import { providerFunctionalCounts } from '../shared/scripts/genome/report/functional-counts.js';
import { parseGff } from '../shared/scripts/genome/gff.js';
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
