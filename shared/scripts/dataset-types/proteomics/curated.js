import { join } from 'node:path';
import { loadManifest, readCuratedJson, readInputJson, stagedFileInputName, assertValidDataset, assertCuratedAgreeWith, datasetsOf, readLocal, DATASET_SCHEMA_VERSION } from '../_common.js';

export const SAMPLES_FILENAME = 'samples.json';
export const SAMPLES_SCHEMA_VERSION = 1;
const OVERRIDE_KEYS = ['datasetClass', 'name', 'version', 'organism', 'props', 'staged', 'samples'];

const CLASS_PROP_DEFAULTS = { massSpecPreprocessedNoOrfs: { fileNameRegex: '\\.tab$' } };
const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);
export const entryKey = (e) => `${e.datasetClass}/${e.name}`;
const isText = (v) => typeof v === 'string' && v !== '';
const hasNoOrganism = (organism) => organism === undefined || organism === null || organism === '';
/** Whether a sampleId can name the sample's output files: no path separators, whitespace or "..". */
export const isSafeSampleId = (id) => isText(id) && !/[/\\\s]/.test(id) && !id.includes('..');
export const unsafeSampleIdMessage = (id) => `sampleId ${id} cannot be a file name: no /, \\, whitespace or ..`;
const sampleProblems = (key, samples) => (Array.isArray(samples) ? samples : []).flatMap((s, i) => {
  if (!(isObject(s) && isText(s.sampleId) && isText(s.label))) return [`entry ${key}: sample ${i} needs sampleId and label`];
  return isSafeSampleId(s.sampleId) ? [] : [`entry ${key}: sample ${i} ${unsafeSampleIdMessage(s.sampleId)}`];
});

/** The manifest organism an entry names, by its settled or its proposed abbreviation (samples.json keeps the proposed one). */
export const manifestOrganism = (m, named) => m.organisms.find((o) => o.organismAbbrev === named || o.proposedOrganismAbbrev === named);

/** Phase 1: the curator's entries as datasets.json entries, with each entry's organism and samples in samples.json. */
export function deriveEntries(dir, overrideEntries, classDefs) {
  const m = loadManifest(dir);
  if (!Array.isArray(overrideEntries) || !overrideEntries.length) throw new Error('proteomics needs "entries" in --overrides: a non-empty array of entries');
  const entries = [];
  const samples = {};
  overrideEntries.forEach((o, i) => {
    if (!isObject(o)) throw new Error(`entries[${i}] must be an object`);
    const unknown = Object.keys(o).filter((k) => !OVERRIDE_KEYS.includes(k));
    if (unknown.length) throw new Error(`entries[${i}] has unknown keys ${unknown.join(', ')}; allowed: ${OVERRIDE_KEYS.join(', ')}`);
    const key = entryKey(o);
    if (samples[key]) throw new Error(`entry ${key} appears twice in "entries"`);
    if (hasNoOrganism(o.organism)) throw new Error(`entry ${key} names no organism`);
    const bad = sampleProblems(key, o.samples);
    if (bad.length) throw new Error(bad[0]);
    const classDef = classDefs[o.datasetClass];
    if (!classDef) throw new Error(`entries[${i}].datasetClass must be one of ${Object.keys(classDefs).join(', ')}`);
    if (typeof o.staged !== 'string' || !o.staged) throw new Error(`entries[${i}].staged is required: the name of the staged file the entry loads`);
    const staged = readInputJson(dir, stagedFileInputName(m.accession, o.staged), { optional: true });
    if (!staged) throw new Error(`entry ${entryKey(o)} names staged file ${o.staged}, which was not staged (run stage-file.js)`);
    if (!(m.staging ?? []).some((s) => s?.path === o.staged)) throw new Error(`entry ${entryKey(o)} names staged file ${o.staged}, which manifest "staging" does not list; pass stage-file.js's "staging" in --overrides`);
    const source = { type: 'server', paths: [staged.path] };
    const record = { schemaVersion: DATASET_SCHEMA_VERSION, props: { ...CLASS_PROP_DEFAULTS[o.datasetClass], ...o.props }, source };
    assertValidDataset(record, classDef, {}, `entries[${i}] (${entryKey(o)})`);
    entries.push({ datasetClass: o.datasetClass, name: o.name, version: o.version, props: record.props, source });
    samples[key] = { organism: o.organism, samples: o.samples };
  });
  return { entries, ownRecords: { [SAMPLES_FILENAME]: { schemaVersion: SAMPLES_SCHEMA_VERSION, entries: samples } } };
}

/** The one organism an entry loads into, as samples.json names it, by the manifest's settled abbreviation. */
export function entryOrganisms(dir, entry, { manifest, read = readLocal } = {}) {
  const path = join(dir, 'curated', SAMPLES_FILENAME);
  const text = read(path);
  if (text === null) throw new Error(`Required curated file missing: ${path}`);
  const named = JSON.parse(text).entries?.[entryKey(entry)]?.organism;
  const o = manifestOrganism(manifest ?? loadManifest(dir), named);
  if (!o) throw new Error(`entry ${entryKey(entry)}: samples.json names no organism of the manifest`);
  return [o.organismAbbrev ?? o.proposedOrganismAbbrev];
}

export function checkCurated(dir) {
  const m = loadManifest(dir);
  const recorded = readCuratedJson(dir, SAMPLES_FILENAME).entries ?? {};
  const errors = [];
  const seen = new Set();
  for (const e of datasetsOf(dir, m, { lenient: true })) {
    const key = entryKey(e);
    if (seen.has(key)) {
      errors.push(`entry ${key} appears twice`);
      continue;
    }
    seen.add(key);
    const r = recorded[key];
    if (r && hasNoOrganism(r.organism)) errors.push(`entry ${key} names no organism`);
    else if (r && !manifestOrganism(m, r.organism)) errors.push(`entry ${key}: organism ${r.organism} is not in the manifest`);
    if (!Array.isArray(r?.samples) || !r.samples.length) {
      errors.push(`entry ${key} has no samples in samples.json`);
      continue;
    }
    errors.push(...sampleProblems(key, r.samples));
    const ids = r.samples.map((s) => s?.sampleId);
    for (const id of new Set(ids.filter((id, i) => ids.indexOf(id) !== i))) errors.push(`entry ${key}: sampleId ${id} appears twice`);
  }
  for (const key of Object.keys(recorded).filter((k) => !seen.has(k))) errors.push(`samples.json names ${key}, which datasets.json does not hold`);
  return errors;
}

export const assertCuratedAgree = assertCuratedAgreeWith(checkCurated);
