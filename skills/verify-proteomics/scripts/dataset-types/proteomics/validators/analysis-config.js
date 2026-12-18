import { join } from 'node:path';
import { parseAnalysisConfig } from '../../../lib/tools/apicommondata.js';
import { entryKey } from '../curated.js';
import { PEPTIDE_CLASS } from '../peptides.js';
import { entriesWithSamples, finalDirOf, tryReadConvert } from '../record.js';

const NAME = 'analysisConfig';
const STEP_CLASS = 'ApiCommonData::Load::QuantitativeProteomicsAnalysis';

function stepProblems(parsed, entry, logged) {
  const classes = parsed.steps.map((s) => s.class);
  if (classes.length !== 1 || classes[0] !== STEP_CLASS) return [`expected one ${STEP_CLASS} step, got ${classes.join(', ') || 'none'}`];
  const expected = { profileSetName: entry.name, inputFile: `${entry.name}.tab`, makePercentiles: '1', ...(logged ? { isLogged: logged === 'no' ? '0' : '1' } : {}) };
  const args = parsed.steps[0].arguments ?? {};
  return Object.entries(expected).filter(([k, v]) => args[k] !== v).map(([k, v]) => `${k} is ${args[k] ?? 'unset'}, expected ${v}`);
}

/** Each quant entry's analysisConfig.xml as ApiCommonData reads it: one QuantitativeProteomicsAnalysis step for the entry's tab. */
export const analysisConfig = {
  name: NAME,
  kind: 'preprocess',
  tools: ['apiCommonData'],
  run: async ({ proposalDir, manifest, workArea, tools, exec }) => {
    const record = tryReadConvert(workArea)?.record;
    return entriesWithSamples(proposalDir, manifest)
      .filter(({ entry }) => entry.datasetClass !== PEPTIDE_CLASS)
      .flatMap(({ entry }) => {
        let problems;
        try {
          const parsed = parseAnalysisConfig(tools.apiCommonData, join(finalDirOf(workArea, entry), 'analysisConfig.xml'), { exec });
          problems = stepProblems(parsed, entry, record?.entries?.[entryKey(entry)]?.logged);
        } catch (e) { problems = [`AnalysisConfigParser could not read analysisConfig.xml: ${e.message}`]; }
        return problems.map((p) => ({ validator: NAME, severity: 'error', message: `${entryKey(entry)}: ${p}` }));
      });
  }
};
