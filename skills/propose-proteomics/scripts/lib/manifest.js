import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { TICKET_SYSTEMS } from './config.js';
import { ORGANISM_RULES } from '../dataset-types/organism-rules.js';

export const ABBREV_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const SHAPE_RULE = 'letters, digits, ".", "_" or "-", starting with a letter or digit';
const ACCESSION_SHAPE = /^[A-Za-z0-9_.]+$/;

export const MANIFEST_FILENAME = 'manifest.json';
export const PROPOSALS_DIR = 'Proposals';
export const proposalRelativePath = (proposalId) => `${PROPOSALS_DIR}/${proposalId}`;
export const proposalBranch = (proposalId) => `proposal/${proposalId}`;
export const manifestRelativePath = (proposalId) => `${proposalRelativePath(proposalId)}/${MANIFEST_FILENAME}`;
/** The id of a proposal whose accession another dataset type's proposal already has. */
export const siblingProposalId = (accession, datasetType) => `${accession}_${datasetType}`;
export const isProposalIdFor = (proposalId, m) => proposalId === m.accession || proposalId === siblingProposalId(m.accession, m.datasetType);
/** Names the proposal a lifecycle step acts on, so a sibling passed by mistake shows before anything changes. */
export const announce = (proposalId, manifest, log = (m) => console.error(m)) => log(`Proposal: ${proposalId} (${manifest.datasetType})`);
export const SUPPORTED_SCHEMA_VERSIONS = [4];
export { TICKET_SYSTEMS };

const VALID_PROJECTS = JSON.parse(
  readFileSync(new URL('../../resources/valid-projects.json', import.meta.url), 'utf-8')
);

/** Every id a proposal is known by, the accession's own included, keyed by the archive that issued it. */
export const EXTERNAL_ID_PATTERNS = {
  bioproject: /^PRJ[DEN][A-Z]\d+$/,
  geo: /^GSE\d+$/
};

/** The external id kind an accession is, or undefined. */
export const externalIdKindOf = (id) =>
  Object.keys(EXTERNAL_ID_PATTERNS).find((k) => EXTERNAL_ID_PATTERNS[k].test(id));

/** ["geo=GSE1", ...] from the command line as { geo: 'GSE1' }; the accession's own id is added. */
export function parseExternalIds(pairs, accession) {
  const ids = {};
  for (const pair of pairs) {
    const [kind, id, ...rest] = pair.split('=');
    if (!id || rest.length) throw new Error(`--external-id must be kind=id, got "${pair}"`);
    if (kind in ids && ids[kind] !== id) throw new Error(`--external-id ${kind} is given twice`);
    ids[kind] = id;
  }
  const own = accession && externalIdKindOf(accession);
  if (own && !(own in ids)) ids[own] = accession;
  return ids;
}

function externalIdErrors(m) {
  const ids = m.externalIds;
  if (ids === undefined) return [];
  if (!ids || typeof ids !== 'object' || Array.isArray(ids)) return ['externalIds must be an object of kind: id'];
  const errors = [];
  for (const [kind, id] of Object.entries(ids)) {
    const pattern = EXTERNAL_ID_PATTERNS[kind];
    if (!pattern) errors.push(`externalIds.${kind} is not a known kind; expected one of ${Object.keys(EXTERNAL_ID_PATTERNS).join(', ')}`);
    else if (typeof id !== 'string' || !pattern.test(id)) errors.push(`externalIds.${kind} "${id}" is not a ${kind} accession`);
  }
  const own = typeof m.accession === 'string' && externalIdKindOf(m.accession);
  if (own && ids[own] !== m.accession) errors.push(`externalIds.${own} must be the accession "${m.accession}"`);
  return errors;
}

/** The accession and every external id, for matching one proposal against another. */
export const idsOf = (m) => [...new Set([m.accession, ...Object.values(m.externalIds ?? {})].filter((id) => typeof id === 'string'))];

export const unknownDatasetType = (datasetType) => `datasetType "${datasetType}" has no module in dataset-types/`;

export function datasetTypeExists(datasetType) {
  return typeof datasetType === 'string' && Object.hasOwn(ORGANISM_RULES, datasetType);
}

const LEGACY_ORGANISM_KEYS = ['organismAbbrev', 'referenceOrganismAbbrev', 'additionalOrganismAbbrevs'];
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Whether a dataset type introduces its organism ({ new: true, max }) or uses loaded ones ({ new: false }). */
export function organismRuleOf(datasetType) {
  if (!datasetTypeExists(datasetType)) throw new Error(unknownDatasetType(datasetType));
  return ORGANISM_RULES[datasetType];
}

const abbrevOf = (o) => o.organismAbbrev ?? o.proposedOrganismAbbrev;

/** The organisms a proposal touches, primary first: settled abbreviations where Phase 2 has set them. */
export const organismsOf = (m) => m.organisms.map(abbrevOf);

/** The organism entry a settled abbreviation names (a proposed one, before settlement). */
function organismEntry(m, organism) {
  const o = m.organisms.find((x) => abbrevOf(x) === organism);
  if (!o) throw new Error(`${organism} is not an organism of ${m.accession}`);
  return o;
}

/** The project of an organism, by its settled abbreviation (proposed, before settlement). */
export const projectOf = (m, organism) => organismEntry(m, organism).project;
/** The abbreviation Phase 1 proposed for an organism, given its settled one. */
export const proposedAbbrevOf = (m, organism) => organismEntry(m, organism).proposedOrganismAbbrev;
/** The project whose presenter file holds the proposal's presenter: the first organism's. */
export const homeProject = (m) => m.organisms[0].project;
/** Every project the proposal touches, once each, home first. */
export const projectsOf = (m) => [...new Set(m.organisms.map((o) => o.project))];

export const namesGenusAndSpecies = (species) => typeof species === 'string' && /^\S+\s+\S+/.test(species.trim());

const ENTRY_KEYS = ['proposedOrganismAbbrev', 'source', 'organismAbbrev', 'project'];
const GENOME_ORGANISM_KEYS = ['species', 'strain', 'ncbiTaxonId'];

function organismEntryErrors(o, at, rule, datasetType, settled, unplacedOk) {
  if (!isObject(o)) return [`${at} must be an object`];
  const known = [...ENTRY_KEYS, ...GENOME_ORGANISM_KEYS];
  const errors = Object.keys(o).filter((k) => !known.includes(k)).map((k) => `${at}.${k} is not an organism field`);
  if (o.organismAbbrev !== undefined && !settled) errors.push(`${at}.organismAbbrev is set only by Phase 2 settlement`);
  if (!(unplacedOk && o.project === undefined) && !VALID_PROJECTS.includes(o.project)) errors.push(`${at}.project "${o.project}" is not valid; expected one of ${VALID_PROJECTS.join(', ')}`);
  for (const k of ['proposedOrganismAbbrev', 'organismAbbrev']) {
    if (k === 'organismAbbrev' && (o[k] === undefined || !settled)) continue;
    if (typeof o[k] !== 'string' || !ABBREV_SHAPE.test(o[k])) errors.push(`${at}.${k} must be ${SHAPE_RULE}`);
  }
  if (rule.new) {
    if (o.source !== 'new') errors.push(`${at}.source must be "new" for ${datasetType}`);
    if (!namesGenusAndSpecies(o.species)) errors.push(`${at}.species must name a genus and species`);
    if (typeof o.strain !== 'string') errors.push(`${at}.strain must be a string, empty when the organism has none`);
    if (o.ncbiTaxonId !== undefined && (typeof o.ncbiTaxonId !== 'string' || !/^\d+$/.test(o.ncbiTaxonId))) {
      errors.push(`${at}.ncbiTaxonId must be a string of digits`);
    }
    return errors;
  }
  const linked = isObject(o.source) && typeof o.source.proposal === 'string' && ACCESSION_SHAPE.test(o.source.proposal);
  if (o.source !== 'loaded' && !linked) errors.push(`${at}.source must be "loaded" or { "proposal": "<genome accession>" }`);
  if (isObject(o.source)) {
    for (const k of Object.keys(o.source).filter((k) => k !== 'proposal')) errors.push(`${at}.source.${k} is not a source field`);
  }
  for (const k of GENOME_ORGANISM_KEYS) {
    if (o[k] !== undefined) errors.push(`${at}.${k} belongs to genome proposals`);
  }
  return errors;
}

function organismErrors(m, settled, unplacedOk) {
  const errors = LEGACY_ORGANISM_KEYS.filter((k) => m[k] !== undefined)
    .map((k) => `${k} is a schemaVersion 2 field; re-run write-proposal.js`);
  if (!datasetTypeExists(m.datasetType)) return errors;
  const rule = organismRuleOf(m.datasetType);
  if (!Array.isArray(m.organisms) || m.organisms.length === 0) return [...errors, 'organisms must be a non-empty array'];
  if (rule.max && m.organisms.length > rule.max) {
    errors.push(`${m.datasetType} proposals have at most ${rule.max} organism${rule.max === 1 ? '' : 's'}`);
  }
  m.organisms.forEach((o, i) => errors.push(...organismEntryErrors(o, `organisms[${i}]`, rule, m.datasetType, settled, unplacedOk)));
  const proposed = m.organisms.map((o) => o?.proposedOrganismAbbrev).filter((p) => typeof p === 'string');
  for (const p of new Set(proposed.filter((p, i) => proposed.indexOf(p) !== i))) errors.push(`organisms lists ${p} twice`);
  return errors;
}

/** Problems with a ticket reference; empty when it is well formed. */
export function ticketErrors(ticket) {
  const errors = [];
  if (!TICKET_SYSTEMS.includes(ticket?.system)) errors.push(`ticket.system must be one of ${TICKET_SYSTEMS.join(', ')}`);
  if (typeof ticket?.id !== 'string' || ticket.id.length === 0) errors.push('ticket.id is required');
  if (typeof ticket?.url !== 'string' || !/^https?:\/\//.test(ticket.url)) errors.push('ticket.url must be an http(s) URL');
  return errors;
}

const STAGED_FIELDS = ['path', 'sha256'];
const DOWNLOADED_FIELDS = ['path', 'url', 'sha256', 'md5'];
const HTTPS_URL = /^https:\/\/[^\s/]+\/\S+$/;

/** The file name a download URL gives: the last segment of its path, decoded; '' when it has none. */
export function urlFileName(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').at(-1));
  } catch {
    return '';
  }
}

/** A staging entry with a url is downloaded from it by preprocessing; the others are in dataStaging/<proposal id>/. */
export const isDownloaded = (entry) => entry?.url !== undefined;

/**
 * A staging entry without a path takes its URL's file name, so a curator can list a download by URL alone.
 * Entries already well formed are returned as they are.
 */
export function withStagedPaths(staging) {
  if (!Array.isArray(staging)) return staging;
  return staging.map((s) => (isDownloaded(s) && s.path === undefined && typeof s.url === 'string' ? { path: urlFileName(s.url), ...s } : s));
}

function downloadErrors(s, at) {
  const errors = [];
  if (typeof s.url !== 'string' || !HTTPS_URL.test(s.url)) return [`${at}.url must be an https URL`];
  const name = urlFileName(s.url);
  if (!/^[\w.-]+$/.test(name)) errors.push(`${at}.url must end in a file name of letters, digits, _, . and -; "${name}" is not one`);
  else if (s.path !== name) errors.push(`${at}.path must be the URL's file name, ${name}`);
  if (s.md5 !== undefined && !/^[0-9a-f]{32}$/.test(s.md5)) errors.push(`${at}.md5 must be 32 lowercase hex characters`);
  return errors;
}

/** Problems with the staging file list; empty when absent or well formed. */
function stagingErrors(staging) {
  if (staging === undefined) return [];
  if (!Array.isArray(staging)) return ['staging must be an array of { path, sha256? } or { path, url, sha256?, md5? }'];
  const errors = [];
  staging.forEach((s, i) => {
    const at = `staging[${i}]`;
    if (isDownloaded(s)) {
      errors.push(...downloadErrors(s, at));
    } else if (typeof s?.path !== 'string' || !s.path || s.path.startsWith('/') || s.path.split('/').includes('..')) {
      errors.push(`${at}.path must be a relative path inside dataStaging/<proposal id>/`);
    } else if (s.path.endsWith('/')) {
      errors.push(`${at}.path must name a file, not end in "/"`);
    }
    if (s?.sha256 !== undefined && !/^[0-9a-f]{64}$/.test(s.sha256)) errors.push(`${at}.sha256 must be 64 lowercase hex characters`);
    const fields = isDownloaded(s) ? DOWNLOADED_FIELDS : STAGED_FIELDS;
    for (const k of Object.keys(s ?? {}).filter((k) => !fields.includes(k))) errors.push(`${at}.${k} is not a staging field`);
  });
  const paths = staging.map((s) => s?.path).filter((p) => typeof p === 'string');
  for (const p of new Set(paths.filter((p, i) => paths.indexOf(p) !== i))) errors.push(`staging lists ${p} twice`);
  return errors;
}

const ANNOTATION_SOURCES =['genbank', 'provider', 'none'];
const ANNOTATED_TYPES = ['genome-assembly'];
// provider and version name the structural annotation (the gene models); the rest are optional provenance.
const PROVIDER_FIELDS = ['provider', 'version'];
const FUNCTIONAL_FIELDS = ['functionalProvider', 'functionalVersion'];
const PROVENANCE_FIELDS = [...PROVIDER_FIELDS, ...FUNCTIONAL_FIELDS, 'note'];
const isText = (v) => typeof v === 'string' && Boolean(v.trim());

/** Problems with where a genome's annotation comes from; empty when absent or well formed. */
function annotationErrors(m) {
  const a = m.annotation;
  if (a === undefined) return [];
  if (!ANNOTATED_TYPES.includes(m.datasetType)) return [`annotation applies to genome-assembly proposals, not ${m.datasetType}`];
  if (!a || typeof a !== 'object' || Array.isArray(a)) return ['annotation must be an object { source, provider?, version?, functionalProvider?, functionalVersion?, note? }'];
  const errors = [];
  if (!ANNOTATION_SOURCES.includes(a.source)) errors.push(`annotation.source must be one of ${ANNOTATION_SOURCES.join(', ')}`);
  if (a.source === 'provider') {
    for (const k of PROVIDER_FIELDS) {
      if (!isText(a[k])) errors.push(`annotation.${k} is required when source is "provider"`);
    }
    const given = FUNCTIONAL_FIELDS.filter((k) => a[k] !== undefined);
    if (given.length === 1) errors.push('annotation.functionalProvider and annotation.functionalVersion go together; set both or neither');
    for (const k of [...(given.length === 2 ? given : []), ...(a.note !== undefined ? ['note'] : [])]) {
      if (!isText(a[k])) errors.push(`annotation.${k} must be a non-empty string`);
    }
    if (!Array.isArray(m.staging) || !m.staging.length) {
      errors.push('a provider annotation needs its files listed in manifest "staging", in dataStaging/<proposal id>/ or by https url');
    }
  } else {
    for (const k of PROVENANCE_FIELDS.filter((k) => a[k] !== undefined)) errors.push(`annotation.${k} applies only when source is "provider"`);
  }
  for (const k of Object.keys(a).filter((k) => !['source', ...PROVENANCE_FIELDS].includes(k))) errors.push(`annotation.${k} is not an annotation field`);
  return errors;
}

/**
 * Returns an array of error strings; empty means valid.
 * opts.dirName    - proposal directory basename; the accession, or siblingProposalId of it
 * opts.contactIds - known contact ids from allContacts.xml
 * opts.settled    - a Phase 2 copy, whose organisms may carry organismAbbrev
 * opts.unplacedOk - an organism without a project passes: the cross-check has not placed it yet
 */
export function validate(m, { dirName, contactIds, settled = false, unplacedOk = false } = {}) {
  const errors = [];
  const push = (msg) => errors.push(msg);

  if (!m || typeof m !== 'object' || Array.isArray(m)) return ['manifest must be a JSON object'];

  if (!SUPPORTED_SCHEMA_VERSIONS.includes(m.schemaVersion)) {
    push(`schemaVersion must be one of ${SUPPORTED_SCHEMA_VERSIONS.join(', ')}`);
  }
  if (typeof m.accession !== 'string' || m.accession.length === 0) {
    push('accession is required');
  } else {
    if (!ACCESSION_SHAPE.test(m.accession)) {
      push('accession may contain only letters, digits, underscore and dot');
    }
    if (dirName && !isProposalIdFor(dirName, m)) {
      push(`accession "${m.accession}" does not match proposal directory "${dirName}"`);
    }
  }
  errors.push(...externalIdErrors(m));
  if (!datasetTypeExists(m.datasetType)) {
    push(unknownDatasetType(m.datasetType));
  }
  if (m.project !== undefined) push('project is a schemaVersion 3 field; each organism names its project. Re-run write-proposal.js');
  errors.push(...organismErrors(m, settled, unplacedOk));
  if (m.targetBuild !== undefined) push('targetBuild is no longer recorded; the build is the ticket milestone');

  if (!m.contacts || typeof m.contacts.primary !== 'string' || m.contacts.primary.length === 0) {
    push('contacts.primary is required');
  }
  if (!m.contacts || !Array.isArray(m.contacts.additional) ||
      !m.contacts.additional.every((id) => typeof id === 'string' && id.length > 0)) {
    push('contacts.additional must be an array of non-empty contact ids');
  }
  if (contactIds && m.contacts) {
    const all = [m.contacts.primary, ...(m.contacts.additional || [])].filter(Boolean);
    for (const id of all) {
      if (!contactIds.includes(id)) push(`contact "${id}" not found in allContacts.xml`);
    }
  }

  if (m.ticket !== undefined) for (const e of ticketErrors(m.ticket)) push(e);
  errors.push(...stagingErrors(m.staging));
  if (Array.isArray(m.staging) && m.staging.some(isDownloaded) && m.annotation?.source !== 'provider') {
    push('staging entries with a url are for a provider annotation; list other files in dataStaging/<proposal id>/');
  }
  errors.push(...annotationErrors(m));

  if (typeof m.curator !== 'string' || !/^[^@\s]+@[^@\s]+$/.test(m.curator)) {
    push('curator must be an email address');
  }
  if (typeof m.createdAt !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(m.createdAt) ||
      Number.isNaN(Date.parse(m.createdAt))) {
    push('createdAt must be an ISO 8601 UTC timestamp, e.g. 2026-09-18T14:00:00.000Z');
  }
  if (!m.skill || typeof m.skill.name !== 'string' || typeof m.skill.version !== 'string') {
    push('skill.name and skill.version are required');
  }
  return errors;
}

export function assertValid(m, opts) {
  const errors = validate(m, opts);
  if (errors.length > 0) {
    throw new Error(`Invalid manifest:\n  - ${errors.join('\n  - ')}`);
  }
}

export function read(proposalDir, opts = {}) {
  const path = join(proposalDir, MANIFEST_FILENAME);
  if (!existsSync(path)) throw new Error(`No ${MANIFEST_FILENAME} in ${proposalDir}`);
  let m;
  try {
    m = JSON.parse(readFileSync(path, 'utf-8'));
  } catch (e) {
    throw new Error(`${path} is not valid JSON: ${e.message}`);
  }
  assertValid(m, { dirName: basename(proposalDir), ...opts });
  return m;
}

export function write(proposalDir, m, opts = {}) {
  assertValid(m, { dirName: basename(proposalDir), ...opts });
  mkdirSync(proposalDir, { recursive: true });
  writeFileSync(join(proposalDir, MANIFEST_FILENAME), JSON.stringify(m, null, 2) + '\n');
}

/**
 * Reads Proposals/<proposalId>/manifest.json as it stands on a git ref.
 * Returns the validated manifest, or null when the proposal is not on the ref.
 */
export function readOnRef(git, ref, proposalId, opts = {}) {
  const path = manifestRelativePath(proposalId);
  if (!git.fileExistsOnRef(ref, path)) return null;
  let m;
  try {
    m = JSON.parse(git.showFile(ref, path));
  } catch (e) {
    throw new Error(`${ref}:${path} is not valid JSON: ${e.message}`);
  }
  assertValid(m, { dirName: proposalId, ...opts });
  return m;
}

/**
 * Whether Proposals/<proposalId> is on ref, and its ticket, whatever its
 * schemaVersion, so an older proposal can still be updated. Returns
 * { exists, ticket }; a malformed ticket is refused.
 */
export function readTicketOnRef(git, ref, proposalId) {
  const path = manifestRelativePath(proposalId);
  if (!git.fileExistsOnRef(ref, path)) return { exists: false, ticket: undefined };
  let m;
  try {
    m = JSON.parse(git.showFile(ref, path));
  } catch (e) {
    throw new Error(`${ref}:${path} is not valid JSON: ${e.message}`);
  }
  const errors = m?.ticket === undefined ? [] : ticketErrors(m.ticket);
  if (errors.length) throw new Error(`${ref}:${path} has a malformed ticket: ${errors.join('; ')}`);
  return { exists: true, ticket: m?.ticket };
}

/** The ticket in an existing manifest, whatever its schemaVersion; undefined if absent or unreadable, and warned about if malformed. */
export function readWorkingTreeTicket(manifestPath, warn) {
  let ticket;
  try {
    ticket = JSON.parse(readFileSync(manifestPath, 'utf-8'))?.ticket;
  } catch {
    return undefined;
  }
  if (ticket === undefined) return undefined;
  const errors = ticketErrors(ticket);
  if (errors.length === 0) return ticket;
  warn(`Warning: ${manifestPath} has a malformed ticket (${errors.join('; ')}); it is not carried forward, so publish may create a new ticket.`);
  return undefined;
}
