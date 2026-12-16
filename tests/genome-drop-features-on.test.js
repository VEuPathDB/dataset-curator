import { test } from 'node:test';
import assert from 'node:assert/strict';
import { features, parseGff, serializeGff } from '../shared/scripts/genome/gff.js';
import { dropFeaturesOn, dropFeaturesOnProblems, inputSequenceNames } from '../shared/scripts/genome/transforms/drop-features-on.js';
import { runTransforms } from '../shared/scripts/genome/transforms/index.js';
import { CM, KZ, TINY_GFF } from './genome-helpers.js';

test('dropFeaturesOn removes every feature and the sequence-region line on the named sequences', () => {
  const { graph, changes, findings } = dropFeaturesOn(parseGff(TINY_GFF), { sequences: [KZ] });
  assert.deepEqual(changes, [{ id: 'gene-TST_0040', type: 'gene' }, { id: 'cds-PRT4.1', type: 'CDS' }]);
  assert.deepEqual(findings, []);
  assert.ok(features(graph).every((f) => f.seqId === CM));
  assert.doesNotMatch(serializeGff(graph), new RegExp(`sequence-region ${KZ}`));
  assert.match(serializeGff(graph), new RegExp(`sequence-region ${CM}`));
  assert.match(TINY_GFF, /TST_0040/);
});

test('dropFeaturesOn matches the input GFF name of a sequence resolved to its accession', () => {
  const nameOf = inputSequenceNames({ sequenceNames: [{ name: 'Ps_SP_00.CTG3', accession: KZ }] });
  const { graph } = dropFeaturesOn(parseGff(TINY_GFF), { sequences: ['Ps_SP_00.CTG3'] }, { inputSequenceNameOf: nameOf });
  assert.ok(features(graph).every((f) => f.seqId === CM));
  assert.equal(dropFeaturesOn(parseGff(TINY_GFF), { sequences: [KZ] }, { inputSequenceNameOf: nameOf }).findings[0].check, 'dropSequenceUnknown');
});

test('inputSequenceNames undoes an ids.tsv sequence rename, then the accession resolution', () => {
  const nameOf = inputSequenceNames({ sequenceNames: [{ name: 'chr1', accession: CM }], inputSequenceIdOf: new Map([['Pf_01', CM]]) });
  assert.equal(nameOf('Pf_01'), 'chr1');
  assert.equal(nameOf(KZ), KZ);
});

test('dropFeaturesOn names a sequence the GFF has no features on as an error', () => {
  const { changes, findings } = dropFeaturesOn(parseGff(TINY_GFF), { sequences: [KZ, 'nowhere'] });
  assert.equal(changes.length, 2);
  assert.deepEqual(findings.map((f) => [f.check, f.severity, f.sample]), [['dropSequenceUnknown', 'error', ['nowhere']]]);
});

test('dropFeaturesOnProblems checks the sequence list', () => {
  assert.deepEqual(dropFeaturesOnProblems({ sequences: ['a'] }), []);
  assert.deepEqual(dropFeaturesOnProblems({}), ['args.sequences must be a non-empty list of sequence names as the input GFF writes them']);
  assert.deepEqual(dropFeaturesOnProblems({ sequences: ['a', 'a'], extra: 1 }), ['args.sequences lists a sequence more than once', 'unknown args: extra']);
});

test('runTransforms runs dropFeaturesOn with the input sequence names from context', () => {
  const nameOf = inputSequenceNames({ sequenceNames: [{ name: 'contig2', accession: KZ }] });
  const r = runTransforms(parseGff(TINY_GFF), [{ name: 'dropFeaturesOn', args: { sequences: ['contig2'] } }], { inputSequenceNameOf: nameOf });
  assert.deepEqual(r.results, [{ name: 'dropFeaturesOn', args: { sequences: ['contig2'] }, changes: 2, sample: ['gene-TST_0040', 'cds-PRT4.1'] }]);
  assert.deepEqual(r.findings, []);
});
