import { finding } from '../checks.js';
import { featureGroups, seqIdsOf, spanLabel, withoutFeatures } from '../gff.js';

export function dropFeaturesOnProblems(args) {
  const problems = [];
  const { sequences } = args;
  if (!Array.isArray(sequences) || !sequences.length || sequences.some((s) => typeof s !== 'string' || !s)) {
    problems.push('args.sequences must be a non-empty list of sequence names as the input GFF writes them');
  } else if (new Set(sequences).size !== sequences.length) problems.push('args.sequences lists a sequence more than once');
  const unknown = Object.keys(args).filter((k) => k !== 'sequences');
  if (unknown.length) problems.push(`unknown args: ${unknown.join(', ')}`);
  return problems;
}

/**
 * The input GFF's name for each sequence ID the graph now carries: undoes ids.tsv sequence renames,
 * then the assembly report's name-to-accession resolution.
 */
export function inputSequenceNames({ sequenceNames = [], inputSequenceIdOf = new Map() } = {}) {
  const nameOfAccession = new Map(sequenceNames.map((s) => [s.accession, s.name]));
  return (seqId) => {
    const beforeIds = inputSequenceIdOf.get(seqId) ?? seqId;
    return nameOfAccession.get(beforeIds) ?? beforeIds;
  };
}

const sequenceRegionOf = (line) => line.kind === 'comment' && line.text.match(/^##sequence-region\s+(\S+)/)?.[1];

/**
 * Removes every feature and ##sequence-region line on the named sequences; the sequences themselves still load
 * from the FASTA. Names the GFF does not use are an error, since a typo would silently keep the annotation.
 */
export function dropFeaturesOn(input, { sequences }, { inputSequenceNameOf = (id) => id } = {}) {
  const wanted = new Set(sequences);
  const onDropped = (seqId) => wanted.has(inputSequenceNameOf(seqId));
  const dropped = new Set();
  const changes = [];
  for (const group of featureGroups(input)) {
    if (!group.lines.some((f) => onDropped(f.seqId))) continue;
    for (const f of group.lines) dropped.add(f);
    changes.push({ id: group.id ?? spanLabel(group.lines[0]), type: group.type });
  }
  const kept = withoutFeatures(input, dropped);
  const regionDropped = (line) => {
    const seqId = sequenceRegionOf(line);
    return Boolean(seqId) && onDropped(seqId);
  };
  const graph = { ...kept, lines: kept.lines.filter((l) => !regionDropped(l)) };
  const present = new Set(seqIdsOf(input).map(inputSequenceNameOf));
  const absent = sequences.filter((s) => !present.has(s));
  const findings = absent.length
    ? [finding('structure', 'dropSequenceUnknown', 'error', absent, 'dropFeaturesOn names sequences the input GFF has no features on',
      'fix args.sequences in recipe.json to the names the provider GFF uses')]
    : [];
  return { graph, changes, findings };
}
