/** Large DNA-seq proposals load as numbered entries <base>_1 … <base>_k, each at most maxSamplesPerDataset samples. */
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readLocal, datasetsOf } from '../_common.js';
import { annotationsFile } from '../_sra-experiment.js';
import { DATASET_TYPE_META } from '../meta.js';

export const SAMPLES_FILENAME = 'dataset-samples.json';
const SCHEMA_VERSION = 1;
const MAX = DATASET_TYPE_META.dnaseq.maxSamplesPerDataset;
const RERUN = 're-run amend-proposal.js (at verify), or request a revision (at load)';
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Balanced chunks in order, earlier chunks taking the extra sample; one chunk when no split is needed. */
export function splitSamples(sampleIds, max) {
  if (sampleIds.length <= max) return [sampleIds];
  const k = Math.ceil(sampleIds.length / max);
  const size = Math.floor(sampleIds.length / k);
  const extra = sampleIds.length % k;
  const chunks = [];
  let start = 0;
  for (let i = 0; i < k; i++) {
    const end = start + size + (i < extra ? 1 : 0);
    chunks.push(sampleIds.slice(start, end));
    start = end;
  }
  return chunks;
}

export function planSplit(base, sampleIds, max) {
  const chunks = splitSamples(sampleIds, max);
  if (chunks.length === 1) return null;
  return { base, datasets: Object.fromEntries(chunks.map((ids, i) => [`${base}_${i + 1}`, ids])) };
}

export function readSplit(proposalDir, { read = readLocal } = {}) {
  const path = join(proposalDir, 'curated', SAMPLES_FILENAME);
  const text = read(path);
  if (text === null) return null;
  let record;
  try { record = JSON.parse(text); } catch (e) { throw new Error(`${path} is not valid JSON: ${e.message}`); }
  if (!isObject(record) || record.schemaVersion !== SCHEMA_VERSION) throw new Error(`curated/${SAMPLES_FILENAME} must have schemaVersion ${SCHEMA_VERSION}`);
  const { base, datasets } = record;
  const wellShaped = typeof base === 'string' && base !== '' && isObject(datasets)
    && Object.values(datasets).every((ids) => Array.isArray(ids) && ids.every((id) => typeof id === 'string'));
  if (!wellShaped) {
    throw new Error(`curated/${SAMPLES_FILENAME} must be { "schemaVersion": ${SCHEMA_VERSION}, "base": "<entry name>", "datasets": { "<base>_1": [sampleIds], ... } }`);
  }
  return { base, datasets };
}

export function curatedSampleIds(proposalDir, m, { read = readLocal } = {}) {
  const path = join(proposalDir, 'curated', annotationsFile(m));
  const text = read(path);
  if (text === null) throw new Error(`Required curated file missing: ${path}`);
  return (JSON.parse(text).samples ?? []).map((s) => s.sampleId);
}

/** The entry names the split rule gives for the current curated samples, or null when the proposal has no record. */
export function splitEntryNames(proposalDir, m, { read } = {}) {
  const split = readSplit(proposalDir, { read });
  if (!split) return null;
  const plan = planSplit(split.base, curatedSampleIds(proposalDir, m, { read }), MAX);
  return plan ? Object.keys(plan.datasets) : [split.base];
}

const COPIED = ['datasetClass', 'version', 'props', 'source'];

/** Each entry after the first that does not copy the first's class, version, props and source. */
export function entryCopyProblems(entries) {
  const [first, ...rest] = entries;
  return rest.flatMap((e) => {
    const fields = COPIED.filter((f) => !isDeepStrictEqual(e[f], first[f]));
    return fields.length ? [`${e.name} differs from ${first.name} in ${fields.join(', ')}; every split entry copies the first; ${RERUN}`] : [];
  });
}

function placementProblems(split, samples) {
  const placed = new Map();
  for (const [name, ids] of Object.entries(split.datasets)) for (const id of ids) placed.set(id, [...(placed.get(id) ?? []), name]);
  const curated = new Set(samples);
  return [
    ...samples.flatMap((id) => {
      const where = placed.get(id) ?? [];
      if (!where.length) return [`${id} is in no entry of ${SAMPLES_FILENAME}`];
      return where.length > 1 ? [`${id} is in more than one entry of ${SAMPLES_FILENAME}: ${where.join(', ')}`] : [];
    }),
    ...[...placed.keys()].filter((id) => !curated.has(id)).map((id) => `${SAMPLES_FILENAME} lists ${id}, which is not a curated sample`)
  ];
}

/** Why the proposal's split, or lack of one, does not fit its curated samples and dataset entries. */
export function splitProblems(proposalDir, manifest) {
  const samples = curatedSampleIds(proposalDir, manifest);
  let split;
  try { split = readSplit(proposalDir); } catch (e) { return [e.message]; }
  if (!split) return samples.length > MAX ? [`${samples.length} samples exceed ${MAX}: split with amend-proposal.js before validating`] : [];

  const recorded = Object.keys(split.datasets);
  const entries = datasetsOf(proposalDir, manifest, { lenient: true });
  const names = entries.map((e) => e.name);
  const problems = [
    ...entryCopyProblems(entries),
    ...recorded.filter((n) => !names.includes(n)).map((n) => `${SAMPLES_FILENAME} names ${n}, which curated/datasets.json does not hold; ${RERUN}`),
    ...names.filter((n) => !recorded.includes(n)).map((n) => `curated/datasets.json holds ${n}, which ${SAMPLES_FILENAME} does not name; ${RERUN}`),
    ...placementProblems(split, samples)
  ];
  if (problems.length) return problems;

  const plan = planSplit(split.base, samples, MAX);
  if (!plan) return [`${SAMPLES_FILENAME} splits ${split.base}, but its ${samples.length} samples need no split; ${RERUN}`];
  const planned = Object.keys(plan.datasets);
  if (planned.join() !== recorded.join()) {
    return [`${SAMPLES_FILENAME} has entries ${recorded.join(', ')}, but ${samples.length} samples split into ${planned.join(', ')}; ${RERUN}`];
  }
  const entryOf = new Map(recorded.flatMap((name) => split.datasets[name].map((id) => [id, name])));
  const misplaced = planned.flatMap((name) => plan.datasets[name].filter((id) => entryOf.get(id) !== name).map((id) => `${id} is in ${entryOf.get(id)}, not ${name}`));
  if (!misplaced.length) return [];
  const shown = misplaced.slice(0, 5).join('; ') + (misplaced.length > 5 ? `; and ${misplaced.length - 5} more` : '');
  return [`${SAMPLES_FILENAME} does not follow the split rule: ${shown}; ${RERUN}`];
}

/**
 * The entries and split record the rule gives for the current curated samples, recomputed from the record's
 * base (or the one entry's name), so a revised proposal re-splits and an unchanged one is rewritten as it is.
 * onMaster ({ dir, read }) reads the proposal on master, whose split base a revision must keep.
 */
export function splitAmendment(proposalDir, m, { onMaster } = {}) {
  const entries = datasetsOf(proposalDir, m);
  const split = readSplit(proposalDir);
  if (!entries.length || (!split && entries.length !== 1)) {
    throw new Error(`curated/datasets.json holds ${entries.map((e) => e.name).join(', ') || 'no entry'}; an unsplit proposal holds one entry`);
  }
  const base = split?.base ?? entries[0].name;
  const chunk = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_[1-9]\\d*$`);
  const strays = entries.filter((e) => e.name !== base && !chunk.test(e.name)).map((e) => e.name);
  if (strays.length) throw new Error(`curated/datasets.json holds ${strays.join(', ')}, neither ${base} nor ${base}_<i>; rename or remove them`);
  const copyProblems = entryCopyProblems(entries);
  if (copyProblems.length) throw new Error(copyProblems.join('\n'));

  const plan = planSplit(base, curatedSampleIds(proposalDir, m), MAX);
  if (plan && !split) assertNotRenumbered(base, onMaster);
  const names = plan ? Object.keys(plan.datasets) : [base];
  return {
    entries: names.map((name) => ({ ...entries[0], name })),
    files: { [SAMPLES_FILENAME]: plan ? JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...plan }, null, 2) + '\n' : null },
    ...(plan && { splitBase: base, sampleCounts: Object.fromEntries(Object.entries(plan.datasets).map(([name, ids]) => [name, ids.length])) })
  };
}

/** A revision named as master's <base>_<i> would split into <base>_<i>_1 …; the curator must give the base back. */
function assertNotRenumbered(name, onMaster) {
  const prefix = /^(.+)_\d+$/.exec(name)?.[1];
  if (!prefix || !onMaster) return;
  let previous;
  try { previous = readSplit(onMaster.dir, { read: onMaster.read }); } catch { return; }
  if (previous?.base === prefix) {
    throw new Error(`curated/datasets.json names ${name}, but ${name} is a numbered entry of the split of ${prefix} on master; re-run write-proposal.js with "name": "${prefix}" in --overrides, then amend again`);
  }
}
