#!/usr/bin/env node
/**
 * genome-pipeline.js - NCBI annotated genome in, ISF-ready partitions and genome-build.json out; `trial` loads them into GUS,
 * `functional` writes the functional annotation files, `report` counts the genome at each stage.
 * Specs: docs/superpowers/specs/2026-11-04-gff-pipeline-design.md, docs/superpowers/specs/2026-11-05-trial-isf-runner-design.md,
 * docs/superpowers/specs/2026-11-05-functional-extraction-design.md, docs/superpowers/specs/2026-12-09-genome-report-design.md
 */
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { formatFinding } from './checks.js';
import { runBuild } from './commands/build.js';
import { runFetch } from './commands/fetch.js';
import { runFinalize } from './commands/finalize.js';
import { runFunctional } from './commands/functional.js';
import { runReport } from './commands/report.js';
import { runSurvey } from './commands/survey.js';
import { dropTrial, runTrial } from './commands/trial.js';
import { reportPaths } from './report/record.js';
import { connectLine, startedLine } from '../lib/sandbox-files.js';
import { PipelineError } from './workdir.js';

const USAGE = [
  'Usage: node genome-pipeline.js fetch <assemblyAccession> --workDir <dir>',
  '       node genome-pipeline.js fetch <assemblyAccession> --workDir <dir> --providerGff <local file> --providerSource <where it came from>',
  '             (or --providerGff <https URL>, downloaded, with the URL as its source; --providerProtein takes a URL too)',
  '             --providerName <annotation provider> --providerVersion <annotation version> [--providerProtein <local file>] [--providerChecksums <MD5SUMS>]',
  '       node genome-pipeline.js survey --workDir <dir> --apiCommonData <ApiCommonData checkout>',
  '       node genome-pipeline.js build --workDir <dir> --apiCommonData <ApiCommonData checkout>',
  '       node genome-pipeline.js finalize --workDir <dir> --apiCommonData <ApiCommonData checkout> [--preprocessGFF3 <script>]',
  '       node genome-pipeline.js functional --workDir <dir> [--allowMissingProducts]',
  '       node genome-pipeline.js trial --workDir <dir> --taxonId <ncbi taxon id>',
  '       node genome-pipeline.js trial --workDir <dir> --undo',
  '       node genome-pipeline.js report --workDir <dir>'
].join('\n');

const ACCEPTED = {
  fetch: ['workDir', 'providerGff', 'providerSource', 'providerName', 'providerVersion', 'providerProtein', 'providerChecksums'],
  survey: ['workDir', 'apiCommonData'],
  build: ['workDir', 'apiCommonData'],
  finalize: ['workDir', 'apiCommonData', 'preprocessGFF3'],
  functional: ['workDir', 'allowMissingProducts'],
  trial: ['workDir', 'taxonId', 'undo'],
  report: ['workDir']
};
const COMMANDS = Object.keys(ACCEPTED);
/** Options trial took before sandboxes; parsed only so that using one names it in the refusal. */
const RETIRED = { image: { type: 'string' }, gusConfig: { type: 'string' }, keep: { type: 'boolean' } };

function fail(message, exitCode = 1) {
  console.error(message);
  process.exit(exitCode);
}

const print = (lines) => console.log(lines.join('\n'));

export function trialLines({ record, restarted, connect }, workDir) {
  const last = new Map(record.steps.map((s) => [s.key, s]));
  const { container, templateImageRef, templateImage } = record.sandbox;
  return [
    `Sandbox: ${container} (${templateImageRef}, ${templateImage.replace(/^sha256:/, '').slice(0, 12)})`,
    connectLine(connect.container, connect.login, connect.database),
    ...(connect.started ? [startedLine(connect.container, connect.started)] : []),
    ...(restarted ? [`Restarted: ${restarted}`] : []),
    ...[...last.values()].map((s) => `  ${s.key}: ${s.status}${s.algInvocationId == null ? '' : ` (AlgInvocationId ${s.algInvocationId})`}, ${s.seconds} s`),
    ...record.findings.map(formatFinding),
    `Wrote ${join(workDir, 'trial', 'trial.json')}`
  ];
}

export function undoLine(result, workDir) {
  const trialJson = join(workDir, 'trial', 'trial.json');
  if ('legacy' in result) {
    return result.legacy ? `Server sandbox ${result.legacy} was not dropped: drop it by hand; removed ${trialJson}` : `No server sandbox recorded; removed ${trialJson}`;
  }
  if (!result.dropped) return 'No trial.json; nothing to drop';
  return result.absent ? `Sandbox ${result.dropped} was already gone; removed ${trialJson}` : `Removed sandbox ${result.dropped}; removed ${trialJson}`;
}

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      workDir: { type: 'string' }, apiCommonData: { type: 'string' }, preprocessGFF3: { type: 'string' },
      taxonId: { type: 'string' }, undo: { type: 'boolean' }, allowMissingProducts: { type: 'boolean' },
      providerGff: { type: 'string' }, providerSource: { type: 'string' }, providerName: { type: 'string' }, providerVersion: { type: 'string' }, providerProtein: { type: 'string' }, providerChecksums: { type: 'string' },
      ...RETIRED
    },
    allowPositionals: true
  });
  const [command, ...rest] = positionals;
  if (!COMMANDS.includes(command)) fail(USAGE);
  const { workDir, apiCommonData, preprocessGFF3 } = values;
  if (!workDir) fail(`--workDir is required.\n${USAGE}`);
  const stray = Object.keys(values).filter((name) => !ACCEPTED[command].includes(name));
  if (stray.length) fail(`${command} does not take ${stray.map((s) => `--${s}`).join(', ')}.\n${USAGE}`);

  if (command === 'fetch') {
    if (rest.length !== 1) fail(`fetch takes one assembly accession.\n${USAGE}`);
    const { providerGff, providerSource, providerName, providerVersion, providerProtein, providerChecksums } = values;
    if (providerGff && !providerSource && !/^https:\/\//.test(providerGff)) fail(`fetch --providerGff needs --providerSource: where the file came from (host:path or a URL).\n${USAGE}`);
    const given = { gff: providerGff, source: providerSource, name: providerName, version: providerVersion, protein: providerProtein, checksums: providerChecksums };
    const provider = Object.values(given).some(Boolean) ? given : null;
    const record = await runFetch({ workDir, accession: rest[0], provider });
    const from = (f) => (f.origin === 'provider' ? `provider, from ${f.source}` : 'NCBI');
    print([`Fetched ${record.assembly} into ${join(workDir, 'fetch')}${record.annotationSource === 'provider' ? ' (provider annotation)' : ''}`,
      ...Object.entries(record.files).map(([role, f]) => (f ? `  ${role}: ${f.name} (${from(f)}; sha256 ${f.sha256.slice(0, 12)})` : `  ${role}: none on NCBI`)),
      ...(record.ncbiGffIgnored ? [`warning: NCBI also has a GFF (${record.ncbiGffIgnored}); the provider's annotation replaces it`] : [])]);
  } else if (command === 'survey') {
    const survey = await runSurvey({ workDir, apiCommonData });
    print([...survey.findings.map(formatFinding), `Suggested recipe: ${JSON.stringify(survey.suggestedRecipe)}`, `Wrote ${join(workDir, 'survey.json')}`]);
  } else if (command === 'build') {
    const record = await runBuild({ workDir, apiCommonData });
    print([...record.transforms.map((t) => `  ${t.name}: ${t.changes}`), ...record.warnings.map((w) => `warning: ${w}`),
      ...record.findings.map(formatFinding), `Wrote ${join(workDir, 'build')} (normalized.gff3 sha256 ${record.normalized.sha256.slice(0, 12)})`]);
  } else if (command === 'finalize') {
    const record = await runFinalize({ workDir, apiCommonData, preprocessGFF3 });
    const dirty = record.apiCommonData.dirty ? ['warning: the ApiCommonData checkout has uncommitted changes; genome-build.json records that'] : [];
    print([...record.partitions.map((part) => `  ${part.dir}: ${part.sequenceCount} sequences`), ...dirty, `Wrote ${join(workDir, 'genome-build.json')}`]);
  } else if (command === 'functional') {
    const record = runFunctional({ workDir, allowMissingProducts: values.allowMissingProducts ?? false });
    print([...record.datasets.map((d) => `  ${d.datasetClass} ${d.name}: ${d.rows}`), ...record.findings.map(formatFinding),
      `Wrote ${join(workDir, 'functional.json')}`]);
    if (record.findings.some((f) => f.severity === 'error')) process.exit(1);
  } else if (command === 'report') {
    const record = await runReport({ workDir });
    const { reportDir } = reportPaths(workDir);
    print([...record.findings.map((f) => `${f.severity} ${f.group}/${f.check}: ${f.message}`), `Wrote ${reportDir}/genome-report.json, genome-report.md and genome-report-summary.md`]);
  } else {
    const { taxonId, undo } = values;
    if (undo) {
      if (taxonId !== undefined) fail(`trial --undo takes no --taxonId.\n${USAGE}`);
      print([undoLine(await dropTrial({ workDir }), workDir)]);
      return;
    }
    const result = await runTrial({ workDir, taxonId: taxonId === undefined ? undefined : Number(taxonId) });
    print(trialLines(result, workDir));
    if (result.record.findings.some((f) => f.severity === 'error')) process.exit(1);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  main().catch((err) => {
    if (err instanceof PipelineError) fail(`Error: ${err.message}`, err.exitCode);
    if (err.code?.startsWith('ERR_PARSE_ARGS')) fail(`${err.message}\n${USAGE}`);
    fail(err.stack ?? String(err));
  });
}
