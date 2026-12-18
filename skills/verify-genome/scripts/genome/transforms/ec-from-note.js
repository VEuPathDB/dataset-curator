import { finding } from '../checks.js';
import { TRANSCRIPT_TYPES } from '../feature-types.js';
import { cloneGraph, decode, deleteAttrs, features, getValues, idOf, parentsOf, setRawAttr, spanLabel } from '../gff.js';

/** Companion writes a transcript's EC number as its Note: `<EC> (<enzyme name>)`, nothing else. */
const EC_NOTE = /^(\d+\.(?:\d+|-)\.(?:\d+|-)\.(?:n?\d+|-))\s+\(.+\)$/;
export const ecOfNote = (raw) => EC_NOTE.exec(decode(raw))?.[1] ?? null;

export function ecFromNoteProblems(args) {
  return Object.keys(args).length ? ['takes no args'] : [];
}

/**
 * Moves each transcript Note that is an EC number to EC_number on the transcript's CDS, where functional reads EC.
 * A transcript with no CDS (a pseudogenic transcript loads no protein) keeps its Note, as a comment.
 */
export function ecFromNote(input) {
  const graph = cloneGraph(input);
  const all = features(graph);
  const cdsOf = new Map();
  for (const f of all.filter((x) => x.type === 'CDS')) for (const p of parentsOf(f)) cdsOf.set(p, [...(cdsOf.get(p) ?? []), f]);
  const moved = new Set();
  const kept = new Set();
  for (const f of all.filter((x) => TRANSCRIPT_TYPES.has(x.type) || x.type === 'pseudogenic_transcript')) {
    const notes = getValues(f, 'Note');
    const ecs = notes.map(ecOfNote).filter(Boolean);
    if (!ecs.length) continue;
    const label = idOf(f) ?? spanLabel(f);
    const cds = cdsOf.get(idOf(f)) ?? [];
    if (!cds.length) { kept.add(label); continue; }
    for (const c of cds) setRawAttr(c, 'EC_number', [...new Set([...getValues(c, 'EC_number'), ...ecs])].join(','));
    const rest = notes.filter((v) => !ecOfNote(v));
    if (rest.length) setRawAttr(f, 'Note', rest.join(','));
    else deleteAttrs(f, ['Note']);
    moved.add(label);
  }
  const findings = [finding('attributes', 'ecNoteKept', 'info', [...kept],
    'transcripts with an EC Note and no CDS (no protein for EC to attach to); the Note stays a comment')].filter((x) => x.count);
  return { graph, changes: [...moved].map((id) => ({ id })), findings };
}
