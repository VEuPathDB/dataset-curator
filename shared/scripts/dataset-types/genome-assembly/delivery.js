import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { sha256File } from '../../lib/file-hash.js';
import { partitionName } from '../../genome/genome-build.js';
import { BUILD_FILES } from '../../genome/record.js';
import { workPaths } from '../../genome/workdir.js';
import { trialPaths } from '../../genome/trial/record.js';
import { reportPaths } from '../../genome/report/record.js';
import { loadManifest } from '../_common.js';
import { isDownloaded } from '../../lib/manifest.js';
import { commandsText } from './commands.js';
import { preprocessedProblems, readPreprocessed, RERUN_TRIAL } from './preprocess.js';
import { isFeaturesClass, isSequenceClass, partitionOf, roleOf } from './entries.js';

const RECORDS = ['genomeBuild', 'trial', 'functional', 'report'];
const AMEND_AGAIN = 're-run amend-proposal.js';
const PRIMARY_SEQUENCE = 'fasta_primary_genome_sequence';
const PRIMARY_FEATURES = 'NoPreprocess_primary_genome_features';
const REFETCH = 'run genome-pipeline.js fetch again';
const REBUILD = 're-run genome-pipeline.js build, finalize and trial, then validate again';
const matches = (path, digest) => existsSync(path) && sha256File(path) === digest;

/**
 * The files fetch.json records (the protein file only when fetch found one), each as fetch left it; a provider file the
 * manifest stages under its own name reaches fromProvider through staging instead.
 */
function providerFiles(fetch, workArea, staged) {
  const { fetchDir } = workPaths(workArea);
  const files = [];
  const problems = [];
  for (const role of ['gff', 'fasta', 'report', 'protein']) {
    const file = fetch.files[role];
    if (!file || (file.origin === 'provider' && staged.has(file.name))) continue;
    const from = join(fetchDir, file.name);
    if (matches(from, file.sha256)) files.push({ path: file.name, from });
    else problems.push(`fetch/${file.name} does not match fetch/fetch.json; ${REFETCH}`);
  }
  return { files, problems };
}

function buildTimeOf(buildJson) {
  try {
    return JSON.parse(readFileSync(buildJson, 'utf-8')).builtAt;
  } catch {
    return undefined;
  }
}

/** The genome-wide pipeline files for the primary annotation's workspace, each as genome-build.json records it. */
function pipelineFiles(records, workArea, commands) {
  const p = workPaths(workArea);
  const { genomeBuild } = records;
  const problems = [];
  const recorded = [
    { path: 'recipe.json', from: p.recipeJson, sha256: genomeBuild.recipe?.sha256 },
    ...[genomeBuild.ids, genomeBuild.partitionsTsv].filter(Boolean).map((r) => ({ path: basename(r.file), from: join(workArea, r.file), sha256: r.sha256, rel: r.file })),
    { path: 'normalized.gff3', from: p.normalized, sha256: genomeBuild.normalized?.sha256, rel: 'build/normalized.gff3' }
  ];
  for (const { from, sha256, path, rel = path } of recorded) {
    if (!matches(from, sha256)) problems.push(`${rel} differs from the sha256 genome-build.json records for it; ${REBUILD}`);
  }
  if (buildTimeOf(p.buildJson) !== genomeBuild.builtAt) problems.push(`build/build.json's builtAt differs from genome-build.json's; ${REBUILD}`);
  const files = [
    { path: 'fetch.json', from: p.fetchJson },
    ...(existsSync(p.surveyJson) ? [{ path: 'survey.json', from: p.surveyJson }] : []),
    ...recorded.map(({ path, from }) => ({ path, from })),
    { path: 'build.json', from: p.buildJson },
    { path: 'genome-build.json', from: p.genomeBuildJson },
    { path: 'trial.json', from: trialPaths(workArea).trialJson },
    { path: 'genome-report.json', from: reportPaths(workArea).reportJson },
    { path: 'genome-report.md', from: reportPaths(workArea).reportMd },
    commands
  ];
  return { files, problems };
}

/** The records and the problems shared by every location, read once per delivery into the cache collectPreprocessed hands each call. */
/**
 * prepare-delivery: local copies of what the manifest stages: the provider files fetch recorded, and any other file the
 * data loader copied into fetch/ (copyStaging takes one only when its sha256 is the manifest's).
 */
export function stagedCopies(workArea) {
  const { fetchJson, fetchDir } = workPaths(workArea);
  if (!existsSync(fetchJson)) return [];
  const { files = {} } = JSON.parse(readFileSync(fetchJson, 'utf-8'));
  const recorded = Object.values(files).filter(Boolean);
  const provider = recorded.filter((f) => f.origin === 'provider').map((f) => ({ path: f.name, from: join(fetchDir, f.name), sha256: f.sha256 }));
  const known = new Set([basename(fetchJson), ...recorded.map((f) => f.name)]);
  const others = readdirSync(fetchDir, { withFileTypes: true }).filter((e) => e.isFile() && !known.has(e.name)).map((e) => e.name).sort()
    .map((name) => ({ path: name, from: join(fetchDir, name), sha256: sha256File(join(fetchDir, name)) }));
  return [...provider, ...others];
}

function checkedRecords(workArea, report, cache, staged) {
  if (cache.shared) return cache.shared;
  let result;
  try {
    const records = readPreprocessed(workArea);
    const problems = preprocessedProblems(records, workArea);
    const validated = report?.preprocess;
    if (!validated) problems.push('the verification report records no preprocessing; validate again');
    else if (RECORDS.some((k) => validated[k] !== records.sha256[k])) problems.push('the work area changed since validation; validate again');
    const provider = providerFiles(records.fetch, workArea, staged);
    const commands = { path: 'commands.md', text: commandsText(records) };
    const pipeline = pipelineFiles(records, workArea, commands);
    problems.push(...provider.problems, ...pipeline.problems);
    result = { records, problems, fromProvider: provider.files, primaryWorkspace: pipeline.files, commands };
  } catch (e) {
    result = { records: null, problems: [e.message] };
  }
  cache.shared = result;
  return result;
}

function partitionFiles(location, records, workArea) {
  const { entry } = location;
  const part = partitionOf(entry, records.genomeBuild.partitions);
  if (!part) return { problem: `no partition in genome-build.json is ${roleOf(entry.datasetClass)} with soTerm ${entry.props.soTerm}; ${AMEND_AGAIN}` };
  const from = (file) => join(workArea, part.dir, file);
  if (isSequenceClass(entry.datasetClass)) {
    if (location.file) return { files: [{ path: location.file, from: from(part.final.fasta) }] };
    return {
      files: [
        { path: 'genome.fasta', from: from(part.final.fasta) },
        ...(part.final.chromosomeMap ? [{ path: 'chromosomeMap.txt', from: from(part.final.chromosomeMap) }] : [])
      ]
    };
  }
  if (!part.final.gff) return { problem: `partition ${partitionName(part)} has no features to load; ${AMEND_AGAIN}` };
  const name = partitionName(part);
  const produced = Object.keys(records.trial.outputs[name] ?? {});
  if (!produced.length) return { problem: `${name}: the trial has no transcriptInfoAndIds for it; ${RERUN_TRIAL}` };
  return {
    files: [{ path: 'genome.gff', from: from(part.final.gff) }, ...produced.map((file) => ({ path: file, from: from(file) }))],
    workspace: [{ path: join(name, BUILD_FILES.gff3), from: join(workPaths(workArea).buildDir, name, BUILD_FILES.gff3) }]
  };
}

function functionalFiles(location, records, workArea) {
  const { entry } = location;
  const dataset = records.functional.datasets.find((d) => d.datasetClass === entry.datasetClass && d.name === entry.name);
  if (!dataset) return { problem: `functional.json has no ${entry.datasetClass} dataset named ${entry.name}; ${AMEND_AGAIN}` };
  if (basename(dataset.file) !== location.file) return { problem: `functional.json gives ${dataset.file}, but the class loads ${location.file}` };
  return { files: [{ path: location.file, from: join(workArea, dataset.file) }] };
}

/**
 * prepare-delivery: one entry location's files from the work area. Sequence and features entries take their
 * partition's final files (and the trial's transcriptInfoAndIds) and the NCBI files for fromProvider; functional entries
 * their functional.json file. Workspaces: the pipeline files on the primary features entry (on the primary sequence entry
 * when the primary partition loads no features), each features entry's build GFF3, commands.md on functional entries. Problems: the work area's preprocessedProblems, a work area changed since the
 * report validated it, fetch or build inputs changed since, an entry with nothing to deliver.
 */
const primaryHasFeatures = (records) => records.genomeBuild.partitions.some((p) => p.role === 'primary' && p.featureCount > 0);

export function preprocessedFiles(proposalDir, location, { workArea, report = null, cache = {} }) {
  const shared = checkedRecords(workArea, report, cache, new Set((loadManifest(proposalDir).staging ?? []).filter((st) => !isDownloaded(st)).map((st) => st.path)));
  const problems = [...shared.problems];
  if (!shared.records) return { files: [], problems, provenance: null };
  const { records } = shared;
  const { datasetClass } = location.entry;
  const genomic = isSequenceClass(datasetClass) || isFeaturesClass(datasetClass);
  const own = genomic ? partitionFiles(location, records, workArea) : functionalFiles(location, records, workArea);
  const pipelineHome = primaryHasFeatures(records) ? PRIMARY_FEATURES : PRIMARY_SEQUENCE;
  const workspace = genomic ? [...(datasetClass === pipelineHome ? shared.primaryWorkspace : []), ...(own.workspace ?? [])] : [shared.commands];
  return {
    files: own.files ?? [],
    fromProvider: genomic ? shared.fromProvider : [],
    workspace,
    problems: [...problems, ...(own.problem ? [own.problem] : [])],
    provenance: { ...records.sha256, database: records.trial.sandbox.database, templateImage: records.trial.sandbox.templateImage, release: records.trial.release, generator: records.genomeBuild.generator?.version ?? null }
  };
}
