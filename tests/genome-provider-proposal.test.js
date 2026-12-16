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

test('annotationProblems: a downloaded provider file must come from the URL the proposal names, with its checksums', () => {
  const url = 'https://zenodo.org/records/1/files/genome.gff3';
  const gff = { name: 'genome.gff3', origin: 'provider', source: url, url, sha256: 'a'.repeat(64), md5: 'b'.repeat(32) };
  const fetched = { ...providerFetch, files: { gff } };
  const listed = { path: 'genome.gff3', url, sha256: gff.sha256, md5: gff.md5 };
  assert.deepEqual(annotationProblems(fetched, PROVIDER, [listed]).errors, []);
  assert.match(annotationProblems(fetched, PROVIDER, [{ ...listed, url: 'https://zenodo.org/records/2/files/genome.gff3' }]).errors[0],
    /came from https:\/\/zenodo\.org\/records\/1\/files\/genome\.gff3, but the proposal downloads it from .*records\/2.*; run .* fetch with --providerGff/);
  const copied = { ...providerFetch, files: { gff: { ...gff, source: 'yew:/veupath/dataStaging/X/genome.gff3', url: null } } };
  assert.match(annotationProblems(copied, PROVIDER, [listed]).errors[0], /came from yew:\/veupath\/dataStaging\/X\/genome\.gff3, but the proposal downloads it/);
  assert.deepEqual(annotationProblems(fetched, PROVIDER, [{ ...listed, sha256: 'c'.repeat(64), md5: 'd'.repeat(32) }]).errors.map((e) => e.split(',')[0]),
    [`fetch/genome.gff3 has sha256 ${'a'.repeat(64)}`, `fetch/genome.gff3 has md5 ${'b'.repeat(32)}`]);
  assert.match(annotationProblems(fetched, PROVIDER, [listed, { path: 'p.fasta', url: 'https://zenodo.org/records/1/files/p.fasta' }]).errors[0],
    /downloads p\.fasta from .*, but fetch\.json has no provider file of that name; run .* --providerGff or --providerProtein/);
});
