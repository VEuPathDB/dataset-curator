import { finding } from '../checks.js';
import { DATASETS } from '../functional/classes.js';

const isGeneCount = (metric) => /^genes(\.|$)/.test(metric);
/**
 * The structural counts each transform can lower from provider to delivered. parentOrphanRnas puts orphans sharing
 * a span under one gene; addMrnaToGeneCds only adds; segmentToMrna moves V and C segments from misc_feature to coding;
 * keepLongestProtein drops transcripts with their exons and CDSs, never a gene.
 */
const LOWERS = {
  collapseSplitGenes: (metric) => isGeneCount(metric) || /^transcripts(\.|$)/.test(metric) || metric === 'exons',
  parentOrphanRnas: isGeneCount,
  segmentToMrna: (metric) => metric === 'genes.misc_feature_gene' || metric === 'transcripts.misc_feature',
  keepLongestProtein: (metric) => /^transcripts(\.|$)/.test(metric) || ['exons', 'cds', 'codingTranscripts', 'proteins'].includes(metric)
};
const NAMED_ON_FUNCTIONAL = { collapseSplitGenes: new Set(['geneName', 'productNames']), keepLongestProtein: new Set(['productNames']) };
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
  const steps = [
    ...transforms.filter((t) => t.name === 'stripAttributes')
      .map((t) => ({ type: t.args.type, keys: t.args.keys.filter((k) => classKeys.has(k)) }))
      .filter((t) => t.keys.length)
      .map((t) => `${t.type}: ${t.keys.join(', ')}`),
    ...(classKeys.has('Note') && transforms.some((t) => t.name === 'ecFromNote') ? ['ecFromNote: EC Notes moved to EC_number'] : [])
  ];
  return `stripped by recipe${steps.length ? ` (${steps.join('; ')})` : ''} to ${expected}`;
}

/** The recipe's transforms that can lower a metric, and how much build says they changed (unbounded if it did not record it). */
function transformCause(names, results, metric) {
  if (!names.length) return { cause: null, bound: 0 };
  const recorded = names.map((name) => results?.find((r) => r.name === name));
  const changes = recorded.map((r) => r?.removed?.[metric] ?? r?.changes);
  const known = changes.every((n) => typeof n === 'number');
  const total = known ? changes.reduce((a, b) => a + b, 0) : Infinity;
  const counted = known ? ` (${total} change${total === 1 ? '' : 's'})` : '';
  return { cause: `may be explained by ${names.join(', ')}${counted}`, bound: total };
}

function structuralDrops(stages, from, to, metricsOf, explainOf) {
  const entries = [];
  for (const partition of Object.keys(stages[from])) {
    const after = stages[to][partition] ? metricsOf(stages[to][partition].counts) : {};
    for (const d of lowered(metricsOf(stages[from][partition].counts), after)) {
      const { cause, bound } = explainOf(d, partition);
      entries.push({ drop: { partition, ...d, from, to, cause }, flagged: true, explained: bound });
    }
  }
  return entries;
}

const DROP_CAUSE = (count) => `on sequences dropped by recipe (dropFeaturesOn) to ${count}`;

/** The part of a drop down to the provider's own count once the recipe's dropFeaturesOn steps are applied. */
function dropBound({ metric, before }, partition, afterDrops) {
  if (!afterDrops) return { cause: null, bound: 0 };
  const left = afterDrops[partition] ? deliveredMetrics(afterDrops[partition])[metric] ?? 0 : 0;
  return left < before ? { cause: DROP_CAUSE(left), bound: before - left } : { cause: null, bound: 0 };
}

/** Only the part of a drop down to the provider count after the recipe's drops, then its strips, is explained by them. */
function functionalDrops(stages, transforms, afterDrops, afterStrips, namedOf) {
  return lowered(functionalTotals(stages.provider), functionalTotals(stages.delivered)).map(({ metric, before, after }) => {
    const droppedTo = Math.min(before, afterDrops?.[metric]?.ids ?? before);
    const expected = Math.min(droppedTo, afterStrips?.[metric]?.ids ?? droppedTo);
    const explained = before - Math.max(expected, after);
    const unaligned = UNALIGNED_CLASSES.has(metric) && after > 0;
    const causes = [
      droppedTo < before && DROP_CAUSE(droppedTo),
      expected < droppedTo && after < droppedTo && stripCause(metric, transforms, expected),
      namedOf(metric),
      unaligned && 'ids not comparable between stages'
    ].filter(Boolean);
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

/**
 * Counts that fall from one stage to the next; structure per partition, functional ids genome-wide.
 * `transformResults` is build's record of each transform's changes, which bounds what it can explain.
 * `afterDrops` is the provider stage re-counted after the recipe's dropFeaturesOn steps: structure per partition,
 * plus `functional` genome-wide; it explains drops only down to those counts.
 */
export function compareStages({ stages, recipe, afterStrips = null, afterDrops = null, transformResults = null }) {
  const transforms = recipe?.transforms ?? [];
  const inRecipe = (names) => names.filter((name) => transforms.some((t) => t.name === name));
  const structural = (d, partition) => {
    const byTransforms = transformCause(inRecipe(Object.keys(LOWERS).filter((name) => LOWERS[name](d.metric))), transformResults, d.metric);
    const byDrops = dropBound(d, partition, afterDrops?.structure);
    return { cause: [byDrops.cause, byTransforms.cause].filter(Boolean).join('; ') || null, bound: byDrops.bound + byTransforms.bound };
  };
  const named = (metric) => transformCause(inRecipe(Object.keys(NAMED_ON_FUNCTIONAL).filter((name) => NAMED_ON_FUNCTIONAL[name].has(metric))), transformResults, metric).cause;
  const unexplained = () => ({ cause: null, bound: 0 });

  const entries = [
    ...structuralDrops(stages, 'provider', 'delivered', deliveredMetrics, structural),
    ...functionalDrops(stages, transforms, afterDrops?.functional ?? null, afterStrips, named),
    ...(stages.trial ? structuralDrops(stages, 'delivered', 'trial', loadedMetrics, unexplained) : [])
  ];
  return {
    drops: entries.map((e) => e.drop),
    findings: entries.filter((e) => e.flagged).map((e) => dropFinding(e.drop, e.explained))
  };
}
