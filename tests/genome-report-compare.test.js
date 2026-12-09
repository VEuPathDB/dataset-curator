import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyCounts } from '../shared/scripts/genome/report/counts.js';
import { compareStages } from '../shared/scripts/genome/report/compare.js';

const fn = (level, ids) => ({ ids, rows: ids * 3, level });

function counts({ sequences = 10, genes = { protein_coding_gene: 100 }, transcripts = { mRNA: 120 }, proteins = 110 } = {}) {
  const c = emptyCounts();
  c.sequences.count = sequences;
  c.structure.genesByType = genes;
  c.structure.transcriptsByType = transcripts;
  c.structure.proteins = proteins;
  return c;
}

const trialCounts = ({ sequences = 10, genes = { protein_coding_gene: 100 }, transcripts = 120, proteins = 110 } = {}) =>
  ({ sequences: { count: sequences, totalLength: 0 }, structure: { genesByType: genes, transcripts, proteins, exons: 0 }, misc: {}, gaps: 0 });

const stages = ({ provider = {}, delivered = {}, trial = null } = {}) => ({
  provider: { nuclear: { counts: counts(provider.counts), functional: provider.functional ?? { geneName: fn('gene', 1200) } } },
  delivered: { nuclear: { counts: counts(delivered.counts), functional: delivered.functional ?? { geneName: fn('gene', 1200) } } },
  trial: trial && { nuclear: { counts: trialCounts(trial) } }
});

test('gene names lost is a warning', () => {
  const { drops, findings } = compareStages({ stages: stages({ delivered: { functional: { geneName: fn('gene', 0) } } }), recipe: { transforms: [] } });
  assert.deepEqual(drops, [{ partition: null, metric: 'geneName', from: 'provider', to: 'delivered', before: 1200, after: 0, cause: null }]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].group, 'report');
  assert.equal(findings[0].check, 'drop');
  assert.equal(findings[0].severity, 'warning');
  assert.match(findings[0].message, /geneName: 1200 in the provider GFF, 0 delivered/);
});

test('a strip that removes nothing from the provider count explains nothing', () => {
  const recipe = { transforms: [{ name: 'stripAttributes', args: { type: 'CDS', keys: ['gene', 'inference'] } }] };
  const { drops, findings } = compareStages({
    stages: stages({ delivered: { functional: { geneName: fn('gene', 0) } } }), recipe, afterStrips: { geneName: fn('gene', 1200) }
  });
  assert.equal(drops[0].cause, null);
  assert.equal(findings[0].severity, 'warning');
  assert.equal(findings[0].count, 1200);
});

test('a strip of gene on an unrelated type leaves a genome-wide name loss a warning', () => {
  const recipe = { transforms: [{ name: 'stripAttributes', args: { type: 'lincRNA_gene', keys: ['gene'] } }] };
  const { drops, findings } = compareStages({
    stages: stages({ delivered: { functional: { geneName: fn('gene', 0) } } }), recipe, afterStrips: { geneName: fn('gene', 1190) }
  });
  assert.equal(drops[0].cause, 'stripped by recipe (lincRNA_gene: gene) to 1190');
  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, 'warning');
  assert.equal(findings[0].count, 1190);
  assert.match(findings[0].message, /1190 unexplained/);
});

test('a drop down to the count after strips is info', () => {
  const recipe = { transforms: [{ name: 'stripAttributes', args: { type: 'gene', keys: ['gene'] } }] };
  const { drops, findings } = compareStages({
    stages: stages({ delivered: { functional: { geneName: fn('gene', 0) } } }), recipe, afterStrips: { geneName: fn('gene', 0) }
  });
  assert.equal(drops[0].cause, 'stripped by recipe (gene: gene) to 0');
  assert.equal(findings[0].severity, 'info');
  assert.equal(findings[0].count, 1200);
});

test('strips without an after-strips count explain nothing', () => {
  const recipe = { transforms: [{ name: 'stripAttributes', args: { type: 'gene', keys: ['gene'] } }] };
  const { findings } = compareStages({ stages: stages({ delivered: { functional: { geneName: fn('gene', 0) } } }), recipe });
  assert.equal(findings[0].severity, 'warning');
});

test('drop explained by collapseSplitGenes is info', () => {
  const recipe = { transforms: [{ name: 'collapseSplitGenes', args: {} }] };
  const { drops, findings } = compareStages({ stages: stages({ delivered: { counts: { genes: { protein_coding_gene: 98 } } } }), recipe });
  const metrics = drops.map((d) => d.metric).sort();
  assert.deepEqual(metrics, ['genes', 'genes.protein_coding_gene']);
  assert.ok(drops.every((d) => d.partition === 'nuclear' && d.cause === 'may be explained by collapseSplitGenes'));
  assert.ok(findings.every((f) => f.severity === 'info'));
  assert.equal(findings.length, 2);
});

test('no trial stage compares provider and delivered only', () => {
  const { drops } = compareStages({ stages: stages({ delivered: { counts: { proteins: 100 } } }), recipe: null });
  assert.deepEqual(drops, [{ partition: 'nuclear', metric: 'proteins', from: 'provider', to: 'delivered', before: 110, after: 100, cause: null }]);
});

test('delivered to trial compares genes, total transcripts, proteins and sequences', () => {
  const { drops, findings } = compareStages({
    stages: stages({ trial: { sequences: 9, genes: { protein_coding_gene: 99 }, transcripts: 119, proteins: 109 } }), recipe: { transforms: [] }
  });
  assert.deepEqual(drops.map((d) => [d.metric, d.from, d.to, d.before, d.after]).sort(), [
    ['genes', 'delivered', 'trial', 100, 99],
    ['proteins', 'delivered', 'trial', 110, 109],
    ['sequences', 'delivered', 'trial', 10, 9],
    ['transcripts', 'delivered', 'trial', 120, 119]
  ]);
  assert.ok(findings.every((f) => f.severity === 'warning'));
});

test('delivered→trial does not compare genes by type', () => {
  const { drops, findings } = compareStages({
    stages: stages({ trial: { genes: { protein_coding_gene: 60, ncRNA_gene: 40 } }, delivered: { counts: { genes: { coding_gene: 60, tRNA_gene: 40 } } } }),
    recipe: { transforms: [] }
  });
  assert.deepEqual(drops.filter((d) => d.to === 'trial'), []);
  assert.deepEqual(findings.filter((f) => /in the trial load/.test(f.message)), []);
  const byType = compareStages({ stages: stages({ delivered: { counts: { genes: { coding_gene: 99 } } } }), recipe: null }).drops;
  assert.ok(byType.some((d) => d.metric === 'genes.protein_coding_gene' && d.to === 'delivered'));
});

test('dbxref and comments flag only a drop to 0', () => {
  const provider = { functional: { comments: fn('transcript', 50), dbxref_simple: fn('gene', 40) } };
  const partial = compareStages({ stages: stages({ provider, delivered: { functional: { comments: fn('transcript', 30), dbxref_simple: fn('gene', 20) } } }), recipe: null });
  assert.equal(partial.drops.length, 2);
  assert.ok(partial.drops.every((d) => d.cause === 'ids not comparable between stages'));
  assert.deepEqual(partial.findings, []);
  const gone = compareStages({ stages: stages({ provider, delivered: { functional: { comments: fn('transcript', 0), dbxref_simple: fn('gene', 20) } } }), recipe: null });
  assert.deepEqual(gone.findings.map((f) => [f.severity, f.message.split(':')[0]]), [['warning', 'comments']]);
});

test('equal or higher counts produce no drop', () => {
  const result = compareStages({
    stages: stages({ delivered: { counts: { proteins: 115 }, functional: { geneName: fn('gene', 1300) } }, trial: { proteins: 115, transcripts: 121 } }), recipe: { transforms: [] }
  });
  assert.deepEqual(result, { drops: [], findings: [] });
});
