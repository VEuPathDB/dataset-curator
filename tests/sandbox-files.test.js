import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  connectLine,
  removeSandboxFiles,
  sandboxFiles,
  sandboxGusConfigText,
  serviceFileText,
  withServicePort,
  writePrivateFile,
} from '../shared/scripts/lib/sandbox-files.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'sandbox-files-'));

describe('sandboxFiles', () => {
  it('places files under the proposal sandbox directory', () => {
    const f = sandboxFiles('/t', 'P1');
    assert.equal(f.dir, '/t/proposals/P1/sandbox');
    assert.equal(f.serviceFile, '/t/proposals/P1/sandbox/pg_service.conf');
    assert.equal(f.gusConfig, '/t/proposals/P1/sandbox/gus.config');
  });
});

describe('serviceFileText', () => {
  it('renders the service entry without a password', () => {
    assert.equal(
      serviceFileText({ service: 'svc', port: 5433, database: 'db', login: 'me' }),
      '[svc]\nhost=127.0.0.1\nport=5433\ndbname=db\nuser=me\n',
    );
  });
});

describe('withServicePort', () => {
  const text = serviceFileText({ service: 'svc', port: 5433, database: 'db', login: 'me' });
  it('changes only the port line', () => {
    assert.equal(withServicePort(text, 6000), text.replace('port=5433', 'port=6000'));
  });
  it('throws unless there is exactly one port line', () => {
    assert.throws(() => withServicePort('[svc]\nhost=x\n', 6000));
    assert.throws(() => withServicePort('port=1\nport=2\n', 6000));
  });
});

describe('sandboxGusConfigText', () => {
  const text = sandboxGusConfigText({ service: 'svc', login: 'me', password: 'pw', gusUser: 'gu', group: 'UniDB', project: 'PlasmoDB' });
  it('holds the password and points at the service', () => {
    assert.match(text, /^databasePassword=pw$/m);
    assert.match(text, /^dbiDsn=dbi:Pg:service=svc$/m);
    assert.match(text, /^dbVendor=Postgres$/m);
    assert.match(text, /^databaseLogin=me$/m);
    assert.match(text, /^userName=gu$/m);
    assert.match(text, /^group=UniDB$/m);
    assert.match(text, /^project=PlasmoDB$/m);
    assert.match(text, /^perl=\/usr\/bin\/perl$/m);
    assert.match(text, /^md5sum=\/usr\/bin\/md5sum$/m);
    assert.match(text, /^coreSchemaName=core$/m);
  });
  it('refuses an empty password, which GUS rejects', () => {
    assert.throws(() => sandboxGusConfigText({ service: 'svc', login: 'me', password: '', gusUser: 'gu', group: 'UniDB', project: 'PlasmoDB' }), /password/);
  });
  it('refuses a missing group, which GUS looks up in Core.GroupInfo', () => {
    assert.throws(() => sandboxGusConfigText({ service: 'svc', login: 'me', password: 'pw', gusUser: 'gu', project: 'PlasmoDB' }), /group/);
  });
});

describe('connectLine', () => {
  it('connects through the container socket, with no password or port', () => {
    assert.equal(connectLine('c', 'me', 'db'), 'Connect: docker exec -it c psql -U me -d db');
  });
});

describe('writePrivateFile', () => {
  it('writes mode 600 and leaves no temporary file', () => {
    const dir = join(tmp(), 'nested');
    const path = join(dir, 'f');
    writePrivateFile(path, 'x');
    assert.equal(readFileSync(path, 'utf8'), 'x');
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dir).filter((n) => n.includes('.tmp-')), []);
  });
});

describe('removeSandboxFiles', () => {
  it('removes the directory and tolerates its absence', () => {
    const t = tmp();
    const { dir, serviceFile } = sandboxFiles(t, 'P1');
    writePrivateFile(serviceFile, 'x');
    removeSandboxFiles(t, 'P1');
    assert.equal(existsSync(dir), false);
    assert.doesNotThrow(() => removeSandboxFiles(t, 'P1'));
  });
});

describe('path guards', () => {
  for (const id of ['', '.', '..', 'a/b', '../x']) {
    it(`refuses proposal id ${JSON.stringify(id)}`, () => {
      assert.throws(() => sandboxFiles('/t', id), new RegExp(`proposal id ".*" must be a plain directory name`));
      assert.throws(() => removeSandboxFiles('/t', id), /must be a plain directory name/);
    });
  }
  it('creates the directory with the umask default, so another loader can remove it, and the file 600', () => {
    const dir = join(tmp(), 'priv');
    writePrivateFile(join(dir, 'f'), 'x');
    assert.equal(statSync(dir).mode & 0o777, 0o777 & ~process.umask());
    assert.equal(statSync(join(dir, 'f')).mode & 0o777, 0o600);
  });
});
