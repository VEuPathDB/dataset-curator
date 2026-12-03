import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { disallowedRoles, filterToc, parseTocLine, rolesNamed } from '../skills/verify-genome/scripts/isf-template/filterRestoreList.js';
import { tempDir } from './genome-helpers.js';

const DIR = new URL('../skills/verify-genome/scripts/isf-template/', import.meta.url).pathname;
const CLI = join(DIR, 'filterRestoreList.js');
const CONFIG_PATH = join(DIR, 'restore-filter.json');
const CONFIG = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'));
const TOC_PATH = new URL('./fixtures/isf-template/toc-sample.list', import.meta.url).pathname;
const TOC = readFileSync(TOC_PATH, 'utf-8');
const SQL = 'ALTER TABLE x OWNER TO "mnural";\nGRANT SELECT ON TABLE x TO gus_r, alice;\nREVOKE ALL ON TABLE x FROM PUBLIC;';

const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf-8' });
const excludedIds = (result, reasonPart) =>
  result.excluded.filter((e) => e.reason.includes(reasonPart)).map((e) => parseTocLine(e.line).id);
const keptLines = (result) => result.kept.split('\n').filter((l) => parseTocLine(l));

test('parseTocLine reads multi-word types, schema "-", multi-word tags and an empty owner', () => {
  assert.deepEqual(parseTocLine('10140; 0 0 USER MAPPING - USER MAPPING someone SERVER reflow_manager mnural'),
    { id: '10140', type: 'USER MAPPING', schema: '-', tag: 'USER MAPPING someone SERVER reflow_manager', owner: 'mnural' });
  assert.deepEqual(parseTocLine('9830; 0 8742241 TABLE DATA chebi compounds gus_w'),
    { id: '9830', type: 'TABLE DATA', schema: 'chebi', tag: 'compounds', owner: 'gus_w' });
  assert.deepEqual(parseTocLine('8585; 2606 8742325 FK CONSTRAINT chebi names names_compound_id_fkey gus_w'),
    { id: '8585', type: 'FK CONSTRAINT', schema: 'chebi', tag: 'names names_compound_id_fkey', owner: 'gus_w' });
  assert.deepEqual(parseTocLine('3; 3079 8745718 EXTENSION - postgres_fdw '),
    { id: '3', type: 'EXTENSION', schema: '-', tag: 'postgres_fdw', owner: '' });
  assert.equal(parseTocLine('; Selected TOC Entries:'), null);
  assert.equal(parseTocLine(''), null);
});

test('each rule excludes exactly the fixture lines it should', () => {
  const result = filterToc(TOC, CONFIG);
  assert.deepEqual(excludedIds(result, 'foreign data wrapper'), ['4857']);
  assert.deepEqual(excludedIds(result, 'personal roles'), ['10139', '10140', '10141', '10146', '10147', '10149']);
  assert.deepEqual(excludedIds(result, 'reflow_manager server'), ['1121', '1122', '1123', '1124', '1125']);
  assert.deepEqual(excludedIds(result, 'grants on the excluded'), ['10324', '10325', '10326', '10327', '10328']);
  assert.deepEqual(excludedIds(result, '2.9 GB'), ['9830', '9834']);
  assert.equal(result.excluded.length, 19);
  assert.deepEqual(result.unmatched, []);
  assert.doesNotMatch(result.kept, /someone|reflow_manager|workflow/);
});

test('the chebi TABLE is kept and its TABLE DATA excluded; other data and near-miss names stay', () => {
  const kept = keptLines(filterToc(TOC, CONFIG)).map(parseTocLine);
  const has = (type, schema, tag) => kept.some((e) => e.type === type && e.schema === schema && e.tag === tag);
  assert.ok(has('TABLE', 'chebi', 'compounds'));
  assert.ok(has('ACL', 'chebi', 'TABLE compounds'));
  assert.ok(!has('TABLE DATA', 'chebi', 'compounds'));
  assert.ok(has('TABLE DATA', 'core', 'userinfo'));
  assert.ok(has('TABLE DATA', 'sres', 'taxon'));
  assert.ok(has('ACL', 'apidb', 'TABLE whostandards'));
  assert.ok(has('EXTENSION', '-', 'postgres_fdw'));
});

test('the kept list keeps the header comments and is a valid pg_restore -L file', () => {
  const { kept } = filterToc(TOC, CONFIG);
  assert.match(kept, /^;\n; Archive created at/);
  assert.ok(kept.endsWith('\n'));
});

test('a rule matching nothing is reported', () => {
  const rule = { type: 'TABLE', schema: 'apidb', name: 'nosuchtable', reason: 'gone' };
  const result = filterToc(TOC, { ...CONFIG, exclude: [...CONFIG.exclude, rule] });
  assert.deepEqual(result.unmatched, [rule]);
});

test('rolesNamed finds owners, grantees and revokees, unquoted, without PUBLIC', () => {
  assert.deepEqual(rolesNamed(SQL), [
    { role: 'mnural', statement: 'ALTER TABLE x OWNER TO "mnural";' },
    { role: 'gus_r', statement: 'GRANT SELECT ON TABLE x TO gus_r, alice;' },
    { role: 'alice', statement: 'GRANT SELECT ON TABLE x TO gus_r, alice;' }
  ]);
});

test('rolesNamed reads ALTER DEFAULT PRIVILEGES FOR ROLE and its GRANT', () => {
  const sql = 'ALTER DEFAULT PRIVILEGES FOR ROLE apidbtuning IN SCHEMA apidbtuning GRANT SELECT ON TABLES TO gus_r;';
  assert.deepEqual(rolesNamed(sql).map((r) => r.role), ['apidbtuning', 'gus_r']);
});

test('disallowedRoles reports a role outside the allowed set with its statement', () => {
  assert.deepEqual(disallowedRoles(SQL, CONFIG), [{ role: 'alice', statement: 'GRANT SELECT ON TABLE x TO gus_r, alice;' }]);
});

test('CLI filter prints the kept list; an unmatched rule exits 1 naming it', () => {
  const ok = run('filter', TOC_PATH, CONFIG_PATH);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, filterToc(TOC, CONFIG).kept);
  assert.equal(ok.stderr, [
    'excluded 1: foreign data wrapper; ISF does not use it',
    'excluded 6: names personal roles not in the image, and could carry passwords; never shipped',
    'excluded 5: depends on the reflow_manager server',
    'excluded 5: grants on the excluded foreign tables',
    'excluded 2: 2.9 GB the trial does not touch; the schema stays',
    ''
  ].join('\n'));

  const dir = tempDir('isf-filter-');
  const config = join(dir, 'restore-filter.json');
  writeFileSync(config, JSON.stringify({ ...CONFIG, exclude: [...CONFIG.exclude, { type: 'VIEW', schema: 'x', name: 'y', reason: 'r' }] }));
  const bad = run('filter', TOC_PATH, config);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /VIEW x y/);
});

test('CLI roles exits 1 listing each disallowed role with its statement', () => {
  const dir = tempDir('isf-filter-');
  const sql = join(dir, 'schema.sql');
  writeFileSync(sql, SQL);
  const bad = run('roles', sql, CONFIG_PATH);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /alice: GRANT SELECT ON TABLE x TO gus_r, alice;/);
  assert.doesNotMatch(bad.stderr, /mnural:/);

  writeFileSync(sql, 'ALTER TABLE x OWNER TO gus_w;\nGRANT SELECT ON TABLE x TO gus_r;');
  const ok = run('roles', sql, CONFIG_PATH);
  assert.equal(ok.status, 0, ok.stderr);
});

test('CLI build-args prints the roles to create and the tables that must have rows', () => {
  const out = run('build-args', CONFIG_PATH);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout,
    'ROLES=mnural apidbtuning gus_r gus_w\n' +
    'NON_EMPTY=sres.taxon sres.ontologyterm sres.ontologyrelationship sres.geneticcode core.userinfo core.groupinfo core.projectinfo core.usergroup core.userproject core.databaseinfo core.tableinfo\n');
});

test('CLI refuses an unknown command', () => {
  const out = run('nope');
  assert.equal(out.status, 2);
  assert.match(out.stderr, /usage/i);
});
