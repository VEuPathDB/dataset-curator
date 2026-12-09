import { finding } from '../checks.js';
import { DATASETS } from '../functional/classes.js';

const STRUCTURAL_TRANSFORMS = ['collapseSplitGenes', 'parentOrphanRnas', 'addMrnaToGeneCds'];
const UNALIGNED_CLASSES = new Set(['dbxref_simple', 'comments']);
const STAGE_PHRASE = { provider: 'in the provider GFF', delivered: 'delivered', trial: 'in the trial load' };

const sum = (tally) => Object.values(tally ?? {}).reduce((n, v) => n + v, 0);
const byType = (prefix, tally) => Object.entries(tally ?? {}).map(([type, n]) => [`${prefix}.${type}`, n]);

function deliveredMetrics({ sequences, structure: s }) {
  return Object.fromEntries([
    ['sequences', sequences.count],
    ['genes', sum(s.genesByType)], ...byType('genes', s.genesByType),
    ['transcripts', sum(s.transcriptsByType)], ...byType('transcripts', s.transcriptsByType),
    ['exons', s.exons], ['cds', s.cds], ['codingTranscripts', s.codingTranscripts],
    ['proteins', s.proteins], ['pseudogenes', s.pseudogenes]
  ]);
}

/**
 * Trial counts carry total transcripts only, and name genes by dots.genefeature.name rather than ISF tree type,
 * so delivered→trial compares totals only.
 */
function loadedMetrics({ sequences, structure: s }) {
  const transcripts = typeof s.transcripts === 'number' ? s.transcripts : sum(s.transcriptsByType);
  return Object.fromEntries([
    ['sequences', sequences.count], ['genes', sum(s.genesByType)], ['transcripts', transcripts], ['proteins', s.proteins]
  ]);
}

function lowered(before, after) {
  return Object.keys(before).filter((metric) => before[metric] > (after[metric] ?? 0))
    .map((metric) => ({ metric, before: before[metric], after: after[metric] ?? 0 }));
}

function functionalTotals(stage) {
  const totals = {};
  for (const { functional } of Object.values(stage)) {
    for (const [datasetClass, { ids }] of Object.entries(functional ?? {})) totals[datasetClass] = (totals[datasetClass] ?? 0) + ids;
  }
  return totals;
}

function stripCause(datasetClass, transforms) {
  const classKeys = new Set(DATASETS.filter((d) => d.datasetClass === datasetClass).flatMap((d) => d.keys));
  const causes = transforms.filter((t) => t.name === 'stripAttributes')
    .map((t) => ({ type: t.args.type, keys: t.args.keys.filter((k) => classKeys.has(k)) }))
    .filter((t) => t.keys.length)
    .map((t) => `${t.type}: ${t.keys.join(', ')}`);
  return causes.length ? `stripped by recipe (${causes.join('; ')})` : null;
}

function structuralDrops(stages, from, to, metricsOf, cause) {
  const drops = [];
  for (const partition of Object.keys(stages[from])) {
    const after = stages[to][partition] ? metricsOf(stages[to][partition].counts) : {};
    for (const d of lowered(metricsOf(stages[from][partition].counts), after)) drops.push({ partition, ...d, from, to, cause });
  }
  return drops;
}

function functionalDrops(stages, transforms) {
  return lowered(functionalTotals(stages.provider), functionalTotals(stages.delivered)).map(({ metric, before, after }) => {
    const stripped = stripCause(metric, transforms);
    const unaligned = UNALIGNED_CLASSES.has(metric) && after > 0;
    const cause = stripped ?? (unaligned ? 'ids not comparable between stages' : null);
    return { drop: { partition: null, metric, from: 'provider', to: 'delivered', before, after, cause }, flagged: !unaligned, explained: stripped !== null };
  });
}

function dropFinding({ partition, metric, from, to, before, after, cause }, explained) {
  const label = partition === null ? metric : `${partition} ${metric}`;
  const message = `${label}: ${before} ${STAGE_PHRASE[from]}, ${after} ${STAGE_PHRASE[to]}${cause ? `; ${cause}` : ''}`;
  return finding('report', 'drop', explained ? 'info' : 'warning', [label], message, null, before - after);
}

/** Counts that fall from one stage to the next; structure per partition, functional ids genome-wide. */
export function compareStages({ stages, recipe }) {
  const transforms = recipe?.transforms ?? [];
  const present = STRUCTURAL_TRANSFORMS.filter((name) => transforms.some((t) => t.name === name));
  const structuralCause = present.length ? `may be explained by ${present.join(', ')}` : null;

  const entries = [
    ...structuralDrops(stages, 'provider', 'delivered', deliveredMetrics, structuralCause)
      .map((drop) => ({ drop, flagged: true, explained: drop.cause !== null })),
    ...functionalDrops(stages, transforms),
    ...(stages.trial ? structuralDrops(stages, 'delivered', 'trial', loadedMetrics, null) : [])
      .map((drop) => ({ drop, flagged: true, explained: false }))
  ];
  return {
    drops: entries.map((e) => e.drop),
    findings: entries.filter((e) => e.flagged).map((e) => dropFinding(e.drop, e.explained))
  };
}
