import { finding } from '../checks.js';
import { cloneGraph, featureGroups, indexGraph, withoutFeatures } from '../gff.js';
import { levelOf } from '../feature-types.js';
import { frameshiftRuns } from '../frameshift.js';

/**
 * Joins the CDS segments a frameshift splits inside one exon into one segment, keeping the 5' segment's phase and
 * attributes. The joined CDS no longer encodes the shift, so its protein must come from the provider (addTranslations).
 */
export function mergeFrameshiftCds(input, _args, { proteins } = {}) {
  const graph = cloneGraph(input);
  const { childrenOf } = indexGraph(graph);
  const drop = new Set();
  const changes = [];
  for (const g of featureGroups(graph)) {
    if (levelOf(g.type) !== 'transcript' || g.id === null) continue;
    const kids = childrenOf(g.id);
    const runs = frameshiftRuns(kids.filter((f) => f.type === 'exon'), kids.filter((f) => f.type === 'CDS'));
    if (!runs?.length) continue;
    for (const run of runs) {
      const fivePrime = run[0].strand === '-' ? run.at(-1) : run[0];
      fivePrime.start = run[0].start;
      fivePrime.end = Math.max(...run.map((c) => c.end));
      for (const c of run) if (c !== fivePrime) drop.add(c);
    }
    changes.push({ id: g.id });
  }
  const ids = changes.map((c) => c.id);
  const findings = [
    finding('structure', 'frameshiftCdsMerged', 'info', ids,
      'CDS segments joined across a ribosomal frameshift; the provider\'s protein keeps the shifted sequence'),
    ...(proteins ? [] : [finding('proteins', 'frameshiftWithoutProtein', 'warning', ids,
      'no protein file: ISF translates the joined CDS, which is wrong past the frameshift')])
  ].filter((f) => f.count);
  return { graph: withoutFeatures(graph, drop), changes, findings };
}
