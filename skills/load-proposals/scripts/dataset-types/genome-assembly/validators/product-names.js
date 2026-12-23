import { datasetsOf } from '../../_common.js';
import { annotationOf } from '../../genome-assembly.js';
import { recordsOrNull } from './records.js';

const NAME = 'productNames';

/** Reads the work area, so verify only: the data loader's --allowMissingProducts is recorded in functional.json, not in the proposal. */
export const productNames = {
  name: NAME,
  kind: 'preprocess',
  tools: [],
  run: async ({ workArea, proposalDir, manifest }) => {
    const found = recordsOrNull(workArea);
    if (!found || found.functional.allowMissingProducts || annotationOf(proposalDir).source === 'none') return [];
    if (datasetsOf(proposalDir, manifest).some((e) => e.datasetClass === 'productNames')) return [];
    return [{ validator: NAME, severity: 'error', message: 'an annotated genome needs a productNames entry; run amend-proposal.js and publish' }];
  }
};
