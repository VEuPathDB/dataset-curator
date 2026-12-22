import { finding } from '../checks.js';
import { cloneGraph, featureGroups, idOf, indexGraph, parentsOf, setRawAttr, withoutFeatures } from '../gff.js';
import { identicalExonSets } from '../identical-exons.js';

/**
 * Keeps the longest-protein transcript of each set with identical exons and drops the others with their children.
 * A child line another transcript shares stays and only loses the dropped parent.
 */
export function keepLongestProtein(input) {
  const graph = cloneGraph(input);
  const { childrenOf } = indexGraph(graph);
  const drop = new Set();
  const removed = { exons: 0, cds: 0 };
  const changes = [];
  const detach = (id) => {
    for (const child of childrenOf(id)) {
      if (drop.has(child)) continue;
      const others = parentsOf(child).filter((p) => p !== id);
      if (others.length) { setRawAttr(child, 'Parent', others.join(',')); continue; }
      drop.add(child);
      if (child.type === 'CDS') removed.cds += 1;
      if (idOf(child) !== null) detach(idOf(child));
    }
  };
  for (const [kept, ...rest] of identicalExonSets(featureGroups(graph), childrenOf)) {
    for (const t of rest) {
      removed.exons += childrenOf(t.id).filter((f) => f.type === 'exon').length;
      t.lines.forEach((f) => drop.add(f));
      detach(t.id);
      changes.push({ id: t.id, kept: kept.id });
    }
  }
  const findings = [finding('structure', 'identicalExonsDropped', 'warning', changes.map((c) => `${c.id} (kept ${c.kept})`),
    'transcripts dropped because another of their gene has the same exons and a protein at least as long')].filter((f) => f.count);
  return { graph: withoutFeatures(graph, drop), changes, findings, removed };
}
