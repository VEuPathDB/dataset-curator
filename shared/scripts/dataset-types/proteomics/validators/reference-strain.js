import { crossCheckOrganisms, pendingGenomeProposals, pendingReferenceStrainFlag, readOrganismIndex } from '../../../lib/organisms.js';
import { organismRuleOf } from '../../../lib/manifest.js';

const NAME = 'referenceStrain';

/** The proposal's organisms, re-checked against the rebuild branch: each its species' reference strain. At load (no git) buildFitness covers the branch. */
export const referenceStrain = {
  name: NAME,
  kind: 'content',
  tools: [],
  run: async ({ manifest, git, against }) => {
    if (!git) return [];
    if (!against) return [{ validator: NAME, severity: 'error', message: 'the organisms are checked against a rebuild branch; validate with --against origin/rebuild<RR>' }];
    const { errors } = crossCheckOrganisms(manifest, {
      index: readOrganismIndex(git, against), claims: pendingGenomeProposals(git, ['origin/master']), rebuild: against,
      rule: organismRuleOf(manifest.datasetType), referenceOf: (claim) => pendingReferenceStrainFlag(git, 'origin/master', claim.accession)
    });
    return errors.map((message) => ({ validator: NAME, severity: 'error', message }));
  }
};
