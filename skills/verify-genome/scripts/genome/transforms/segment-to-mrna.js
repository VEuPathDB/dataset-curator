import { cloneGraph, featureGroups, getValues, indexGraph, setRawAttr } from '../gff.js';

export const SEGMENT_TYPES = new Set(['V_gene_segment', 'C_gene_segment']);

/**
 * Makes each immunoglobulin or T-cell receptor V or C segment an mRNA, so ISF loads its CDS as a protein (of the
 * germline segment) instead of a misc_feature RNA. The CDS `exception` (rearrangement required) moves to the Note.
 */
export function segmentToMrna(input) {
  const graph = cloneGraph(input);
  const { childrenOf } = indexGraph(graph);
  const changes = [];
  for (const g of featureGroups(graph)) {
    if (!SEGMENT_TYPES.has(g.type) || g.id === null) continue;
    const exceptions = childrenOf(g.id).filter((f) => f.type === 'CDS').flatMap((f) => getValues(f, 'exception'));
    for (const line of g.lines) {
      line.type = 'mRNA';
      const notes = [...new Set([...getValues(line, 'Note'), ...exceptions])];
      if (notes.length) setRawAttr(line, 'Note', notes.join(','));
    }
    changes.push({ id: g.id });
  }
  return { graph, changes };
}
