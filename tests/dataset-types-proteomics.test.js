import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as proteomics from '../shared/scripts/dataset-types/proteomics.js';
import { datasetsOf, entryDeliveries, entryTypeErrors } from '../shared/scripts/dataset-types/_common.js';

const src = new URL('./fixtures/proposals/MSV000101814/', import.meta.url).pathname;
const QUANT = 'quantitativeMassSpecProfiles';
const PEPTIDE = 'massSpecPreprocessedNoOrfs';
const classDefs = {
  [QUANT]: { className: QUANT, props: ['projectName', 'organismAbbrev', 'name', 'version', 'hasTimeSeries'] },
  [PEPTIDE]: { className: PEPTIDE, props: ['projectName', 'organismAbbrev', 'name', 'version', 'genomeVersion', 'fileNameRegex'] }
};

function staged(t) {
  const root = mkdtempSync(join(tmpdir(), 'proteomics-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'MSV000101814');
  cpSync(src, dir, { recursive: true });
  return dir;
}
const readCurated = (dir, f) => JSON.parse(readFileSync(join(dir, 'curated', f), 'utf-8'));
const writeCurated = (dir, f, v) => writeFileSync(join(dir, 'curated', f), JSON.stringify(v, null, 2) + '\n');
function editSamples(dir, edit) {
  const s = readCurated(dir, 'samples.json');
  edit(s.entries);
  writeCurated(dir, 'samples.json', s);
}
function editDatasets(dir, edit) {
  const d = readCurated(dir, 'datasets.json');
  edit(d.datasets);
  writeCurated(dir, 'datasets.json', d);
}

const TMT = `${QUANT}/Stefely_Encystation_TMT`;
const LFQ = `${QUANT}/Stefely_Encystation_LFQ`;
const overrideEntries = () => [
  { datasetClass: QUANT, name: 'Stefely_Encystation_TMT', version: '2026-12-16', organism: 'acasNeff2021', props: { hasTimeSeries: 'true' }, staged: 'tmt.tab', samples: [{ sampleId: 'T0', label: 'Trophozoite 0h' }] },
  { datasetClass: PEPTIDE, name: 'Stefely_Encystation_TMT_peptides', version: '2026-12-16', organism: 'acasNeff2021', props: { genomeVersion: '$$genomeVersion$$', fileNameRegex: '.*\\.tab$' }, staged: 'peptides.tab', samples: [{ sampleId: 'P1', label: 'Peptides' }] }
];

test('proteomics exports its contract', () => {
  assert.deepEqual(proteomics.datasetClasses, [QUANT, PEPTIDE]);
  assert.deepEqual(proteomics.ownRecordFiles, ['samples.json']);
  assert.ok(proteomics.requiredOrganismConstants.genomeVersion.test('2021-01-01'));
  assert.equal(typeof proteomics.assertCuratedAgree, 'function');
});

test('the MSV000101814 fixture is clean', () => {
  assert.deepEqual(proteomics.checkCurated(src), []);
  proteomics.assertCuratedAgree(src);
});

test('an entry whose organism is not in the manifest is reported', (t) => {
  const dir = staged(t);
  editSamples(dir, (e) => { e[TMT].organism = 'tfakST1'; });
  assert.deepEqual(proteomics.checkCurated(dir), [`entry ${TMT}: organism tfakST1 is not in the manifest`]);
  assert.throws(() => proteomics.assertCuratedAgree(dir), /organism tfakST1 is not in the manifest/);
});

test('an entry whose samples.json record names no organism is reported', (t) => {
  const dir = staged(t);
  editSamples(dir, (e) => { delete e[TMT].organism; });
  assert.deepEqual(proteomics.checkCurated(dir), [`entry ${TMT} names no organism`]);
});

test('an entry with no samples is reported, whether absent or empty', (t) => {
  const dir = staged(t);
  editSamples(dir, (e) => { e[TMT].samples = []; delete e[`${PEPTIDE}/Stefely_Encystation_TMT_peptides`]; });
  assert.deepEqual(proteomics.checkCurated(dir), [
    `entry ${TMT} has no samples in samples.json`,
    `entry ${PEPTIDE}/Stefely_Encystation_TMT_peptides has no samples in samples.json`
  ]);
});

test('samples.json naming an entry datasets.json lacks is reported', (t) => {
  const dir = staged(t);
  editSamples(dir, (e) => { e[`${QUANT}/Other`] = { organism: 'acasNeff2021', samples: [{ sampleId: 'A', label: 'A' }] }; });
  assert.deepEqual(proteomics.checkCurated(dir), [`samples.json names ${QUANT}/Other, which datasets.json does not hold`]);
});

test('an entry appearing twice is reported once', (t) => {
  const dir = staged(t);
  editDatasets(dir, (d) => { d.push({ ...d[0] }); });
  assert.deepEqual(proteomics.checkCurated(dir), [`entry ${TMT} appears twice`]);
});

test('a sampleId repeated within an entry is reported', (t) => {
  const dir = staged(t);
  editSamples(dir, (e) => { e[TMT].samples.push({ sampleId: 'T0', label: 'again' }); });
  assert.deepEqual(proteomics.checkCurated(dir), [`entry ${TMT}: sampleId T0 appears twice`]);
});

test('deriveEntries writes entries without organism and samples.json keyed by class and name', (t) => {
  const dir = staged(t);
  const { entries, ownRecords } = proteomics.deriveEntries(dir, overrideEntries(), classDefs);
  assert.deepEqual(entries.map((e) => Object.keys(e)), [['datasetClass', 'name', 'version', 'props', 'source'], ['datasetClass', 'name', 'version', 'props', 'source']]);
  assert.deepEqual(entries[0].source, { type: 'server', paths: ['/veupathdb/dataStaging/MSV000101814/tmt.tab'] });
  assert.deepEqual(Object.keys(ownRecords), ['samples.json']);
  assert.deepEqual(ownRecords['samples.json'].entries[`${PEPTIDE}/Stefely_Encystation_TMT_peptides`], { organism: 'acasNeff2021', samples: [{ sampleId: 'P1', label: 'Peptides' }] });
  writeCurated(dir, 'datasets.json', { schemaVersion: 2, datasets: entries });
  writeCurated(dir, 'samples.json', ownRecords['samples.json']);
  assert.deepEqual(proteomics.checkCurated(dir), []);
});

test('deriveEntries gives each entry the path of the staged file it names', (t) => {
  const dir = staged(t);
  const three = overrideEntries();
  three.splice(1, 0, { ...three[0], name: 'Stefely_Encystation_LFQ', staged: 'lfq.tab' });
  const { entries } = proteomics.deriveEntries(dir, three, classDefs);
  assert.deepEqual(entries.map((e) => e.source.paths), ['tmt', 'lfq', 'peptides'].map((f) => [`/veupathdb/dataStaging/MSV000101814/${f}.tab`]));
});

test('deriveEntries refuses an entry naming no staged file, or one not staged', (t) => {
  const dir = staged(t);
  const none = overrideEntries();
  delete none[0].staged;
  assert.throws(() => proteomics.deriveEntries(dir, none, classDefs), /entries\[0\]\.staged is required/);
  const unstaged = overrideEntries();
  unstaged[1].staged = 'missing.tab';
  assert.throws(() => proteomics.deriveEntries(dir, unstaged, classDefs), new RegExp(`entry ${PEPTIDE}/Stefely_Encystation_TMT_peptides names staged file missing\\.tab, which was not staged \\(run stage-file\\.js\\)`));
});

test('deriveEntries refuses an entry whose staged file the manifest staging does not list', (t) => {
  const dir = staged(t);
  const path = join(dir, 'manifest.json');
  const m = JSON.parse(readFileSync(path, 'utf-8'));
  m.staging = m.staging.filter((s) => s.path !== 'peptides.tab');
  writeFileSync(path, JSON.stringify(m));
  assert.throws(() => proteomics.deriveEntries(dir, overrideEntries(), classDefs), new RegExp(`entry ${PEPTIDE}/Stefely_Encystation_TMT_peptides names staged file peptides\\.tab, which manifest "staging" does not list`));
});

test('deriveEntries refuses a malformed entries override', (t) => {
  const dir = staged(t);
  assert.throws(() => proteomics.deriveEntries(dir, undefined, classDefs), /proteomics needs "entries" in --overrides: a non-empty array/);
  assert.throws(() => proteomics.deriveEntries(dir, ['x'], classDefs), /entries\[0\] must be an object/);
  const typo = overrideEntries();
  typo[1].sampels = [];
  typo[1].source = {};
  assert.throws(() => proteomics.deriveEntries(dir, typo, classDefs), /entries\[1\] has unknown keys sampels, source/);
});

test('deriveEntries validates each entry against its class', (t) => {
  const dir = staged(t);
  const bad = overrideEntries();
  bad[0].props = {};
  assert.throws(() => proteomics.deriveEntries(dir, bad, classDefs), /props\.hasTimeSeries is required by class quantitativeMassSpecProfiles/);
  const unknown = overrideEntries();
  unknown[0].datasetClass = 'rnaSeq';
  assert.throws(() => proteomics.deriveEntries(dir, unknown, classDefs), /entries\[0\]\.datasetClass must be one of quantitativeMassSpecProfiles, massSpecPreprocessedNoOrfs/);
});

// --- presenters and dataset entries ------------------------------------------

const PEPTIDES = `${PEPTIDE}/Stefely_Encystation_TMT_peptides`;
const QUANT_INJECTOR = 'org.apidb.apicommon.model.datasetInjector.QuantitativeProteomicsNonRatio';
const PEPTIDE_INJECTOR = 'org.apidb.apicommon.model.datasetInjector.ProteinExpressionMassSpec';
const nameOf = (xml) => xml.match(/<datasetPresenter name="([^"]+)"/)[1];
const prop = (xml, name) => xml.match(new RegExp(`<prop name="${name}">([^<]*)</prop>`))?.[1];

function keepOnly(dir, keys) {
  editDatasets(dir, (d) => d.splice(0, d.length, ...d.filter((e) => keys.includes(`${e.datasetClass}/${e.name}`))));
  editSamples(dir, (e) => { for (const k of Object.keys(e)) if (!keys.includes(k)) delete e[k]; });
  const p = readCurated(dir, 'presenter.json');
  for (const k of Object.keys(p.entries)) if (!keys.includes(k)) delete p.entries[k];
  writeCurated(dir, 'presenter.json', p);
}

test('datasetNameFor follows each class pattern, so one name in two classes gives two names', () => {
  assert.equal(proteomics.datasetNameFor(QUANT, 'acasNeff2021', 'X'), 'acasNeff2021_quantitativeMassSpec_X_RSRC');
  assert.equal(proteomics.datasetNameFor(PEPTIDE, 'acasNeff2021', 'X'), 'acasNeff2021_massSpec_X_RSRC');
});

test('the fixture renders one presenter per entry, in datasets.json order, with its class injector', () => {
  const xmls = proteomics.renderPresenters(src, { build: '02' });
  const names = [
    'acasNeff2021_quantitativeMassSpec_Stefely_Encystation_TMT_RSRC',
    'acasNeff2021_quantitativeMassSpec_Stefely_Encystation_LFQ_RSRC',
    'acasNeff2021_massSpec_Stefely_Encystation_TMT_peptides_RSRC'
  ];
  assert.deepEqual(xmls.map(nameOf), names);
  assert.deepEqual(proteomics.presenterNames(src), names);
  for (const x of xmls) assert.match(x, /projectName="AmoebaDB"/);
  assert.match(xmls[0], new RegExp(`className="${QUANT_INJECTOR}"`));
  assert.match(xmls[2], new RegExp(`className="${PEPTIDE_INJECTOR}"`));
  assert.equal(prop(xmls[0], 'isLogged'), '1');
  assert.equal(prop(xmls[1], 'isLogged'), '0');
  assert.equal(prop(xmls[2], 'hasPTMs'), 'false');
  assert.equal(prop(xmls[2], 'isLogged'), undefined);
  assert.match(xmls[1], /<shortDisplayName>Encystation LFQ<\/shortDisplayName>/);
  assert.match(xmls[1], /<history buildNumber="02"\/>/);
});

test('a peptide-only and a quant-only proposal each render', (t) => {
  const peptides = staged(t);
  keepOnly(peptides, [PEPTIDES]);
  assert.deepEqual(proteomics.renderPresenters(peptides, { build: '02' }).map(nameOf), ['acasNeff2021_massSpec_Stefely_Encystation_TMT_peptides_RSRC']);
  const quant = staged(t);
  keepOnly(quant, [TMT]);
  assert.deepEqual(proteomics.renderPresenters(quant, { build: '02' }).map(nameOf), ['acasNeff2021_quantitativeMassSpec_Stefely_Encystation_TMT_RSRC']);
});

test('the same entry name in both classes gives distinct presenter names', (t) => {
  const dir = staged(t);
  keepOnly(dir, [TMT, PEPTIDES]);
  editDatasets(dir, (d) => { d[1].name = 'Stefely_Encystation_TMT'; });
  const rename = (o) => { o[`${PEPTIDE}/Stefely_Encystation_TMT`] = o[PEPTIDES]; delete o[PEPTIDES]; };
  editSamples(dir, rename);
  const p = readCurated(dir, 'presenter.json');
  rename(p.entries);
  writeCurated(dir, 'presenter.json', p);
  const names = proteomics.renderPresenters(dir, { build: '02' }).map(nameOf);
  assert.equal(new Set(names).size, 2);
});

test('each presenter names its entry\'s own organism and that organism\'s project', (t) => {
  const dir = staged(t);
  const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8'));
  m.organisms.push({ proposedOrganismAbbrev: 'tfakST1', source: 'loaded', project: 'ToxoDB' });
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(m));
  editSamples(dir, (e) => { e[PEPTIDES].organism = 'tfakST1'; });
  const xmls = proteomics.renderPresenters(dir, { build: '02' });
  assert.equal(nameOf(xmls[2]), 'tfakST1_massSpec_Stefely_Encystation_TMT_peptides_RSRC');
  assert.match(xmls[2], /projectName="ToxoDB"/);
  assert.match(xmls[0], /projectName="AmoebaDB"/);
});

test('render refuses an entry without presenter text, or with a required field empty', (t) => {
  const dir = staged(t);
  const p = readCurated(dir, 'presenter.json');
  delete p.entries[PEPTIDES];
  p.entries[TMT].shortAttribution = '';
  writeCurated(dir, 'presenter.json', p);
  assert.throws(() => proteomics.renderPresenters(dir, { build: '02' }), /shortAttribution is required and is empty/);
  p.entries[TMT].shortAttribution = 'Stefely et al.';
  writeCurated(dir, 'presenter.json', p);
  assert.throws(() => proteomics.renderPresenters(dir, { build: '02' }), new RegExp(`presenter.json has no entry ${PEPTIDES}`));
  assert.throws(() => proteomics.renderPresenters(src, {}), /needs a build/);
});

test('derivePresenter keys one entry per dataset entry and refuses overrides for unknown entries', () => {
  const p = proteomics.derivePresenter(src);
  assert.deepEqual(Object.keys(p.entries), [TMT, `${QUANT}/Stefely_Encystation_LFQ`, PEPTIDES]);
  assert.deepEqual(p.entries[TMT].injectorProps, {});
  assert.throws(() => proteomics.derivePresenter(src, { entries: { [`${QUANT}/Nope`]: {} } }), /presenter override names .*Nope, which datasets.json does not hold/);
  assert.throws(() => proteomics.derivePresenter(src, { shared: { displayName: 'x' } }), /presenter\.shared may not hold displayName/);
});

test('entryProblems: blank props, the peptide regex compiles, hasTimeSeries is true or false', () => {
  const m = JSON.parse(readFileSync(join(src, 'manifest.json'), 'utf-8'));
  const quant = (props) => proteomics.entryProblems(src, m, { datasetClass: QUANT, name: 'n', version: 'v', props }, classDefs[QUANT]);
  const peptide = (props) => proteomics.entryProblems(src, m, { datasetClass: PEPTIDE, name: 'n', version: 'v', props }, classDefs[PEPTIDE]);
  assert.deepEqual(quant({ hasTimeSeries: 'true' }), []);
  assert.deepEqual(quant({ hasTimeSeries: 'false' }), []);
  assert.deepEqual(quant({ hasTimeSeries: 'yes' }), ['props.hasTimeSeries must be true or false']);
  assert.deepEqual(quant({ hasTimeSeries: '' }), ['props.hasTimeSeries is required by class quantitativeMassSpecProfiles']);
  assert.deepEqual(peptide({ genomeVersion: 'g', fileNameRegex: '.*\\.tab$' }), []);
  assert.match(peptide({ genomeVersion: 'g', fileNameRegex: '(' }).join(), /^props\.fileNameRegex is not a valid regular expression/);
  assert.deepEqual(peptide({ genomeVersion: '', fileNameRegex: '.*' }), ['props.genomeVersion is required by class massSpecPreprocessedNoOrfs']);
});

test('deriveEntries gives a peptide entry fileNameRegex \\.tab$ unless the curator sets one', (t) => {
  const dir = staged(t);
  const given = overrideEntries();
  delete given[1].props.fileNameRegex;
  assert.equal(proteomics.deriveEntries(dir, given, classDefs).entries[1].props.fileNameRegex, '\\.tab$');
  assert.equal(proteomics.deriveEntries(dir, overrideEntries(), classDefs).entries[1].props.fileNameRegex, '.*\\.tab$');
  assert.equal(proteomics.deriveEntries(dir, overrideEntries(), classDefs).entries[0].props.fileNameRegex, undefined);
});

test('an organism renamed at settlement still matches its entries, which keep the proposed abbreviation', (t) => {
  const dir = staged(t);
  const path = join(dir, 'manifest.json');
  const m = JSON.parse(readFileSync(path, 'utf-8'));
  m.organisms[0].organismAbbrev = 'acasNeff2022';
  writeFileSync(path, JSON.stringify(m));
  assert.deepEqual(proteomics.checkCurated(dir), []);
  assert.equal(nameOf(proteomics.renderPresenters(dir, { build: '02' })[0]), 'acasNeff2022_quantitativeMassSpec_Stefely_Encystation_TMT_RSRC');
});

test('presenterProblems names each entry\'s problem and presenter entries datasets.json lacks', (t) => {
  const dir = staged(t);
  assert.deepEqual(proteomics.presenterProblems(src), []);
  const p = readCurated(dir, 'presenter.json');
  p.entries[TMT].summary = '';
  p.entries[`${QUANT}/Other`] = p.entries[PEPTIDES];
  writeCurated(dir, 'presenter.json', p);
  assert.deepEqual(proteomics.presenterProblems(dir), [
    `entry ${TMT}: summary is required and is empty`,
    `curated/presenter.json names ${QUANT}/Other, which datasets.json does not hold`
  ]);
});

test('derivePresenter refuses a typo among the shared presenter keys', () => {
  assert.throws(() => proteomics.derivePresenter(src, { shared: { methodolgy: 'x' } }), /presenter\.shared has unknown keys methodolgy; allowed: .*methodology/);
});

test('derivePresenter refuses a typo among an entry\'s presenter keys', () => {
  assert.throws(() => proteomics.derivePresenter(src, { entries: { [TMT]: { summry: 'x' } } }), new RegExp(`presenter\\.entries\\.${TMT} has unknown keys summry; allowed: displayName`));
});

test('deriveEntries refuses a sample without a non-empty sampleId and label', (t) => {
  const dir = staged(t);
  for (const sample of ['T0', { sampleId: 'T0' }, { sampleId: '', label: 'x' }, { sampleId: 'T0', label: 3 }]) {
    const bad = overrideEntries();
    bad[0].samples = [{ sampleId: 'A', label: 'A' }, sample];
    assert.throws(() => proteomics.deriveEntries(dir, bad, classDefs), new RegExp(`entry ${TMT}: sample 1 needs sampleId and label`));
  }
});

test('checkCurated reports a sample without a non-empty sampleId and label', (t) => {
  const dir = staged(t);
  editSamples(dir, (e) => { e[TMT].samples[2] = { sampleId: 'T24' }; });
  assert.deepEqual(proteomics.checkCurated(dir), [`entry ${TMT}: sample 2 needs sampleId and label`]);
});

test('deriveEntries and checkCurated refuse a sampleId that is not a safe file name', (t) => {
  const dir = staged(t);
  for (const id of ['../x', 'a/b', 'a\\b', 'a b', '..']) {
    const bad = overrideEntries();
    bad[0].samples = [{ sampleId: 'A', label: 'A' }, { sampleId: id, label: 'B' }];
    assert.throws(() => proteomics.deriveEntries(dir, bad, classDefs), /sample 1 sampleId .* cannot be a file name/);
  }
  editSamples(dir, (e) => { e[TMT].samples[2] = { ...e[TMT].samples[2], sampleId: '../T24' }; });
  assert.match(proteomics.checkCurated(dir).join('\n'), new RegExp(`entry ${TMT}: sample 2 sampleId \\.\\./T24 cannot be a file name`));
});

test('deriveEntries refuses two entries with the same class and name', (t) => {
  const dir = staged(t);
  const twice = overrideEntries();
  twice.push({ ...twice[0], staged: 'peptides.tab' });
  assert.throws(() => proteomics.deriveEntries(dir, twice, classDefs), new RegExp(`entry ${TMT} appears twice`));
});

test('an organism null or empty names no organism', (t) => {
  const dir = staged(t);
  for (const organism of [null, '', undefined]) {
    const bad = overrideEntries();
    bad[0].organism = organism;
    assert.throws(() => proteomics.deriveEntries(dir, bad, classDefs), new RegExp(`entry ${TMT} names no organism`));
  }
  editSamples(dir, (e) => { e[TMT].organism = null; e[PEPTIDES].organism = ''; });
  assert.deepEqual(proteomics.checkCurated(dir), [`entry ${TMT} names no organism`, `entry ${PEPTIDES} names no organism`]);
});

test('derivePresenter refuses injectorProps the class injector does not declare', () => {
  assert.throws(() => proteomics.derivePresenter(src, { entries: { [TMT]: { injectorProps: { hasPTMs: 'true' } } } }),
    new RegExp(`entry ${TMT}: injectorProps\\.hasPTMs is not a ${QUANT_INJECTOR} prop`));
  assert.equal(proteomics.derivePresenter(src, { entries: { [PEPTIDES]: { injectorProps: { hasPTMs: 'true' } } } }).entries[PEPTIDES].injectorProps.hasPTMs, 'true');
});

test('hasMultipleSamples follows the entry\'s sample count unless the curator sets it', (t) => {
  const dir = staged(t);
  const LFQ = `${QUANT}/Stefely_Encystation_LFQ`;
  editSamples(dir, (e) => { e[LFQ].samples = e[LFQ].samples.slice(0, 1); });
  const [tmt, lfq] = proteomics.renderPresenters(dir, { build: '02' });
  assert.equal(prop(tmt, 'hasMultipleSamples'), 'true');
  assert.equal(prop(lfq, 'hasMultipleSamples'), 'false');
  const p = readCurated(dir, 'presenter.json');
  p.entries[LFQ].injectorProps = { hasMultipleSamples: 'true' };
  writeCurated(dir, 'presenter.json', p);
  assert.equal(prop(proteomics.renderPresenters(dir, { build: '02' })[1], 'hasMultipleSamples'), 'true');
});

test('presenter.shared refuses organisms', () => {
  assert.throws(() => proteomics.derivePresenter(src, { shared: { organisms: ['acasNeff2021'] } }), /presenter\.shared has unknown keys organisms/);
});

test('presenterProblems reports an undeclared injector prop in a hand-edited presenter.json', (t) => {
  const dir = staged(t);
  const p = readCurated(dir, 'presenter.json');
  p.entries[TMT].injectorProps = { hasPTMs: 'true' };
  writeCurated(dir, 'presenter.json', p);
  assert.deepEqual(proteomics.presenterProblems(dir), [`entry ${TMT}: injectorProps.hasPTMs is not a ${QUANT_INJECTOR} prop`]);
  assert.throws(() => proteomics.renderPresenters(dir, { build: '02' }), /injectorProps\.hasPTMs is not a/);
});

test('a two-organism proposal delivers and checks each entry under its own organism only', (t) => {
  const dir = staged(t);
  const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8'));
  m.organisms.push({ proposedOrganismAbbrev: 'acasC32023', source: 'loaded', project: 'AmoebaDB' });
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(m));
  editSamples(dir, (e) => { e[LFQ].organism = 'acasC32023'; });
  const entries = datasetsOf(dir, m);
  const placed = (c, short) => ({
    ...classDefs[c], datasetNamePattern: `\${organismAbbrev}_${short}_\${name}_RSRC`,
    delivery: { dir: `\${projectName}/\${organismAbbrev}/${short}/\${name}/\${version}/final`, file: null }
  });
  const classOf = (c) => placed(c, c === QUANT ? 'quantitativeMassSpec' : 'massSpec');
  const where = entryDeliveries(m, entries, { classOf, datasetType: proteomics, dir });
  assert.deepEqual(where.map((w) => `${w.organism} ${w.entry.name}`), [
    'acasNeff2021 Stefely_Encystation_TMT',
    'acasNeff2021 Stefely_Encystation_TMT_peptides',
    'acasC32023 Stefely_Encystation_LFQ'
  ]);
  const check = () => entryTypeErrors(entries, { manifest: m, datasetType: proteomics, classOf, proposalDir: dir });
  assert.deepEqual(check(), []);
  editSamples(dir, (e) => { e[LFQ].organism = 'nobody'; });
  assert.deepEqual(check(), [`${QUANT} Stefely_Encystation_LFQ: entry ${LFQ}: samples.json names no organism of the manifest`]);
});
