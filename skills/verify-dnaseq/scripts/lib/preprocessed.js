import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, sep } from 'node:path';

const isInside = (path, root) => path === root || path.startsWith(root + sep);

function checkSource(from, where, root, workArea) {
  if (typeof from !== 'string' || !isAbsolute(from)) return { problem: `${where}: \`from\` must be an absolute path` };
  let real;
  try { real = realpathSync(from); } catch { return { problem: `${where}: ${from} does not exist` }; }
  if (!isInside(real, root)) return { problem: `${where}: ${from} is outside the work area ${workArea}` };
  if (!statSync(real).isFile()) return { problem: `${where}: ${from} is not a regular file` };
  return { real };
}

// One entry of a hook's list: a clean relative path and either a real source in the work area or,
// where allowed, text. Returns { problem } or { clean, real } or { clean, text }.
function checkEntry({ path, from, text }, label, root, workArea, allowText = false) {
  const where = `${label}: ${path}`;
  const clean = typeof path === 'string' && path ? normalize(path) : '';
  if (!clean || clean === '.' || clean.endsWith(sep) || isAbsolute(clean) || clean.split(sep).includes('..')) {
    return { problem: `${where} is not a relative path inside the delivery directory` };
  }
  if (allowText && typeof text === 'string') return { clean, text };
  if (allowText && from === undefined) return { problem: `${where}: needs \`from\` or \`text\`` };
  const { problem, real } = checkSource(from, where, root, workArea);
  return problem ? { problem } : { clean, real };
}

const clashing = (at, taken) => taken.map(normalize).find((o) => o.startsWith(at + sep) || at.startsWith(o + sep));

/**
 * Asks the type for each location's files from the work area and checks them: paths relative
 * to the delivery directory without '..', sources that are regular files inside the work area
 * once symlinks resolve, and no delivery path given twice or also rendered as text.
 * The same checks apply to fromProvider (relative to the home fromProvider/, the same path from
 * several locations only with the same source) and workspace (beside each final/, from or text).
 * report is the verification report prepare-delivery checked, handed to the type with a cache for this call;
 * a problem several locations report is named once, under the first.
 * Returns { sources: { deliveryPath: realSource }, fromProvider: { homePath: realSource },
 * workspace: { deliveryPath: { from } | { text } }, provenance: { deliveryDir: object } }.
 */
export function collectPreprocessed({ datasetType, proposalDir, proposalId, locations, workArea, rendered = {}, report = null }) {
  let link = false;
  try { link = lstatSync(workArea).isSymbolicLink(); } catch { link = false; }
  if (link) throw new Error(`The preprocessing work area ${workArea} is a symbolic link; preprocess in the directory itself, not a link to it`);
  if (!existsSync(workArea) || !statSync(workArea).isDirectory()) throw new Error(`No preprocessing work area for ${proposalId} at ${workArea}; run preprocessing there first`);
  const root = realpathSync(workArea);
  const sources = {};
  const fromProvider = {};
  const workspace = {};
  const provenance = {};
  const problems = [];
  const seen = new Set();
  const cache = {};
  for (const location of locations) {
    const { files = [], fromProvider: provided = [], workspace: worked = [], problems: own = [], provenance: summary = null } =
      datasetType.preprocessedFiles(proposalDir, location, { workArea, report, cache });
    for (const p of own.filter((p) => !seen.has(p))) {
      seen.add(p);
      problems.push(`${location.label}: ${p}`);
    }
    if (summary !== null) provenance[location.relative] = summary;
    for (const file of files) {
      const { problem, clean, real } = checkEntry(file, location.label, root, workArea);
      if (problem) { problems.push(problem); continue; }
      const where = `${location.label}: ${file.path}`;
      const at = join(location.relative, clean);
      if (Object.hasOwn(sources, at) || Object.hasOwn(rendered, at)) { problems.push(`${where}: ${at} is delivered twice`); continue; }
      const other = clashing(at, [...Object.keys(sources), ...Object.keys(rendered)]);
      if (other) { problems.push(`${where}: ${at} clashes with ${other}`); continue; }
      sources[at] = real;
    }
    for (const file of provided) {
      const { problem, clean, real } = checkEntry(file, location.label, root, workArea);
      if (problem) { problems.push(problem); continue; }
      const where = `${location.label}: ${file.path}`;
      if (Object.hasOwn(fromProvider, clean)) {
        if (fromProvider[clean] !== real) problems.push(`${where}: ${clean} is given two different sources, ${fromProvider[clean]} and ${real}; give each provider file one source`);
        continue;
      }
      const other = clashing(clean, Object.keys(fromProvider));
      if (other) { problems.push(`${where}: ${clean} clashes with ${other}`); continue; }
      fromProvider[clean] = real;
    }
    const here = join(dirname(location.relative), 'workspace');
    for (const file of worked) {
      const { problem, clean, real, text } = checkEntry(file, location.label, root, workArea, true);
      if (problem) { problems.push(problem); continue; }
      const where = `${location.label}: ${file.path}`;
      const at = join(here, clean);
      if (Object.hasOwn(workspace, at)) { problems.push(`${where}: ${at} is delivered twice`); continue; }
      const other = clashing(at, Object.keys(workspace));
      if (other) { problems.push(`${where}: ${at} clashes with ${other}`); continue; }
      workspace[at] = real === undefined ? { text } : { from: real };
    }
  }
  if (problems.length) throw new Error(`${proposalId}: the preprocessing work area cannot be delivered:\n  - ${problems.join('\n  - ')}`);
  return { sources, fromProvider, workspace, provenance };
}
