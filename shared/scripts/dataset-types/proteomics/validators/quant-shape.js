import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { entryKey } from '../curated.js';
import { PEPTIDE_CLASS } from '../peptides.js';
import { entriesWithSamples, finalDirOf } from '../record.js';

const NAME = 'quantShape';
const SAMPLE_LIMIT = 5;
const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;

/**
 * Each quant tab as QuantitativeProteomicsAnalysis reads it: ID then the entry's samples, unique non-empty IDs,
 * one value per column, each numeric or blank. A blank reads as NA (Profiles.pm:189 read.table, profile_functions.R:73
 * rowMeans na.rm), is written back as NA, and InsertStudyResults.pm:397 stores NA as null.
 */
function tabProblems(text, file, sampleIds) {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const header = (lines[0] ?? '').split('\t');
  const problems = [];
  const expected = ['ID', ...sampleIds];
  const sameSamples = header.length === expected.length && header[0] === 'ID' && sampleIds.every((id) => header.includes(id));
  if (!sameSamples) problems.push(`the header is ${header.join(', ')}; expected ID and ${sampleIds.join(', ')}`);
  if (lines.length < 2) return [...problems, `${file} has no data rows`];
  const empty = [];
  const repeated = [];
  const nonNumeric = [];
  const ragged = [];
  const seen = new Set();
  lines.slice(1).forEach((line, i) => {
    const at = `line ${i + 2}`;
    const [id, ...values] = line.split('\t');
    if (values.length !== header.length - 1) ragged.push(at);
    if (!id.trim()) empty.push(at);
    else if (seen.has(id)) repeated.push(id);
    seen.add(id);
    for (const v of values) if (v.trim() !== '' && !NUMBER.test(v.trim())) nonNumeric.push(`${at}: ${v}`);
  });
  const list = (items, what) => (items.length ? [`${items.length} ${what} [${items.slice(0, SAMPLE_LIMIT).join(', ')}]`] : []);
  return [...problems, ...list(empty, 'rows with an empty ID'), ...list(repeated, 'repeated IDs'), ...list(nonNumeric, 'non-numeric values'), ...list(ragged, 'rows without one value per column')];
}

export const quantShape = {
  name: NAME,
  kind: 'preprocess',
  tools: [],
  run: async ({ proposalDir, manifest, workArea }) => entriesWithSamples(proposalDir, manifest)
    .filter(({ entry }) => entry.datasetClass !== PEPTIDE_CLASS)
    .flatMap(({ entry, samples }) => {
      const file = `${entry.name}.tab`;
      const path = join(finalDirOf(workArea, entry), file);
      const problems = existsSync(path)
        ? tabProblems(readFileSync(path, 'utf-8'), file, samples.map((s) => s.sampleId))
        : [`${file} is missing; run proteomics.js convert`];
      return problems.map((p) => ({ validator: NAME, severity: 'error', message: `${entryKey(entry)}: ${p}` }));
    })
};
