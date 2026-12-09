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

function stripCause(datasetClass, transforms, expected) {
  const classKeys = new Set(DATASETS.filter((d) => d.datasetClass === datasetClass).flatMap((d) => d.keys));
  const steps = transforms.filter((t) => t.name === 'stripAttributes')
    .map((t) => ({ type: t.args.type, keys: t.args.keys.filter((k) => classKeys.has(k)) }))
    .filter((t) => t.keys.length)
    .map((t) => `${t.type}: ${t.keys.join(', ')}`);
  return `stripped by recipe${steps.length ? ` (${steps.join('; ')})` : ''} to ${expected}`;
}

function structuralDrops(stages, from, to, metricsOf, cause) {
  const drops = [];
  for (const partition of Object.keys(stages[from])) {
    const after = stages[to][partition] ? metricsOf(stages[to][partition].counts) : {};
    for (const d of lowered(metricsOf(stages[from][partition].counts), after)) drops.push({ partition, ...d, from, to, cause });
  }
  return drops;
}

/** Only the part of a drop down to the provider count after the recipe's strips is explained by them. */
function functionalDrops(stages, transforms, afterStrips) {
  return lowered(functionalTotals(stages.provider), functionalTotals(stages.delivered)).map(({ metric, before, after }) => {
    const expected = Math.min(before, afterStrips?.[metric]?.ids ?? before);
    const explained = before - Math.max(expected, after);
    const unaligned = UNALIGNED_CLASSES.has(metric) && after > 0;
    const causes = [explained > 0 && stripCause(metric, transforms, expected), unaligned && 'ids not comparable between stages'].filter(Boolean);
    return { drop: { partition: null, metric, from: 'provider', to: 'delivered', before, after, cause: causes.join('; ') || null }, flagged: !unaligned, explained };
  });
}

function dropFinding({ partition, metric, from, to, before, after, cause }, explained) {
  const label = partition === null ? metric : `${partition} ${metric}`;
  const lost = before - after;
  const unexplained = lost - Math.min(explained, lost);
  const message = `${label}: ${before} ${STAGE_PHRASE[from]}, ${after} ${STAGE_PHRASE[to]}${cause ? `; ${cause}` : ''}`;
  if (!unexplained) return finding('report', 'drop', 'info', [label], message, null, lost);
  return finding('report', 'drop', 'warning', [label], unexplained < lost ? `${message}; ${unexplained} unexplained` : message, null, unexplained);
}

/** Counts that fall from one stage to the next; structure per partition, functional ids genome-wide. */
export function compareStages({ stages, recipe, afterStrips = null }) {
  const transforms = recipe?.transforms ?? [];
  const present = STRUCTURAL_TRANSFORMS.filter((name) => transforms.some((t) => t.name === name));
  const structuralCause = present.length ? `may be explained by ${present.join(', ')}` : null;

  const entries = [
    ...structuralDrops(stages, 'provider', 'delivered', deliveredMetrics, structuralCause)
      .map((drop) => ({ drop, flagged: true, explained: drop.cause !== null ? Infinity : 0 })),
    ...functionalDrops(stages, transforms, afterStrips),
    ...(stages.trial ? structuralDrops(stages, 'delivered', 'trial', loadedMetrics, null) : [])
      .map((drop) => ({ drop, flagged: true, explained: 0 }))
  ];
  return {
    drops: entries.map((e) => e.drop),
    findings: entries.filter((e) => e.flagged).map((e) => dropFinding(e.drop, e.explained))
  };
}
