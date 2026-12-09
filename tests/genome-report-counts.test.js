import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGff } from '../shared/scripts/genome/gff.js';
import { countGenome, emptyCounts, qualifierInventory } from '../shared/scripts/genome/report/counts.js';
import { CM, gffLine, gffText, KZ } from './genome-helpers.js';

const MT = 'MT000003.1';
const PARTITIONS = { [CM]: 'primary', [KZ]: 'unplaced', [MT]: 'mito' };
const partitionOf = (seqId) => PARTITIONS[seqId] ?? null;

const STRUCTURE_GFF = gffText(
  gffLine(CM, 'gene', 100, 400, '+', 'ID=TST_0010;gene_biotype=protein_coding'),
  gffLine(CM, 'mRNA', 100, 400, '+', 'ID=TST_0010_mRNA;Parent=TST_0010'),
  gffLine(CM, 'exon', 100, 200, '+', 'ID=TST_0010_exon1;Parent=TST_0010_mRNA'),
  gffLine(CM, 'exon', 300, 400, '+', 'ID=TST_0010_exon2;Parent=TST_0010_mRNA'),
  gffLine(CM, 'CDS', 100, 200, '+', 'ID=TST_0010_cds;Parent=TST_0010_mRNA'),
  gffLine(CM, 'CDS', 300, 400, '+', 'ID=TST_0010_cds;Parent=TST_0010_mRNA'),
  gffLine(CM, 'gap', 500, 600, '+', 'ID=gap1'),
  gffLine(KZ, 'gene', 10, 82, '+', 'ID=TST_0030;gene_biotype=tRNA'),
  gffLine(KZ, 'tRNA', 10, 82, '+', 'ID=TST_0030_tRNA;Parent=TST_0030'),
  gffLine(KZ, 'exon', 10, 82, '+', 'ID=TST_0030_exon;Parent=TST_0030_tRNA'),
  gffLine('UNCOUNTED.1', 'gene', 10, 82, '+', 'ID=TST_0090;gene_biotype=tRNA'),
  gffLine('UNCOUNTED.1', 'tRNA', 10, 82, '+', 'ID=TST_0090_tRNA;Parent=TST_0090')
);

test('emptyCounts is all zeros', () => {
  assert.deepEqual(emptyCounts(), {
    sequences: { count: 0, totalLength: 0, bySoTerm: {}, gaps: 0 },
    structure: {
      genesByType: {}, transcriptsByType: {}, transcriptsPerGene: { '1': 0, '2': 0, '3+': 0 },
      exons: 0, cds: 0, codingTranscripts: 0, proteins: 0, pseudogenes: 0
    }
  });
});

test('counts genes, transcripts, exons, CDS by partition', () => {
  const sequences = [
    { id: CM, length: 2000, soTerm: 'chromosome' },
    { id: KZ, length: 600, soTerm: 'supercontig' },
    { id: 'UNCOUNTED.1', length: 100, soTerm: 'contig' }
  ];
  const counts = countGenome({ graph: parseGff(STRUCTURE_GFF), sequences, partitionOf });
  assert.deepEqual(Object.keys(counts).sort(), ['primary', 'unplaced']);
  assert.deepEqual(counts.primary.sequences, { count: 1, totalLength: 2000, bySoTerm: { chromosome: 1 }, gaps: 1 });
  assert.deepEqual(counts.unplaced.sequences, { count: 1, totalLength: 600, bySoTerm: { supercontig: 1 }, gaps: 0 });
  assert.deepEqual(counts.primary.structure, {
    genesByType: { coding_gene: 1 }, transcriptsByType: { mRNA: 1 }, transcriptsPerGene: { '1': 1, '2': 0, '3+': 0 },
    exons: 2, cds: 2, codingTranscripts: 1, proteins: 1, pseudogenes: 0
  });
  assert.deepEqual(counts.unplaced.structure, {
    genesByType: { tRNA_gene: 1 }, transcriptsByType: { tRNA: 1 }, transcriptsPerGene: { '1': 1, '2': 0, '3+': 0 },
    exons: 1, cds: 0, codingTranscripts: 0, proteins: 0, pseudogenes: 0
  });
});

test('counts genes, transcripts, exons, CDS of one partition across its sequences', () => {
  const sequences = [{ id: CM, length: 2000, soTerm: 'chromosome' }, { id: KZ, length: 600, soTerm: 'chromosome' }];
  const counts = countGenome({ graph: parseGff(STRUCTURE_GFF), sequences, partitionOf: (id) => (id === 'UNCOUNTED.1' ? null : 'primary') });
  assert.deepEqual(counts.primary.sequences, { count: 2, totalLength: 2600, bySoTerm: { chromosome: 2 }, gaps: 1 });
  assert.deepEqual(counts.primary.structure, {
    genesByType: { coding_gene: 1, tRNA_gene: 1 }, transcriptsByType: { mRNA: 1, tRNA: 1 },
    transcriptsPerGene: { '1': 2, '2': 0, '3+': 0 }, exons: 3, cds: 2, codingTranscripts: 1, proteins: 1, pseudogenes: 0
  });
});

test('a coding transcript without a CDS is not a protein; pseudogenes and multi-transcript genes are counted', () => {
  const gff = gffText(
    gffLine(CM, 'gene', 100, 400, '+', 'ID=G1'),
    gffLine(CM, 'mRNA', 100, 400, '+', 'ID=G1_t1;Parent=G1'),
    gffLine(CM, 'CDS', 100, 400, '+', 'ID=G1_t1_cds;Parent=G1_t1'),
    gffLine(CM, 'mRNA', 100, 300, '+', 'ID=G1_t2;Parent=G1'),
    gffLine(CM, 'mRNA', 100, 200, '+', 'ID=G1_t3;Parent=G1'),
    gffLine(CM, 'pseudogene', 500, 600, '+', 'ID=P1')
  );
  const { primary } = countGenome({ graph: parseGff(gff), sequences: [{ id: CM, length: 1000, soTerm: 'chromosome' }], partitionOf });
  assert.deepEqual(primary.structure, {
    genesByType: { coding_gene: 1, pseudogene: 1 }, transcriptsByType: { mRNA: 3, pseudogenic_transcript: 1 },
    transcriptsPerGene: { '1': 1, '2': 0, '3+': 1 }, exons: 4, cds: 1, codingTranscripts: 3, proteins: 1, pseudogenes: 1
  });
});

test('partition with sequences and no features', () => {
  const counts = countGenome({ graph: parseGff(gffText()), sequences: [{ id: MT, length: 6000, soTerm: 'mitochondrial_chromosome' }], partitionOf });
  assert.deepEqual(Object.keys(counts), ['mito']);
  assert.equal(counts.mito.sequences.count, 1);
  assert.deepEqual(counts.mito.structure, emptyCounts().structure);
});

test('a gene whose only transcript is a pseudogenic_transcript is a pseudogene', () => {
  const gff = gffText(
    gffLine(CM, 'gene', 100, 400, '+', 'ID=P2'),
    gffLine(CM, 'pseudogenic_transcript', 100, 400, '+', 'ID=P2_t1;Parent=P2'),
    gffLine(CM, 'exon', 100, 400, '+', 'ID=P2_exon;Parent=P2_t1')
  );
  const { primary } = countGenome({ graph: parseGff(gff), sequences: [{ id: CM, length: 1000, soTerm: 'chromosome' }], partitionOf });
  assert.deepEqual(primary.structure.genesByType, { pseudogene: 1 });
  assert.deepEqual(primary.structure.transcriptsByType, { pseudogenic_transcript: 1 });
  assert.equal(primary.structure.pseudogenes, 1);
  assert.equal(primary.structure.codingTranscripts, 0);
});

test('qualifier inventory counts keys per raw type', () => {
  const gff = gffText(
    gffLine(CM, 'gene', 100, 400, '+', 'ID=G1;Name=abc1;gene=abc1;Dbxref=GeneID:1'),
    gffLine(CM, 'gene', 500, 800, '+', 'ID=G2;Name=abc2'),
    gffLine(CM, 'CDS', 100, 200, '+', 'ID=G1_cds;Parent=G1;product=a protein'),
    gffLine(CM, 'CDS', 300, 400, '+', 'ID=G1_cds;Parent=G1;product=a protein'),
    gffLine(KZ, 'gene', 10, 82, '+', 'ID=G3;Note=x'),
    gffLine('UNCOUNTED.1', 'gene', 10, 82, '+', 'ID=G4;Name=skip')
  );
  assert.deepEqual(qualifierInventory({ graph: parseGff(gff), partitionOf }), {
    primary: {
      gene: { features: 2, qualifiers: { Name: 2, gene: 1, Dbxref: 1 } },
      CDS: { features: 1, qualifiers: { product: 1 } }
    },
    unplaced: { gene: { features: 1, qualifiers: { Note: 1 } } }
  });
});
