import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { PipelineError, readJson, sha256File } from '../workdir.js';

/** The genome-report.json contract; bump when its shape changes. */
export const REPORT_SCHEMA_VERSION = 1;
const RERUN = 'run scripts/genome/genome-pipeline.js report again';
const REPORT_JSON = 'report/genome-report.json';
/** Inputs a report may be made without; one that appears later makes the report stale. */
const OPTIONAL_INPUTS = { functional: 'functional.json', trial: 'trial/trial.json' };

export function reportPaths(workDir) {
  const reportDir = join(workDir, 'report');
  return {
    reportDir,
    reportJson: join(reportDir, 'genome-report.json'),
    reportMd: join(reportDir, 'genome-report.md'),
    summaryMd: join(reportDir, 'genome-report-summary.md')
  };
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function readReportRecord(workDir, command) {
  const { reportJson } = reportPaths(workDir);
  const record = readJson(reportJson, command, 'run scripts/genome/genome-pipeline.js report');
  if (record?.schemaVersion !== REPORT_SCHEMA_VERSION) {
    throw new PipelineError(command, reportJson, `has schemaVersion ${record?.schemaVersion}, not ${REPORT_SCHEMA_VERSION}`, RERUN);
  }
  const inputsOk = isObject(record.inputs) && Object.values(record.inputs).every((i) => typeof i?.file === 'string' && typeof i.sha256 === 'string');
  const complete = inputsOk && Array.isArray(record.partitions) && isObject(record.stages) && isObject(record.functional)
    && isObject(record.qualifiers) && Array.isArray(record.drops) && Array.isArray(record.findings);
  if (!complete) {
    throw new PipelineError(command, reportJson, 'is incomplete: it needs inputs, partitions, stages, functional, qualifiers, drops and findings', RERUN);
  }
  return record;
}

/** Inputs changed, gone or added since the report was made. */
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
  return problems;
}
