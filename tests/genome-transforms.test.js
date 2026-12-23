import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decode, features, getAttr, idOf, parseGff, serializeGff } from '../shared/scripts/genome/gff.js';
import { applyIdPolicy } from '../shared/scripts/genome/ids.js';
import { addMrnaToGeneCds } from '../shared/scripts/genome/transforms/add-mrna-to-gene-cds.js';
import { addExonPerCds } from '../shared/scripts/genome/transforms/add-exon-per-cds.js';
import { addTranslations, addTranslationsProblems } from '../shared/scripts/genome/transforms/add-translations.js';
import { parentOrphanRnas } from '../shared/scripts/genome/transforms/parent-orphan-rnas.js';
import { CANONICAL_ORDER, runTransforms, transformProblems } from '../shared/scripts/genome/transforms/index.js';
import { claimIds } from '../shared/scripts/genome/transforms/claim-ids.js';
import { collapseSplitGenes } from '../shared/scripts/genome/transforms/collapse-split-genes.js';
import { stripAttributes, stripAttributesProblems } from '../shared/scripts/genome/transforms/strip-attributes.js';
import { missingAsDot } from '../shared/scripts/genome/transforms/missing-as-dot.js';
import { ecFromNote, ecFromNoteProblems } from '../shared/scripts/genome/transforms/ec-from-note.js';
import { keepLongestProtein } from '../shared/scripts/genome/transforms/keep-longest-protein.js';
import { mergeFrameshiftCds } from '../shared/scripts/genome/transforms/merge-frameshift-cds.js';
import { addPseudogenicTranscript } from '../shared/scripts/genome/transforms/add-pseudogenic-transcript.js';
import { segmentToMrna } from '../shared/scripts/genome/transforms/segment-to-mrna.js';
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
  assert.deepEqual(CANONICAL_ORDER, ['missingAsDot', 'dropFeaturesOn', 'collapseSplitGenes', 'addMrnaToGeneCds', 'parentOrphanRnas', 'addPseudogenicTranscript', 'addExonPerCds', 'mergeFrameshiftCds', 'segmentToMrna', 'keepLongestProtein', 'ecFromNote', 'addTranslations', 'stripAttributes']);
  assert.deepEqual(transformProblems([{ name: 'addMrnaToGeneCds' }, { name: 'renameEverything' }, { name: 'addExonPerCds', args: { x: 1 } }, { name: 'stripAttributes', args: { type: 'gene' } }]), [
    'transforms[1]: unknown transform renameEverything; known: missingAsDot, dropFeaturesOn, collapseSplitGenes, addMrnaToGeneCds, parentOrphanRnas, addPseudogenicTranscript, addExonPerCds, mergeFrameshiftCds, segmentToMrna, keepLongestProtein, ecFromNote, addTranslations, stripAttributes',
    'transforms[2] addExonPerCds: takes no args',
    'transforms[3] stripAttributes: args.keys must be a non-empty list of attribute keys'
  ]);
});

const coding = (gene, rna, cdsAttrs = '', { geneType = 'gene', rnaType = 'mRNA', geneAttrs = '' } = {}) => [
  gffLine('c', geneType, 1, 90, '+', `ID=${gene}${geneAttrs}`),
  gffLine('c', rnaType, 1, 90, '+', `ID=${rna};Parent=${gene}`),
  gffLine('c', 'CDS', 1, 90, '+', `ID=cds-${rna};Parent=${rna}${cdsAttrs}`)
];
const settle = (lines, policy = 'ncbiDefault') => applyIdPolicy(parseGff(gffText(...lines)), { policy });
const translate = (policy, proteins, graph = policy.graph) =>
  addTranslations(graph, {}, { proteins: new Map(Object.entries(proteins)), inputIdOf: policy.inputIdOf });
const translationOf = (graph, id) => getAttr(features(graph).find((f) => idOf(f) === id), 'translation');

test('addTranslations sets translation on each transcript from its CDS protein_id', () => {
  const policy = settle([...coding('gene-A', 'rna-A1', ';protein_id=P1.1'), ...coding('gene-B', 'rna-B1', ';protein_id=P2.1')]);
  const r = translate(policy, { 'P1.1': 'MKVL*', 'P2.1': 'MAAG' });
  assert.equal(translationOf(r.graph, 'A1'), 'MKVL*');
  assert.equal(translationOf(r.graph, 'B1'), 'MAAG');
  assert.equal(translationOf(policy.graph, 'A1'), null);
  assert.deepEqual(r.changes, [{ id: 'A1', from: { level: 'transcript', id: 'A1' } }, { id: 'B1', from: { level: 'transcript', id: 'B1' } }]);
  assert.deepEqual(r.via, { proteinId: 2, transcriptId: 0 });
  assert.deepEqual(r.findings, []);
});

test('addTranslations falls back to the input transcript ID only one-to-one', () => {
  const policy = settle([...coding('gene-A', 'rna-A1'), ...coding('gene-T', 'rna-T2'), ...coding('gene-X', 'rna-X1', ';protein_id=rna-T2')]);
  const r = translate(policy, { 'rna-A1': 'MA', 'rna-T2': 'MT' });
  assert.equal(translationOf(r.graph, 'A1'), 'MA');
  assert.equal(translationOf(r.graph, 'X1'), 'MT');
  assert.equal(translationOf(r.graph, 'T2'), null);
  assert.deepEqual(r.via, { proteinId: 1, transcriptId: 1 });
  assert.deepEqual(r.findings.map((f) => [f.check, f.severity, f.sample]), [['unmatchedProtein', 'error', ['T2']]]);
});

test('addTranslations with proteinIdSuffix matches a protein named as the input transcript ID plus the suffix', () => {
  const policy = settle([...coding('gene-A', 'rna-A1'), ...coding('gene-B', 'rna-B1', ';protein_id=P2.1')]);
  const r = addTranslations(policy.graph, { proteinIdSuffix: '.polypeptide' },
    { proteins: new Map(Object.entries({ 'rna-A1.polypeptide': 'MA', 'rna-A1': 'MX', 'P2.1': 'MB' })), inputIdOf: policy.inputIdOf });
  assert.equal(translationOf(r.graph, 'A1'), 'MA');
  assert.equal(translationOf(r.graph, 'B1'), 'MB');
  assert.deepEqual(r.via, { proteinId: 1, transcriptId: 1 });
  assert.deepEqual(r.findings.map((f) => [f.check, f.sample]), [['unclaimedProtein', ['rna-A1']]]);
});

test('addTranslations with proteinIdPrefix and proteinIdSuffix matches a protein named with both around the input transcript ID', () => {
  const policy = settle(coding('gene-A', 'rna-A1'));
  const r = addTranslations(policy.graph, { proteinIdPrefix: 'cds.', proteinIdSuffix: '-p1' },
    { proteins: new Map(Object.entries({ 'cds.rna-A1-p1': 'MA' })), inputIdOf: policy.inputIdOf });
  assert.equal(translationOf(r.graph, 'A1'), 'MA');
  assert.deepEqual(r.findings, []);
});

test('addTranslations args: proteinIdPrefix and proteinIdSuffix must be non-empty strings; nothing else is allowed', () => {
  assert.deepEqual(addTranslationsProblems({}), []);
  assert.deepEqual(addTranslationsProblems({ proteinIdPrefix: 'cds.', proteinIdSuffix: '.polypeptide' }), []);
  assert.deepEqual(addTranslationsProblems({ proteinIdSuffix: '' }), ['args.proteinIdSuffix must be a non-empty string']);
  assert.deepEqual(addTranslationsProblems({ proteinIdPrefix: 7 }), ['args.proteinIdPrefix must be a non-empty string']);
  assert.deepEqual(addTranslationsProblems({ suffix: '.p' }), ['unknown args: suffix']);
});

test('a CDS protein_id missing from the proteins falls back to the input transcript ID', () => {
  const r = translate(settle(coding('gene-A', 'rna-A1', ';protein_id=P9')), { 'rna-A1': 'MA' });
  assert.equal(translationOf(r.graph, 'A1'), 'MA');
  assert.deepEqual(r.via, { proteinId: 0, transcriptId: 1 });
  assert.deepEqual(r.findings, []);
});

test('addTranslations skips the transcripts ISF makes pseudogenic, by gene Note, description, pseudo or Pseudo key', () => {
  const policy = settle([
    ...coding('gene-OK', 'rna-OK', ';protein_id=P1'),
    ...coding('gene-NT', 'rna-NT', ';protein_id=Q1', { geneAttrs: ';Note=putative Pseudogene' }),
    ...coding('gene-DS', 'rna-DS', ';protein_id=Q2', { geneAttrs: ';description=pseudogene of foo' }),
    ...coding('gene-BK', 'rna-BK', ';protein_id=Q3', { geneAttrs: ';pseudo' }),
    ...coding('gene-UK', 'rna-UK', ';protein_id=Q4', { geneAttrs: ';Pseudo=true' }),
    gffLine('c', 'gene', 1, 90, '+', 'ID=gene-TP'),
    gffLine('c', 'mRNA', 1, 90, '+', 'ID=rna-TP;Parent=gene-TP;pseudo=true'),
    gffLine('c', 'CDS', 1, 90, '+', 'ID=cds-TP;Parent=rna-TP;protein_id=Q5')
  ]);
  const r = translate(policy, { P1: 'M', Q1: 'M', Q2: 'M', Q3: 'M', Q4: 'M', Q5: 'M' });
  assert.deepEqual(r.changes.map((c) => c.id), ['OK']);
  assert.deepEqual(r.findings.map((f) => [f.check, f.sample]), [['unclaimedProtein', ['Q1', 'Q2', 'Q3', 'Q4', 'Q5']]]);
});

test('a transcript with several protein_ids is left to multipleProteinIds, not unmatchedProtein', () => {
  const policy = settle([
    gffLine('c', 'gene', 1, 90, '+', 'ID=gene-A'),
    gffLine('c', 'mRNA', 1, 90, '+', 'ID=rna-A1;Parent=gene-A'),
    gffLine('c', 'CDS', 1, 40, '+', 'ID=cds-A1a;Parent=rna-A1;protein_id=P1'),
    gffLine('c', 'CDS', 50, 90, '+', 'ID=cds-A1b;Parent=rna-A1;protein_id=P2')
  ]);
  const r = translate(policy, { P1: 'M', P2: 'M' });
  assert.equal(translationOf(r.graph, 'A1'), null);
  assert.deepEqual(r.findings.map((f) => f.check), ['unclaimedProtein']);
});

test('addTranslations skips pseudo transcripts and transcripts with no mapping, without findings', () => {
  const policy = settle([
    ...coding('gene-OK', 'rna-OK', ';protein_id=P1'),
    ...coding('gene-C', 'rna-C', ';protein_id=Q1;pseudo=true'),
    ...coding('gene-G', 'rna-G', ';protein_id=Q2', { geneAttrs: ';pseudo=true' }),
    gffLine('c', 'pseudogene', 1, 90, '+', 'ID=gene-PG'),
    gffLine('c', 'CDS', 1, 90, '+', 'ID=cds-PG;Parent=gene-PG;protein_id=Q3'),
    ...coding('gene-PT', 'rna-PT', ';protein_id=Q4', { rnaType: 'pseudogenic_transcript' }),
    ...coding('gene-N', 'rna-N'),
    gffLine('c', 'gene', 1, 90, '+', 'ID=gene-tR'),
    gffLine('c', 'tRNA', 1, 90, '+', 'ID=rna-tR;Parent=gene-tR')
  ]);
  const r = translate(policy, { P1: 'MP', 'rna-tR': 'MX' }, addMrnaToGeneCds(policy.graph).graph);
  assert.deepEqual(r.changes.map((c) => c.id), ['OK']);
  assert.deepEqual(r.findings.map((f) => f.check), ['unclaimedProtein']);
  assert.deepEqual(r.findings[0].sample, ['rna-tR']);
});

test('a CDS protein_id missing from the proteins is an unmatchedProtein error', () => {
  const r = translate(settle([...coding('gene-A', 'rna-A1', ';protein_id=P9'), ...coding('gene-B', 'rna-B1', ';protein_id=P1')]), { P1: 'M' });
  assert.equal(translationOf(r.graph, 'A1'), null);
  assert.deepEqual(r.findings, [{
    group: 'proteins', check: 'unmatchedProtein', severity: 'error', count: 1, sample: ['A1'],
    message: "transcripts whose protein is not in protein.faa; next: check protein.faa against the GFF's protein_id values and input transcript IDs; take it up with the provider",
    fix: null
  }]);
});

test('proteins no transcript took are an unclaimedProtein warning', () => {
  const r = translate(settle(coding('gene-A', 'rna-A1', ';protein_id=P1')), { P1: 'M', P7: 'MM', P8: 'MMM' });
  assert.deepEqual(r.findings.map((f) => [f.check, f.severity, f.count, f.sample]), [['unclaimedProtein', 'warning', 2, ['P7', 'P8']]]);
});

test('a protein_id shared by two transcripts is a sharedProteinId warning and both get it', () => {
  const policy = settle([...coding('gene-A', 'rna-A1', ';protein_id=P1'), ...coding('gene-B', 'rna-B1', ';protein_id=P1')], 'none');
  const r = translate(policy, { P1: 'MS' });
  assert.equal(translationOf(r.graph, 'rna-A1'), 'MS');
  assert.equal(translationOf(r.graph, 'rna-B1'), 'MS');
  assert.deepEqual(r.findings.map((f) => [f.check, f.severity, f.sample]), [['sharedProteinId', 'warning', ['P1 (rna-A1, rna-B1)']]]);
});

test('a translation value round-trips through serializeGff unchanged', () => {
  const protein = 'MKV;L=A,B%X*';
  const r = translate(settle(coding('gene-A', 'rna-A1', ';protein_id=P1')), { P1: protein });
  const reparsed = parseGff(serializeGff(r.graph));
  assert.equal(serializeGff(reparsed), serializeGff(r.graph));
  assert.equal(decode(translationOf(reparsed, 'A1')), protein);
});

test('addTranslations without proteins throws telling the curator to remove it', () => {
  const graph = parseGff(gffText(...coding('g', 't', ';protein_id=P1')));
  assert.throws(() => addTranslations(graph, {}, { proteins: null, inputIdOf: new Map() }), { message: 'no protein file was fetched; remove addTranslations from recipe.json' });
});

test('transformProblems refuses stripAttributes before addTranslations', () => {
  const strip = { name: 'stripAttributes', args: { type: 'CDS', keys: ['protein_id'] } };
  assert.deepEqual(transformProblems([{ name: 'addTranslations' }, strip]), []);
  assert.deepEqual(transformProblems([strip, { name: 'addTranslations' }]), ['transforms[1] addTranslations: must come before stripAttributes, which may remove protein_id']);
});

test('transformProblems refuses addTranslations before a structural transform', () => {
  assert.deepEqual(transformProblems([{ name: 'addMrnaToGeneCds' }, { name: 'addTranslations' }]), []);
  assert.deepEqual(transformProblems([{ name: 'addTranslations' }, { name: 'addMrnaToGeneCds' }, { name: 'addExonPerCds' }]), [
    'transforms[0] addTranslations: must come after addMrnaToGeneCds, addExonPerCds, which may add or change transcripts'
  ]);
});

test('CANONICAL_ORDER puts addTranslations right before stripAttributes', () => {
  assert.deepEqual(CANONICAL_ORDER.slice(-2), ['addTranslations', 'stripAttributes']);
});

test('runTransforms passes context and collects findings from every step', () => {
  const graph = parseGff(gffText(
    gffLine('c', 'gene', 1, 90, '+', 'ID=g'), gffLine('c', 'CDS', 1, 90, '+', 'ID=c;Parent=g'),
    ...coding('h', 't', ';protein_id=P1')
  ));
  const context = { proteins: new Map([['P1', 'MA'], ['g_mRNA', 'MG']]), inputIdOf: new Map() };
  const r = runTransforms(graph, [{ name: 'addMrnaToGeneCds' }, { name: 'addTranslations' }], context);
  assert.deepEqual(r.results, [
    { name: 'addMrnaToGeneCds', changes: 1, sample: ['g'] },
    { name: 'addTranslations', changes: 1, sample: ['t'], via: { proteinId: 1, transcriptId: 0 } }
  ]);
  assert.equal(translationOf(r.graph, 'g_mRNA'), null);
  assert.deepEqual(r.findings.map((f) => [f.check, f.sample]), [['unclaimedProtein', ['g_mRNA']]]);
});

test('missingAsDot rewrites NA to . in source, score and phase only', () => {
  const line = ['c', 'NA', 'gene', 1, 90, 'NA', '+', 'NA', 'ID=g;Note=NA'].join('\t');
  const { graph, changes } = missingAsDot(parseGff(gffText(line, gffLine('c', 'CDS', 1, 90, '+', 'ID=x;Parent=g'))));
  assert.deepEqual(changes, [{ id: 'g', columns: ['source', 'score', 'phase'] }]);
  assert.equal(serializeGff(graph).split('\n')[1], ['c', '.', 'gene', 1, 90, '.', '+', '.', 'ID=g;Note=NA'].join('\t'));
});

test('missingAsDot rewrites an NA strand', () => {
  const gap = ['c', '.', 'gap', 1, 90, '.', 'NA', '.', 'ID=gap1'].join('\t');
  const { graph, changes } = missingAsDot(parseGff(gffText(gap)));
  assert.deepEqual(changes, [{ id: 'gap1', columns: ['strand'] }]);
  assert.equal(features(graph)[0].strand, '.');
});

test('ecFromNote moves an EC Note to EC_number on the CDS and keeps it on a transcript without one', () => {
  const graph = parseGff(gffText(
    gffLine('c', 'gene', 1, 90, '+', 'ID=g1'),
    gffLine('c', 'mRNA', 1, 90, '+', 'ID=g1.1;Parent=g1;Note=3.1.3.16 (Protein-serine/threonine phosphatase)'),
    gffLine('c', 'CDS', 1, 90, '+', 'ID=g1.1:CDS:1;Parent=g1.1;EC_number=1.1.1.1'),
    gffLine('c', 'gene', 100, 190, '+', 'ID=g2'),
    gffLine('c', 'mRNA', 100, 190, '+', 'ID=g2.1;Parent=g2;Note=1.3.98.1 (Dihydroorotate oxidase (fumarate)),kept%2C plain'),
    gffLine('c', 'CDS', 100, 190, '+', 'ID=g2.1:CDS:1;Parent=g2.1'),
    gffLine('c', 'pseudogene', 200, 290, '+', 'ID=p1'),
    gffLine('c', 'pseudogenic_transcript', 200, 290, '+', 'ID=p1.1;Parent=p1;Note=4.6.1.1 (Adenylate cyclase)'),
    gffLine('c', 'mRNA', 300, 390, '+', 'ID=g3.1;Note=3.4 not an EC')
  ));
  const { graph: out, changes, findings } = ecFromNote(graph);
  const attr = (id, key) => getAttr(features(out).find((f) => idOf(f) === id), key);
  assert.deepEqual(changes.map((c) => c.id), ['g1.1', 'g2.1']);
  assert.equal(attr('g1.1', 'Note'), null);
  assert.equal(attr('g1.1:CDS:1', 'EC_number'), '1.1.1.1,3.1.3.16');
  assert.equal(decode(attr('g2.1', 'Note')), 'kept, plain');
  assert.equal(attr('g2.1:CDS:1', 'EC_number'), '1.3.98.1');
  assert.equal(attr('p1.1', 'Note'), '4.6.1.1 (Adenylate cyclase)');
  assert.equal(attr('g3.1', 'Note'), '3.4 not an EC');
  assert.deepEqual(findings.map((f) => [f.check, f.severity, f.sample]), [['ecNoteKept', 'info', ['p1.1']]]);
  assert.equal(getAttr(features(graph).find((f) => idOf(f) === 'g1.1'), 'Note'), '3.1.3.16 (Protein-serine/threonine phosphatase)');
  assert.deepEqual(ecFromNoteProblems({ x: 1 }), ['takes no args']);
});

test('mergeFrameshiftCds joins CDS segments a 1 or 2 base frameshift splits inside one exon, keeping the 5\' phase', () => {
  const cdsLine = (start, end, strand, phase, parent) =>
    ['c', 'RefSeq', 'CDS', start, end, '.', strand, phase, `ID=cds-${parent};Parent=${parent};protein_id=NP_${parent}`].join('\t');
  const graph = parseGff(gffText(
    gffLine('c', 'gene', 1, 200, '+', 'ID=plus'), gffLine('c', 'mRNA', 1, 200, '+', 'ID=tp;Parent=plus'),
    gffLine('c', 'exon', 1, 20, '+', 'ID=ep1;Parent=tp'), gffLine('c', 'exon', 50, 200, '+', 'ID=ep2;Parent=tp'),
    cdsLine(10, 20, '+', '0', 'tp'), cdsLine(50, 100, '+', '1', 'tp'), cdsLine(100, 150, '+', '0', 'tp'),
    gffLine('c', 'gene', 300, 500, '-', 'ID=minus'), gffLine('c', 'mRNA', 300, 500, '-', 'ID=tm;Parent=minus'),
    gffLine('c', 'exon', 300, 500, '-', 'ID=em;Parent=tm'),
    cdsLine(320, 380, '-', '2', 'tm'), cdsLine(382, 450, '-', '1', 'tm'),
    gffLine('c', 'gene', 600, 700, '+', 'ID=wide'), gffLine('c', 'mRNA', 600, 700, '+', 'ID=tw;Parent=wide'),
    gffLine('c', 'exon', 600, 700, '+', 'ID=ew;Parent=tw'), cdsLine(600, 640, '+', '0', 'tw'), cdsLine(645, 690, '+', '0', 'tw')
  ));
  const { graph: out, changes, findings } = mergeFrameshiftCds(graph, {}, { proteins: new Map() });
  const cdsOf = (t) => features(out).filter((f) => f.type === 'CDS' && getAttr(f, 'Parent') === t).map((f) => [f.start, f.end, f.phase]);
  assert.deepEqual(changes, [{ id: 'tp' }, { id: 'tm' }]);
  assert.deepEqual(cdsOf('tp'), [[10, 20, '0'], [50, 150, '1']]);
  assert.deepEqual(cdsOf('tm'), [[320, 450, '1']]);
  assert.deepEqual(cdsOf('tw'), [[600, 640, '0'], [645, 690, '0']]);
  assert.deepEqual(findings.map((f) => [f.check, f.severity, f.sample]), [['frameshiftCdsMerged', 'info', ['tp', 'tm']]]);
  assert.equal(features(graph).filter((f) => f.type === 'CDS').length, 7);
  const bare = mergeFrameshiftCds(graph, {}, {});
  assert.deepEqual(bare.findings.map((f) => [f.check, f.severity]), [['frameshiftCdsMerged', 'info'], ['frameshiftWithoutProtein', 'warning']]);
});

test('addPseudogenicTranscript puts <gene>.1 between a pseudogene and its bare exons', () => {
  const graph = parseGff(gffText(
    gffLine('c', 'pseudogene', 10, 90, '-', 'ID=p1;pseudo=true'),
    gffLine('c', 'exon', 10, 30, '-', 'ID=e1;Parent=p1'), gffLine('c', 'exon', 60, 80, '-', 'ID=e2;Parent=p1'),
    gffLine('c', 'gene', 100, 190, '+', 'ID=p2;pseudo=true'), gffLine('c', 'exon', 100, 190, '+', 'ID=e3;Parent=p2'),
    gffLine('c', 'pseudogene', 200, 290, '+', 'ID=p3'), gffLine('c', 'transcript', 200, 290, '+', 'ID=t3;Parent=p3'),
    gffLine('c', 'exon', 200, 290, '+', 'ID=e4;Parent=t3'),
    gffLine('c', 'gene', 300, 390, '+', 'ID=g4'), gffLine('c', 'exon', 300, 390, '+', 'ID=e5;Parent=g4')
  ));
  const { graph: out, changes } = addPseudogenicTranscript(graph);
  assert.deepEqual(changes, [
    { id: 'p1', created: ['p1.1'], from: { level: 'gene', id: 'p1' } },
    { id: 'p2', created: ['p2.1'], from: { level: 'gene', id: 'p2' } }
  ]);
  const lines = serializeGff(out).split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split('\t'));
  assert.deepEqual(lines.slice(0, 4).map((c) => [c[2], c[3], c[4], c[6], c[8]]), [
    ['pseudogene', '10', '90', '-', 'ID=p1;pseudo=true'],
    ['pseudogenic_transcript', '10', '80', '-', 'ID=p1.1;Parent=p1'],
    ['exon', '10', '30', '-', 'ID=e1;Parent=p1.1'],
    ['exon', '60', '80', '-', 'ID=e2;Parent=p1.1']
  ]);
  assert.equal(getAttr(features(out).find((f) => idOf(f) === 'e5'), 'Parent'), 'g4');
  assert.equal(getAttr(features(out).find((f) => idOf(f) === 'e4'), 'Parent'), 't3');
  const taken = parseGff(gffText(gffLine('c', 'pseudogene', 1, 9, '+', 'ID=p'), gffLine('c', 'exon', 1, 9, '+', 'ID=p.1;Parent=p')));
  assert.throws(() => addPseudogenicTranscript(taken), (e) => e.code === 'ID_COLLISION' && e.id === 'p.1');
});

test('segmentToMrna makes V and C segments mRNAs and moves the CDS exception to the Note', () => {
  const graph = parseGff(gffText(
    gffLine('c', 'gene', 1, 90, '-', 'ID=gene-V1;gene_biotype=V_segment'),
    gffLine('c', 'V_gene_segment', 1, 90, '-', 'ID=id-V1;Parent=gene-V1;standard_name=TRAV'),
    gffLine('c', 'exon', 1, 90, '-', 'ID=exon-id-V1-1;Parent=id-V1'),
    gffLine('c', 'CDS', 5, 90, '-', 'ID=cds-V1;Parent=id-V1;exception=rearrangement required for product'),
    gffLine('c', 'gene', 100, 190, '+', 'ID=gene-C1'),
    gffLine('c', 'C_gene_segment', 100, 190, '+', 'ID=id-C1;Parent=gene-C1;Note=kept'),
    gffLine('c', 'exon', 100, 190, '+', 'ID=exon-id-C1-1;Parent=id-C1'),
    gffLine('c', 'gene', 200, 290, '+', 'ID=g'), gffLine('c', 'mRNA', 200, 290, '+', 'ID=t;Parent=g')
  ));
  const { graph: out, changes } = segmentToMrna(graph);
  const byId = (id) => features(out).find((f) => idOf(f) === id);
  assert.deepEqual(changes, [{ id: 'id-V1' }, { id: 'id-C1' }]);
  assert.deepEqual([byId('id-V1').type, getAttr(byId('id-V1'), 'Note')], ['mRNA', 'rearrangement required for product']);
  assert.deepEqual([byId('id-C1').type, getAttr(byId('id-C1'), 'Note')], ['mRNA', 'kept']);
  assert.equal(getAttr(byId('t'), 'Note'), null);
  assert.equal(features(graph).find((f) => idOf(f) === 'id-V1').type, 'V_gene_segment');
});

const twoExons = (t, cds) => [
  gffLine('c', 'mRNA', 1, 90, '+', `ID=${t};Parent=g`),
  gffLine('c', 'exon', 1, 30, '+', `ID=${t}-e1;Parent=${t}`), gffLine('c', 'exon', 50, 90, '+', `ID=${t}-e2;Parent=${t}`),
  ...cds.map(([start, end]) => gffLine('c', 'CDS', start, end, '+', `ID=cds-${t};Parent=${t}`))
];

test('keepLongestProtein keeps the longest protein of transcripts with identical exons', () => {
  const graph = parseGff(gffText(
    gffLine('c', 'gene', 1, 90, '+', 'ID=g'),
    ...twoExons('short', [[10, 30], [50, 55]]), ...twoExons('long', [[10, 30], [50, 80]]), ...twoExons('none', []),
    gffLine('c', 'mRNA', 1, 90, '+', 'ID=other;Parent=g'), gffLine('c', 'exon', 1, 90, '+', 'ID=other-e1;Parent=other'),
    gffLine('c', 'gene', 1, 90, '+', 'ID=g2'), gffLine('c', 'mRNA', 1, 90, '+', 'ID=elsewhere;Parent=g2'),
    gffLine('c', 'exon', 1, 90, '+', 'ID=elsewhere-e1;Parent=elsewhere')
  ));
  const { graph: out, changes, findings, removed } = keepLongestProtein(graph);
  assert.deepEqual(changes, [{ id: 'short', kept: 'long' }, { id: 'none', kept: 'long' }]);
  assert.deepEqual(features(out).map(idOf), ['g', 'long', 'long-e1', 'long-e2', 'cds-long', 'cds-long', 'other', 'other-e1', 'g2', 'elsewhere', 'elsewhere-e1']);
  assert.deepEqual(removed, { exons: 4, cds: 2 });
  assert.deepEqual(findings.map((f) => [f.check, f.severity, f.sample]), [['identicalExonsDropped', 'warning', ['short (kept long)', 'none (kept long)']]]);
  assert.equal(features(graph).length, 19);
  assert.deepEqual(keepLongestProtein(out).changes, []);
});

test('keepLongestProtein keeps the first on a tie and leaves exon lines the kept transcript shares', () => {
  const graph = parseGff(gffText(
    gffLine('c', 'gene', 1, 90, '-', 'ID=g'),
    gffLine('c', 'mRNA', 1, 90, '-', 'ID=a;Parent=g'), gffLine('c', 'mRNA', 1, 90, '-', 'ID=b;Parent=g'),
    gffLine('c', 'exon', 1, 90, '-', 'ID=e;Parent=a,b'),
    gffLine('c', 'CDS', 1, 60, '-', 'ID=ca;Parent=a'), gffLine('c', 'CDS', 31, 90, '-', 'ID=cb;Parent=b')
  ));
  const { graph: out, changes, removed } = keepLongestProtein(graph);
  assert.deepEqual(changes, [{ id: 'b', kept: 'a' }]);
  assert.deepEqual(features(out).map((f) => [idOf(f), getAttr(f, 'Parent')]), [['g', null], ['a', 'g'], ['e', 'a'], ['ca', 'a']]);
  assert.deepEqual(removed, { exons: 0, cds: 1 });
  assert.equal(getAttr(features(graph).find((f) => idOf(f) === 'e'), 'Parent'), 'a,b');
});

test('runTransforms records what keepLongestProtein removed', () => {
  const graph = parseGff(gffText(gffLine('c', 'gene', 1, 90, '+', 'ID=g'), ...twoExons('x', [[1, 30]]), ...twoExons('y', [[1, 15]])));
  assert.deepEqual(runTransforms(graph, [{ name: 'keepLongestProtein' }]).results,
    [{ name: 'keepLongestProtein', changes: 1, sample: ['y'], removed: { exons: 2, cds: 1 } }]);
});
