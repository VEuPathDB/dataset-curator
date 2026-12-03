import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export function sandboxFiles(typeDir, proposalId) {
  if (!proposalId || proposalId === '.' || proposalId === '..' || basename(proposalId) !== proposalId) {
    throw new Error(`proposal id "${proposalId}" must be a plain directory name`);
  }
  const dir = join(typeDir, 'proposals', proposalId, 'sandbox');
  return { dir, serviceFile: join(dir, 'pg_service.conf'), gusConfig: join(dir, 'gus.config') };
}

export const serviceFileText = ({ service, port, database, login }) =>
  `[${service}]\nhost=127.0.0.1\nport=${port}\ndbname=${database}\nuser=${login}\n`;

export function withServicePort(text, port) {
  const count = text.match(/^port=.*$/gm)?.length ?? 0;
  if (count !== 1) throw new Error(`Expected exactly one port= line in the service file, found ${count}`);
  return text.replace(/^port=.*$/m, `port=${port}`);
}

/** The one file holding the sandbox password: GUS's PropertySet refuses an empty databasePassword. */
export function sandboxGusConfigText({ service, login, password, gusUser, group, project }) {
  if (!password) throw new Error('gus.config needs the sandbox password; GUS refuses an empty databasePassword');
  if (!group) throw new Error("gus.config needs the GUS user's group; GUS refuses a group not in Core.GroupInfo");
  return [
    'dbVendor=Postgres',
    `dbiDsn=dbi:Pg:service=${service}`,
    `databaseLogin=${login}`,
    `databasePassword=${password}`,
    `userName=${gusUser}`,
    `group=${group}`,
    `project=${project}`,
    'perl=/usr/bin/perl',
    'md5sum=/usr/bin/md5sum',
    'coreSchemaName=core',
    '',
  ].join('\n');
}

export function writePrivateFile(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(temp, text, { mode: 0o600, flag: 'wx' });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function removeSandboxFiles(typeDir, proposalId) {
  rmSync(sandboxFiles(typeDir, proposalId).dir, { recursive: true, force: true });
}

export const connectLine = (container, login, database) => `Connect: docker exec -it ${container} psql -U ${login} -d ${database}`;

export const startedLine = (container, { was, port }) => `Started sandbox ${container} again (it was ${was}); port ${port}`;
