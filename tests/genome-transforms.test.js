import { test } from 'node:test';
import assert from 'node:assert/strict';
import { features, idOf, parseGff, serializeGff } from '../shared/scripts/genome/gff.js';
import { applyIdPolicy } from '../shared/scripts/genome/ids.js';
import { addMrnaToGeneCds } from '../shared/scripts/genome/transforms/add-mrna-to-gene-cds.js';
import { addExonPerCds } from '../shared/scripts/genome/transforms/add-exon-per-cds.js';
import { addPseudogenicTranscript } from '../shared/scripts/genome/transforms/add-pseudogenic-transcript.js';
import { parentOrphanRnas } from '../shared/scripts/genome/transforms/parent-orphan-rnas.js';
import { CANONICAL_ORDER, runTransforms, transformProblems } from '../shared/scripts/genome/transforms/index.js';
import { claimIds } from '../shared/scripts/genome/transforms/claim-ids.js';
import { collapseSplitGenes } from '../shared/scripts/genome/transforms/collapse-split-genes.js';
import { dropGenes, dropGenesProblems } from '../shared/scripts/genome/transforms/drop-genes.js';
import { stripAttributes, stripAttributesProblems } from '../shared/scripts/genome/transforms/strip-attributes.js';
import { gffLine, gffText, TINY_GFF } from './genome-helpers.js';

test('claimIds refuses an ID that exists or was already claimed', () => {
  const claim = claimIds(parseGff(gffText(gffLine('c', 'gene', 1, 9, '+', 'ID=a'))), 'someTransform');
  assert.throws(() => claim('a', 'x'), (e) => e.code === 'ID_COLLISION' && e.id === 'a' && e.source === 'x' && e.message === 'someTransform: created ID a (for x) already exists');
  assert.equal(claim('b', 'x'), 'b');
  assert.throws(() => claim('b', 'y'), /created ID b \(for y\) already exists/);
});

test('collapseSplitGenes makes one gene line spanning the lines it replaces', () => {
  const graph = parseGff(TINY_GFF);
  const { graph: out, changes } = collapseSplitGenes(graph);
  assert.deepEqual(changes, [{ id: 'gene-TST_0020', removedLines: 1 }]);
  assert.deepEqual(features(out).filter((f) => idOf(f) === 'gene-TST_0020').map((f) => [f.start, f.end, f.strand]), [[500, 900, '-']]);
  assert.equal(features(graph).filter((f) => idOf(f) === 'gene-TST_0020').length, 2);
});

test('collapseSplitGenes refuses gene lines on different strands', () => {
  const graph = parseGff(gffText(gffLine('c', 'gene', 1, 9, '+', 'ID=g'), gffLine('c', 'gene', 20, 29, '-', 'ID=g')));
  assert.throws(() => collapseSplitGenes(graph), (e) => e.code === 'SPLIT_ACROSS' && /collapseSplitGenes: gene g has lines on different sequences or strands/.test(e.message));
});

test('collapseSplitGenes changes nothing without split genes', () => {
  assert.deepEqual(collapseSplitGenes(parseGff(gffText(gffLine('c', 'gene', 1, 9, '+', 'ID=g')))).changes, []);
});

test('stripAttributes removes keys from features of one type', () => {
  const { graph, changes } = stripAttributes(parseGff(TINY_GFF), { type: 'gene', keys: ['is_ordered'] });
  assert.deepEqual(changes, [{ id: 'gene-TST_0020' }]);
  assert.doesNotMatch(serializeGff(graph), /is_ordered/);
  assert.match(TINY_GFF, /is_ordered/);
  assert.deepEqual(stripAttributes(parseGff(TINY_GFF), { type: 'gap', keys: ['gbkey'] }).changes, []);
});

test('stripAttributesProblems checks type and keys', () => {
  assert.deepEqual(stripAttributesProblems({ type: 'gene', keys: ['is_ordered'] }), []);
  assert.deepEqual(stripAttributesProblems({}), ['args.type must be a feature type', 'args.keys must be a non-empty list of attribute keys']);
  assert.deepEqual(stripAttributesProblems({ type: 'gene', keys: ['ID'], extra: 1 }), ['args.keys must not include ID or Parent', 'unknown args: extra']);
});

const settled = () => applyIdPolicy(collapseSplitGenes(parseGff(TINY_GFF)).graph, { policy: 'ncbiDefault' }).graph;

test('addMrnaToGeneCds gives a CDS-only gene an mRNA and moves its CDSs under it', () => {
  const { graph, changes } = addMrnaToGeneCds(settled());
  assert.deepEqual(changes, [
    { id: 'TST_0010', created: ['TST_0010_mRNA'], from: { level: 'gene', id: 'TST_0010' } },
    { id: 'TST_0020', created: ['TST_0020_mRNA'], from: { level: 'gene', id: 'TST_0020' } },
    { id: 'TST_0040', created: ['TST_0040_mRNA'], from: { level: 'gene', id: 'TST_0040' } }
  ]);
  const text = serializeGff(graph);
  assert.match(text, /\tgene\t100\t400\t[^\n]*\nCM000001\.1\tEMBL\tmRNA\t100\t400\t\.\t\+\t\.\tID=TST_0010_mRNA;Parent=TST_0010\n/);
  assert.match(text, /\tCDS\t100\t200\t\.\t\+\t0\tID=PRT1\.1;Parent=TST_0010_mRNA;/);
  assert.match(text, /\tmRNA\t500\t900\t\.\t-\t\.\tID=TST_0020_mRNA;Parent=TST_0020\n/);
});

test('addMrnaToGeneCds leaves genes that already have an RNA', () => {
  const graph = parseGff(gffText(gffLine('c', 'gene', 1, 9, '+', 'ID=g'), gffLine('c', 'tRNA', 1, 9, '+', 'ID=t;Parent=g')));
  assert.deepEqual(addMrnaToGeneCds(graph).changes, []);
});

test('addMrnaToGeneCds refuses a created ID that already exists', () => {
  const graph = parseGff(gffText(gffLine('c', 'gene', 1, 9, '+', 'ID=g'), gffLine('c', 'CDS', 1, 9, '+', 'ID=c;Parent=g'), gffLine('c', 'gene', 20, 29, '+', 'ID=g_mRNA')));
  assert.throws(() => addMrnaToGeneCds(graph), (e) => e.code === 'ID_COLLISION' && /addMrnaToGeneCds: created ID g_mRNA \(for g\) already exists/.test(e.message));
});

test('dropGenes removes each listed gene, every line of a split one, and everything below it', () => {
  const graph = parseGff(gffText(
    gffLine('c', 'gene', 1, 9, '+', 'ID=g'), gffLine('c', 'gene', 50, 59, '-', 'ID=g'),
    gffLine('c', 'mRNA', 1, 59, '+', 'ID=t;Parent=g'), gffLine('c', 'exon', 1, 9, '+', 'ID=e1;Parent=t'), gffLine('c', 'exon', 50, 59, '-', 'ID=e2;Parent=t'),
    gffLine('c', 'CDS', 1, 9, '+', 'ID=cds;Parent=t'), gffLine('c', 'CDS', 50, 59, '-', 'ID=cds;Parent=t'),
    gffLine('c', 'gene', 100, 109, '+', 'ID=keep'), gffLine('c', 'mRNA', 100, 109, '+', 'ID=kt;Parent=keep')
  ));
  const { graph: out, changes } = dropGenes(graph, { ids: ['g'] });
  assert.deepEqual(changes, [{ id: 'g', removedLines: 7 }]);
  assert.deepEqual(features(out).map(idOf), ['keep', 'kt']);
  assert.equal(features(graph).length, 9);
});

test('dropGenes refuses an ID that names no gene', () => {
  const graph = parseGff(gffText(gffLine('c', 'gene', 1, 9, '+', 'ID=g'), gffLine('c', 'mRNA', 1, 9, '+', 'ID=t;Parent=g')));
  assert.throws(() => dropGenes(graph, { ids: ['g', 't', 'nope'] }), (e) => e.code === 'UNKNOWN_GENE' && JSON.stringify(e.ids) === '["t","nope"]' && /dropGenes: no gene t, nope/.test(e.message));
});

test('dropGenesProblems checks ids, and dropGenes must come first in the recipe', () => {
  assert.deepEqual(dropGenesProblems({ ids: ['a'] }), []);
  assert.deepEqual(dropGenesProblems({}), ['args.ids must be a non-empty list of gene IDs']);
  assert.deepEqual(dropGenesProblems({ ids: ['a', 'a'], x: 1 }), ['args.ids must not repeat an ID', 'unknown args: x']);
  assert.deepEqual(transformProblems([{ name: 'dropGenes', args: { ids: ['a'] } }, { name: 'collapseSplitGenes' }]), []);
  assert.deepEqual(transformProblems([{ name: 'collapseSplitGenes' }, { name: 'dropGenes', args: { ids: ['a'] } }]),
    ['transforms[1] dropGenes: must come first, before the transforms that would trip on the genes it drops']);
});

test('addPseudogenicTranscript puts a pseudogenic_transcript between a pseudogene and its exons', () => {
  const { graph, changes } = addPseudogenicTranscript(parseGff(gffText(
    gffLine('c', 'pseudogene', 10, 90, '-', 'ID=p;pseudo=true'),
    gffLine('c', 'exon', 10, 20, '-', 'ID=e1;Parent=p'), gffLine('c', 'exon', 60, 90, '-', 'ID=e2;Parent=p')
  )));
  assert.deepEqual(changes, [{ id: 'p', created: ['p_t1'], from: { level: 'gene', id: 'p' } }]);
  const text = serializeGff(graph);
  assert.match(text, /\tpseudogene\t10\t90\t[^\n]*\nc\t[^\t]*\tpseudogenic_transcript\t10\t90\t\.\t-\t\.\tID=p_t1;Parent=p\n/);
  assert.match(text, /\texon\t10\t20\t[^\n]*ID=e1;Parent=p_t1/);
  assert.match(text, /\texon\t60\t90\t[^\n]*ID=e2;Parent=p_t1/);
});

test('addPseudogenicTranscript leaves pseudogenes with an RNA or no children, and genes', () => {
  const graph = parseGff(gffText(
    gffLine('c', 'pseudogene', 1, 9, '+', 'ID=a'), gffLine('c', 'transcript', 1, 9, '+', 'ID=at;Parent=a'), gffLine('c', 'exon', 1, 9, '+', 'ID=ae;Parent=at'),
    gffLine('c', 'pseudogene', 20, 29, '+', 'ID=b'),
    gffLine('c', 'gene', 40, 49, '+', 'ID=g'), gffLine('c', 'exon', 40, 49, '+', 'ID=ge;Parent=g')
  ));
  assert.deepEqual(addPseudogenicTranscript(graph).changes, []);
});

test('addPseudogenicTranscript refuses a created ID that already exists', () => {
  const graph = parseGff(gffText(gffLine('c', 'pseudogene', 1, 9, '+', 'ID=p'), gffLine('c', 'exon', 1, 9, '+', 'ID=e;Parent=p'), gffLine('c', 'gene', 20, 29, '+', 'ID=p_t1')));
  assert.throws(() => addPseudogenicTranscript(graph), (e) => e.code === 'ID_COLLISION' && /addPseudogenicTranscript: created ID p_t1 \(for p\) already exists/.test(e.message));
});

test('addExonPerCds adds one exon per CDS segment, numbered 5′ to 3′', () => {
  const { graph, changes } = addExonPerCds(addMrnaToGeneCds(settled()).graph);
  assert.deepEqual(changes, [
    { id: 'TST_0010_mRNA', created: ['TST_0010_mRNA_exon1', 'TST_0010_mRNA_exon2'], from: { level: 'transcript', id: 'TST_0010_mRNA' } },
    { id: 'TST_0020_mRNA', created: ['TST_0020_mRNA_exon1', 'TST_0020_mRNA_exon2'], from: { level: 'transcript', id: 'TST_0020_mRNA' } },
    { id: 'TST_0040_mRNA', created: ['TST_0040_mRNA_exon1'], from: { level: 'transcript', id: 'TST_0040_mRNA' } }
  ]);
  const minus = features(graph).filter((f) => f.type === 'exon' && idOf(f).startsWith('TST_0020'));
  assert.deepEqual(minus.map((f) => [idOf(f), f.start, f.end]), [['TST_0020_mRNA_exon1', 800, 900], ['TST_0020_mRNA_exon2', 500, 700]]);
  assert.match(serializeGff(graph), /ID=TST_0010_mRNA;Parent=TST_0010\nCM000001\.1\tEMBL\texon\t100\t200\t\.\t\+\t\.\tID=TST_0010_mRNA_exon1;Parent=TST_0010_mRNA\n/);
});

test('addExonPerCds skips transcripts that have exons or no CDS', () => {
  assert.deepEqual(addExonPerCds(settled()).changes, []);
});

test('parentOrphanRnas gives a parentless RNA a coordinate ID and a new gene', () => {
  const { graph, changes } = parentOrphanRnas(parseGff(TINY_GFF));
  assert.deepEqual(changes, [{
    id: 'rna-CM000001.1:1200..1300',
    created: ['gene_CM000001.1_1200_1300', 'rna_CM000001.1_1200_1300_snRNA'],
    from: { level: 'sequence', id: 'CM000001.1' }
  }]);
  assert.match(serializeGff(graph), new RegExp([
    'CM000001\\.1\\tEMBL\\tgene\\t1200\\t1300\\t\\.\\t\\+\\t\\.\\tID=gene_CM000001\\.1_1200_1300',
    'CM000001\\.1\\tEMBL\\tsnRNA\\t1200\\t1300\\t\\.\\t\\+\\t\\.\\tID=rna_CM000001\\.1_1200_1300_snRNA;Parent=gene_CM000001\\.1_1200_1300;gbkey=ncRNA;product=U4 snRNA',
    'CM000001\\.1\\tEMBL\\texon\\t1200\\t1300\\t\\.\\t\\+\\t\\.\\tID=exon-CM000001\\.1:1200\\.\\.1300-1;Parent=rna_CM000001\\.1_1200_1300_snRNA;'
  ].join('\\n')));
});

test('parentOrphanRnas shares one gene between parentless RNAs on the same span and strand', () => {
  const graph = parseGff(gffText(gffLine('c', 'snRNA', 5, 50, '+', 'ID=a'), gffLine('c', 'snoRNA', 5, 50, '+', 'ID=b')));
  const { graph: out, changes } = parentOrphanRnas(graph);
  assert.deepEqual(changes.map((c) => c.created), [['gene_c_5_50', 'rna_c_5_50_snRNA'], ['rna_c_5_50_snoRNA']]);
  const text = serializeGff(out);
  assert.equal(features(parseGff(text)).filter((f) => f.type === 'gene').length, 1);
  assert.match(text, /ID=rna_c_5_50_snoRNA;Parent=gene_c_5_50/);
});

test('parentOrphanRnas refuses parentless RNAs on the same span on opposite strands', () => {
  const graph = parseGff(gffText(gffLine('c', 'snRNA', 5, 50, '+', 'ID=a'), gffLine('c', 'snoRNA', 5, 50, '-', 'ID=b')));
  assert.throws(() => parentOrphanRnas(graph), (e) => e.message === 'parentOrphanRnas: parentless RNAs a and b share span c:5-50 on opposite strands; give one a parent gene in the input GFF');
});

test('parentOrphanRnas refuses two same-type parentless RNAs on one span', () => {
  const graph = parseGff(gffText(gffLine('c', 'snRNA', 5, 50, '+', 'ID=a'), gffLine('c', 'snRNA', 5, 50, '+', 'ID=b')));
  assert.throws(() => parentOrphanRnas(graph), (e) => e.code === 'ID_COLLISION' && e.id === 'rna_c_5_50_snRNA');
});

test('runTransforms runs the recipe in order, maps each created ID to its source and warns on a transform that changes nothing', () => {
  const r = runTransforms(parseGff(TINY_GFF), [{ name: 'collapseSplitGenes' }, { name: 'parentOrphanRnas' }, { name: 'stripAttributes', args: { type: 'gap', keys: ['gbkey'] } }]);
  assert.deepEqual(r.results, [
    { name: 'collapseSplitGenes', changes: 1, sample: ['gene-TST_0020'] },
    { name: 'parentOrphanRnas', changes: 1, sample: ['rna-CM000001.1:1200..1300'] },
    { name: 'stripAttributes', args: { type: 'gap', keys: ['gbkey'] }, changes: 0, sample: [] }
  ]);
  assert.deepEqual(r.warnings, ['stripAttributes changed nothing; the recipe declares a transform this genome does not need']);
  assert.deepEqual([...r.created], [
    ['gene_CM000001.1_1200_1300', { level: 'sequence', id: 'CM000001.1' }],
    ['rna_CM000001.1_1200_1300_snRNA', { level: 'sequence', id: 'CM000001.1' }]
  ]);
});

test('runTransforms traces created IDs to the root input ID through a chain of created IDs', () => {
  const graph = parseGff(gffText(gffLine('c', 'gene', 1, 9, '+', 'ID=g-2'), gffLine('c', 'CDS', 1, 9, '+', 'ID=p;Parent=g-2')));
  const { created } = runTransforms(graph, [{ name: 'addMrnaToGeneCds' }, { name: 'addExonPerCds' }]);
  assert.deepEqual(created.get('g-2_mRNA'), { level: 'gene', id: 'g-2' });
  assert.deepEqual(created.get('g-2_mRNA_exon1'), { level: 'gene', id: 'g-2' });
});

test('runTransforms attaches the root input ID to a created-ID collision', () => {
  const graph = parseGff(gffText(gffLine('c', 'gene', 1, 9, '+', 'ID=g'), gffLine('c', 'CDS', 1, 9, '+', 'ID=c;Parent=g'), gffLine('c', 'gene', 20, 29, '+', 'ID=g_mRNA_exon1')));
  assert.throws(() => runTransforms(graph, [{ name: 'addMrnaToGeneCds' }, { name: 'addExonPerCds' }]), (e) => e.code === 'ID_COLLISION' && e.source === 'g_mRNA' && JSON.stringify(e.from) === JSON.stringify({ level: 'gene', id: 'g' }));
});

test('transformProblems names unknown transforms and bad args', () => {
  assert.deepEqual(CANONICAL_ORDER, ['dropGenes', 'collapseSplitGenes', 'addMrnaToGeneCds', 'addPseudogenicTranscript', 'parentOrphanRnas', 'addExonPerCds', 'stripAttributes']);
  assert.deepEqual(transformProblems([{ name: 'addMrnaToGeneCds' }, { name: 'renameEverything' }, { name: 'addExonPerCds', args: { x: 1 } }, { name: 'stripAttributes', args: { type: 'gene' } }]), [
    'transforms[1]: unknown transform renameEverything; known: dropGenes, collapseSplitGenes, addMrnaToGeneCds, addPseudogenicTranscript, parentOrphanRnas, addExonPerCds, stripAttributes',
    'transforms[2] addExonPerCds: takes no args',
    'transforms[3] stripAttributes: args.keys must be a non-empty list of attribute keys'
  ]);
});
