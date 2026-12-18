import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256File } from '../../lib/file-hash.js';
import { datasetsOf, readCuratedJson } from '../_common.js';
import { SAMPLES_FILENAME, entryKey } from './curated.js';

export const CONVERT_SCHEMA_VERSION = 1;
const AGAIN = 'run proteomics.js convert again';

export const entryDir = (entry) => `${entry.datasetClass}__${entry.name}`;
export const mappingPath = (workArea, entry) => join(workArea, 'mapping', `${entryDir(entry)}.json`);
export const convertJsonPath = (workArea) => join(workArea, 'convert.json');
export const finalDirOf = (workArea, entry) => join(workArea, 'final', entryDir(entry));

export const formatFinding = (f) => `${f.check} (${f.count}): ${f.message}${f.sample?.length ? ` [${f.sample.join(', ')}]` : ''}`;

/** convert.json and the sha256 of its bytes, or undefined when it is missing or unparsable. */
export function tryReadConvert(workArea) {
  try {
    const text = readFileSync(convertJsonPath(workArea));
    return { record: JSON.parse(text.toString('utf-8')), sha256: createHash('sha256').update(text).digest('hex') };
  } catch { return undefined; }
}

/** The proposal's entries, each with its samples from samples.json. */
export function entriesWithSamples(proposalDir, manifest) {
  const samples = readCuratedJson(proposalDir, SAMPLES_FILENAME);
  return datasetsOf(proposalDir, manifest).map((e) => {
    const entry = { datasetClass: e.datasetClass, name: e.name };
    return { entry, samples: samples.entries?.[entryKey(entry)]?.samples ?? [] };
  });
}

/** Why convert.json cannot be read as this schema, or null. */
export function convertJsonProblem(workArea, read) {
  if (!read) return existsSync(convertJsonPath(workArea)) ? `convert.json is unreadable; ${AGAIN}` : 'no convert.json in the work area; run proteomics.js fetch, map and convert';
  return read.record?.schemaVersion === CONVERT_SCHEMA_VERSION ? null : `convert.json is schemaVersion ${read.record?.schemaVersion}, not ${CONVERT_SCHEMA_VERSION}; ${AGAIN}`;
}

/** input/ files missing or differing from the proposal's staging. */
export const inputProblems = (workArea, staging) => (staging ?? []).flatMap((s) => {
  const path = join(workArea, 'input', s.path);
  if (!existsSync(path)) return [`input/${s.path} is missing; run proteomics.js fetch again`];
  return sha256File(path) === s.sha256 ? [] : [`input/${s.path} differs from the proposal's staged sha256; run proteomics.js fetch again`];
});

/**
 * Why entry is not converted as the work area has it now: no record, an input or mapping changed since, an output
 * missing or changed, or an error finding (a header-only tab must never ship). [] when it is converted.
 */
export function entryConvertProblems(workArea, entry, record, staging) {
  const key = entryKey(entry);
  const r = record?.entries?.[key];
  if (!r || typeof r !== 'object' || !r.input || !r.outputs) return [`${key} is not converted; run proteomics.js convert`];
  const problems = [];
  const staged = (staging ?? []).find((s) => s.path === r.input.file);
  if (!staged || staged.sha256 !== r.input.sha256) problems.push(`${key} was converted from ${r.input.file} ${r.input.sha256}, which the proposal no longer stages; run proteomics.js fetch, map and convert again`);
  const mPath = mappingPath(workArea, entry);
  if (!existsSync(mPath) || sha256File(mPath) !== r.mapping) problems.push(`${key}: its mapping changed since convert; ${AGAIN}`);
  const outputs = Object.entries(r.outputs);
  if (!outputs.some(([rel]) => rel.startsWith(`final/${entryDir(entry)}/`))) problems.push(`${key}: convert.json records no final/ output; ${AGAIN}`);
  for (const [rel, sha] of outputs) {
    const path = join(workArea, rel);
    if (!existsSync(path)) problems.push(`${key}: ${rel} is missing; ${AGAIN}`);
    else if (sha256File(path) !== sha) problems.push(`${key}: ${rel} changed since convert; ${AGAIN}`);
  }
  for (const f of (r.findings ?? []).filter((x) => x.severity === 'error')) problems.push(`${key} did not convert: ${formatFinding(f)}`);
  return problems;
}
