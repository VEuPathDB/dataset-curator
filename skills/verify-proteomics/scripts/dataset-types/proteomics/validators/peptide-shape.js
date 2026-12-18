import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { entryKey } from '../curated.js';
import { PEPTIDE_CLASS, proteinCount } from '../peptides.js';
import { entriesWithSamples, finalDirOf } from '../record.js';

const NAME = 'peptideShape';

function entryProblems(dir, sampleIds) {
  const problems = sampleIds.flatMap((id) => {
    const path = join(dir, `${id}.tab`);
    if (!existsSync(path)) return [`${id}.tab is missing; run proteomics.js convert`];
    const text = readFileSync(path, 'utf-8');
    if (!text.trim()) return [`${id}.tab is empty`];
    return proteinCount(text) ? [] : [`${id}.tab has no "# " protein block`];
  });
  const wanted = new Set(sampleIds.map((id) => `${id}.tab`));
  const extra = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.tab') && !wanted.has(f)).sort() : [];
  return [...problems, ...extra.map((f) => `${f} is not a sample of the entry`)];
}

/** One MassSpecTransform output per sample of each peptide entry, each holding at least one protein. */
export const peptideShape = {
  name: NAME,
  kind: 'preprocess',
  tools: [],
  run: async ({ proposalDir, manifest, workArea }) => entriesWithSamples(proposalDir, manifest)
    .filter(({ entry }) => entry.datasetClass === PEPTIDE_CLASS)
    .flatMap(({ entry, samples }) => entryProblems(finalDirOf(workArea, entry), samples.map((s) => s.sampleId))
      .map((p) => ({ validator: NAME, severity: 'error', message: `${entryKey(entry)}: ${p}` })))
};
