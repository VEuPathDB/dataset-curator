import { cloneGraph, featureGroups, indexGraph, newFeature, parentsOf, setRawAttr, withInsertions } from '../gff.js';
import { levelOf } from '../feature-types.js';
import { claimIds } from './claim-ids.js';

export function addPseudogenicTranscript(input) {
  const graph = cloneGraph(input);
  const { childrenOf } = indexGraph(graph);
  const claim = claimIds(graph, 'addPseudogenicTranscript');
  const after = new Map();
  const changes = [];
  for (const g of featureGroups(graph)) {
    if (g.type !== 'pseudogene' || g.id === null) continue;
    const kids = childrenOf(g.id);
    const exons = kids.filter((f) => f.type === 'exon');
    if (!exons.length || kids.some((f) => levelOf(f.type) === 'transcript')) continue;
    const transcriptId = claim(`${g.id}_t1`, g.id);
    const [first] = g.lines;
    after.set(g.lines.at(-1), [newFeature({
      seqId: first.seqId, source: first.source, type: 'pseudogenic_transcript',
      start: Math.min(...g.lines.map((f) => f.start)), end: Math.max(...g.lines.map((f) => f.end)), strand: first.strand,
      attrs: [['ID', transcriptId], ['Parent', g.id]]
    })]);
    for (const f of kids) setRawAttr(f, 'Parent', parentsOf(f).map((p) => (p === g.id ? transcriptId : p)).join(','));
    changes.push({ id: g.id, created: [transcriptId], from: { level: 'gene', id: g.id } });
  }
  return { graph: withInsertions(graph, { after }), changes };
}
