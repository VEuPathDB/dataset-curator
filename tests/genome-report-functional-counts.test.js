import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGff } from '../shared/scripts/genome/gff.js';
import { deliveredFunctionalCounts, providerFunctionalCounts } from '../shared/scripts/genome/report/functional-counts.js';
import { CM, gffLine, gffText } from './genome-helpers.js';

const provider = (...lines) => providerFunctionalCounts(parseGff(gffText(...lines)));

test('provider counts gene names at gene level', () => {
  const counts = provider(
    gffLine(CM, 'gene', 100, 900, '+', 'ID=G1;gene=abc'),
    gffLine(CM, 'mRNA', 100, 900, '+', 'ID=G1_mRNA;Parent=G1'),
    gffLine(CM, 'CDS', 100, 900, '+', 'ID=G1.p;Parent=G1_mRNA;gene=abc;product=kinase')
  );
  assert.deepEqual(counts.geneName, { ids: 1, rows: 2, level: 'gene' });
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

test('provider counts on a raw NCBI gene-CDS model', () => {
  const counts = provider(
    gffLine(CM, 'gene', 100, 900, '+', 'ID=gene-G1;gene=abc'),
    gffLine(CM, 'CDS', 100, 500, '+', 'ID=cds-G1;Parent=gene-G1;product=kinase;gene=abc'),
    gffLine(CM, 'CDS', 600, 900, '+', 'ID=cds-G1;Parent=gene-G1;product=kinase;gene=abc'),
    gffLine(CM, 'pseudogene', 1000, 1200, '+', 'ID=gene-P1;pseudo=true')
  );
  assert.deepEqual(counts.productNames, { ids: 1, rows: 1, level: 'transcript' });
  assert.deepEqual(counts.geneName, { ids: 1, rows: 2, level: 'gene' });
});
