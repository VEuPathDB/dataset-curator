import { datasetsOf } from '../_common.js';
import { readDatasetClassOnRef } from '../../lib/dataset-classes.js';

const NAME = 'consistency';
const finding = (severity, message) => ({ validator: NAME, severity, message });

/** The type's checkCurated, then its splitProblems, then (verify only: load re-checks entries as it renders) each entry's rules, then its curated warnings but depth (library errors on it). */
export function sraConsistencyValidator(typeModule) {
  return {
    name: NAME,
    kind: 'content',
    tools: [],
    async run({ proposalDir, manifest, git }) {
      const curated = typeModule.checkCurated(proposalDir);
      if (curated.length) return curated.map((m) => finding('error', m));
      const found = [];
      try {
        found.push(...(typeModule.splitProblems?.(proposalDir, manifest) ?? []).map((m) => finding('error', m)));
      } catch (e) {
        found.push(finding('error', e.message));
      }
      if (git) {
        let entries = [];
        try {
          entries = datasetsOf(proposalDir, manifest);
        } catch (e) {
          found.push(finding('error', e.message));
        }
        for (const entry of entries) {
          try {
            const classDef = readDatasetClassOnRef(git, 'origin/master', entry.datasetClass);
            found.push(...typeModule.entryProblems(proposalDir, manifest, entry, classDef).map((m) => finding('error', m)));
          } catch (e) {
            found.push(finding('error', e.message));
          }
        }
      }
      found.push(...(typeModule.curatedWarnings?.(proposalDir, { depth: false }) ?? []).map((m) => finding('warning', m)));
      return found;
    }
  };
}
