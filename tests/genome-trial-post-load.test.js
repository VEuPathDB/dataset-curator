import { test } from 'node:test';
import assert from 'node:assert/strict';
import { POST_LOAD_CHECKS, postLoadFindings } from '../shared/scripts/genome/trial/post-load.js';
import { ORGANELLE, PRIMARY } from './genome-trial-helpers.js';

const PARTS = [{ name: PRIMARY, releaseId: '501' }];
const tagOf = (sql) => sql.match(/^-- trial:(\w+)/)[1];
const answering = (check, rows) => (sql) => (tagOf(sql) === check ? rows : []);
const summary = (findings) => findings.map((f) => [f.check, f.severity, f.count, f.sample]);

const CASES = [
  ['nullSourceId', 'error', [{ release_id: '501', source_id: 'dots.genefeature 9001' }]],
  ['duplicateSourceId', 'error', [{ release_id: '501', source_id: 'TST_0010', table_name: 'dots.genefeature' }]],
  ['exonNoSequence', 'error', [{ release_id: '501', source_id: 'TST_0010_mRNA_exon1' }]],
  ['chromosomeOrder', 'warning', [{ release_id: '501', source_id: 'CM000001.1' }]],
  ['sequenceIdLength', 'warning', [{ release_id: '501', source_id: 'x'.repeat(50) }]],
  ['shortProtein', 'warning', [{ release_id: '501', source_id: 'PRT1.1' }]],
  ['translationBounds', 'warning', [{ release_id: '501', source_id: 'PRT1.1' }]],
  ['translationCount', 'warning', [{ release_id: '501', source_id: 'TST_0010_mRNA' }]],
  ['geneBeyondSequence', 'warning', [{ release_id: '501', source_id: 'TST_0010' }]],
  ['duplicateExon', 'warning', [{ release_id: '501', source_id: 'TST_0010_mRNA' }]],
  ['overlappingExon', 'warning', [{ release_id: '501', source_id: 'TST_0010_mRNA' }]],
  ['internalUtr', 'warning', [{ release_id: '501', source_id: 'TST_0010_mRNA' }]],
  ['transcriptShorterThanExons', 'warning', [{ release_id: '501', source_id: 'TST_0010_mRNA' }]],
  ['noCodingExon', 'warning', [{ release_id: '501', source_id: 'PRT1.1' }]],
  ['overlappingGenes', 'info', [{ release_id: '501', source_id: 'TST_0030', kind: 'overlapped' }]]
];

for (const [check, severity, rows] of CASES) {
  test(`${check} maps rows to a ${severity} finding`, () => {
    const findings = postLoadFindings(PARTS, answering(check, rows));
    assert.deepEqual(summary(findings), [[check, severity, 1, [rows[0].source_id]]]);
    assert.equal(findings[0].group, 'trial');
    assert.match(findings[0].message, new RegExp(`^${PRIMARY}: `));
  });
}

test('no rows, no findings', () => {
  assert.deepEqual(postLoadFindings(PARTS, () => []), []);
});

test('every query is a single statement per check', () => {
  assert.equal(POST_LOAD_CHECKS.length, 15);
  assert.deepEqual(POST_LOAD_CHECKS.map((c) => c.check), CASES.map(([check]) => check));
  for (const c of POST_LOAD_CHECKS) {
    const sql = c.sql(['501', '502']);
    assert.equal(sql.match(/-- trial:/g).length, 1, c.check);
    assert.ok(sql.startsWith(`-- trial:${c.check}\n`), c.check);
    assert.match(sql, /IN \(501, 502\)/, c.check);
    assert.doesNotMatch(sql, /;/, c.check);
    assert.match(sql.split('\n')[1], /^(SELECT|WITH)\b/, c.check);
  }
});

test('the set-based ports use window functions, not per-row lookups', () => {
  const sqlOf = (check) => POST_LOAD_CHECKS.find((c) => c.check === check).sql(['501']);
  for (const check of ['overlappingExon', 'overlappingGenes', 'internalUtr']) assert.match(sqlOf(check), /\blag\(/, check);
  assert.match(sqlOf('internalUtr'), /coding_start/);
  assert.match(sqlOf('internalUtr'), /is_reversed/);
});

test('rows of each partition become that partition\'s finding; other releases and unreleased partitions are ignored', () => {
  const rows = [
    { release_id: '501', source_id: 'TST_0010' }, { release_id: '502', source_id: 'MT_0001' }, { release_id: '999', source_id: 'OTHER' }
  ];
  const parts = [...PARTS, { name: ORGANELLE, releaseId: '502' }, { name: 'missing', releaseId: null }];
  const findings = postLoadFindings(parts, answering('geneBeyondSequence', rows));
  assert.deepEqual(findings.map((f) => [f.message.split(':')[0], f.sample]), [[PRIMARY, ['TST_0010']], [ORGANELLE, ['MT_0001']]]);
});

test('ids are distinct, so one transcript with two duplicated exons counts once', () => {
  const rows = [{ release_id: '501', source_id: 'T1' }, { release_id: '501', source_id: 'T1' }];
  assert.equal(postLoadFindings(PARTS, answering('duplicateExon', rows))[0].count, 1);
});

test('overlappingGenes tells duplicated from overlapped genes', () => {
  const rows = [
    { release_id: '501', source_id: 'G2', kind: 'duplicated' }, { release_id: '501', source_id: 'G3', kind: 'overlapped' },
    { release_id: '501', source_id: 'G4', kind: 'overlapped' }
  ];
  assert.match(postLoadFindings(PARTS, answering('overlappingGenes', rows))[0].message, /1 duplicated.*2 overlapped/);
});

test('nothing is asked when no partition has a release', () => {
  const asked = [];
  assert.deepEqual(postLoadFindings([{ name: PRIMARY, releaseId: null }], (sql) => asked.push(sql) && []), []);
  assert.deepEqual(asked, []);
});

test('a failing query is a postLoadCheckFailed warning naming the check, and the other checks still run', () => {
  const asked = [];
  const select = (sql) => {
    asked.push(tagOf(sql));
    if (tagOf(sql) === 'internalUtr') throw new Error('-- trial:internalUtr failed: ERROR:  column "coding_start" does not exist\nLINE 3: ...');
    return tagOf(sql) === 'noCodingExon' ? [{ release_id: '501', source_id: 'PRT1.1' }] : [];
  };
  const findings = postLoadFindings(PARTS, select);
  assert.equal(asked.length, 15);
  assert.deepEqual(findings.map((f) => [f.check, f.severity]), [['postLoadCheckFailed', 'warning'], ['noCodingExon', 'warning']]);
  assert.equal(findings[0].message, 'internalUtr: -- trial:internalUtr failed: ERROR:  column "coding_start" does not exist');
  assert.equal(findings[0].count, 1);
});
