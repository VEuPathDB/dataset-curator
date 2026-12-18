import { join } from 'node:path';
import { readIdsTsv } from '../ids.js';
import { PipelineError, readText, sha256 } from '../workdir.js';
import { uniqueSorted } from './writers.js';

export const PREVIOUS_SEQUENCE_IDS = Object.freeze({
  datasetClass: 'aliases', name: 'PreviousSequenceIDs', level: 'sequence', file: 'aliases.txt', format: null,
  props: Object.freeze({ idType: 'previous id', target: 'NASequence', viewName: 'ExternalNASequence', url: '', urlUsesSecondaryId: '' })
});

/** ids.tsv's sequence renames, keyed by the input accession, as the build recorded them. */
function sequenceRenames(build, workDir) {
  if (!build.ids) return new Map();
  const path = join(workDir, build.ids.file);
  const text = readText(path);
  if (sha256(text) !== build.ids.sha256) throw new PipelineError('functional', path, 'does not match genome-build.json', 'run build and finalize again');
  return new Map(readIdsTsv(text).entries.filter((e) => e.level === 'sequence').map((e) => [e.old, e.written]));
}

/** The provider's sequence names against the IDs the sequences load under; null when the GFF named its sequences by accession. */
export function previousSequenceIdsDataset(build, workDir) {
  if (!build.sequenceNames?.length) return null;
  const renames = sequenceRenames(build, workDir);
  const rows = uniqueSorted(build.sequenceNames.map(({ name, accession }) => [renames.get(accession) ?? accession, name]));
  return { ...PREVIOUS_SEQUENCE_IDS, props: { ...PREVIOUS_SEQUENCE_IDS.props }, rows };
}
