import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGff } from '../shared/scripts/genome/gff.js';
import { deliveredFunctionalCounts, providerFunctionalCounts } from '../shared/scripts/genome/report/functional-counts.js';
import { CM, gffLine, gffText } from './genome-helpers.js';

const provider = (...lines) => providerFunctionalCounts(parseGff(gffText(...lines)));
const providerAs = (options, ...lines) => providerFunctionalCounts(parseGff(gffText(...lines)), options);

test('provider counts gene names at gene level', () => {
  const counts = provider(
    gffLine(CM, 'gene', 100, 900, '+', 'ID=G1;gene=abc'),
    gffLine(CM, 'mRNA', 100, 900, '+', 'ID=G1_mRNA;Parent=G1'),
    gffLine(CM, 'CDS', 100, 900, '+', 'ID=G1.p;Parent=G1_mRNA;gene=abc;product=kinase')
  );
  assert.deepEqual(counts.geneName, { ids: 1, rows: 1, level: 'gene' });
  assert.deepEqual(counts.productNames, { ids: 1, rows: 1, level: 'transcript' });
  assert.deepEqual(counts.comments, { ids: 0, rows: 0, level: 'transcript' });
});

test('delivered counts sum dataset names of a class', () => {
  const record = {
    datasets: [
      { datasetClass: 'comments', name: 'GenBank_transcript', file: 'comments.txt', rows: 5, ids: { level: 'transcript', count: 4 } },
      { datasetClass: 'comments', name: 'GenBank_gene', file: 'comments.txt', rows: 3, ids: { level: 'gene', count: 2 } },
      { datasetClass: 'geneName', name: 'GenBank', file: 'geneName.txt', rows: 7, ids: { level: 'gene', count: 7 } }
    ]
  };
  assert.deepEqual(deliveredFunctionalCounts(record), {
    comments: { ids: 6, rows: 8, level: 'transcript' },
    geneName: { ids: 7, rows: 7, level: 'gene' }
  });
});

test('delivered counts leave out sequence-level datasets, which the provider GFF does not carry', () => {
  const record = {
    datasets: [
      { datasetClass: 'aliases', name: 'gbProteinId', file: 'aliases.txt', rows: 4, ids: { level: 'transcript', count: 4 } },
      { datasetClass: 'aliases', name: 'PreviousSequenceIDs', file: 'aliases.txt', rows: 94, ids: { level: 'sequence', count: 94 } }
    ]
  };
  assert.deepEqual(deliveredFunctionalCounts(record), { aliases: { ids: 4, rows: 4, level: 'transcript' } });
});

test('provider counts on a raw NCBI gene-CDS model', () => {
  const counts = provider(
    gffLine(CM, 'gene', 100, 900, '+', 'ID=gene-G1;gene=abc'),
    gffLine(CM, 'CDS', 100, 500, '+', 'ID=cds-G1;Parent=gene-G1;product=kinase;gene=abc'),
    gffLine(CM, 'CDS', 600, 900, '+', 'ID=cds-G1;Parent=gene-G1;product=kinase;gene=abc'),
    gffLine(CM, 'pseudogene', 1000, 1200, '+', 'ID=gene-P1;pseudo=true')
  );
  assert.deepEqual(counts.productNames, { ids: 1, rows: 1, level: 'transcript' });
  assert.deepEqual(counts.geneName, { ids: 1, rows: 1, level: 'gene' });
});

test('a RefSeq LOC name equal to the ID the policy gives is no gene name', () => {
  const counts = providerAs({ idPolicy: 'ncbiDefault' },
    gffLine(CM, 'gene', 100, 900, '+', 'ID=gene-LOC1;gene=LOC1'),
    gffLine(CM, 'mRNA', 100, 900, '+', 'ID=rna-XM_1.1;Parent=gene-LOC1;gene=LOC1'),
    gffLine(CM, 'CDS', 100, 900, '+', 'ID=cds-XP_1.1;Parent=rna-XM_1.1;gene=LOC1;product=kinase')
  );
  assert.deepEqual(counts.geneName, { ids: 0, rows: 0, level: 'gene' });
  assert.deepEqual(counts.productNames, { ids: 1, rows: 1, level: 'transcript' });
});

test('ids.tsv renames apply before names are compared with IDs', () => {
  const counts = providerAs({ idPolicy: 'none', idsEntries: [{ level: 'gene', old: 'G1', new: 'abc', written: 'abc', line: 2 }] },
    gffLine(CM, 'gene', 100, 900, '+', 'ID=G1;gene=abc'),
    gffLine(CM, 'mRNA', 100, 900, '+', 'ID=G1_mRNA;Parent=G1')
  );
  assert.deepEqual(counts.geneName, { ids: 0, rows: 0, level: 'gene' });
});

test('a gene name equal to its locus_tag is no gene name', () => {
  const counts = provider(
    gffLine(CM, 'gene', 100, 900, '+', 'ID=gene-T1;locus_tag=PF3D7_0100100;gene=PF3D7_0100100'),
    gffLine(CM, 'mRNA', 100, 900, '+', 'ID=T1_mRNA;Parent=gene-T1')
  );
  assert.deepEqual(counts.geneName, { ids: 0, rows: 0, level: 'gene' });
});

test('a gene-level attribute on the gene-CDS stand-in counts once', () => {
  const counts = provider(
    gffLine(CM, 'gene', 100, 900, '+', 'ID=gene-G1;gene=abc;Dbxref=GeneID:11'),
    gffLine(CM, 'CDS', 100, 500, '+', 'ID=cds-G1;Parent=gene-G1;gene=abc;Dbxref=GeneID:11;product=kinase'),
    gffLine(CM, 'CDS', 600, 900, '+', 'ID=cds-G1;Parent=gene-G1;gene=abc;Dbxref=GeneID:11;product=kinase')
  );
  assert.deepEqual(counts.geneName, { ids: 1, rows: 1, level: 'gene' });
  assert.deepEqual(counts.dbxref_simple, { ids: 1, rows: 1, level: 'gene' });
});

test('malformed GO and EC values are not counted', () => {
  const counts = provider(
    gffLine(CM, 'gene', 100, 900, '+', 'ID=G1'),
    gffLine(CM, 'mRNA', 100, 900, '+', 'ID=G1_mRNA;Parent=G1'),
    gffLine(CM, 'CDS', 100, 900, '+', 'ID=G1.p;Parent=G1_mRNA;protein_id=XP_1.1;product=p;go_function=broken;EC_number=1.2')
  );
  assert.deepEqual(counts.GeneOntologyAssociations, { ids: 0, rows: 0, level: 'transcript' });
  assert.deepEqual(counts.EnzymeCommissionAssociations, { ids: 0, rows: 0, level: 'protein' });
});

test('strips are applied before counting', () => {
  const lines = [
    gffLine(CM, 'gene', 100, 900, '+', 'ID=G1;gene=abc'),
    gffLine(CM, 'mRNA', 100, 900, '+', 'ID=G1_mRNA;Parent=G1'),
    gffLine(CM, 'gene', 1000, 1900, '+', 'ID=G2;gene=def'),
    gffLine(CM, 'ncRNA', 1000, 1900, '+', 'ID=G2_rna;Parent=G2')
  ];
  assert.equal(provider(...lines).geneName.ids, 2);
  const stripped = providerAs({ strips: [{ name: 'stripAttributes', args: { type: 'gene', keys: ['gene'] } }] }, ...lines);
  assert.deepEqual(stripped.geneName, { ids: 0, rows: 0, level: 'gene' });
});
