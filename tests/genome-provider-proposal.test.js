import { test } from 'node:test';
import assert from 'node:assert/strict';
import { constantsFrom } from '../shared/scripts/dataset-types/genome-assembly/amendment.js';
import { fileSource } from '../shared/scripts/dataset-types/genome-assembly/entries.js';
import { annotationProblems } from '../shared/scripts/dataset-types/genome-assembly/preprocess.js';

const PROVIDER = { source: 'provider', provider: 'GottschalkLab', version: '2026-12-04' };
const providerFetch = { annotation: PROVIDER, files: {} };

test('annotationProblems: matching provider annotation passes; GenBank work area and GenBank proposal pass', () => {
  assert.deepEqual(annotationProblems(providerFetch, PROVIDER), { errors: [], warnings: [] });
  assert.deepEqual(annotationProblems({ files: {} }, { source: 'genbank' }), { errors: [], warnings: [] });
});

test('annotationProblems: a source, provider or version that disagrees is an error', () => {
  assert.match(annotationProblems({ files: {} }, PROVIDER).errors[0], /fetch\.json has genbank annotation, but the proposal's annotation source is "provider"/);
  assert.match(annotationProblems(providerFetch, { source: 'genbank' }).errors[0], /fetch\.json has provider annotation, but the proposal's annotation source is "genbank"/);
  assert.match(annotationProblems(providerFetch, { ...PROVIDER, version: 'v2' }).errors[0], /annotation version "2026-12-04", but the proposal has "v2"/);
});

test('annotationProblems: a functional provider or version other than the structural one is a warning', () => {
  const { errors, warnings } = annotationProblems(providerFetch, { ...PROVIDER, functionalProvider: 'Other', functionalVersion: '2026-12-04' });
  assert.deepEqual(errors, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /functionalProvider "Other" differs from its provider "GottschalkLab"/);
});

test('fileSource: an NCBI URL, a provider URL, or a provider server path', () => {
  assert.deepEqual(fileSource({ url: 'https://ftp.ncbi.nlm.nih.gov/x.gff.gz' }), { type: 'url', urls: ['https://ftp.ncbi.nlm.nih.gov/x.gff.gz'] });
  assert.deepEqual(fileSource({ url: null, origin: 'provider', source: 'https://zenodo.org/x.gff' }), { type: 'url', urls: ['https://zenodo.org/x.gff'] });
  assert.deepEqual(fileSource({ url: null, origin: 'provider', source: 'yew:/veupath/dataStaging/X/genome.gff' }), { type: 'server', paths: ['/veupath/dataStaging/X/genome.gff'] });
  assert.deepEqual(fileSource({ url: null, origin: 'provider', source: '/veupath/dataStaging/X/genome.gff' }), { type: 'server', paths: ['/veupath/dataStaging/X/genome.gff'] });
});

test('constantsFrom: a provider annotation\'s version is functAnnotVersion', () => {
  const record = { genomeSource: 'INSDC', genomeVersion: 'GCA_025948275.1' };
  const { constants, sources } = constantsFrom(record, { annotation_info: { release_date: '2022-11-01' } }, PROVIDER);
  assert.equal(constants.functAnnotVersion, '2026-12-04');
  assert.match(sources.functAnnotVersion, /annotation\.version/);
  assert.equal(constantsFrom(record, { annotation_info: { release_date: '2022-11-01' } }).constants.functAnnotVersion, '2022-11-01');
});

test('annotationProblems: a provider file must match the sha256 the manifest stages under its name', () => {
  const fetch = { annotation: PROVIDER, files: { gff: { name: 'genome.gff', origin: 'provider', sha256: 'aaa' } } };
  assert.deepEqual(annotationProblems(fetch, PROVIDER, [{ path: 'genome.gff', sha256: 'aaa' }]).errors, []);
  assert.deepEqual(annotationProblems(fetch, PROVIDER, [{ path: 'genome.gff' }]).errors, []);
  assert.match(annotationProblems(fetch, PROVIDER, [{ path: 'genome.gff', sha256: 'bbb' }]).errors[0], /is not the file the proposal stages as genome\.gff/);
});
