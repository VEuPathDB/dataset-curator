import { existsSync, readFileSync } from 'node:fs';
import { PipelineError } from '../../../genome/workdir.js';
import { reportPaths } from '../../../genome/report/record.js';
import { preprocessedProblems, readPreprocessed, RERUN_REPORT } from '../preprocess.js';

const NAME = 'records';

function reportSummary(workArea) {
  const { summaryMd } = reportPaths(workArea);
  if (!existsSync(summaryMd)) throw new PipelineError('verify', summaryMd, 'is missing', RERUN_REPORT);
  return readFileSync(summaryMd, 'utf-8');
}

/** The work area's records, or null when they cannot be read; the records validator reports why. */
export function recordsOrNull(workArea) {
  try {
    return readPreprocessed(workArea);
  } catch (e) {
    if (e instanceof PipelineError) return null;
    throw e;
  }
}

export const records = {
  name: NAME,
  kind: 'preprocess',
  tools: [],
  run: async ({ workArea, extras }) => {
    const found = readPreprocessed(workArea);
    const summary = reportSummary(workArea);
    if (extras) {
      extras.preprocess = found.sha256;
      extras.commentSections = [{ title: 'Genome report', markdown: summary }];
    }
    return preprocessedProblems(found, workArea).map((message) => ({ validator: NAME, severity: 'error', message }));
  }
};
