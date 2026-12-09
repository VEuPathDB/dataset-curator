import { mkdirSync, writeFileSync, readFileSync, cpSync, rmSync, renameSync, existsSync, readdirSync, symlinkSync, lstatSync, copyFileSync, statSync, unlinkSync, rmdirSync, constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname, relative, normalize, isAbsolute } from 'node:path';
import { sha256File } from './file-hash.js';
import { fromProviderOf } from './artifacts.js';
import { DELIVERY_RECORD } from './validation-workspace.js';
import { shellQuote } from './remote.js';

// Versions delivery.json; the ticket's delivery comment has its own version in validation.js.
export const DELIVERY_SCHEMA_VERSION = 2;
const WORKSPACE = 'workspace';

const workspaceOf = (finalRelative) => join(dirname(finalRelative), WORKSPACE);

/** Every regular file under dir, relative, except the record and anything in a workspace/; symlinks are not followed. */
function filesUnder(dir, finals, at = '') {
  const skip = new Set([DELIVERY_RECORD, ...finals.map(workspaceOf)]);
  return readdirSync(join(dir, at)).sort().flatMap((name) => {
    const rel = join(at, name);
    if (skip.has(rel)) return [];
    const st = lstatSync(join(dir, rel));
    if (st.isDirectory()) return filesUnder(dir, finals, rel);
    return st.isFile() ? [rel] : [];
  });
}

/** Moves each entry of from into to, copying where they are on different filesystems. */
function moveInto(from, to) {
  for (const name of readdirSync(from)) {
    try {
      renameSync(join(from, name), join(to, name));
    } catch (err) {
      if (err.code !== 'EXDEV') throw err;
      cpSync(join(from, name), join(to, name), { recursive: true, verbatimSymlinks: true });
    }
  }
}

const isRealDir = (path) => existsSync(path) && lstatSync(path).isDirectory();

/** Every workspace/ beside a final/ under dir, relative; common/ and symlinks are not followed. */
function workspacesUnder(dir, at = '') {
  const here = join(dir, at);
  if (!isRealDir(here)) return [];
  const names = readdirSync(here);
  const own = names.includes(WORKSPACE) && names.includes('final') && isRealDir(join(here, WORKSPACE)) && isRealDir(join(here, 'final'))
    ? [join(at, WORKSPACE)] : [];
  const deeper = names.filter((n) => n !== WORKSPACE && !(at === '' && n === 'common')).flatMap((n) => workspacesUnder(dir, join(at, n)));
  return [...own, ...deeper];
}

const isPlainRelative = (p) => typeof p === 'string' && p !== '' && !isAbsolute(p) && normalize(p) === p && p.split('/')[0] !== '..';
const sha256Of = (spec) => (Object.hasOwn(spec, 'text') ? createHash('sha256').update(spec.text).digest('hex') : sha256File(spec.from));
const NOT_A_FILE = 'not a regular file';

function lstatOrNull(abs) {
  try {
    return lstatSync(abs);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/** The first of path's parents under dir that exists but is not a real directory, as { abs, link }. */
function nonDirParent(dir, path) {
  const parts = path.split('/');
  for (let n = 1; n < parts.length; n++) {
    const abs = join(dir, ...parts.slice(0, n));
    const st = lstatOrNull(abs);
    if (!st) return null;
    if (!st.isDirectory()) return { abs, link: st.isSymbolicLink() };
  }
  return null;
}

const byHand = (abs) => new Error(`${abs} was edited or added by hand; rename it or move it out of workspace/, then re-run`);
const linked = (abs) => new Error(`${abs} is a link; prepare-delivery writes only into real directories — replace it with a real directory (moving its contents), then re-run`);

/** sha256 of the regular file at dir/path, null if absent, NOT_A_FILE otherwise; refuses a path reached through a link. */
function contentAt(dir, path) {
  const parent = nonDirParent(dir, path);
  if (parent) throw parent.link ? linked(parent.abs) : byHand(parent.abs);
  const st = lstatOrNull(join(dir, path));
  if (!st) return null;
  return st.isFile() ? sha256File(join(dir, path)) : NOT_A_FILE;
}

/** The previous run's workspace files as { path: sha256 }; a record without a workspace list wrote none. */
function previousWorkspace(dir) {
  const path = join(dir, DELIVERY_RECORD);
  if (!existsSync(path)) return {};
  let record;
  try { record = JSON.parse(readFileSync(path, 'utf-8')); }
  catch (e) { throw new Error(`${path} is not valid JSON: ${e.message}; without it the pipeline's workspace/ files cannot be told from a person's; restore or remove it, then re-run`); }
  return Object.fromEntries((Array.isArray(record?.workspace) ? record.workspace : []).filter((f) => isPlainRelative(f?.path)).map((f) => [f.path, f.sha256]));
}

/** True if anything but an empty directory or a path in ours is under dir/at; links are not followed. */
function holdsOthers(dir, at, ours) {
  return readdirSync(join(dir, at)).some((name) => {
    const rel = join(at, name);
    return lstatSync(join(dir, rel)).isDirectory() ? holdsOthers(dir, rel, ours) : !ours.has(rel);
  });
}

/** Removes the empty directories under abs, then abs itself if empty; never a file. */
function pruneEmpty(abs) {
  for (const name of readdirSync(abs)) {
    if (lstatSync(join(abs, name)).isDirectory()) pruneEmpty(join(abs, name));
  }
  try { rmdirSync(abs); } catch (err) { if (err.code !== 'ENOTEMPTY' && err.code !== 'EEXIST') throw err; }
}

function abandonedError(dir, ws, workspaces) {
  const organism = ws.split('/').slice(0, 2).join('/');
  const same = workspaces.find((w) => w.split('/').slice(0, 2).join('/') === organism) ?? (workspaces.length === 1 ? workspaces[0] : null);
  const target = same ? join(dir, same) : 'the new workspace/';
  return new Error(`${join(dir, ws)} holds preprocessing output but this delivery no longer uses that path; move it to ${target} or remove it, then re-run`);
}

/**
 * What writeDeliveryTree will do to the workspace/ directories, refusing before anything is written
 * whatever a person may have added or edited. A file already holding what this run writes is
 * accepted whatever the previous record says, so a re-run after a crash mid-update goes through.
 */
function planDelivery({ dir, finals, workspace }) {
  for (const leftover of [`${dir}.next`, `${dir}.old`]) {
    if (existsSync(leftover)) {
      throw new Error(`${leftover} is left from an interrupted delivery and may hold a workspace/; move any workspace/ back into ${dir} by hand, then remove it`);
    }
  }
  const workspaces = finals.map(workspaceOf);
  const rootOf = (path) => workspaces.find((w) => path.startsWith(`${w}/`));
  for (const path of Object.keys(workspace)) {
    if (!isPlainRelative(path) || !rootOf(path)) throw new Error(`Workspace file ${path} is not inside a workspace/ of this delivery`);
  }
  const kept = workspaces.filter((ws) => existsSync(join(dir, ws)));
  const prev = previousWorkspace(dir);
  const sha = {};
  const write = [];
  for (const [path, spec] of Object.entries(workspace)) {
    sha[path] = sha256Of(spec);
    const now = contentAt(dir, path);
    if (now === sha[path]) continue;
    if (now !== null && now !== prev[path]) throw byHand(join(dir, path));
    if (kept.includes(rootOf(path)) && lstatOrNull(join(dir, `${path}.part`))) {
      throw new Error(`${join(dir, path)}.part is left from an interrupted delivery or was added by hand; if it is yours, rename or move it; if it is left from an interrupted delivery, remove it; then re-run`);
    }
    write.push(path);
  }
  const remove = [];
  for (const [path, was] of Object.entries(prev)) {
    if (Object.hasOwn(workspace, path)) continue;
    const now = contentAt(dir, path);
    if (now === null) continue;
    if (now !== was) throw byHand(join(dir, path));
    remove.push(path);
  }
  const ours = new Set(remove);
  const abandoned = workspacesUnder(dir).filter((ws) => !workspaces.includes(ws));
  for (const ws of abandoned) {
    if (holdsOthers(dir, ws, ours)) throw abandonedError(dir, ws, workspaces);
  }
  return { workspaces, rootOf, kept, sha, write, remove, abandoned };
}

/**
 * Refuses what writeDeliveryTree would refuse, before anything is written:
 * leftovers of an interrupted run, a workspace/ file a person added or edited
 * where this run writes or removes, or a workspace/ the new finals would leave
 * behind holding anything but the previous run's own files.
 */
export function assertDeliverable({ dir, finals, workspace = {} }) {
  planDelivery({ dir, finals, workspace });
}

/** Writes spec ({ text } or { from }) to a new file at to; never replaces one. */
function place(spec, to) {
  mkdirSync(dirname(to), { recursive: true });
  if (Object.hasOwn(spec, 'text')) writeFileSync(to, spec.text, { flag: 'wx' });
  else copyFileSync(spec.from, to, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
}

/** Copies a workspace file to <file>.part beside it, then renames it over the file. */
function replaceInPlace(spec, to) {
  const part = `${to}.part`;
  try {
    place(spec, part);
  } catch (err) {
    if (err.code !== 'EEXIST') rmSync(part, { force: true });
    throw err;
  }
  renameSync(part, to);
}

/** Removes dir/path, then its parents up to root that it left empty. */
function removeTracked(dir, path, root) {
  unlinkSync(join(dir, path));
  for (let at = dirname(path); at !== root && at.startsWith(`${root}/`); at = dirname(at)) {
    try { rmdirSync(join(dir, at)); } catch (err) { if (err.code === 'ENOTEMPTY' || err.code === 'EEXIST') return; throw err; }
  }
}

/**
 * A fromProvider path must not land on the proposal copy or a staging file;
 * returns what it would collide with, or null.
 */
function providedCollision(path, proposalId, stagingDir) {
  if (path.split('/')[0] === proposalId) return `the proposal copied to fromProvider/${proposalId}/`;
  if (!stagingDir) return null;
  const parts = path.split('/');
  for (let n = 1; n <= parts.length; n++) {
    const st = lstatOrNull(join(stagingDir, ...parts.slice(0, n)));
    if (!st) return null;
    if (n === parts.length || !st.isDirectory()) return `the staged ${join(stagingDir, ...parts.slice(0, n))}`;
  }
  return null;
}

/**
 * Builds the delivery tree beside dir and swaps it in, carrying over each
 * workspace/. Leftovers of an interrupted run are refused, never deleted,
 * since they may hold a workspace/. files maps paths
 * relative to @@manualDeliveryDir@@ to text; sources maps such paths to absolute
 * files, copied (reflinked where the filesystem allows). The first final's fromProvider
 * holds the proposal (as <proposalId>/) and the staging files, moved out of
 * stagingDir; the others link to it. provided maps paths relative to that fromProvider to
 * absolute files, copied there too. workspace maps delivery paths inside a workspace/ to
 * { from } or { text }: kept workspaces are updated in place before .next is built, replacing
 * and removing only the previous run's unedited files (see planDelivery); new ones are filled in .next.
 * Writes record plus the file and workspace lists as delivery.json. Returns { record, written, removed }:
 * that record, and the workspace files this run wrote and removed, as delivery paths.
 */
export function writeDeliveryTree({ dir, finals, files, sources = {}, provided = {}, workspace = {}, proposalDir, proposalId, stagingDir, record }) {
  const both = Object.keys(sources).filter((p) => Object.hasOwn(files, p));
  if (both.length) throw new Error(`Delivery paths given both as text and as a source file: ${both.join(', ')}`);
  const [home, ...others] = finals.map(fromProviderOf);
  for (const path of Object.keys(provided)) {
    if (!isPlainRelative(path)) throw new Error(`fromProvider/${path} is not a plain relative path`);
    const given = join(home, path);
    const clash = Object.hasOwn(files, given) || Object.hasOwn(sources, given) ? `another delivery file at ${given}` : providedCollision(path, proposalId, stagingDir);
    if (clash) throw new Error(`fromProvider/${path} would collide with ${clash}; a provider file must not share a path with the proposal copy or a staged file: rename or drop one, then re-run`);
  }
  const next = `${dir}.next`;
  const old = `${dir}.old`;
  const plan = planDelivery({ dir, finals, workspace });
  const { workspaces, rootOf, kept } = plan;
  const inKept = (path) => kept.includes(rootOf(path));
  const updatedInPlace = plan.remove.length > 0 || plan.write.some(inKept);
  for (const path of plan.write.filter(inKept)) replaceInPlace(workspace[path], join(dir, path));
  for (const path of plan.remove.filter(inKept)) removeTracked(dir, path, rootOf(path));
  for (const ws of plan.abandoned) {
    for (const path of plan.remove.filter((p) => p.startsWith(`${ws}/`))) unlinkSync(join(dir, path));
    pruneEmpty(join(dir, ws));
    if (existsSync(join(dir, ws))) throw abandonedError(dir, ws, workspaces);
  }
  let full;
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(next, path)), { recursive: true });
      writeFileSync(join(next, path), text);
    }
    for (const [path, from] of Object.entries(sources)) {
      mkdirSync(dirname(join(next, path)), { recursive: true });
      copyFileSync(from, join(next, path), constants.COPYFILE_FICLONE);
    }
    cpSync(proposalDir, join(next, home, proposalId), { recursive: true, verbatimSymlinks: true });
    if (stagingDir) moveInto(stagingDir, join(next, home));
    for (const [path, from] of Object.entries(provided)) place({ from }, join(next, home, path));
    for (const link of others) {
      mkdirSync(dirname(join(next, link)), { recursive: true });
      symlinkSync(relative(dirname(join(next, link)), join(next, home)), join(next, link));
    }
    for (const ws of workspaces.filter((w) => !kept.includes(w))) mkdirSync(join(next, ws), { recursive: true });
    for (const path of plan.write.filter((p) => !inKept(p))) place(workspace[path], join(next, path));
    full = {
      ...record,
      files: filesUnder(next, finals).map((path) => ({ path, sha256: sha256File(join(next, path)) })),
      workspace: Object.keys(workspace).sort().map((path) => ({ path, sha256: plan.sha[path] }))
    };
    writeFileSync(join(next, DELIVERY_RECORD), JSON.stringify(full, null, 2) + '\n');
  } catch (err) {
    rmSync(next, { recursive: true, force: true });
    if (!updatedInPlace) throw err;
    throw new Error(`Building ${next} failed after workspace/ files in ${dir} were already updated in place: ${err.message}; fix the cause, then re-run prepare-delivery before copying the delivery to the server`, { cause: err });
  }
  mkdirSync(dirname(dir), { recursive: true });
  if (existsSync(dir)) renameSync(dir, old);
  renameSync(next, dir);
  for (const ws of kept) renameSync(join(old, ws), join(dir, ws));
  rmSync(old, { recursive: true, force: true });
  return { record: full, written: [...plan.write].sort(), removed: [...plan.remove].sort() };
}

/** The copy a person runs; prepare-delivery prints it and mark-ready posts it. */
export function deliveryHandoff({ dir, manualDelivery }) {
  return [
    'Copy the delivery to the server; -l keeps the fromProvider links; permissions and directory times on the server are left alone:',
    `  rsync -rlt --omit-dir-times --exclude ${DELIVERY_RECORD} ${shellQuote(`${dir}/`)} ${manualDelivery.host}:${shellQuote(`${manualDelivery.root}/`)}`
  ].join('\n');
}

/**
 * What the planned delivery lacks for its entries: each entry's directory must hold a file, and an entry
 * whose class reads one file needs it non-empty. locations come from entryDeliveries; files maps paths to text;
 * sources maps delivery paths to absolute files.
 */
export function deliveryProblems(locations, files, sources = {}) {
  const paths = [...Object.keys(files), ...Object.keys(sources)];
  const present = (p) => Boolean(files[p]) || (Object.hasOwn(sources, p) && existsSync(sources[p]) && statSync(sources[p]).size > 0);
  return locations.flatMap(({ label, relative: dir, file }) => {
    if (file) return present(join(dir, file)) ? [] : [`${label}: ${join(dir, file)} is missing or empty`];
    return paths.some((p) => p.startsWith(`${dir}/`)) ? [] : [`${label}: ${dir}/ is missing`];
  });
}
