import {
  loadManifest, readCuratedJson, readInputJson, presenterPath, parseJson, validatePresenter, blankPropErrors, datasetsOf,
  escapeXml, injectorProps, requireBuild, presenterBodyXml, PRESENTER_SCHEMA_VERSION, PRESENTER_OVERRIDE_KEYS
} from '../_common.js';
import { SAMPLES_FILENAME, entryKey, manifestOrganism, repositoryInputName } from './curated.js';

export const requiredFields = ['shortDisplayName', 'shortAttribution'];
const QUANT = 'quantitativeMassSpecProfiles';
const PEPTIDE = 'massSpecPreprocessedNoOrfs';
const ENTRY_FIELDS = ['displayName', 'shortDisplayName', 'shortAttribution', 'summary', 'description', 'injectorProps'];

/** Injector props per class; ApiCommonModel's injectors refuse a presenter missing any declared prop. */
const CLASSES = {
  [QUANT]: {
    pattern: (organism, name) => `${organism}_quantitativeMassSpec_${name}_RSRC`,
    injector: 'org.apidb.apicommon.model.datasetInjector.QuantitativeProteomicsNonRatio',
    defaults: {
      isLogged: '0', hasMultipleSamples: 'true', hasPageData: 'false', hasPercentileData: 'false', isEuPathDBSite: 'true',
      graphType: 'bar', graphColors: '', graphSampleLabels: '', graphBottomMargin: '', graphForceXLabelsHorizontal: 'false',
      graphXAxisSamplesDescription: '', graphPriorityOrderGrouping: '1000', linePlotXAxisLabel: '',
      excludedProfileSets: '', profileSetNameMap: '', optionalQuestionDescription: ''
    }
  },
  [PEPTIDE]: {
    pattern: (organism, name) => `${organism}_massSpec_${name}_RSRC`,
    injector: 'org.apidb.apicommon.model.datasetInjector.ProteinExpressionMassSpec',
    defaults: { hasPTMs: 'false', species: '', optionalOrganismAbbrev: '' }
  }
};

function classOf(datasetClass) {
  const c = CLASSES[datasetClass];
  if (!c) throw new Error(`proteomics has no dataset class ${datasetClass}; expected one of ${Object.keys(CLASSES).join(', ')}`);
  return c;
}

export const datasetNameFor = (datasetClass, organism, name) => classOf(datasetClass).pattern(organism, name);

/** The manifest organism samples.json names for an entry, by its settled or proposed abbreviation. */
function organismOf(dir, m, entry) {
  const key = entryKey(entry);
  const named = readCuratedJson(dir, SAMPLES_FILENAME).entries?.[key]?.organism;
  const o = manifestOrganism(m, named);
  if (!o) throw new Error(`entry ${key}: organism ${named} is not in the manifest of ${m.accession}`);
  return { abbrev: o.organismAbbrev ?? o.proposedOrganismAbbrev, project: o.project };
}

function undeclaredInjectorProps(entry, props) {
  const c = classOf(entry.datasetClass);
  return Object.keys(props ?? {}).filter((k) => !(k in c.defaults)).map((k) => `entry ${entryKey(entry)}: injectorProps.${k} is not a ${c.injector} prop`);
}

const sampleCount = (dir, entry) => readCuratedJson(dir, SAMPLES_FILENAME).entries?.[entryKey(entry)]?.samples?.length ?? 0;

export const presenterNames = (dir) => {
  const m = loadManifest(dir);
  return datasetsOf(dir, m).map((e) => datasetNameFor(e.datasetClass, organismOf(dir, m, e).abbrev, e.name));
};

const emptyEntry = (e, seed) => ({
  displayName: e.name.replace(/_/g, ' '), shortDisplayName: '', shortAttribution: '',
  summary: seed?.title ?? '', description: seed?.description ?? '', injectorProps: {}
});

/** Repository metadata seeds only text and references; its species and instruments stay suggestions for the curator. */
function repositorySeed(dir, accession) {
  const r = readInputJson(dir, repositoryInputName(accession), { optional: true });
  return r && !r.unavailable ? r : null;
}

function refuseUnknown(where, o, allowed) {
  const unknown = Object.keys(o ?? {}).filter((k) => !allowed.includes(k));
  if (unknown.length) throw new Error(`${where} has unknown keys ${unknown.join(', ')}; allowed: ${allowed.join(', ')}`);
}

/** Phase 1: shared presenter fields once, and each entry's own text and injector props. */
export function derivePresenter(dir, overrides = {}) {
  const m = loadManifest(dir);
  const { shared = {}, entries = {} } = overrides;
  const bad = Object.keys(shared).filter((k) => ENTRY_FIELDS.includes(k));
  if (bad.length) throw new Error(`presenter.shared may not hold ${bad.join(', ')}; set them per entry under "entries"`);
  refuseUnknown('presenter.shared', shared, PRESENTER_OVERRIDE_KEYS.filter((k) => !ENTRY_FIELDS.includes(k) && k !== 'organisms'));
  const datasets = datasetsOf(dir, m);
  const keys = datasets.map(entryKey);
  const unknown = Object.keys(entries).filter((k) => !keys.includes(k));
  if (unknown.length) throw new Error(`presenter override names ${unknown.join(', ')}, which datasets.json does not hold`);
  for (const [key, o] of Object.entries(entries)) {
    refuseUnknown(`presenter.entries.${key}`, o, ENTRY_FIELDS);
    const undeclared = undeclaredInjectorProps(datasets.find((e) => entryKey(e) === key), o?.injectorProps);
    if (undeclared.length) throw new Error(undeclared[0]);
  }
  const seed = repositorySeed(dir, m.accession);
  return {
    schemaVersion: PRESENTER_SCHEMA_VERSION,
    shared: {
      methodology: '', protocol: '', caveat: '', acknowledgement: '', releasePolicy: '',
      pubmedIds: seed?.pubmedIds ?? [],
      links: seed?.url ? [{ text: `${seed.repository} ${m.accession}`, url: seed.url }] : [],
      history: {}, ...shared
    },
    entries: Object.fromEntries(datasets.map((e) => {
      const base = emptyEntry(e, seed);
      const o = entries[entryKey(e)] ?? {};
      return [entryKey(e), { ...base, ...o, injectorProps: { ...base.injectorProps, ...o.injectorProps } }];
    }))
  };
}

const flatPresenter = (record, key) => ({ schemaVersion: record.schemaVersion, ...record.shared, ...record.entries[key] });

/** Every entry's merged presenter checked as any type's one presenter is; entries and datasets.json must name the same keys. */
export function presenterProblems(dir) {
  const record = parseJson(presenterPath(dir));
  const datasets = datasetsOf(dir, loadManifest(dir), { lenient: true });
  const keys = datasets.map(entryKey);
  const recorded = Object.keys(record?.entries ?? {});
  return [
    ...datasets.flatMap((e, i) => (recorded.includes(keys[i])
      ? [...validatePresenter(flatPresenter(record, keys[i]), { requiredFields }).map((err) => `entry ${keys[i]}: ${err}`),
        ...(CLASSES[e.datasetClass] ? undeclaredInjectorProps(e, record.entries[keys[i]].injectorProps) : [])]
      : [`curated/presenter.json has no entry ${keys[i]}; re-run write-proposal.js`])),
    ...recorded.filter((k) => !keys.includes(k)).map((k) => `curated/presenter.json names ${k}, which datasets.json does not hold`)
  ];
}

export function renderPresenters(dir, { build } = {}) {
  requireBuild(build);
  const m = loadManifest(dir);
  const problems = presenterProblems(dir);
  if (problems.length) throw new Error(`Invalid curated/presenter.json of ${m.accession}:\n  - ${problems.join('\n  - ')}`);
  const record = parseJson(presenterPath(dir));
  return datasetsOf(dir, m).map((e) => {
    const p = flatPresenter(record, entryKey(e));
    const { abbrev, project } = organismOf(dir, m, e);
    const c = classOf(e.datasetClass);
    const derived = 'hasMultipleSamples' in c.defaults ? { hasMultipleSamples: String(sampleCount(dir, e) > 1) } : {};
    return `  <datasetPresenter name="${escapeXml(datasetNameFor(e.datasetClass, abbrev, e.name))}"
                    projectName="${escapeXml(project)}">
${presenterBodyXml(p, m, build)}    <templateInjector className="${c.injector}">
${injectorProps({ ...c.defaults, ...derived }, p.injectorProps)}
    </templateInjector>
  </datasetPresenter>`;
  });
}

const CLASS_CHECKS = {
  [QUANT]: (props) => (['true', 'false'].includes(props.hasTimeSeries) ? [] : ['props.hasTimeSeries must be true or false']),
  [PEPTIDE]: (props) => {
    try {
      new RegExp(props.fileNameRegex);
      return [];
    } catch (err) {
      return [`props.fileNameRegex is not a valid regular expression: ${err.message}`];
    }
  }
};

/** Render-time rules beyond the class props: no empty prop, then the class's own value checks. */
export function entryProblems(dir, manifest, entry, classDef) {
  const blank = blankPropErrors(entry, classDef);
  if (blank.length) return blank;
  return CLASS_CHECKS[entry.datasetClass]?.(entry.props) ?? [];
}
