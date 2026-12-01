import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { perlMissing } from './genome-helpers.js';

const SCRIPT = fileURLToPath(new URL('../shared/scripts/lib/tools/sandboxAdmin.pl', import.meta.url));
const perl = (code, ...args) =>
  spawnSync('perl', ['-e', `require shift @ARGV; ${code}`, SCRIPT, ...args], { encoding: 'utf-8' });

test('checkName accepts a sandbox name', { skip: perlMissing }, () => {
  const r = perl('print checkName($ARGV[0])', 'jbrestel_sbx_a_c63a2779');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'jbrestel_sbx_a_c63a2779');
});

test('checkName dies on any other database', { skip: perlMissing }, () => {
  for (const name of ['unidb_rebuild02_isftest', 'x_sbx_a_ABCDEF12', `j_sbx_${'a'.repeat(60)}_abcdef12`, 'j_sbx_a_abcdef12"; DROP']) {
    const r = perl('checkName($ARGV[0])', name);
    assert.notEqual(r.status, 0, name);
    assert.match(r.stderr, /^sandboxAdmin: .* is not a sandbox name$/m, name);
  }
});

test('maintenanceDsn points the dsn at postgres', { skip: perlMissing }, () => {
  assert.equal(perl('print maintenanceDsn($ARGV[0])', 'dbi:Pg:dbname=x;host=h').stdout, 'dbi:Pg:dbname=postgres;host=h');
  assert.equal(perl('print maintenanceDsn($ARGV[0])', 'dbi:Pg:host=h;dbname=x;port=5432').stdout, 'dbi:Pg:host=h;dbname=postgres;port=5432');
});

test('maintenanceDsn dies without echoing a dsn that has no dbname', { skip: perlMissing }, () => {
  const r = perl('maintenanceDsn($ARGV[0])', 'dbi:Pg:host=SENTINEL');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /^sandboxAdmin: /m);
  assert.ok(!r.stderr.includes('SENTINEL'));
});

test('run as a script, it refuses an unknown action before it connects', { skip: perlMissing }, () => {
  const r = spawnSync('perl', [SCRIPT, 'truncate'], { encoding: 'utf-8', env: { PATH: process.env.PATH } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /^sandboxAdmin: unknown action truncate/m);
});

test('run as a script, it refuses a non-sandbox drop before it connects', { skip: perlMissing }, () => {
  const r = spawnSync('perl', [SCRIPT, 'drop', 'unidb_rebuild02_isftest', 'P1'], { encoding: 'utf-8', env: { PATH: process.env.PATH } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /^sandboxAdmin: unidb_rebuild02_isftest is not a sandbox name$/m);
});
