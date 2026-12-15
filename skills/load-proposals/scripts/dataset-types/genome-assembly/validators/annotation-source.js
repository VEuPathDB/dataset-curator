import { existsSync, readFileSync } from 'node:fs';
import { loadManifest } from '../../_common.js';
import { annotationOf } from '../../genome-assembly.js';
import { workPaths } from '../../../genome/workdir.js';
import { annotationProblems } from '../preprocess.js';

const NAME = 'annotationSource';

/** The work area's annotation (fetch.json) must be the proposal's: the source, a provider's name and version, and its staged files' sha256. */
export const annotationSource = {
  name: NAME,
  kind: 'preprocess',
  tools: [],
  run: async ({ workArea, proposalDir }) => {
    const { fetchJson } = workPaths(workArea);
    if (!existsSync(fetchJson)) return [];
    const { errors, warnings } = annotationProblems(JSON.parse(readFileSync(fetchJson, 'utf-8')), annotationOf(proposalDir), loadManifest(proposalDir).staging ?? []);
    return [
      ...errors.map((message) => ({ validator: NAME, severity: 'error', message })),
      ...warnings.map((message) => ({ validator: NAME, severity: 'warning', message }))
    ];
  }
};
