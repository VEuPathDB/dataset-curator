import { cloneGraph, featureGroups, indexGraph, newFeature, parentsOf, setRawAttr, withInsertions } from '../gff.js';
import { levelOf } from '../feature-types.js';
import { claimIds } from './claim-ids.js';

const isPseudo = (g) => g.type === 'pseudogene' || g.lines[0].attrs.some(([k]) => k === 'pseudo' || k === 'Pseudo');

/** Pseudo genes whose exons hang on the gene with no transcript between; ISF loads none of them. */
export function pseudogenesWithBareExons(groups, childrenOf) {
  return groups.filter((g) => levelOf(g.type) === 'gene' && g.id !== null && isPseudo(g)
    && childrenOf(g.id).some((f) => f.type === 'exon')
    && !childrenOf(g.id).some((f) => levelOf(f.type) === 'transcript'));
}

/** Puts a pseudogenic_transcript `<gene>.1` between each such pseudogene and its exons, spanning the exons. */
export function addPseudogenicTranscript(input) {
  const graph = cloneGraph(input);
  const { childrenOf } = indexGraph(graph);
  const claim = claimIds(graph, 'addPseudogenicTranscript');
  const after = new Map();
  const changes = [];
  for (const g of pseudogenesWithBareExons(featureGroups(graph), childrenOf)) {
    const exons = childrenOf(g.id).filter((f) => f.type === 'exon');
    const first = g.lines[0];
    const id = claim(`${g.id}.1`, g.id);
    const transcript = newFeature({
      seqId: first.seqId, source: first.source, type: 'pseudogenic_transcript',
      start: Math.min(...exons.map((e) => e.start)), end: Math.max(...exons.map((e) => e.end)), strand: first.strand,
      attrs: [['ID', id], ['Parent', g.id]]
    });
    for (const e of exons) setRawAttr(e, 'Parent', parentsOf(e).map((p) => (p === g.id ? id : p)).join(','));
    after.set(g.lines.at(-1), [transcript]);
    changes.push({ id: g.id, created: [id], from: { level: 'gene', id: g.id } });
  }
  return { graph: withInsertions(graph, { after }), changes };
}
