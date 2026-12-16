import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as proteomics from '../shared/scripts/dataset-types/proteomics.js';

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
const overrideEntries = () => [
  { datasetClass: QUANT, name: 'Stefely_Encystation_TMT', version: '2026-12-16', organism: 'acasNeff2021', props: { hasTimeSeries: 'true' }, samples: [{ sampleId: 'T0', label: 'Trophozoite 0h' }] },
  { datasetClass: PEPTIDE, name: 'Stefely_Encystation_TMT_peptides', version: '2026-12-16', organism: 'acasNeff2021', props: { genomeVersion: '$$genomeVersion$$', fileNameRegex: '.*\\.tab$' }, samples: [{ sampleId: 'P1', label: 'Peptides' }] }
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
  assert.deepEqual(entries[0].source, { type: 'server', paths: ['/veupathdb/dataStaging/MSV000101814/supplement.xlsx'] });
  assert.deepEqual(Object.keys(ownRecords), ['samples.json']);
  assert.deepEqual(ownRecords['samples.json'].entries[`${PEPTIDE}/Stefely_Encystation_TMT_peptides`], { organism: 'acasNeff2021', samples: [{ sampleId: 'P1', label: 'Peptides' }] });
  writeCurated(dir, 'datasets.json', { schemaVersion: 2, datasets: entries });
  writeCurated(dir, 'samples.json', ownRecords['samples.json']);
  assert.deepEqual(proteomics.checkCurated(dir), []);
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
