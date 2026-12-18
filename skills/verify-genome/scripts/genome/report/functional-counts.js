import { GENE_TYPES } from '../feature-types.js';
import { DATASETS, extractDatasets } from '../functional/classes.js';
import { resolveFeatures } from '../functional/ids.js';
import { featureGroups, parentsOf } from '../gff.js';
import { applyIdPolicy } from '../ids.js';
import { ecFromNote } from '../transforms/ec-from-note.js';
import { stripAttributes } from '../transforms/strip-attributes.js';

/** The recipe steps that change functional counts without changing structure, applied in recipe order. */
export const ATTRIBUTE_STEPS = new Map([['stripAttributes', (g, args) => stripAttributes(g, args).graph], ['ecFromNote', (g) => ecFromNote(g).graph]]);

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

const distinctIds = (rows) => new Set(rows.map((row) => row[0])).size;

/**
 * What functional would write from the provider GFF, measured as functional.json measures it: the build's IDs
 * (policy, then ids.tsv) first, so a name equal to its gene's ID or locus_tag is dropped as the extractor drops it.
 * `strips` are the recipe's ATTRIBUTE_STEPS (stripAttributes, ecFromNote), for the count the delivery should have after them.
 */
export function providerFunctionalCounts(graph, { idPolicy = 'none', idsEntries = [], sequenceIds, strips = [], provider = false } = {}) {
  const policy = applyIdPolicy(graph, { policy: idPolicy, overrides: idsEntries, ...(sequenceIds && { sequenceIds }) });
  const renamed = strips.reduce((g, step) => ATTRIBUTE_STEPS.get(step.name)(g, step.args), policy.graph);
  const resolved = resolveFeatures(renamed);
  const standIns = geneCdsFeatures(renamed, resolved.notLoaded);
  const codingTranscripts = [...resolved.codingTranscripts, ...standIns.filter((f) => f.kind === 'cds').map((f) => f.transcript)];
  const { datasets } = extractDatasets([...resolved.features, ...standIns], { source: 'provider', codingTranscripts, provider });
  const counts = {};
  for (const spec of DATASETS) add(counts, spec.datasetClass, spec.level, 0, 0);
  for (const d of datasets) add(counts, d.datasetClass, d.level, distinctIds(d.rows), d.rows.length);
  return counts;
}

/** Sequence-level datasets come from the assembly report, not the GFF, so they stay out of counts compared with the provider's. */
export function deliveredFunctionalCounts(record) {
  const counts = {};
  for (const d of record.datasets.filter((x) => x.ids.level !== 'sequence')) add(counts, d.datasetClass, d.ids.level, d.ids.count, d.rows);
  return counts;
}
