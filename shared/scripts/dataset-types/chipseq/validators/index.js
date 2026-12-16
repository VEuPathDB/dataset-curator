import * as chipseq from '../../chipseq.js';
import { sraLibraryValidator } from '../../_validators/sra-library.js';
import { sraConsistencyValidator } from '../../_validators/sra-consistency.js';
import { stf } from '../../_validators/stf.js';

/** Run order matters: the report lists findings in this order. Consistency alone warns on strategy, per role. */
export const validators = [sraLibraryValidator('chipseq', { warnStrategy: () => false }), sraConsistencyValidator(chipseq), stf];
