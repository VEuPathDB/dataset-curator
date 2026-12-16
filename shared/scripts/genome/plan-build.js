import { collisionFinding, collisionFromError, finding, idsTsvFinding, runChecks, sequenceNamesFinding } from './checks.js';
import { seqIdsOf } from './gff.js';
import { applyIdPolicy } from './ids.js';
import { planPartitions } from './partitions.js';
import { inputSequenceNames } from './transforms/drop-features-on.js';
import { runTransforms } from './transforms/index.js';

const failed = (policy, kind, found) => ({ policy, failure: { kind, finding: found } });

/**
 * The build phases in memory: ID policy and ids.tsv, transforms, partitions, checks. A failure that stops them is
 * `{ policy, failure: { kind: 'idsTsv' | 'policyCollision' | 'transformCollision' | 'handFix', finding } }`.
 */
export function planBuild({ inputs, idPolicy, idsEntries = [], overrides = [], transforms, isfMap, proteins = null }) {
  const policy = applyIdPolicy(inputs.graph, { policy: idPolicy, overrides: idsEntries, sequenceIds: inputs.sequenceIds });
  if (policy.errors.length) return failed(policy, 'idsTsv', idsTsvFinding(policy.errors));
  if (policy.collisions.length) return failed(policy, 'policyCollision', collisionFinding(policy.collisions, idsEntries));
  let run;
  try {
    const inputSequenceNameOf = inputSequenceNames({ sequenceNames: inputs.sequenceNames, inputSequenceIdOf: policy.inputSequenceIdOf });
    run = runTransforms(policy.graph, transforms, { proteins, inputIdOf: policy.inputIdOf, inputSequenceNameOf });
  } catch (e) {
    if (e.code === 'ID_COLLISION') return failed(policy, 'transformCollision', collisionFromError(e, policy, idsEntries));
    if (e.handFix) return failed(policy, 'handFix', finding('structure', 'previewFailed', 'error', [], e.message, null, 1));
    throw e;
  }
  const renames = policy.sequenceRenames;
  const stillUsed = seqIdsOf(run.graph).map((id) => policy.inputSequenceIdOf.get(id) ?? id);
  const sequenceIds = [...new Set([...inputs.fastaIds, ...stillUsed])];
  const plan = planPartitions({ sequenceIds, report: inputs.report, overrides, renames });
  const fastaIds = new Set(inputs.fastaIds.map((id) => renames.get(id) ?? id));
  const findings = [...(inputs.sequenceNames?.length ? [sequenceNamesFinding(inputs.sequenceNames)] : []), ...runChecks({
    graph: run.graph, isfMap, fastaIds, plan, synthesized: run.created,
    inputIdOf: policy.inputIdOf, inputSequenceIdOf: policy.inputSequenceIdOf, idsEntries
  }), ...run.findings];
  return { policy, run, plan, fastaIds, findings };
}
