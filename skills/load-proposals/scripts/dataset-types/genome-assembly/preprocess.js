import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { sha256File } from '../../lib/file-hash.js';
import { isDownloaded } from '../../lib/manifest.js';
import { readGenomeBuild, partitionName } from '../../genome/genome-build.js';
import { PipelineError, readJson, workPaths } from '../../genome/workdir.js';
import { readTrialRecord, trialPaths } from '../../genome/trial/record.js';
import { checkFunctionalCurrent, functionalPaths, readFunctionalRecord } from '../../genome/functional/record.js';
import { readReportRecord, reportInputsProblems, reportPaths } from '../../genome/report/record.js';

const COMMAND = 'verify';
const PIPELINE = 'scripts/genome/genome-pipeline.js';
export const RERUN_TRIAL = `run ${PIPELINE} trial again`;
export const RERUN_REPORT = `run ${PIPELINE} report`;

function readFetchRecord(workArea) {
  const { fetchJson } = workPaths(workArea);
  const record = readJson(fetchJson, COMMAND, `run ${PIPELINE} fetch`);
  const located = (f) => typeof f?.url === 'string' || (f?.origin === 'provider' && typeof f.source === 'string');
  if (!['gff', 'fasta', 'report'].every((role) => located(record?.files?.[role]))) {
    throw new PipelineError(COMMAND, fetchJson, 'is incomplete: it needs files.gff, files.fasta and files.report with their url (or a provider file\'s source)', 'delete fetch/fetch.json and run fetch again');
  }
  return record;
}

const REFETCH_PROVIDER = `start a fresh work area and run ${PIPELINE} fetch with the proposal's provider annotation`;

/** Where a downloaded provider file and the proposal's staging entry for it disagree: URL, then the checksums it gives. */
function downloadProblems(role, file, download) {
  const refetch = `run ${PIPELINE} fetch with --provider${role === 'gff' ? 'Gff' : 'Protein'} ${download.url}`;
  if (file.url !== download.url) {
    return [`fetch/${file.name} came from ${file.url ?? file.source}, but the proposal downloads it from ${download.url}; ${refetch}`];
  }
  const errors = [];
  if (download.sha256 && download.sha256 !== file.sha256) {
    errors.push(`fetch/${file.name} has sha256 ${file.sha256}, but the proposal gives ${download.sha256} for ${download.url}; the file at the URL changed, so ask the curator which is right`);
  }
  if (download.md5 && download.md5 !== file.md5) {
    errors.push(`fetch/${file.name} has md5 ${file.md5 ?? 'unrecorded'}, but the proposal gives ${download.md5} for ${download.url}; the file at the URL changed, so ask the curator which is right`);
  }
  return errors;
}

/**
 * Where the work area's annotation and the proposal's disagree: { errors, warnings }. The source and the provider's name
 * and version must match, and so must the sha256 of a provider file the manifest stages under the same name; a file the
 * manifest downloads must come from its URL, with the sha256 and md5 the manifest gives; a functional
 * provider or version other than the structural one is a warning (functional datasets are named after the structural provider).
 */
export function annotationProblems(fetch, annotation, staging = []) {
  const errors = [];
  const warnings = [];
  const workSource = fetch.annotation?.source ?? 'genbank';
  if (workSource !== annotation.source) {
    const next = annotation.source === 'provider' ? REFETCH_PROVIDER : 'revise the proposal\'s annotation, or start a fresh work area that matches it';
    errors.push(`fetch.json has ${workSource} annotation, but the proposal's annotation source is "${annotation.source}"; ${next}`);
    return { errors, warnings };
  }
  if (workSource !== 'provider') return { errors, warnings };
  for (const key of ['provider', 'version']) {
    if (fetch.annotation[key] !== annotation[key]) errors.push(`fetch.json records annotation ${key} "${fetch.annotation[key]}", but the proposal has "${annotation[key]}"; ${REFETCH_PROVIDER}`);
  }
  for (const role of ['gff', 'protein']) {
    const file = fetch.files?.[role];
    if (file?.origin !== 'provider') continue;
    const download = staging.find((s) => isDownloaded(s) && s.path === file.name);
    if (download) {
      errors.push(...downloadProblems(role, file, download));
      continue;
    }
    const staged = staging.find((s) => s.path.split('/').at(-1) === file.name && s.sha256);
    if (staged && staged.sha256 !== file.sha256) {
      errors.push(`fetch/${file.name} (sha256 ${file.sha256}) is not the file the proposal stages as ${staged.path} (sha256 ${staged.sha256}); copy the staged file again and ${REFETCH_PROVIDER}`);
    }
  }
  for (const download of staging.filter(isDownloaded)) {
    if (!['gff', 'protein'].some((role) => fetch.files?.[role]?.name === download.path)) {
      errors.push(`the proposal downloads ${download.path} from ${download.url}, but fetch.json has no provider file of that name; run fetch with --providerGff or --providerProtein ${download.url}`);
    }
  }
  for (const [key, structural] of [['functionalProvider', 'provider'], ['functionalVersion', 'version']]) {
    if (annotation[key] !== undefined && annotation[key] !== annotation[structural]) {
      warnings.push(`the proposal's ${key} "${annotation[key]}" differs from its ${structural} "${annotation[structural]}"; functional datasets are named after the ${structural}`);
    }
  }
  return { errors, warnings };
}

/**
 * The work area's records, each refused when missing or of an unknown schema version:
 * { genomeBuild, trial, functional, fetch, report, sha256: { genomeBuild, trial, functional, report } }.
 */
export function readPreprocessed(workArea, { afterHashing = () => {} } = {}) {
  const { genomeBuildJson } = workPaths(workArea);
  const { trialJson } = trialPaths(workArea);
  const { functionalJson } = functionalPaths(workArea);
  const { reportJson } = reportPaths(workArea);
  const hashed = Object.fromEntries([['genomeBuild', genomeBuildJson], ['trial', trialJson], ['functional', functionalJson], ['report', reportJson]]
    .map(([key, file]) => [key, { file, sha: existsSync(file) ? sha256File(file) : null }]));
  afterHashing();
  const { build: genomeBuild } = readGenomeBuild(workArea, COMMAND);
  const trial = readTrialRecord(trialJson);
  if (!trial) throw new PipelineError(COMMAND, trialJson, 'is missing', `run ${PIPELINE} trial`);
  const functional = readFunctionalRecord(workArea, COMMAND);
  const fetch = readFetchRecord(workArea);
  if (!existsSync(reportJson)) throw new PipelineError(COMMAND, reportJson, 'is missing', RERUN_REPORT);
  const report = readReportRecord(workArea, COMMAND);
  for (const { file, sha } of Object.values(hashed)) {
    if (!existsSync(file) || sha256File(file) !== sha) throw new PipelineError(COMMAND, file, 'changed while it was being read', 'run the verification again');
  }
  return { genomeBuild, trial, functional, fetch, report, sha256: Object.fromEntries(Object.entries(hashed).map(([key, { sha }]) => [key, sha])) };
}

/** What makes the work area undeliverable, each with the step that fixes it; the records validator and the delivery hook both use it. */
export function preprocessedProblems(records, workArea) {
  const { genomeBuild, trial, functional, report, sha256 } = records;
  const problems = [];
  if (trial.result !== 'passed') problems.push(`trial/trial.json: the trial result is "${trial.result}", not "passed"; ${RERUN_TRIAL}`);
  if (trial.genomeBuild.sha256 !== sha256.genomeBuild) problems.push(`trial/trial.json is for an older genome-build.json; ${RERUN_TRIAL}`);
  for (const part of genomeBuild.partitions) {
    const name = partitionName(part);
    const loaded = trial.loaded[name] ?? {};
    for (const [key, file] of Object.entries(part.final).filter(([, f]) => f)) {
      const path = join(part.dir, file);
      const at = join(workArea, path);
      if (!existsSync(at) || loaded[key] !== sha256File(at)) problems.push(`${path} is not the file the trial loaded; ${RERUN_TRIAL}`);
    }
    const produced = trial.outputs[name] ?? {};
    if (part.featureCount > 0 && !Object.keys(produced).length) problems.push(`trial/trial.json records no transcriptInfoAndIds for ${name}; ${RERUN_TRIAL}`);
    for (const [file, digest] of Object.entries(produced)) {
      const path = join(part.dir, file);
      const at = join(workArea, path);
      if (!existsSync(at) || sha256File(at) !== digest) problems.push(`${path} is not the file the trial produced; ${RERUN_TRIAL}`);
    }
  }
  problems.push(...checkFunctionalCurrent(functional, workArea, sha256.genomeBuild).map((p) => `${p}; run ${PIPELINE} functional again`));
  if (!trial.sandbox) problems.push(`trial/trial.json names no sandbox; ${RERUN_TRIAL}`);
  problems.push(...reportInputsProblems(report, workArea));
  return problems;
}
