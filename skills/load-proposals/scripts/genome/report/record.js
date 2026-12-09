import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PipelineError, readJson, sha256, sha256File } from '../workdir.js';

/** The genome-report.json contract; bump when its shape changes. */
export const REPORT_SCHEMA_VERSION = 1;
const RERUN = 'run scripts/genome/genome-pipeline.js report again';
export const REPORT_FILES = Object.freeze({
  reportJson: 'report/genome-report.json', reportMd: 'report/genome-report.md', summaryMd: 'report/genome-report-summary.md'
});
const REPORT_JSON = REPORT_FILES.reportJson;
/** Inputs a report may be made without; one that appears later makes the report stale. */
const OPTIONAL_INPUTS = { functional: 'functional.json', trial: 'trial/trial.json' };

export function reportPaths(workDir) {
  return {
    reportDir: join(workDir, 'report'),
    ...Object.fromEntries(Object.entries(REPORT_FILES).map(([key, file]) => [key, join(workDir, file)]))
  };
}

/** The summary the report recorded, or null when the file is gone or differs from its recorded sha256. */
export function recordedSummary(record, workDir) {
  const { summaryMd } = reportPaths(workDir);
  if (!existsSync(summaryMd)) return null;
  const text = readFileSync(summaryMd, 'utf-8');
  return sha256(text) === record.outputs.summary.sha256 ? text : null;
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isFileRecord = (value) => typeof value?.file === 'string' && typeof value.sha256 === 'string';

export function readReportRecord(workDir, command) {
  const { reportJson } = reportPaths(workDir);
  const record = readJson(reportJson, command, 'run scripts/genome/genome-pipeline.js report');
  if (record?.schemaVersion !== REPORT_SCHEMA_VERSION) {
    throw new PipelineError(command, reportJson, `has schemaVersion ${record?.schemaVersion}, not ${REPORT_SCHEMA_VERSION}`, RERUN);
  }
  const inputsOk = isObject(record.inputs) && Object.values(record.inputs).every(isFileRecord);
  const outputsOk = isFileRecord(record.outputs?.report) && isFileRecord(record.outputs?.summary);
  const complete = inputsOk && outputsOk && Array.isArray(record.partitions) && isObject(record.stages) && isObject(record.functional)
    && isObject(record.qualifiers) && Array.isArray(record.drops) && Array.isArray(record.findings);
  if (!complete) {
    throw new PipelineError(command, reportJson, 'is incomplete: it needs inputs, outputs, partitions, stages, functional, qualifiers, drops and findings', RERUN);
  }
  return record;
}

/** Inputs changed, gone or added since the report was made, and its markdown changed or gone since. */
export function reportInputsProblems(record, workDir) {
  const problems = [];
  for (const { file, sha256 } of Object.values(record.inputs)) {
    const path = join(workDir, file);
    if (!existsSync(path)) problems.push(`${file} is gone since ${REPORT_JSON}; ${RERUN}`);
    else if (sha256File(path) !== sha256) problems.push(`${REPORT_JSON} is older than ${file}; ${RERUN}`);
  }
  for (const [key, file] of Object.entries(OPTIONAL_INPUTS)) {
    if (!record.inputs[key] && existsSync(join(workDir, file))) problems.push(`${REPORT_JSON} is older than ${file}; ${RERUN}`);
  }
  for (const { file, sha256 } of Object.values(record.outputs)) {
    const path = join(workDir, file);
    if (!existsSync(path)) problems.push(`${file} is gone since ${REPORT_JSON}; ${RERUN}`);
    else if (sha256File(path) !== sha256) problems.push(`${file} does not match ${REPORT_JSON}; ${RERUN}`);
  }
  return problems;
}
