import { GENE_TYPES } from '../feature-types.js';
import { DATASETS, ID_AT } from '../functional/classes.js';
import { resolveFeatures } from '../functional/ids.js';
import { attrValues } from '../functional/values.js';
import { featureGroups, parentsOf } from '../gff.js';

/**
 * A provider gene whose CDS hangs directly off it is not loaded as it stands; the build gives it a transcript.
 * For counting, the gene stands in for that transcript.
 */
function geneCdsFeatures(graph, notLoaded) {
  const unloadedGenes = new Set(notLoaded.filter((n) => GENE_TYPES.has(n.type)).map((n) => n.id));
  const groups = featureGroups(graph);
  const features = [];
  const owners = new Set();
  for (const group of groups.filter((g) => g.type === 'CDS')) {
    for (const gene of new Set(group.lines.flatMap(parentsOf).filter((p) => unloadedGenes.has(p)))) {
      features.push({ kind: 'cds', group, gene, transcript: gene });
      owners.add(gene);
    }
  }
  const genes = groups.filter((g) => owners.has(g.id) && GENE_TYPES.has(g.type));
  return [...genes.map((group) => ({ kind: 'gene', group, gene: group.id, transcript: null })), ...features];
}

/** A class's level is that of its first dataset. */
function add(counts, datasetClass, level, ids, rows) {
  const entry = counts[datasetClass] ?? { ids: 0, rows: 0, level };
  entry.ids += ids;
  entry.rows += rows;
  counts[datasetClass] = entry;
}

export function providerFunctionalCounts(graph) {
  const resolved = resolveFeatures(graph);
  const features = [...resolved.features, ...geneCdsFeatures(graph, resolved.notLoaded)];
  const counts = {};
  for (const spec of DATASETS) {
    const ids = new Set();
    let rows = 0;
    for (const feature of features.filter(spec.from)) {
      const values = spec.keys.reduce((n, key) => n + attrValues(feature.group, key).length, 0);
      if (!values) continue;
      ids.add(ID_AT[spec.level](feature));
      rows += values;
    }
    add(counts, spec.datasetClass, spec.level, ids.size, rows);
  }
  return counts;
}

export function deliveredFunctionalCounts(record) {
  const counts = {};
  for (const d of record.datasets) add(counts, d.datasetClass, d.ids.level, d.ids.count, d.rows);
  return counts;
}
