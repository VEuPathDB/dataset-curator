import { ISF_RNA_TYPES } from './feature-types.js';
import { parentsOf } from './gff.js';

const bases = (lines) => lines.reduce((n, f) => n + f.end - f.start + 1, 0);

/**
 * Sets of transcripts of one gene with the same exon coordinates, each with its longest-CDS transcript first (GFF order
 * breaks ties). ISF keys a gene's transcripts by those coordinates alone, so it merges each set into one transcript.
 */
export function identicalExonSets(groups, childrenOf) {
  const sets = new Map();
  for (const g of groups) {
    if (!ISF_RNA_TYPES.has(g.type) || g.id === null) continue;
    const kids = childrenOf(g.id);
    const exons = kids.filter((f) => f.type === 'exon');
    const gene = parentsOf(g.lines[0]).join(',');
    if (!exons.length || !gene) continue;
    const key = `${gene}\t${exons.map((e) => `${e.seqId}:${e.start}-${e.end}`).sort().join(',')}`;
    if (!sets.has(key)) sets.set(key, []);
    sets.get(key).push({ group: g, cdsBases: bases(kids.filter((f) => f.type === 'CDS')) });
  }
  return [...sets.values()].filter((set) => set.length > 1)
    .map((set) => set.sort((a, b) => b.cdsBases - a.cdsBases).map((t) => t.group));
}
