import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { readFastaIndex } from '../fasta.js';
import { checkFunctionalCurrent, functionalPaths, readFunctionalRecord } from '../functional/record.js';
import { partitionName, readGenomeBuild } from '../genome-build.js';
import { parseGff } from '../gff.js';
import { planPartitions } from '../partitions.js';
import { BUILD_FILES, generator } from '../record.js';
import { compareStages } from '../report/compare.js';
import { countGenome, emptyCounts, qualifierInventory } from '../report/counts.js';
import { ATTRIBUTE_STEPS, deliveredFunctionalCounts, providerFunctionalCounts } from '../report/functional-counts.js';
import { dropFeaturesOn, inputSequenceNames } from '../transforms/drop-features-on.js';
import { REPORT_FILES, REPORT_SCHEMA_VERSION, reportPaths } from '../report/record.js';
import { renderReport, renderSummary } from '../report/render.js';
import { readTrialRecord, trialPaths } from '../trial/record.js';
import { PipelineError, readJson, readText, sha256, sha256File, workPaths, writeFileAtomic, writeJsonAtomic } from '../workdir.js';
import { verifyFetch } from './fetch.js';
import { loadInputs, readIdsFile, readPartitionsFile } from './inputs.js';

const COMMAND = 'report';
const NOT_RUN = 'not run';
const REBUILD = 'run build and finalize again';

/** A file build recorded must be unchanged, or the provider plan and recipe causes would not be the build's. */
function recordedFile(workDir, file, sha256) {
  const path = join(workDir, file);
  if (!existsSync(path) || sha256File(path) !== sha256) throw new PipelineError(COMMAND, path, 'changed since build', REBUILD);
  return path;
}

const input = (workDir, file) => ({ file, sha256: sha256File(join(workDir, file)) });

/** Every build partition, with zero counts where a stage found nothing. */
const filled = (names, counts) => Object.fromEntries(names.map((name) => [name, counts[name] ?? emptyCounts()]));

/** Re-plans the partitions on the provider's own sequence IDs, so each provider feature lands where the build put its sequence. */
async function providerStage(workDir, build, recipe) {
  const fetched = verifyFetch(workDir, COMMAND);
  const recorded = build.ids ? readIdsFile(recordedFile(workDir, build.ids.file, build.ids.sha256), COMMAND).entries : [];
  const inputs = await loadInputs(fetched, COMMAND, { idsEntries: recorded });
  const { idsEntries } = inputs;
  const renames = new Map(idsEntries.filter((e) => e.level === 'sequence').map((e) => [e.old, e.new]));
  const overrides = build.partitionsTsv
    ? readPartitionsFile(recordedFile(workDir, build.partitionsTsv.file, build.partitionsTsv.sha256), COMMAND)
    : [];
  const plan = planPartitions({ sequenceIds: inputs.sequenceIds, report: inputs.report, overrides, renames });
  const ids = { idPolicy: recipe.idPolicy, idsEntries, sequenceIds: inputs.sequenceIds, provider: fetched.record.annotation?.source === 'provider' };
  const strips = recipe.transforms.filter((t) => ATTRIBUTE_STEPS.has(t.name));
  const inputIdOf = new Map([...renames].map(([old, renamed]) => [renamed, old]));
  const placed = new Map(plan.partitions.flatMap((p) => p.sequences.map((s) => [inputIdOf.get(s.id) ?? s.id, p])));
  const partitionOf = (seqId) => (placed.has(seqId) ? basename(placed.get(seqId).dir) : null);
  const sequences = (await readFastaIndex(fetched.paths.fasta)).map((s) => ({ ...s, soTerm: placed.get(s.id)?.soTerm }));
  const drops = recipe.transforms.filter((t) => t.name === 'dropFeaturesOn');
  const inputSequenceNameOf = inputSequenceNames({ sequenceNames: inputs.sequenceNames });
  const kept = drops.reduce((g, step) => dropFeaturesOn(g, step.args, { inputSequenceNameOf }).graph, inputs.graph);
  return {
    counts: countGenome({ graph: inputs.graph, sequences, partitionOf }),
    functional: providerFunctionalCounts(inputs.graph, ids),
    afterDrops: drops.length
      ? { structure: countGenome({ graph: kept, sequences, partitionOf }), functional: providerFunctionalCounts(kept, ids) }
      : null,
    afterStrips: strips.length ? providerFunctionalCounts(kept, { ...ids, strips }) : null,
    qualifiers: qualifierInventory({ graph: inputs.graph, partitionOf })
  };
}

/** Structure from each partition's build GFF3 (the final GFF is preprocessGFF3's GFF2), sequences from its final FASTA. */
async function deliveredStage(workDir, build) {
  const { buildDir } = workPaths(workDir);
  const counts = {};
  const qualifiers = {};
  for (const part of build.partitions) {
    const name = partitionName(part);
    const graph = parseGff(part.featureCount > 0 ? readText(join(buildDir, name, BUILD_FILES.gff3)) : '');
    const sequences = (await readFastaIndex(join(workDir, part.dir, part.final.fasta))).map((s) => ({ ...s, soTerm: part.soTerm }));
    const partitionOf = () => name;
    counts[name] = countGenome({ graph, sequences, partitionOf })[name];
    qualifiers[name] = qualifierInventory({ graph, partitionOf })[name] ?? {};
  }
  return { counts, qualifiers };
}

function deliveredFunctional(workDir, genomeBuildSha256) {
  const { functionalJson } = functionalPaths(workDir);
  if (!existsSync(functionalJson)) return NOT_RUN;
  const record = readFunctionalRecord(workDir, COMMAND);
  const problems = checkFunctionalCurrent(record, workDir, genomeBuildSha256);
  if (problems.length) throw new PipelineError(COMMAND, functionalJson, problems.join('; '), 'run functional again');
  return deliveredFunctionalCounts(record);
}

/** A trial without counts (older, or its counts query failed) is not run as far as the report goes. */
function trialStage(workDir, genomeBuildSha256) {
  const { trialJson } = trialPaths(workDir);
  const record = readTrialRecord(trialJson);
  if (!record) return NOT_RUN;
  if (record.genomeBuild.sha256 !== genomeBuildSha256) {
    throw new PipelineError(COMMAND, trialJson, 'is for an older genome-build.json', 'run trial again, or trial --undo to drop it');
  }
  return record.counts ?? NOT_RUN;
}

/** Functional counts are genome-wide; compareStages sums them over partitions, so they ride on one. */
function compareInput(names, stage, functional) {
  return Object.fromEntries(names.map((name, i) => [name, { counts: stage[name], ...(i === 0 && functional ? { functional } : {}) }]));
}

export async function runReport({ workDir, now = () => new Date().toISOString() }) {
  const { build, sha256: genomeBuildSha256 } = readGenomeBuild(workDir, COMMAND);
  const recipe = readJson(recordedFile(workDir, 'recipe.json', build.recipe.sha256), COMMAND, REBUILD);
  const functionalDelivered = deliveredFunctional(workDir, genomeBuildSha256);
  const trial = trialStage(workDir, genomeBuildSha256);
  const provider = await providerStage(workDir, build, recipe);
  const delivered = await deliveredStage(workDir, build);

  const names = build.partitions.map(partitionName);
  const providerCounts = { ...filled(names, provider.counts), ...provider.counts };
  const functionalCompared = functionalDelivered !== NOT_RUN;
  const { drops, findings } = compareStages({
    stages: {
      provider: compareInput(Object.keys(providerCounts), providerCounts, functionalCompared && provider.functional),
      delivered: compareInput(names, delivered.counts, functionalCompared && functionalDelivered),
      trial: trial === NOT_RUN ? null : compareInput(names, filled(names, trial), null)
    },
    recipe,
    afterStrips: provider.afterStrips ?? provider.afterDrops?.functional ?? provider.functional,
    afterDrops: provider.afterDrops,
    transformResults: build.transforms ?? null
  });

  const record = {
    schemaVersion: REPORT_SCHEMA_VERSION,
    generator: generator(),
    generatedAt: now(),
    accession: build.accession,
    inputs: {
      fetch: input(workDir, 'fetch/fetch.json'),
      genomeBuild: { file: 'genome-build.json', sha256: genomeBuildSha256 },
      ...(functionalDelivered !== NOT_RUN && { functional: input(workDir, 'functional.json') }),
      ...(existsSync(trialPaths(workDir).trialJson) && { trial: input(workDir, 'trial/trial.json') }),
      recipe: input(workDir, 'recipe.json')
    },
    partitions: build.partitions.map((part) => ({ name: partitionName(part), role: part.role, soTerm: part.soTerm, organelle: part.organelle ?? null })),
    stages: { provider: providerCounts, delivered: delivered.counts, trial },
    functional: { provider: provider.functional, afterDrops: provider.afterDrops?.functional ?? null, afterStrips: provider.afterStrips, delivered: functionalDelivered },
    qualifiers: { provider: provider.qualifiers, delivered: delivered.qualifiers },
    drops,
    findings
  };
  const paths = reportPaths(workDir);
  const reportText = renderReport(record);
  const summaryText = renderSummary(record);
  writeFileAtomic(paths.reportMd, reportText);
  writeFileAtomic(paths.summaryMd, summaryText);
  const done = {
    ...record,
    outputs: { report: { file: REPORT_FILES.reportMd, sha256: sha256(reportText) }, summary: { file: REPORT_FILES.summaryMd, sha256: sha256(summaryText) } }
  };
  writeJsonAtomic(paths.reportJson, done);
  return done;
}
