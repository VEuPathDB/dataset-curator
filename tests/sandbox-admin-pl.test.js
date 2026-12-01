import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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

/** A GUS_HOME whose lib/perl holds the given module files ({ 'DBI.pm': source }); nothing else is on @INC but core. */
function stubGusHome(modules) {
  const gusHome = mkdtempSync(join(tmpdir(), 'sbx-gus-home-'));
  for (const [file, source] of Object.entries(modules)) {
    mkdirSync(dirname(join(gusHome, 'lib/perl', file)), { recursive: true });
    writeFileSync(join(gusHome, 'lib/perl', file), source);
  }
  return gusHome;
}
const runScript = (gusHome, ...args) =>
  spawnSync('perl', [SCRIPT, ...args], { encoding: 'utf-8', env: { PATH: process.env.PATH, GUS_HOME: gusHome } });

test('a module the image cannot load is one fixed line, never what it died with', { skip: perlMissing }, () => {
  const cases = [
    [{ 'DBI.pm': 'die "SENTINEL dbiDsn=x\\n";' }, 'DBI'],
    [{ 'DBI.pm': 'package DBI; 1;' }, 'GUS::Supported::GusConfig'],
    [{ 'DBI.pm': 'package DBI; 1;', 'GUS/Supported/GusConfig.pm': 'die "SENTINEL login\\n";' }, 'GUS::Supported::GusConfig'],
  ];
  for (const [modules, module] of cases) {
    const r = runScript(stubGusHome(modules), 'list');
    assert.notEqual(r.status, 0, module);
    assert.equal(r.stderr, `sandboxAdmin: the image cannot load ${module}\n`, module);
  }
});

test('decodeComment names JSON::PP when it cannot load it', { skip: perlMissing }, () => {
  const lib = join(stubGusHome({ 'JSON/PP.pm': 'die "SENTINEL\\n";' }), 'lib/perl');
  const r = spawnSync('perl', ['-I', lib, '-e', 'require shift @ARGV; decodeComment(q{{}})', SCRIPT], { encoding: 'utf-8' });
  assert.notEqual(r.status, 0);
  assert.equal(r.stderr, 'sandboxAdmin: the image cannot load JSON::PP\n');
});

test('an unexpected error in an action is a fixed line naming the action', { skip: perlMissing }, () => {
  const gusConfig = 'package GUS::Supported::GusConfig; sub new { bless {}, shift } sub getDbiDsn { die "SENTINEL dbiDsn=dbi:Pg:dbname=x\\n" } 1;';
  const r = runScript(stubGusHome({ 'DBI.pm': 'package DBI; 1;', 'GUS/Supported/GusConfig.pm': gusConfig }), 'list');
  assert.notEqual(r.status, 0);
  assert.equal(r.stderr, 'sandboxAdmin: list failed unexpectedly\n');
});
