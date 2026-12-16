import * as dnaseq from '../../dnaseq.js';
import { sraLibraryValidator } from '../../_validators/sra-library.js';
import { sraConsistencyValidator } from '../../_validators/sra-consistency.js';
import { stf } from '../../_validators/stf.js';
import { runList } from '../../../lib/library-checks.js';

function targetedCaptureWarning(runs) {
  const ids = runs.filter((r) => r.library_strategy === 'Targeted-Capture').map((r) => r.run_accession);
  if (!ids.length) return [];
  const message = `${runList(ids)}: Targeted-Capture libraries; host reads may dominate, and ngs-samples-nextflow may drop samples under its on-target fraction`;
  return [{ severity: 'warning', message }];
}

/** Run order matters: the report lists findings in this order. */
export const validators = [sraLibraryValidator('dnaseq', { extra: targetedCaptureWarning, warnStrategy: (r) => r.library_strategy !== 'Targeted-Capture' }), sraConsistencyValidator(dnaseq), stf];
