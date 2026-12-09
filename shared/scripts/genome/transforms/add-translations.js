import { cloneGraph, encode, featureGroups, getAttr, getValues, indexGraph, parentsOf, setRawAttr } from '../gff.js';
import { levelOf } from '../feature-types.js';
import { finding } from '../checks.js';

const NEXT = "check protein.faa against the GFF's protein_id values and transcript IDs; take it up with the provider";
const isPseudo = (f) => getAttr(f, 'pseudo') === 'true';

/**
 * Matches by CDS protein_id for every transcript first, then by input transcript ID one-to-one,
 * so a protein_id match always wins. Transcripts a transform created have no input ID.
 */
export function addTranslations(input, args, { proteins, inputIdOf = new Map(), created = new Map() } = {}) {
  if (!proteins) throw new Error('no protein file was fetched; remove addTranslations from recipe.json');
  const graph = cloneGraph(input);
  const { childrenOf } = indexGraph(graph);
  const groups = featureGroups(graph);
  const genes = new Map(groups.filter((g) => levelOf(g.type) === 'gene' && g.id !== null).map((g) => [g.id, g]));
  const pseudoGene = (id) => { const g = genes.get(id); return !!g && (g.type === 'pseudogene' || g.lines.some(isPseudo)); };

  const candidates = groups.flatMap((t) => {
    if (levelOf(t.type) !== 'transcript' || t.id === null) return [];
    const cds = childrenOf(t.id).filter((f) => f.type === 'CDS');
    const pseudo = t.type === 'pseudogenic_transcript' || t.lines.some(isPseudo) || cds.some(isPseudo) || t.lines.flatMap(parentsOf).some(pseudoGene);
    if (!cds.length || pseudo) return [];
    const proteinIds = [...new Set(cds.flatMap((f) => getValues(f, 'protein_id')))];
    return [{ t, proteinIds, inputId: created.has(t.id) ? null : inputIdOf.get(t.id) ?? t.id, key: null }];
  });

  const claims = new Map();
  const via = { proteinId: 0, transcriptId: 0 };
  const take = (c, key, how) => { claims.set(key, [...(claims.get(key) ?? []), c.t.id]); c.key = key; via[how]++; };
  for (const c of candidates) if (c.proteinIds.length === 1 && proteins.has(c.proteinIds[0])) take(c, c.proteinIds[0], 'proteinId');
  const unmatched = [];
  for (const c of candidates.filter((x) => !x.key)) {
    const fallback = c.proteinIds.length <= 1 && c.inputId !== null && proteins.has(c.inputId);
    if (fallback && !claims.has(c.inputId)) take(c, c.inputId, 'transcriptId');
    else if (fallback || c.proteinIds.length) unmatched.push(c.t.id);
  }

  const matched = candidates.filter((c) => c.key);
  for (const c of matched) setRawAttr(c.t.lines[0], 'translation', encode(proteins.get(c.key)));
  const shared = [...claims].filter(([, ids]) => ids.length > 1).map(([key, ids]) => `${key} (${ids.join(', ')})`);
  const findings = [
    finding('proteins', 'unmatchedProtein', 'error', unmatched, `transcripts whose protein is not in protein.faa; next: ${NEXT}`),
    finding('proteins', 'unclaimedProtein', 'warning', [...proteins.keys()].filter((k) => !claims.has(k)),
      'proteins in protein.faa that no transcript took; look at them before going on (they usually mean pseudogenes or dropped features)'),
    finding('proteins', 'sharedProteinId', 'warning', shared, 'protein_id values more than one transcript took; each of them gets the translation')
  ].filter((f) => f.count);
  return { graph, changes: matched.map((c) => ({ id: c.t.id, from: { level: 'transcript', id: c.t.id } })), findings, via };
}
