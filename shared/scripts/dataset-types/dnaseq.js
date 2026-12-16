import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  loadManifest, readInputJson, readPresenter, applyOverrides, blankPropErrors, onlyEntry,
  assertValidDataset, PRESENTER_SCHEMA_VERSION, DATASET_SCHEMA_VERSION, escapeXml, injectorProps,
  requireBuild, presenterBodyXml, datasetsOf
} from './_common.js';
import { DATASET_TYPE_META } from './meta.js';
import { DEFAULT_SOURCE, bioprojectLinks, methodologyFrom } from './_sra-samples.js';
import { sraExperimentType, runsOf, usedRuns, organismOf, depthWarnings } from './_sra-experiment.js';
import { libraryProblems } from '../lib/library-checks.js';
import { readSplit, splitEntryNames, splitAmendment, SAMPLES_FILENAME } from './dnaseq/split.js';

export { splitProblems } from './dnaseq/split.js';

export const datasetClasses = ['dnaseqExperiment'];
export const { validationWorkspace, libraryStrategies } = DATASET_TYPE_META.dnaseq;
export const singleEntry = true;
export const injectorDefaults = { hasCNVData: 'false' };
export const requiredFields = ['shortDisplayName', 'shortAttribution'];
export const requiredInjectorProps = ['hasCNVData'];
/** Organism-file constants the dataset entry references; load checks them and inserts any missing. */
export const requiredOrganismConstants = { ploidy: /^[1-9]\d*$/ };

const INJECTOR = 'org.apidb.apicommon.model.datasetInjector.IsolatesHTS';
export const datasetNameFor = (organism, name) => `${organism}_${name}_dnaseqExperiment_RSRC`;
const releasedFile = (m) => `${m.accession}_released_organism.json`;

export const {
  derivedCuratedFiles, presenterNames, normalizeCurated, deriveArtifacts, checkCurated, assertCuratedAgree, renderArtifacts, corpusFiles, stagingProblems
} = sraExperimentType({ type: 'dnaseq', datasetNameFor, presenterNameOf, entrySamples });

/** A split proposal's presenter pattern for its base name; it matches every numbered entry in any organism. */
export const namePatternFor = (name) => `%_${name}_%_dnaseqExperiment_RSRC`;

/** The split presenter's datasetNamePattern for the proposal's organism; null when unsplit. */
export function ownNamePattern(proposalDir) {
  const split = readSplit(proposalDir);
  return split ? datasetNameFor(organismOf(loadManifest(proposalDir)), `${split.base}_%`) : null;
}

function presenterNameOf(proposalDir, m) {
  const split = readSplit(proposalDir);
  return datasetNameFor(organismOf(m), split ? `${split.base}_(.*)` : onlyEntry(proposalDir, m).name);
}

/** A split entry's sample ids from the record; null when the proposal is unsplit. */
function entrySamples(proposalDir, entry) {
  const split = readSplit(proposalDir);
  if (!split) return null;
  if (!entry) throw new Error(`A split proposal (curated/${SAMPLES_FILENAME}) names no entry here; render each entry's artifacts`);
  const ids = split.datasets[entry.name];
  if (!ids) throw new Error(`curated/${SAMPLES_FILENAME} does not name ${entry.name}; re-run amend-proposal.js`);
  return ids;
}

/** The proposal's one entry; for a split proposal, its first entry named as the unsplit base. */
export function baseEntryOf(proposalDir, m) {
  const split = readSplit(proposalDir);
  if (!split) return onlyEntry(proposalDir, m);
  const first = datasetsOf(proposalDir, m).find((e) => e.name === `${split.base}_1`);
  if (!first) throw new Error(`curated/datasets.json has no ${split.base}_1, the first entry curated/${SAMPLES_FILENAME} names; re-run amend-proposal.js`);
  return { ...first, name: split.base };
}

/** The entry names the proposal must hold: the split rule's when it has a record, else its one entry's. */
export const expectedEntryNames = (proposalDir, m, { read } = {}) =>
  splitEntryNames(proposalDir, m, { read }) ?? datasetsOf(proposalDir, m, { read, lenient: true }).slice(0, 1).map((e) => e.name);

/** amend-proposal.js: split a proposal over maxSamplesPerDataset into numbered entries, or rejoin one that shrank. */
export const preprocessedAmendment = ({ proposalDir, manifest }) => splitAmendment(proposalDir, manifest);

/** No GEO series dates a DNA-seq proposal, so the curator supplies name and version. */
export const deriveIdentity = () => ({ version: undefined, name: undefined });

/** The released-organism input, refused unless check-released-organism ran for the manifest's organism and project. */
function releasedOrganism(proposalDir, m) {
  const { proposedOrganismAbbrev: organism, project } = m.organisms[0];
  const rerun = `run check-released-organism.js ${m.accession} --organism ${organism} --project ${project} and pass --input .curation/tmp/${releasedFile(m)}`;
  if (!existsSync(join(proposalDir, 'inputs', releasedFile(m)))) throw new Error(`${m.accession} needs inputs/${releasedFile(m)}; ${rerun}`);
  const file = readInputJson(proposalDir, releasedFile(m));
  if (file?.organism !== organism || file?.project !== project) {
    throw new Error(`inputs/${releasedFile(m)} is for ${file?.organism} (${file?.project}), not ${organism} (${project}); ${rerun}`);
  }
  if (!file.released || typeof file.released !== 'object') throw new Error(`inputs/${releasedFile(m)} has no "released" record; ${rerun}`);
  return file;
}

/** Phase 1: the presenter record. hasCNVData defaults from the released assembly having chromosomes. */
export function derivePresenter(proposalDir, overrides = {}) {
  const m = loadManifest(proposalDir);
  const runs = runsOf(proposalDir, m);
  const { released } = releasedOrganism(proposalDir, m);
  const species = runs.map((r) => r.scientific_name).find(Boolean);
  if (!species) throw new Error(`No scientific_name in any run of ${m.accession}`);
  return applyOverrides({
    schemaVersion: PRESENTER_SCHEMA_VERSION,
    displayName: `DNA-Seq analysis of ${species}`,
    shortDisplayName: '',
    shortAttribution: '',
    summary: `DNA-Seq analysis of <i>${species}</i>`,
    description: [...new Set(runs.map((r) => r.experiment_title).filter(Boolean))][0] || '',
    methodology: methodologyFrom(runs),
    protocol: '', caveat: '', acknowledgement: '', releasePolicy: '',
    pubmedIds: [],
    links: bioprojectLinks(m),
    history: {},
    injectorProps: { hasCNVData: String(released.chromosomeCount > 0) }
  }, overrides);
}

export function renderPresenter(proposalDir, { build } = {}) {
  requireBuild(build);
  const m = loadManifest(proposalDir);
  const p = readPresenter(proposalDir, { requiredFields, requiredInjectorProps });
  const pattern = ownNamePattern(proposalDir);
  return `  <datasetPresenter name="${escapeXml(presenterNameOf(proposalDir, m))}"
                    projectName="${escapeXml(m.organisms[0].project)}"${pattern ? `
                    datasetNamePattern="${escapeXml(pattern)}"` : ''}>
${presenterBodyXml(p, m, build)}    <templateInjector className="${INJECTOR}">
${injectorProps(injectorDefaults, p.injectorProps)}
    </templateInjector>
  </datasetPresenter>`;
}

/** Phase 1: the dnaseqExperiment record. ploidy is the organism file's constant, never a value. */
export function deriveDataset(proposalDir, classDef, overrides = {}) {
  const m = loadManifest(proposalDir);
  if (overrides.props?.ploidy !== undefined) throw new Error('dataset.props.ploidy comes from the organism file ($$ploidy$$); set it at load with --ploidy');
  if (overrides.source && overrides.source.type !== 'sra') throw new Error('dnaseq reads from SRA only');
  const runs = runsOf(proposalDir, m);
  const used = usedRuns(proposalDir, m);
  const { errors } = libraryProblems(runs, { used, strategies: libraryStrategies, ...DATASET_TYPE_META.dnaseq.library });
  if (errors.length) throw new Error(`Runs of ${m.accession} fail the library checks:\n  - ${errors.join('\n  - ')}`);
  const record = { schemaVersion: DATASET_SCHEMA_VERSION, props: { fromSRA: 'true', ...overrides.props, ploidy: '$$ploidy$$' }, source: DEFAULT_SOURCE };
  assertValidDataset(record, classDef, { runAccessions: runs.map((r) => r.run_accession) }, `dataset for ${m.accession} (set values under "dataset" in --overrides)`);
  return record;
}

/** Render-time rules beyond the class props: ploidy stays the organism file's constant, and no empty prop. */
export function entryProblems(proposalDir, manifest, entry, classDef) {
  const blank = blankPropErrors(entry, classDef);
  if (blank.length) return blank;
  return entry.props.ploidy === '$$ploidy$$' ? [] : ['props.ploidy must be $$ploidy$$'];
}

export const corpus = { root: 'common/dnaSeq/sampleDetailsForEda', layout: 'per-organism' };
/** One corpus per organism per proposal, under the unsplit dataset name, whose datasetIdOf is the corpus dataset_id. */
export const corpusDatasetName = (proposalDir, organism) => datasetNameFor(organism, baseEntryOf(proposalDir, loadManifest(proposalDir)).name);

/** Phase 1: what write-proposal prints for the curator once the records agree. depth: false leaves depth to the library validator. */
export const curatedWarnings = (proposalDir, { depth = true } = {}) => (depth ? depthWarnings(proposalDir, 'dnaseq') : []);
