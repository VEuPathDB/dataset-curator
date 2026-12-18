import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadManifest } from '../_common.js';
import { entryKey } from './curated.js';
import { convertJsonPath, convertJsonProblem, entryConvertProblems, entryDir, inputProblems, tryReadConvert } from './record.js';

/** convert.json read once per delivery, with the problems every location shares. */
function checkedConvert(proposalDir, workArea, report, cache) {
  if (cache.shared) return cache.shared;
  const { staging } = loadManifest(proposalDir);
  const read = tryReadConvert(workArea);
  const unreadable = convertJsonProblem(workArea, read);
  const problems = unreadable ? [unreadable] : inputProblems(workArea, staging);
  if (!problems.length) {
    if (!report?.preprocess?.convert) problems.push('the verification report records no conversion; validate again');
    else if (report.preprocess.convert !== read.sha256) problems.push('the work area changed since validation; validate again');
  }
  cache.shared = { record: read?.record ?? null, sha256: read?.sha256 ?? null, staging, problems };
  return cache.shared;
}

const under = (outputs, prefix, workArea) => Object.keys(outputs).filter((rel) => rel.startsWith(prefix))
  .map((rel) => ({ path: rel.slice(prefix.length), from: join(workArea, rel) }));
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/**
 * prepare-delivery: one entry's final/ files from the work area, and beside them in workspace/ its extracted sheet,
 * confirmed mapping, props files and convert.json. Refused unless the current report validated this convert.json
 * and the entry converted cleanly. The fetched supplements reach fromProvider/ as staging, through stagedCopies.
 */
export function preprocessedFiles(proposalDir, location, { workArea, report = null, cache = {} }) {
  const shared = checkedConvert(proposalDir, workArea, report, cache);
  if (!shared.record) return { files: [], problems: [...shared.problems], provenance: null };
  const own = entryConvertProblems(workArea, location.entry, shared.record, shared.staging);
  const problems = [...shared.problems, ...own];
  const r = shared.record.entries?.[entryKey(location.entry)];
  const provenance = r ? { convert: shared.sha256, input: r.input?.sha256, mapping: r.mapping, ...(r.apiCommonData ? { apiCommonData: r.apiCommonData } : {}) } : null;
  if (problems.length) return { files: [], problems, provenance };
  const dir = entryDir(location.entry);
  return {
    files: under(r.outputs, `final/${dir}/`, workArea).sort(byPath),
    workspace: [...under(r.outputs, `workspace/${dir}/`, workArea), { path: 'convert.json', from: convertJsonPath(workArea) }].sort(byPath),
    problems,
    provenance
  };
}

/** prepare-delivery: input/ holds what the manifest stages, as fetch checked it. */
export function stagedCopies(workArea) {
  const path = join(workArea, 'fetch.json');
  if (!existsSync(path)) return [];
  const { files = [] } = JSON.parse(readFileSync(path, 'utf-8'));
  return files.map((f) => ({ path: f.path, sha256: f.sha256, from: join(workArea, 'input', f.path) }));
}

/** A proteomics proposal stages its supplements, each with the sha256 fetch and delivery check against. */
export function stagingProblems(proposalDir) {
  const { staging = [] } = loadManifest(proposalDir);
  if (!staging.length) return ['manifest "staging" lists no files; a proteomics proposal stages its supplementary files'];
  return staging.filter((s) => !s.sha256).map((s) => `manifest "staging" records no sha256 for ${s.path}, so the staged file cannot be checked`);
}
