/** Short-read platform, library strategy and depth checks on ENA runs, shared by propose and verify for DNA and RNA types. Pure: runs in, messages out. */

export const MAX_ILLUMINA_READ_LENGTH = 300;
export const PLATFORM_CLASSES = { longRead: ['OXFORD_NANOPORE', 'PACBIO_SMRT'], mgi: ['BGISEQ', 'DNBSEQ'], ionTorrent: ['ION_TORRENT'] };
const RNA_SELECTIONS = new Set([
  'PolyA', 'cDNA', 'Oligo-dT', 'cDNA_randomPriming', 'cDNA_oligo_dT', 'RT-PCR', 'Inverse rRNA', 'Inverse rRNA selection'
]);
const SHORT_READ_WARNED = new Set(['mgi', 'ionTorrent']);

const count = (v) => (/^\d+$/.test(String(v ?? '')) ? Number(v) : 0);
const isIllumina = (r) => (r.instrument_platform || '').toUpperCase() === 'ILLUMINA' || /illumina|novaseq|hiseq|nextseq|miseq/i.test(r.instrument_model || '');
const platformOf = (r) => r.instrument_platform || '(missing)';

export function platformClass(run) {
  if (isIllumina(run)) return 'illumina';
  const platform = (run.instrument_platform || '').toUpperCase();
  return Object.keys(PLATFORM_CLASSES).find((cls) => PLATFORM_CLASSES[cls].includes(platform)) ?? 'other';
}

export const runList = (ids) => (ids.length > 3 ? `${ids.slice(0, 3).join(', ')} and ${ids.length - 3} more` : ids.join(', '));

/** Non-Illumina runs grouped by instrument_platform in first-seen order: long-read and other are errors, MGI and Ion Torrent warnings. */
export function platformFindings(runs, { pipeline, longReadHint = '', warningText = {} }) {
  const groups = new Map();
  for (const r of runs) {
    const cls = platformClass(r);
    if (cls === 'illumina') continue;
    const key = `${platformOf(r)}\t${cls}`;
    groups.set(key, [...(groups.get(key) ?? []), r.run_accession]);
  }
  return [...groups].map(([key, ids]) => {
    const [platform, cls] = key.split('\t');
    if (SHORT_READ_WARNED.has(cls)) {
      const text = warningText[cls] ?? `${pipeline} clips only Illumina adapters, so this platform's adapters stay in the reads`;
      return { severity: 'warning', message: `${platform} (${runList(ids)}): ${text}` };
    }
    return { severity: 'error', message: `${platform} (${runList(ids)}) is not a short-read platform ${pipeline} handles${cls === 'longRead' ? longReadHint : ''}` };
  });
}

/** Per sample (sample -> its run ids): no runs, runs missing from the metadata, runs without base_count, or total bases under the floor. */
export function depthProblems(runs, samples, { minSampleBases }) {
  const byRun = new Map(runs.map((r) => [r.run_accession, r]));
  const mb = (bases) => Math.floor(bases / 1e6);
  return [...samples].flatMap(([sample, set]) => {
    const ids = [...set];
    if (!ids.length) return [`${sample}: no runs`];
    const absent = ids.filter((id) => !byRun.has(id));
    if (absent.length) return [`${sample}: ${absent.join(', ')} not in the SRA metadata`];
    const uncounted = ids.filter((id) => !/^\d+$/.test(String(byRun.get(id).base_count ?? '')));
    if (uncounted.length) return [`${sample}: no base_count for ${uncounted.join(', ')}`];
    const total = ids.reduce((n, id) => n + Number(byRun.get(id).base_count), 0);
    return total < minSampleBases ? [`${sample} has ${mb(total)} Mb in ${ids.join(', ')}; at least ${mb(minSampleBases)} Mb are needed`] : [];
  });
}

/**
 * { errors, projectErrors, runErrors, warnings }: errors (project then run) are hard stops.
 * used, a set of run accessions, limits the per-run checks and depth to the runs a proposal keeps.
 * Depth is checked only when minSampleBases is given. warnStrategy(run) false skips a run's strategy warning, for a caller that reports it.
 */
export function libraryProblems(runs, { used, strategies = ['WGS'], warnStrategy = () => true, minSampleBases, pipeline = 'our short-read pipelines', longReadHint, warningText } = {}) {
  if (!runs.length) return problems(['No runs: the BioProject has no reads in SRA'], [], []);
  const projectErrors = runs.some((r) => r.library_source === 'GENOMIC') ? [] : ['No GENOMIC runs: the BioProject has no DNA sequencing'];
  const kept = used ? runs.filter((r) => used.has(r.run_accession)) : runs;
  const runErrors = [];
  const warnings = [];
  for (const r of kept) {
    const id = r.run_accession;
    for (const k of ['read_count', 'base_count']) if (!count(r[k])) runErrors.push(`${id}: ${k} is 0 or missing`);
    if (r.library_source !== 'GENOMIC') runErrors.push(`${id}: library_source is ${r.library_source || 'missing'}, not GENOMIC`);
    if (['longRead', 'other'].includes(platformClass(r))) runErrors.push(`${id}: ${platformOf(r)} is not a short-read platform ${pipeline} handles`);
  }
  for (const r of kept) {
    const id = r.run_accession;
    if (!strategies.includes(r.library_strategy) && warnStrategy(r)) warnings.push(`${id}: library_strategy is ${r.library_strategy || 'missing'}, not ${strategies.join(' or ')}`);
    if (RNA_SELECTIONS.has(r.library_selection)) warnings.push(`${id}: library_selection ${r.library_selection} is an RNA selection`);
    const reads = count(r.read_count);
    const mates = (r.library_layout || '').toUpperCase() === 'PAIRED' ? 2 : 1;
    const length = reads ? Math.round(count(r.base_count) / reads / mates) : 0;
    if (isIllumina(r) && length > MAX_ILLUMINA_READ_LENGTH) {
      warnings.push(`${id}: mean read length ${length} bp is implausible for ${r.instrument_model || 'Illumina'} (over ${MAX_ILLUMINA_READ_LENGTH})`);
    }
  }
  warnings.push(...platformFindings(kept, { pipeline, longReadHint, warningText }).filter((f) => f.severity === 'warning').map((f) => f.message));
  if (minSampleBases) {
    const bySample = new Map();
    for (const r of kept) bySample.set(r.sample_accession, new Set([...(bySample.get(r.sample_accession) ?? []), r.run_accession]));
    warnings.push(...depthProblems(kept, bySample, { minSampleBases }));
  }
  return problems(projectErrors, runErrors, warnings);
}

const problems = (projectErrors, runErrors, warnings) => ({ errors: [...projectErrors, ...runErrors], projectErrors, runErrors, warnings });
