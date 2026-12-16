import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { urlFileName } from '../../lib/manifest.js';
import { PipelineError, readJson, readText, sha256, sha256File, workPaths, writeJsonAtomic } from '../workdir.js';

export const NCBI_FTP = 'https://ftp.ncbi.nlm.nih.gov/genomes/all';
const ACCESSION = /^(GC[AF])_(\d{3})(\d{3})(\d{3})\.\d+$/;
const SAFE_NAME = /^[\w.-]+$/;
const RETRY = 'retry fetch; check the network and NCBI status';
const FILES = { gff: '_genomic.gff.gz', fasta: '_genomic.fna.gz', report: '_assembly_report.txt', protein: '_protein.faa.gz' };
const OPTIONAL = new Set(['protein']);

export function assemblyDirUrl(accession) {
  const m = accession.match(ACCESSION);
  if (!m) throw new PipelineError('fetch', accession, 'is not an NCBI assembly accession (GCA_ or GCF_ plus nine digits and a version)', 'pass an accession like GCA_000091225.2');
  return `${NCBI_FTP}/${m[1]}/${m[2]}/${m[3]}/${m[4]}/`;
}

// Some hosts (Zenodo) refuse requests without a User-Agent of their own.
const USER_AGENT = 'dataset-curator-genome-pipeline';

export async function defaultFetchBytes(url) {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function download(fetchBytes, url) {
  try {
    return await fetchBytes(url);
  } catch (e) {
    if (e instanceof PipelineError) throw e;
    throw new PipelineError('fetch', url, `download failed: ${e.message}`, RETRY);
  }
}

async function assemblyDir(accession, dirUrl, fetchBytes) {
  const listing = await download(fetchBytes, dirUrl);
  const names = listing
    ? [...listing.toString('utf-8').matchAll(/href="([^"]+?)\/?"/g)].map(([, n]) => n).filter((n) => n.startsWith(`${accession}_`))
    : [];
  if (names.length === 0) throw new PipelineError('fetch', dirUrl, `lists no assembly directory for ${accession}`, 'check the accession, including its version');
  if (names.length > 1) throw new PipelineError('fetch', dirUrl, `lists more than one assembly directory for ${accession}: ${names.join(', ')}`, 'report this; the accession should name one assembly');
  if (!SAFE_NAME.test(names[0])) throw new PipelineError('fetch', dirUrl, `lists an unusable assembly directory name "${names[0]}"`, 'report this; names are limited to letters, digits, _, . and -');
  return names[0];
}

const isGzip = (body) => body.length >= 2 && body[0] === 0x1f && body[1] === 0x8b;

const REMOTE = /^[^/]*:/;
const SOURCE_FORM = /^(?:https?:\/\/\S+|(?:[\w.-]+:)?\/\S*)$/;

const FRESH = 'start a fresh --workDir for another annotation';

function md5Of(path) {
  return createHash('md5').update(readFileSync(path)).digest('hex');
}

/** `{ <file name>: md5 }` from an md5sum-style file; paths keep only their base name. */
export function readChecksums(path) {
  if (!existsSync(path)) throw new PipelineError('fetch', path, 'is missing', 'pass the MD5SUMS file that came with the provider files');
  const sums = {};
  for (const line of readText(path).split(/\r?\n/)) {
    const m = line.match(/^([0-9a-f]{32})\s+\*?(.+)$/i);
    if (m) sums[basename(m[2].trim())] = m[1].toLowerCase();
  }
  return sums;
}

const isUrl = (path) => /^https:\/\//.test(path ?? '');
const looksLikeHtml = (body) => /^\s*<(?:!doctype html|html)/i.test(body.subarray(0, 256).toString('utf-8'));

/**
 * Downloads a provider file into fetch/ under its URL's file name and returns the local path; a re-run whose record
 * names the same URL and whose local copy still matches keeps that copy without downloading again.
 */
async function downloadProviderFile({ role, url, fetchDir, fetchBytes, previous, reserved }) {
  const name = urlFileName(url);
  if (!SAFE_NAME.test(name)) throw new PipelineError('fetch', url, `ends in an unusable file name "${name}"`, 'use the URL of the file itself; names are limited to letters, digits, _, . and -');
  if (reserved.has(name)) throw new PipelineError('fetch', url, `has the name of an NCBI file (${name})`, 'report this to the curator');
  const local = join(fetchDir, name);
  const recorded = previous?.files?.[role];
  if (recorded?.url === url && existsSync(local) && sha256File(local) === recorded.sha256) return local;
  const body = await download(fetchBytes, url);
  if (!body) throw new PipelineError('fetch', url, 'is not found (HTTP 404)', 'check the URL with the curator; the proposal must name the file itself');
  if (!body.length || looksLikeHtml(body)) {
    throw new PipelineError('fetch', url, 'returned an HTML page or nothing, not the file', 'use the direct download URL of the file, not its landing page');
  }
  if (existsSync(local) && sha256File(local) !== sha256(body)) {
    throw new PipelineError('fetch', local, 'already exists with other content', `delete ${local} and run fetch again`);
  }
  writeFileSync(`${local}.part`, body);
  renameSync(`${local}.part`, local);
  return local;
}

/** Puts a local provider file into fetch/ (or adopts one already there) and records where it came from. */
function placeProviderFile({ role, path, source, url = null, fetchDir, checksums, previous, reserved }) {
  if (REMOTE.test(path)) {
    throw new PipelineError('fetch', path, 'is a remote path; fetch reads local files only', `copy it here with rsync (rsync -av ${path} ${fetchDir}/), then pass --providerGff ${join(fetchDir, basename(path.replace(REMOTE, '')))}`);
  }
  const from = resolve(path);
  if (!existsSync(from)) throw new PipelineError('fetch', from, 'is missing', 'check the path, or copy the provider file here first');
  const name = basename(from);
  if (!SAFE_NAME.test(name)) throw new PipelineError('fetch', from, `has an unusable file name "${name}"`, 'rename it; names are limited to letters, digits, _, . and -');
  if (reserved.has(name)) throw new PipelineError('fetch', from, `has the name of an NCBI file (${name})`, 'rename the provider file');
  const local = join(fetchDir, name);
  const digest = sha256File(from);
  if (checksums) {
    const expected = checksums[name];
    if (!expected) throw new PipelineError('fetch', name, 'is not listed in the checksums file', 'pass the checksums file that lists it, or leave --providerChecksums out');
    const actual = md5Of(from);
    if (actual !== expected) throw new PipelineError('fetch', from, `md5 ${actual} differs from the checksums file's ${expected}`, 'copy the provider file again');
  }
  const recorded = previous?.files?.[role];
  if (recorded && (recorded.origin !== 'provider' || recorded.sha256 !== digest || recorded.name !== name)) {
    throw new PipelineError('fetch', name, `differs from the ${role} fetch.json recorded (${recorded.origin ?? 'ncbi'} ${recorded.name}, sha256 ${recorded.sha256})`, FRESH);
  }
  if (resolve(dirname(from)) !== resolve(fetchDir)) {
    if (existsSync(local) && sha256File(local) !== digest) throw new PipelineError('fetch', local, 'already exists with other content', `delete ${local} and run fetch again`);
    if (!existsSync(local)) {
      copyFileSync(from, `${local}.part`);
      renameSync(`${local}.part`, local);
    }
  }
  const md5 = checksums || url ? md5Of(from) : recorded?.md5;
  return { name, origin: 'provider', source: source ?? recorded?.source ?? from, url, sha256: digest, ...(md5 ? { md5 } : {}) };
}

async function ncbiGffListed(fetchBytes, dirUrl, assembly) {
  const listing = await download(fetchBytes, `${dirUrl}${assembly}/`);
  return listing ? listing.toString('utf-8').includes(`${assembly}${FILES.gff}`) : false;
}

/**
 * Downloads into fetch/; a re-run keeps local files and the first record, adds roles it lacks, and refuses drift.
 * With `provider.gff` the annotation is the provider's: NCBI gives the sequence and report, and fetch.json records the
 * provider file's source and sha256 (annotationSource "provider").
 */
export async function runFetch({ workDir, accession, provider = null, fetchBytes = defaultFetchBytes, now = () => new Date().toISOString() }) {
  const p = workPaths(workDir);
  const previous = existsSync(p.fetchJson) ? readJson(p.fetchJson, 'fetch', 'delete fetch/fetch.json and run fetch again') : null;
  if (previous && previous.accession !== accession) {
    throw new PipelineError('fetch', p.fetchJson, `holds ${previous.accession}, not ${accession}`, 'use a fresh --workDir for another assembly');
  }
  const source = provider?.gff ? 'provider' : 'genbank';
  if (!provider?.gff && provider && Object.values(provider).some(Boolean)) {
    throw new PipelineError('fetch', '--providerGff', 'is required with the other --provider options', 'pass --providerGff <the provider GFF>');
  }
  if (isUrl(provider?.gff) && provider.source !== undefined && provider.source !== null && provider.source !== provider.gff) {
    throw new PipelineError('fetch', '--providerSource', `is "${provider.source}", but --providerGff downloads from ${provider.gff}`, 'leave --providerSource out; a downloaded file\'s source is its URL');
  }
  if (provider?.gff && !isUrl(provider.gff) && !SOURCE_FORM.test(provider.source ?? '')) {
    throw new PipelineError('fetch', '--providerSource', `must be host:/absolute/path, /absolute/path or an http(s) URL, not "${provider.source ?? ''}"`, 'pass where the data loader copied the file from');
  }
  if (provider?.gff && !(provider.name && provider.version)) {
    throw new PipelineError('fetch', '--providerGff', 'needs --providerName and --providerVersion', 'pass the annotation provider and version the proposal records (or the data loader gives)');
  }
  if (previous && annotationSourceOf(previous) !== source) {
    throw new PipelineError('fetch', p.fetchJson, `holds ${annotationSourceOf(previous)} annotation, not ${source}`, FRESH);
  }
  const dirUrl = assemblyDirUrl(accession);
  const assembly = await assemblyDir(accession, dirUrl, fetchBytes);
  mkdirSync(p.fetchDir, { recursive: true });
  const files = {};
  const extra = {};
  if (provider?.gff) {
    const checksums = provider.checksums ? readChecksums(provider.checksums) : null;
    const reserved = new Set(Object.values(FILES).map((suffix) => `${assembly}${suffix}`));
    const place = async (role, path, sourceText) => {
      if (!isUrl(path)) return placeProviderFile({ role, path, source: sourceText, fetchDir: p.fetchDir, checksums, previous, reserved });
      const local = await downloadProviderFile({ role, url: path, fetchDir: p.fetchDir, fetchBytes, previous, reserved });
      return placeProviderFile({ role, path: local, source: path, url: path, fetchDir: p.fetchDir, checksums, previous, reserved });
    };
    files.gff = await place('gff', provider.gff, provider.source);
    if (provider.protein) files.protein = await place('protein', provider.protein, null);
    extra.annotation = { source: 'provider', provider: provider.name, version: provider.version };
    if (previous && (previous.annotation.provider !== provider.name || previous.annotation.version !== provider.version)) {
      throw new PipelineError('fetch', p.fetchJson, `records provider ${previous.annotation.provider} ${previous.annotation.version}, not ${provider.name} ${provider.version}`, FRESH);
    }
    if (await ncbiGffListed(fetchBytes, dirUrl, assembly)) extra.ncbiGffIgnored = `${dirUrl}${assembly}/${assembly}${FILES.gff}`;
  }
  for (const [role, suffix] of Object.entries(FILES)) {
    if (files[role] !== undefined || (role === 'gff' && provider?.gff)) continue;
    if (previous?.files?.[role]?.origin === 'provider') {
      throw new PipelineError('fetch', previous.files[role].name, `is the provider's ${role} in fetch.json, and this run names none`, `pass --provider${role === 'protein' ? 'Protein' : 'Gff'} ${previous.files[role].name} again`);
    }
    const name = `${assembly}${suffix}`;
    const url = `${dirUrl}${assembly}/${name}`;
    const local = join(p.fetchDir, name);
    const body = await download(fetchBytes, url);
    if (!body && role === 'gff') throw new PipelineError('fetch', url, `${accession} has no annotation GFF`, 'this pipeline needs an annotated assembly; check for an annotated GCF_ (RefSeq) or newer GCA_ version');
    if (!body && !OPTIONAL.has(role)) throw new PipelineError('fetch', url, 'is missing on NCBI', 'check the accession');
    if (body && suffix.endsWith('.gz') && !isGzip(body)) throw new PipelineError('fetch', url, 'is empty or not a gzip file', RETRY);
    const digest = body ? sha256(body) : null;
    const recorded = previous?.files?.[role]?.sha256 ?? null;
    if (Object.hasOwn(previous?.files ?? {}, role) && recorded !== digest) {
      throw new PipelineError('fetch', name, `NCBI's copy changed since ${previous.fetchedAt} (sha256 ${recorded ?? 'none'} → ${digest ?? 'none'})`, 'start a fresh --workDir to build from the new version');
    }
    if (!body) {
      files[role] = null;
      continue;
    }
    if (!existsSync(local)) {
      writeFileSync(`${local}.part`, body);
      renameSync(`${local}.part`, local);
    } else if (sha256File(local) !== digest) throw new PipelineError('fetch', local, 'differs from NCBI\'s copy', `delete ${local} and run fetch again`);
    files[role] = { name, url, sha256: digest };
  }
  const ordered = Object.fromEntries(Object.keys(FILES).map((role) => [role, files[role]]));
  const providerFiles = Object.fromEntries(Object.entries(files).filter(([, f]) => f?.origin === 'provider'));
  const record = previous
    ? { ...previous, files: { ...ordered, ...previous.files, ...providerFiles } }
    : { accession, assembly, fetchedAt: now(), ...extra, files: ordered };
  writeJsonAtomic(p.fetchJson, record);
  return record;
}

function recordProblems(record) {
  const isFile = (f) => typeof f?.name === 'string' && SAFE_NAME.test(f.name) && typeof f.sha256 === 'string';
  const isValid = (role, f) => isFile(f) || (OPTIONAL.has(role) && (f ?? null) === null);
  return [
    ...(typeof record?.accession === 'string' ? [] : ['accession']),
    ...Object.keys(FILES).filter((role) => !isValid(role, record?.files?.[role])).map((role) => `files.${role} name and sha256`)
  ];
}

/** `provider` when fetch took the annotation from the provider, else `genbank` (records before provider support). */
export const annotationSourceOf = (record) => record?.annotation?.source ?? 'genbank';

export const PROTEIN_UNKNOWN = 'fetch.json predates the protein file, so none was looked for; next: run fetch again to look for a protein file';

/** The fetch record and local paths, after checking every file against its sha256. A record older than the protein role gives `proteinUnknown`. */
export function verifyFetch(workDir, command) {
  const p = workPaths(workDir);
  const record = readJson(p.fetchJson, command, 'run fetch <assemblyAccession> first');
  const problems = recordProblems(record);
  if (problems.length) throw new PipelineError(command, p.fetchJson, `is incomplete: no ${problems.join(', ')}`, 'delete fetch/fetch.json and run fetch again');
  const paths = { protein: null };
  for (const [role, file] of Object.entries(record.files)) {
    if (file === null) continue;
    const path = join(p.fetchDir, file.name);
    if (!existsSync(path)) throw new PipelineError(command, path, 'is missing', 'run fetch again');
    if (sha256File(path) !== file.sha256) throw new PipelineError(command, path, 'does not match fetch/fetch.json', 'delete it and run fetch again');
    paths[role] = path;
  }
  return { record, paths, proteinUnknown: !Object.hasOwn(record.files, 'protein') };
}
