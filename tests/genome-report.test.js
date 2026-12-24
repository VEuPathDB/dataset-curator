import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { runReport } from '../shared/scripts/genome/commands/report.js';
import { readReportRecord, reportInputsProblems, reportPaths } from '../shared/scripts/genome/report/record.js';
import { renderSummary } from '../shared/scripts/genome/report/render.js';
import { PipelineError } from '../shared/scripts/genome/workdir.js';
import { gffLine, gffText, reportText } from './genome-helpers.js';
import { editJson, genomeWorkArea, PARTITIONS } from './genome-work-area.js';

const shaOf = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

const NOW = () => '2026-12-09T00:00:00.000Z';
const JA = 'JAAAAA010000001.1';

/** The provider side of genomeWorkArea's partitions: JA1 is JA under its provider ID, and TST_0099 is lost by the build. */
const PROVIDER = {
  gff: gffText(
    gffLine('CM1', 'gene', 100, 900, '+', 'ID=gene-TST_0010;locus_tag=TST_0010;gene=abcA'),
    gffLine('CM1', 'mRNA', 100, 900, '+', 'ID=rna-TST_0010;Parent=gene-TST_0010;product=hypothetical protein'),
    gffLine('CM1', 'exon', 100, 200, '+', 'ID=e1;Parent=rna-TST_0010'),
    gffLine('CM1', 'exon', 800, 900, '+', 'ID=e2;Parent=rna-TST_0010'),
    gffLine('CM1', 'gene', 1000, 1072, '+', 'ID=gene-TST_0030;locus_tag=TST_0030'),
    gffLine('CM1', 'tRNA', 1000, 1072, '+', 'ID=rna-TST_0030;Parent=gene-TST_0030'),
    gffLine('CM1', 'gene', 2000, 2300, '+', 'ID=gene-TST_0099;locus_tag=TST_0099;gene=lostA'),
    gffLine('CM1', 'mRNA', 2000, 2300, '+', 'ID=rna-TST_0099;Parent=gene-TST_0099'),
    gffLine(JA, 'gene', 10, 300, '+', 'ID=gene-TST_0040;locus_tag=TST_0040'),
    gffLine(JA, 'mRNA', 10, 300, '+', 'ID=rna-TST_0040;Parent=gene-TST_0040;product=kinase')
  ),
  fasta: `>CM1\n${'ACGT'.repeat(10)}\n>${JA}\nTTGA\n>MT1\nAAAA\n`,
  report: reportText([
    ['chr1', 'assembled-molecule', 'Chromosome', 'CM1'],
    ['scaffold1', 'unplaced-scaffold', 'na', JA],
    ['MT', 'assembled-molecule', 'Mitochondrion', 'MT1']
  ])
};
const IDS = `level\told\tnew\nsequence\t${JA}\tJA1\n`;

const workArea = (options = {}) => genomeWorkArea({ provider: PROVIDER, ids: IDS, withReport: false, ...options });

test('report writes json, md and summary', async () => {
  const workDir = workArea();
  const record = await runReport({ workDir, now: NOW });
  const paths = reportPaths(workDir);
  assert.deepEqual(readReportRecord(workDir, 'test'), record);
  assert.equal(record.schemaVersion, 1);
  assert.equal(record.generatedAt, NOW());
  assert.deepEqual(Object.keys(record.inputs).sort(), ['fetch', 'functional', 'genomeBuild', 'recipe', 'trial']);
  assert.deepEqual(record.partitions.map((p) => p.name), ['primary_chromosome', 'secondary_contig', 'organelle_mitochondrion']);
  assert.deepEqual(record.stages.provider.primary_chromosome.structure.genesByType, { coding_gene: 2, tRNA_gene: 1 });
  assert.deepEqual(record.stages.delivered.primary_chromosome.structure.genesByType, { coding_gene: 1, tRNA_gene: 1 });
  assert.equal(record.stages.delivered.organelle_mitochondrion.sequences.count, 1);
  assert.equal(record.stages.trial, 'not run');
  assert.equal(record.functional.provider.geneName.ids, 2);
  assert.equal(record.functional.delivered.geneName.ids, 1);
  assert.equal(record.qualifiers.provider.primary_chromosome.gene.qualifiers.gene, 2);
  const lost = record.findings.find((f) => f.message.startsWith('primary_chromosome genes:'));
  assert.equal(lost.severity, 'warning');
  assert.ok(record.findings.some((f) => f.message.startsWith('geneName: 2 in the provider GFF, 1 delivered')));
  assert.equal(reportInputsProblems(record, workDir).length, 0);

  const md = readFileSync(paths.reportMd, 'utf-8');
  assert.match(md, /^# Genome report: GCA_000001\.1$/m);
  assert.match(md, /^## Whole genome$/m);
  assert.match(md, /All partitions together: primary_chromosome \(primary, chromosome\); secondary_contig \(secondary, contig\); organelle_mitochondrion/);
  assert.doesNotMatch(md, /^#+ (primary_chromosome|secondary_contig|organelle_mitochondrion)/m);
  assert.equal(md.match(/^\| genes \|/gm).length, 1);
  const genesIn = (stage) => Object.values(record.stages[stage]).flatMap((c) => Object.values(c.structure.genesByType)).reduce((n, v) => n + v, 0);
  assert.ok(md.includes(`| genes | ${genesIn('provider')} | **${genesIn('delivered')}** |`));
  assert.match(md, /^## Qualifier inventory$/m);
  assert.doesNotMatch(md, /\bids\b.*fewer|fewer.*\bids\b/);
  const summary = readFileSync(paths.summaryMd, 'utf-8');
  assert.match(summary, /^### Genome report\n/);
  assert.match(summary, /\| primary_chromosome \| genes \| provider → delivered \| 3 \| 2 \| 1 fewer \|/);
});

test('a strip of gene on another type does not explain lost gene names', async () => {
  const record = await runReport({ workDir: workArea({ transforms: [{ name: 'stripAttributes', args: { type: 'lincRNA_gene', keys: ['gene'] } }] }), now: NOW });
  assert.equal(record.functional.afterStrips.geneName.ids, 2);
  const lost = record.findings.find((f) => f.message.startsWith('geneName:'));
  assert.equal(lost.severity, 'warning');
});

test('lost gene names down to the count after strips are info', async () => {
  const record = await runReport({ workDir: workArea({ transforms: [{ name: 'stripAttributes', args: { type: 'gene', keys: ['gene'] } }] }), now: NOW });
  assert.equal(record.functional.afterStrips.geneName.ids, 0);
  const lost = record.findings.find((f) => f.message.startsWith('geneName:'));
  assert.equal(lost.severity, 'info');
  assert.match(lost.message, /stripped by recipe \(gene: gene\) to 0/);
});

test('a structural transform is bounded by the changes build recorded for it', async () => {
  const workDir = workArea({ transforms: [{ name: 'collapseSplitGenes' }], transformResults: [{ name: 'collapseSplitGenes', changes: 0, sample: [] }] });
  const record = await runReport({ workDir, now: NOW });
  const lost = record.findings.find((f) => f.message.startsWith('primary_chromosome genes:'));
  assert.equal(lost.severity, 'warning');
  assert.match(lost.message, /may be explained by collapseSplitGenes \(0 changes\)/);
});

test('trial not run when trial.json is absent', async () => {
  const workDir = workArea();
  rmSync(join(workDir, 'trial', 'trial.json'));
  const record = await runReport({ workDir, now: NOW });
  assert.equal(record.stages.trial, 'not run');
  assert.equal(record.inputs.trial, undefined);
  assert.match(readFileSync(reportPaths(workDir).summaryMd, 'utf-8'), /Trial: not run/);
});

const trialPartition = (sequences, genesByType) => ({
  sequences: { count: sequences, totalLength: 4 }, structure: { genesByType, transcripts: 2, proteins: 0, exons: 3 },
  misc: {}, gaps: 0, repeats: 0, transposableElements: 0
});

test('trial counts used when present', async () => {
  const counts = {
    primary_chromosome: trialPartition(1, { coding_gene: 1, tRNA_gene: 1 }),
    secondary_contig: trialPartition(0, {}),
    organelle_mitochondrion: trialPartition(1, {})
  };
  const workDir = workArea({ trial: { counts } });
  const record = await runReport({ workDir, now: NOW });
  assert.deepEqual(record.stages.trial, counts);
  const toTrial = record.drops.filter((d) => d.to === 'trial');
  assert.deepEqual(toTrial.map((d) => `${d.partition} ${d.metric}`).sort(),
    ['secondary_contig genes', 'secondary_contig sequences']);
  assert.match(readFileSync(reportPaths(workDir).reportMd, 'utf-8'), /\| provider \| delivered \| trial \|/);
});

test('provider features bucket by provider sequence ID', async () => {
  const workDir = workArea();
  const record = await runReport({ workDir, now: NOW });
  const contig = record.stages.provider.secondary_contig;
  assert.equal(contig.sequences.count, 1);
  assert.deepEqual(contig.structure.genesByType, { coding_gene: 1 });
  assert.ok(!record.drops.some((d) => d.partition === 'secondary_contig'));
});

test('summary has no qualifier inventory and stays under 65536 characters', async () => {
  const genes = Array.from({ length: 5000 }, (_, i) => `TST_${String(i).padStart(5, '0')}`);
  const lines = (seqId, id) => [
    gffLine(seqId, 'gene', 10, 300, '+', `ID=${id};gene=g${id}`),
    gffLine(seqId, 'mRNA', 10, 300, '+', `ID=${id}_mRNA;Parent=${id};product=p${id}`),
    gffLine(seqId, 'exon', 10, 300, '+', `ID=${id}_e;Parent=${id}_mRNA`)
  ];
  const primary = {
    ...PARTITIONS[0], featureCount: genes.length, featureTypes: { gene: 5000, mRNA: 5000, exon: 5000 },
    gff3: gffText(...genes.flatMap((id) => lines('CM1', id))), transcripts: genes.map((id) => [id, `${id}_mRNA`])
  };
  const workDir = workArea({
    partitions: [primary, PARTITIONS[2]],
    provider: { ...PROVIDER, gff: gffText(...genes.flatMap((id) => lines('CM1', id))), report: reportText([['chr1', 'assembled-molecule', 'Chromosome', 'CM1'], ['MT', 'assembled-molecule', 'Mitochondrion', 'MT1']]) },
    ids: 'level\told\tnew\n'
  });
  const record = await runReport({ workDir, now: NOW });
  assert.equal(record.stages.provider.primary_chromosome.structure.genesByType.coding_gene, 5000);
  const summary = renderSummary(record);
  assert.ok(summary.length < 65536, `summary is ${summary.length} characters`);
  assert.doesNotMatch(summary, /Qualifier inventory/);
  assert.equal(readFileSync(reportPaths(workDir).summaryMd, 'utf-8'), summary);
});

test('missing genome-build.json is refused', async () => {
  const workDir = workArea();
  rmSync(join(workDir, 'genome-build.json'));
  await assert.rejects(runReport({ workDir, now: NOW }), (e) => e instanceof PipelineError && /genome-build\.json: is missing/.test(e.message));
  assert.ok(!existsSync(reportPaths(workDir).reportJson));
});

test('a stale functional.json is refused', async () => {
  const workDir = workArea();
  editJson(join(workDir, 'functional.json'), (r) => ({ ...r, genomeBuild: { sha256: 'f'.repeat(64) } }));
  await assert.rejects(runReport({ workDir, now: NOW }), /older genome-build\.json[\s\S]*Next: run functional again/);
});

test('a report older than an input names the input', async () => {
  const workDir = workArea();
  const record = await runReport({ workDir, now: NOW });
  editJson(join(workDir, 'recipe.json'), (r) => ({ ...r, transforms: [{ name: 'collapseSplitGenes' }] }));
  assert.deepEqual(reportInputsProblems(record, workDir), ['report/genome-report.json is older than recipe.json; run scripts/genome/genome-pipeline.js report again']);
  rmSync(join(workDir, 'functional.json'));
  assert.ok(reportInputsProblems(record, workDir).includes('functional.json is gone since report/genome-report.json; run scripts/genome/genome-pipeline.js report again'));
});

test('the report fingerprints its markdown, and an edited or missing one is a problem', async () => {
  const workDir = workArea();
  const record = await runReport({ workDir, now: NOW });
  const paths = reportPaths(workDir);
  assert.deepEqual(record.outputs, {
    report: { file: 'report/genome-report.md', sha256: shaOf(paths.reportMd) },
    summary: { file: 'report/genome-report-summary.md', sha256: shaOf(paths.summaryMd) }
  });
  appendFileSync(paths.summaryMd, 'edited\n');
  rmSync(paths.reportMd);
  assert.deepEqual(reportInputsProblems(record, workDir), [
    'report/genome-report.md is gone since report/genome-report.json; run scripts/genome/genome-pipeline.js report again',
    'report/genome-report-summary.md does not match report/genome-report.json; run scripts/genome/genome-pipeline.js report again'
  ]);
});

test('a report record without outputs is incomplete', async () => {
  const workDir = workArea();
  await runReport({ workDir, now: NOW });
  editJson(reportPaths(workDir).reportJson, ({ outputs, ...rest }) => rest);
  assert.throws(() => readReportRecord(workDir, 'test'), /is incomplete: it needs inputs, outputs,/);
});
