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

test('ecFromNote names itself as the cause of fewer comments', () => {
  const recipe = { transforms: [{ name: 'ecFromNote' }] };
  const { drops, findings } = compareStages({
    stages: stages({ provider: { functional: { comments: fn('transcript', 19) } }, delivered: { functional: { comments: fn('transcript', 10) } } }),
    recipe, afterStrips: { comments: fn('transcript', 10) }
  });
  assert.match(drops[0].cause, /^stripped by recipe \(ecFromNote: EC Notes moved to EC_number\) to 10/);
  assert.deepEqual(findings, []);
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

test('addMrnaToGeneCds explains no structural drop', () => {
  const c = counts();
  c.structure.exons = 50;
  const delivered = counts();
  const st = stages();
  st.provider.nuclear.counts = c;
  st.delivered.nuclear.counts = delivered;
  const { findings } = compareStages({ stages: st, recipe: { transforms: [{ name: 'addMrnaToGeneCds' }] } });
  assert.deepEqual(findings.map((f) => [f.severity, f.message]), [['warning', 'nuclear exons: 50 in the provider GFF, 0 delivered']]);
});

test('no structural transform explains a sequences drop', () => {
  const recipe = { transforms: [{ name: 'collapseSplitGenes' }, { name: 'parentOrphanRnas' }, { name: 'addMrnaToGeneCds' }] };
  const { drops, findings } = compareStages({ stages: stages({ delivered: { counts: { sequences: 9 } } }), recipe });
  assert.deepEqual(drops.map((d) => [d.metric, d.cause]), [['sequences', null]]);
  assert.equal(findings[0].severity, 'warning');
});

test('parentOrphanRnas explains genes but not transcripts', () => {
  const { drops, findings } = compareStages({
    stages: stages({ delivered: { counts: { genes: { protein_coding_gene: 99 }, transcripts: { mRNA: 119 } } } }), recipe: { transforms: [{ name: 'parentOrphanRnas' }] }
  });
  const severity = Object.fromEntries(drops.map((d, i) => [d.metric, findings[i].severity]));
  assert.deepEqual(severity, { genes: 'info', 'genes.protein_coding_gene': 'info', transcripts: 'warning', 'transcripts.mRNA': 'warning' });
});

test('a structural transform is bounded by the changes build recorded', () => {
  const { drops, findings } = compareStages({
    stages: stages({ delivered: { counts: { genes: { protein_coding_gene: 97 } } } }), recipe: { transforms: [{ name: 'collapseSplitGenes' }] },
    transformResults: [{ name: 'collapseSplitGenes', changes: 1 }]
  });
  assert.equal(drops[0].cause, 'may be explained by collapseSplitGenes (1 change)');
  assert.ok(findings.every((f) => f.severity === 'warning' && f.count === 2 && /2 unexplained$/.test(f.message)));
});

test('a structural transform leaves delivered to trial drops as warnings', () => {
  const { findings } = compareStages({
    stages: stages({ trial: { genes: { protein_coding_gene: 99 } } }), recipe: { transforms: [{ name: 'collapseSplitGenes' }] }
  });
  assert.deepEqual(findings.map((f) => [f.severity, f.message]), [['warning', 'nuclear genes: 100 delivered, 99 in the trial load']]);
});

test('segmentToMrna explains misc_feature gene and transcript drops up to its changes', () => {
  const { drops, findings } = compareStages({
    stages: stages({ provider: { counts: { genes: { protein_coding_gene: 100, misc_feature_gene: 3 } } }, delivered: { counts: { genes: { protein_coding_gene: 103 } } } }),
    recipe: { transforms: [{ name: 'segmentToMrna' }] }, transformResults: [{ name: 'segmentToMrna', changes: 3 }]
  });
  assert.deepEqual(drops.map((d) => [d.metric, d.cause]), [['genes.misc_feature_gene', 'may be explained by segmentToMrna (3 changes)']]);
  assert.deepEqual(findings.map((f) => f.severity), ['info']);
});

test('collapseSplitGenes is named on gene name and product drops, still a warning', () => {
  const { drops, findings } = compareStages({
    stages: stages({ provider: { functional: { geneName: fn('gene', 1200), productNames: fn('transcript', 100) } }, delivered: { functional: { geneName: fn('gene', 1100), productNames: fn('transcript', 90) } } }),
    recipe: { transforms: [{ name: 'collapseSplitGenes' }] }, transformResults: [{ name: 'collapseSplitGenes', changes: 4 }]
  });
  assert.deepEqual(drops.map((d) => [d.metric, d.cause]).sort(), [
    ['geneName', 'may be explained by collapseSplitGenes (4 changes)'],
    ['productNames', 'may be explained by collapseSplitGenes (4 changes)']
  ]);
  assert.ok(findings.every((f) => f.severity === 'warning'));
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

const dropRecipe = { transforms: [{ name: 'dropFeaturesOn', args: { sequences: ['ctg1'] } }] };

test('a drop down to the provider count after dropFeaturesOn is info', () => {
  const { drops, findings } = compareStages({
    stages: stages({ delivered: { counts: { genes: { protein_coding_gene: 90 }, transcripts: { mRNA: 108 }, proteins: 99 } } }),
    recipe: dropRecipe,
    afterDrops: { structure: { nuclear: counts({ genes: { protein_coding_gene: 90 }, transcripts: { mRNA: 108 }, proteins: 99 }) } }
  });
  assert.equal(drops.find((d) => d.metric === 'genes').cause, 'on sequences dropped by recipe (dropFeaturesOn) to 90');
  assert.ok(findings.every((f) => f.severity === 'info'));
});

test('dropFeaturesOn explains only down to its own count; the rest is a warning', () => {
  const { findings } = compareStages({
    stages: stages({ delivered: { counts: { genes: { protein_coding_gene: 80 } } } }),
    recipe: dropRecipe,
    afterDrops: { structure: { nuclear: counts({ genes: { protein_coding_gene: 90 } }) } }
  });
  const genes = findings.find((f) => f.sample[0] === 'nuclear genes');
  assert.equal(genes.severity, 'warning');
  assert.match(genes.message, /10 unexplained$/);
});

test('dropFeaturesOn explains nothing in a partition it left alone', () => {
  const { findings } = compareStages({
    stages: stages({ delivered: { counts: { genes: { protein_coding_gene: 90 } } } }),
    recipe: dropRecipe,
    afterDrops: { structure: { nuclear: counts() } }
  });
  assert.equal(findings.find((f) => f.sample[0] === 'nuclear genes').severity, 'warning');
});

test('functional ids on dropped sequences are info, with strips counted after the drops', () => {
  const recipe = { transforms: [...dropRecipe.transforms, { name: 'stripAttributes', args: { type: 'gene', keys: ['gene'] } }] };
  const { drops, findings } = compareStages({
    stages: stages({ delivered: { functional: { geneName: fn('gene', 1000) } } }),
    recipe,
    afterDrops: { functional: { geneName: fn('gene', 1100) } },
    afterStrips: { geneName: fn('gene', 1000) }
  });
  assert.equal(drops[0].cause, 'on sequences dropped by recipe (dropFeaturesOn) to 1100; stripped by recipe (gene: gene) to 1000');
  assert.deepEqual(findings.map((f) => f.severity), ['info']);
});

test('keepLongestProtein explains transcript drops by its changes and exon drops by what it removed', () => {
  const provider = { counts: { transcripts: { mRNA: 120 }, proteins: 110 } };
  const st = stages({ provider, delivered: { counts: { transcripts: { mRNA: 119 }, proteins: 109 } } });
  st.provider.nuclear.counts.structure.exons = 500;
  st.delivered.nuclear.counts.structure.exons = 498;
  const compare = (exons) => compareStages({
    stages: st, recipe: { transforms: [{ name: 'keepLongestProtein' }] },
    transformResults: [{ name: 'keepLongestProtein', changes: 1, removed: { exons, cds: 2 } }]
  });
  const { drops, findings } = compare(2);
  assert.deepEqual(drops.map((d) => d.metric), ['transcripts', 'transcripts.mRNA', 'exons', 'proteins']);
  assert.ok(findings.every((f) => f.severity === 'info'));
  assert.match(compare(1).findings.find((f) => f.sample[0] === 'nuclear exons').message, /1 unexplained$/);
});
