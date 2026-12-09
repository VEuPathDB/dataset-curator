import { featureGroups, features, idOf, parentsOf } from '../gff.js';
import { isfTrees } from '../isf-map.js';
import { TRANSCRIPT_TYPES } from '../feature-types.js';

const GAP_TYPES = new Set(['gap', 'assembly_gap']);
const NOT_QUALIFIERS = new Set(['ID', 'Parent']);

export const emptyCounts = () => ({
  sequences: { count: 0, totalLength: 0, bySoTerm: {}, gaps: 0 },
  structure: {
    genesByType: {}, transcriptsByType: {}, transcriptsPerGene: { '1': 0, '2': 0, '3+': 0 },
    exons: 0, cds: 0, codingTranscripts: 0, proteins: 0, pseudogenes: 0
  }
});

const bump = (tally, key, by = 1) => { tally[key] = (tally[key] ?? 0) + by; };

function partitioned(partitionOf, make) {
  const out = {};
  return {
    out,
    of: (seqId) => {
      const partition = partitionOf(seqId);
      if (partition === null) return null;
      out[partition] ??= make();
      return out[partition];
    }
  };
}

/** Sequence and ISF gene-structure counts per partition; gene and transcript types are those ISF loads. */
export function countGenome({ graph, sequences, partitionOf }) {
  const { out, of } = partitioned(partitionOf, emptyCounts);
  for (const { id, length, soTerm } of sequences) {
    const counts = of(id);
    if (!counts) continue;
    counts.sequences.count += 1;
    counts.sequences.totalLength += length;
    bump(counts.sequences.bySoTerm, soTerm);
  }

  const all = features(graph);
  const transcriptTypeOf = new Map(all.filter((f) => TRANSCRIPT_TYPES.has(f.type) && idOf(f) !== null).map((f) => [idOf(f), f.type]));
  const withCds = new Set();
  for (const f of all) {
    if (GAP_TYPES.has(f.type)) {
      const counts = of(f.seqId);
      if (counts) counts.sequences.gaps += 1;
    } else if (f.type === 'CDS') {
      const parents = parentsOf(f).filter((p) => transcriptTypeOf.has(p));
      if (!parents.length) continue;
      parents.forEach((p) => withCds.add(p));
      const counts = of(f.seqId);
      if (counts) counts.structure.cds += 1;
    }
  }

  for (const gene of isfTrees(graph).trees.filter((t) => t.children.length)) {
    const counts = of(gene.seqId);
    if (!counts) continue;
    const s = counts.structure;
    bump(s.genesByType, gene.type);
    bump(s.transcriptsPerGene, gene.children.length >= 3 ? '3+' : String(gene.children.length));
    if (gene.type === 'pseudogene' || gene.keys.includes('pseudo')) s.pseudogenes += 1;
    for (const t of gene.children) {
      bump(s.transcriptsByType, t.type);
      s.exons += t.children.length;
      if (t.type !== 'mRNA') continue;
      s.codingTranscripts += 1;
      if (withCds.has(t.id)) s.proteins += 1;
    }
  }
  return out;
}

/** Per partition and raw GFF type: features (lines sharing an ID are one) and how many carry each qualifier. */
export function qualifierInventory({ graph, partitionOf }) {
  const { out, of } = partitioned(partitionOf, () => ({}));
  for (const group of featureGroups(graph)) {
    const byType = of(group.lines[0].seqId);
    if (!byType) continue;
    byType[group.type] ??= { features: 0, qualifiers: {} };
    const entry = byType[group.type];
    entry.features += 1;
    const keys = new Set(group.lines.flatMap((f) => f.attrs.map(([k]) => k)).filter((k) => !NOT_QUALIFIERS.has(k)));
    for (const key of keys) bump(entry.qualifiers, key);
  }
  return out;
}
