import { convertJsonProblem, entriesWithSamples, entryConvertProblems, formatFinding, inputProblems, tryReadConvert } from '../record.js';
import { entryKey } from '../curated.js';

const NAME = 'converted';
const error = (message) => ({ validator: NAME, severity: 'error', message });

/** Every entry converted as the work area has it now; records convert.json's sha256 as the report's preprocess.convert. */
export const converted = {
  name: NAME,
  kind: 'preprocess',
  tools: [],
  run: async ({ proposalDir, manifest, workArea, extras }) => {
    const read = tryReadConvert(workArea);
    const unreadable = convertJsonProblem(workArea, read);
    if (unreadable) return [error(unreadable)];
    const entries = entriesWithSamples(proposalDir, manifest).map((e) => e.entry);
    const problems = [
      ...inputProblems(workArea, manifest.staging),
      ...entries.flatMap((e) => entryConvertProblems(workArea, e, read.record, manifest.staging))
    ];
    if (!problems.length && extras) extras.preprocess = { convert: read.sha256 };
    const notes = entries.flatMap((e) => (read.record.entries?.[entryKey(e)]?.findings ?? [])
      .filter((f) => f.severity !== 'error')
      .map((f) => ({ validator: NAME, severity: f.severity, message: `${entryKey(e)}: ${formatFinding(f)}` })));
    return [...problems.map(error), ...notes];
  }
};
