import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isSandboxName,
  sandboxGusConfigPath,
  sandboxGusConfigText,
  sandboxName,
  writeSandboxGusConfig,
} from '../shared/scripts/lib/sandbox-db.js';

const TEMPLATE =
  'dbVendor=Postgres\ndbiDsn=dbi:Pg:dbname=unidb_rebuild02_isftest;host=localhost;port=5432\ndatabasePassword=SENTINEL\n';
const SRC = '/somewhere/gus.config';

describe('sandboxName', () => {
  it('matches the documented value', () => {
    assert.equal(sandboxName('jbrestel', 'GCA_000091225.2'), 'jbrestel_sbx_gca_000091225_2_c63a2779');
  });

  it('keeps ids that clean to the same text apart', () => {
    assert.equal(sandboxName('j', 'GCA_1.2'), 'j_sbx_gca_1_2_fe3385a9');
    assert.equal(sandboxName('j', 'GCA_1_2'), 'j_sbx_gca_1_2_2c1bff1c');
  });

  it('cleans the user', () => {
    assert.ok(sandboxName('J.Doe--x', 'A').startsWith('j_doe_x_sbx_a_'));
    assert.ok(sandboxName('9bob', 'A').startsWith('u9bob_sbx_'));
    assert.ok(sandboxName('', 'A').startsWith('u_sbx_'));
  });

  it('cuts only the id to fit 63 bytes', () => {
    const name = sandboxName('jbrestel', 'x'.repeat(100));
    assert.equal(name.length, 63);
    assert.ok(name.startsWith('jbrestel_sbx_'));
    assert.match(name, /_[0-9a-f]{8}$/);
    assert.equal(name.slice(-8), sandboxName('jbrestel', 'x'.repeat(100)).slice(-8));
  });

  it('throws when the user prefix alone exceeds the limit', () => {
    assert.throws(() => sandboxName('a'.repeat(60), 'x'), /60 characters.*63/);
  });

  it('always yields a valid sandbox name', () => {
    for (const [u, id] of [['jbrestel', 'A'], ['', ''], ['9', '!!!']]) {
      assert.ok(isSandboxName(sandboxName(u, id)), `${u}/${id}`);
    }
  });
});

describe('isSandboxName', () => {
  it('rejects other databases', () => {
    assert.equal(isSandboxName('unidb_rebuild02_isftest'), false);
    assert.equal(isSandboxName('x_sbx_a_ABCDEF12'), false);
    assert.equal(isSandboxName(`j_sbx_${'a'.repeat(60)}_abcdef12`), false);
  });
});

describe('sandboxGusConfigText', () => {
  it('rewrites only dbname', () => {
    const out = sandboxGusConfigText(TEMPLATE, 'jbrestel_sbx_a_x', SRC);
    assert.equal(out, TEMPLATE.replace('unidb_rebuild02_isftest', 'jbrestel_sbx_a_x'));
  });

  const refusals = {
    'no dbiDsn': 'dbVendor=Postgres\ndatabasePassword=SENTINEL\n',
    'commented dbiDsn': '#dbiDsn=dbi:Pg:dbname=a;host=h\ndatabasePassword=SENTINEL\n',
    'no dbname': 'dbiDsn=dbi:Pg:host=localhost\ndatabasePassword=SENTINEL\n',
    'two dbiDsn': 'dbiDsn=dbi:Pg:dbname=a\ndbiDsn=dbi:Pg:dbname=b\ndatabasePassword=SENTINEL\n',
  };
  for (const [label, text] of Object.entries(refusals)) {
    it(`refuses ${label} without leaking the text`, () => {
      assert.throws(
        () => sandboxGusConfigText(text, 'db', SRC),
        (err) => err.message.includes(SRC) && /dbiDsn|dbname/.test(err.message) && !err.message.includes('SENTINEL'),
      );
    });
  }
});

describe('sandboxGusConfigPath', () => {
  it('places it under the proposal', () => {
    assert.equal(sandboxGusConfigPath('/t', 'P1'), '/t/proposals/P1/sandbox/gus.config');
  });
});

describe('writeSandboxGusConfig', () => {
  it('writes the rewritten config with mode 0600', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sbx-'));
    const src = join(dir, 'src.config');
    const dest = join(dir, 'nested', 'sandbox', 'gus.config');
    writeFileSync(src, TEMPLATE);
    writeSandboxGusConfig(src, dest, 'j_sbx_a_x');
    assert.equal(statSync(dest).mode & 0o777, 0o600);
    assert.match(readFileSync(dest, 'utf8'), /dbname=j_sbx_a_x;/);
  });

  it('keeps mode 0600 when overwriting a looser existing file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sbx-'));
    const src = join(dir, 'src.config');
    const dest = join(dir, 'gus.config');
    writeFileSync(src, TEMPLATE);
    writeFileSync(dest, 'old', { mode: 0o644 });
    writeSandboxGusConfig(src, dest, 'j_sbx_a_x');
    assert.equal(statSync(dest).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dir).sort(), ['gus.config', 'src.config']);
  });
});
