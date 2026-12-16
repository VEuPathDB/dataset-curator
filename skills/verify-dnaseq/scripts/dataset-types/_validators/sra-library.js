import { readInputJson } from '../_common.js';
import { curatedSamples, sraFile } from '../_sra-experiment.js';
import { DATASET_TYPE_META } from '../meta.js';
import { libraryProblems, depthProblems } from '../../lib/library-checks.js';

const NAME = 'library';
const finding = (severity, message) => ({ validator: NAME, severity, message });

/**
 * Short-read DNA library and per-curated-sample depth from the SRA snapshot; extra(runs) adds type-specific { severity, message } findings.
 * warnStrategy(run) false leaves that run's strategy to the type's own warning.
 */
export function sraLibraryValidator(type, { extra = () => [], warnStrategy } = {}) {
  const meta = DATASET_TYPE_META[type];
  return {
    name: NAME,
    kind: 'content',
    tools: [],
    async run({ proposalDir, manifest }) {
      const metadata = readInputJson(proposalDir, sraFile(manifest), { optional: true });
      if (!metadata) return [finding('error', `inputs/${sraFile(manifest)} is missing, so library type and depth cannot be checked`)];
      const samples = curatedSamples(proposalDir, manifest);
      const used = new Set([...samples.values()].flatMap((set) => [...set]));
      const runs = (metadata.runs ?? []).filter((r) => used.has(r.run_accession));
      const { projectErrors, runErrors, warnings } = libraryProblems(runs, { used, strategies: meta.libraryStrategies, warnStrategy, pipeline: meta.library.pipeline });
      // With no curated run in a non-empty snapshot, "No runs" misleads; depth names each missing run.
      const project = !runs.length && metadata.runs?.length ? [] : projectErrors;
      return [
        ...[...project, ...runErrors].map((m) => finding('error', m)),
        ...warnings.map((m) => finding('warning', m)),
        ...depthProblems(runs, samples, meta.library).map((m) => finding('error', m)),
        ...extra(runs).map((f) => finding(f.severity, f.message))
      ];
    }
  };
}
