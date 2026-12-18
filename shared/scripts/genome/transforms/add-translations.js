import { cloneGraph, encode, featureGroups, getValues, indexGraph, setRawAttr } from '../gff.js';
import { levelOf } from '../feature-types.js';
import { finding } from '../checks.js';
import { isfPseudoTranscriptIds } from '../isf-map.js';

const NEXT = "check protein.faa against the GFF's protein_id values and input transcript IDs; take it up with the provider";
const hasPseudoKey = (f) => f.attrs.some(([k]) => k === 'pseudo' || k === 'Pseudo');

const AFFIXES = ['proteinIdPrefix', 'proteinIdSuffix'];

export function addTranslationsProblems(args) {
  const problems = [];
  for (const key of AFFIXES) {
    if (args[key] !== undefined && (typeof args[key] !== 'string' || !args[key])) problems.push(`args.${key} must be a non-empty string`);
  }
  const unknown = Object.keys(args).filter((k) => !AFFIXES.includes(k));
  if (unknown.length) problems.push(`unknown args: ${unknown.join(', ')}`);
  return problems;
}

/**
 * Matches by CDS protein_id for every transcript first, then by input transcript ID one-to-one,
 * so a protein_id match always wins. Transcripts a transform created have no input ID.
 * `proteinIdPrefix` and `proteinIdSuffix` match a protein named as the input transcript ID with them around it.
 */
export function addTranslations(input, { proteinIdPrefix = '', proteinIdSuffix = '' } = {}, { proteins, inputIdOf = new Map(), created = new Map() } = {}) {
  if (!proteins) throw new Error('no protein file was fetched; remove addTranslations from recipe.json');
  const graph = cloneGraph(input);
  const { childrenOf } = indexGraph(graph);
  const groups = featureGroups(graph);
  const pseudoTranscripts = isfPseudoTranscriptIds(graph);

  const candidates = groups.flatMap((t) => {
    if (levelOf(t.type) !== 'transcript' || t.id === null) return [];
    const cds = childrenOf(t.id).filter((f) => f.type === 'CDS');
    if (!cds.length || pseudoTranscripts.has(t.id) || cds.some(hasPseudoKey)) return [];
    const proteinIds = [...new Set(cds.flatMap((f) => getValues(f, 'protein_id')))];
    return [{ t, proteinIds, inputId: created.has(t.id) ? null : proteinIdPrefix + (inputIdOf.get(t.id) ?? t.id) + proteinIdSuffix, key: null }];
  });

  const claims = new Map();
  const via = { proteinId: 0, transcriptId: 0 };
  const take = (c, key, how) => { claims.set(key, [...(claims.get(key) ?? []), c.t.id]); c.key = key; via[how]++; };
  for (const c of candidates) if (c.proteinIds.length === 1 && proteins.has(c.proteinIds[0])) take(c, c.proteinIds[0], 'proteinId');
  const unmatched = [];
  for (const c of candidates.filter((x) => !x.key)) {
    const fallback = c.proteinIds.length <= 1 && c.inputId !== null && proteins.has(c.inputId);
    if (fallback && !claims.has(c.inputId)) take(c, c.inputId, 'transcriptId');
    else if (fallback || c.proteinIds.length === 1) unmatched.push(c.t.id);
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
