import { cloneGraph, featureGroups, indexGraph, idOf, withoutFeatures } from '../gff.js';
import { levelOf } from '../feature-types.js';

export function dropGenesProblems(args) {
  const problems = [];
  if (!Array.isArray(args.ids) || !args.ids.length || args.ids.some((id) => typeof id !== 'string' || !id)) problems.push('args.ids must be a non-empty list of gene IDs');
  else if (new Set(args.ids).size !== args.ids.length) problems.push('args.ids must not repeat an ID');
  const unknown = Object.keys(args).filter((k) => k !== 'ids');
  if (unknown.length) problems.push(`unknown args: ${unknown.join(', ')}`);
  return problems;
}

/** Removes each listed gene (as the ID policy names it) with every feature below it. */
export function dropGenes(input, { ids }) {
  const graph = cloneGraph(input);
  const { childrenOf } = indexGraph(graph);
  const genes = new Map(featureGroups(graph).filter((g) => levelOf(g.type) === 'gene' && g.id !== null).map((g) => [g.id, g]));
  const missing = ids.filter((id) => !genes.has(id));
  if (missing.length) {
    throw Object.assign(new Error(`dropGenes: no gene ${missing.join(', ')}; list genes by the IDs build gives them (ids.default.tsv, ids.tsv)`), { code: 'UNKNOWN_GENE', ids: missing });
  }
  const drop = new Set();
  const visit = (f) => {
    if (drop.has(f)) return;
    drop.add(f);
    const id = idOf(f);
    if (id !== null) childrenOf(id).forEach(visit);
  };
  const changes = ids.map((id) => {
    const before = drop.size;
    genes.get(id).lines.forEach(visit);
    return { id, removedLines: drop.size - before };
  });
  return { graph: withoutFeatures(graph, drop), changes };
}
