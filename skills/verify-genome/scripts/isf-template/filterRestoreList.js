#!/usr/bin/env node
/**
 * filterRestoreList.js - Applies restore-filter.json to a `pg_restore -l` listing, and checks the roles the
 * filtered restore names against the roles the template image creates.
 *
 * Usage:
 *   node filterRestoreList.js filter <toc> [config]      kept listing on stdout; exit 1 if a rule matches nothing
 *   node filterRestoreList.js roles <sql> [config]       exit 1 listing each role outside the allowed set
 *   node filterRestoreList.js build-args [config]        ROLES=… and NON_EMPTY=… lines for docker build
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_CONFIG = join(dirname(fileURLToPath(import.meta.url)), 'restore-filter.json');

const MULTI_WORD_TYPES = [
  'FOREIGN DATA WRAPPER', 'FOREIGN TABLE', 'USER MAPPING', 'TABLE DATA', 'TABLE ATTACH', 'SEQUENCE SET', 'SEQUENCE OWNED BY',
  'DEFAULT ACL', 'FK CONSTRAINT', 'CHECK CONSTRAINT', 'INDEX ATTACH', 'MATERIALIZED VIEW', 'MATERIALIZED VIEW DATA',
  'LARGE OBJECT', 'BLOB DATA', 'BLOB METADATA', 'DATABASE PROPERTIES', 'EVENT TRIGGER', 'PROCEDURAL LANGUAGE', 'ACCESS METHOD',
  'OPERATOR CLASS', 'OPERATOR FAMILY', 'PUBLICATION TABLE', 'PUBLICATION TABLES IN SCHEMA', 'SUBSCRIPTION TABLE',
  'ROW SECURITY', 'SECURITY LABEL', 'SHELL TYPE', 'STATISTICS DATA', 'TEXT SEARCH CONFIGURATION', 'TEXT SEARCH DICTIONARY',
  'TEXT SEARCH PARSER', 'TEXT SEARCH TEMPLATE'
].sort((a, b) => b.length - a.length);

const TOC_LINE = /^(\d+); \d+ \d+ (.*)$/;

export function parseTocLine(line) {
  const m = TOC_LINE.exec(line.replace(/\r$/, ''));
  if (!m) return null;
  const rest = m[2];
  const type = MULTI_WORD_TYPES.find((t) => rest.startsWith(`${t} `)) ?? rest.split(' ')[0];
  const words = rest.slice(type.length + 1).split(' ');
  return { id: m[1], type, schema: words[0], tag: words.slice(1, -1).join(' '), owner: words.at(-1) };
}

const globRegex = (glob) => new RegExp(`^${glob.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);

export function filterToc(listText, config) {
  const rules = config.exclude.map((rule) => ({ rule, schema: globRegex(rule.schema), name: globRegex(rule.name), hits: 0 }));
  const kept = [];
  const excluded = [];
  for (const line of listText.split('\n')) {
    const entry = parseTocLine(line);
    const hit = entry && rules.find((r) => r.rule.type === entry.type && r.schema.test(entry.schema) && r.name.test(entry.tag));
    if (!hit) {
      kept.push(line);
      continue;
    }
    hit.hits++;
    excluded.push({ line, reason: hit.rule.reason, rule: hit.rule });
  }
  return { kept: kept.join('\n'), excluded, unmatched: rules.filter((r) => r.hits === 0).map((r) => r.rule) };
}

const ROLE_LIST_END = /\s+(?:WITH\s+(?:GRANT|ADMIN|INHERIT|SET)\s+OPTION.*|GRANTED\s+BY\s+.*|CASCADE|RESTRICT)$/i;

const roleNames = (list) =>
  list.replace(/;$/, '').replace(ROLE_LIST_END, '').split(',')
    .map((r) => r.trim().replace(/^GROUP\s+/i, ''))
    .filter((r) => r && r.toUpperCase() !== 'PUBLIC')
    .map((r) => (r.startsWith('"') ? r.slice(1, -1).replace(/""/g, '"') : r));

function rolesInStatement(statement) {
  const roles = [];
  const owner = /^ALTER\s.*\sOWNER\s+TO\s+(.+)$/i.exec(statement);
  if (owner) roles.push(...roleNames(owner[1]));
  const forRole = /^ALTER\s+DEFAULT\s+PRIVILEGES\s+FOR\s+(?:ROLE|USER)\s+(.+?)\s+(?:IN\s+SCHEMA\s|GRANT\s|REVOKE\s)/i.exec(statement);
  if (forRole) roles.push(...roleNames(forRole[1]));
  const grant = /(?:^|\s)GRANT\s.*\sTO\s+(.+)$/i.exec(statement);
  if (grant) roles.push(...roleNames(grant[1]));
  const revoke = /(?:^|\s)REVOKE\s.*\sFROM\s+(.+)$/i.exec(statement);
  if (revoke) roles.push(...roleNames(revoke[1]));
  return roles;
}

export function rolesNamed(sqlText) {
  const statements = sqlText.split('\n').filter((l) => !l.startsWith('--')).join('\n').split(/(?<=;)\s*\n/)
    .map((s) => s.trim().replace(/\s+/g, ' '))
    .filter((s) => /^(ALTER|GRANT|REVOKE)\s/i.test(s));
  return statements.flatMap((statement) => rolesInStatement(statement).map((role) => ({ role, statement })));
}

const allowedRoles = (config) => new Set([...config.roles.owners, ...config.roles.grantees]);

export function disallowedRoles(sqlText, config) {
  const allowed = allowedRoles(config);
  return rolesNamed(sqlText).filter((r) => !allowed.has(r.role));
}

function main([command, file, configPath = DEFAULT_CONFIG]) {
  const usage = 'usage: filterRestoreList.js filter <toc> [config] | roles <sql> [config] | build-args [config]';
  if (command === 'build-args') {
    const config = JSON.parse(readFileSync(file ?? DEFAULT_CONFIG, 'utf-8'));
    process.stdout.write(`ROLES=${[...allowedRoles(config)].join(' ')}\nNON_EMPTY=${config.nonEmpty.join(' ')}\n`);
    return 0;
  }
  if (!['filter', 'roles'].includes(command) || !file) {
    console.error(usage);
    return 2;
  }
  const config = JSON.parse(readFileSync(configPath, 'utf-8'));
  const text = readFileSync(file, 'utf-8');
  if (command === 'filter') {
    const { kept, excluded, unmatched } = filterToc(text, config);
    for (const rule of config.exclude) {
      const n = excluded.filter((e) => e.rule === rule).length;
      if (n) console.error(`excluded ${n}: ${rule.reason}`);
    }
    if (unmatched.length) {
      console.error(`${configPath}: these rules match no entry in ${file}; fix them to the listing:`);
      for (const r of unmatched) console.error(`  ${r.type} ${r.schema} ${r.name}`);
      return 1;
    }
    process.stdout.write(kept);
    return 0;
  }
  const bad = disallowedRoles(text, config);
  if (!bad.length) return 0;
  const byRole = new Map();
  for (const r of bad) byRole.set(r.role, [...(byRole.get(r.role) ?? []), r]);
  console.error(`${file} names roles the template image does not create (allowed: ${[...allowedRoles(config)].join(', ')}):`);
  for (const [role, uses] of byRole) console.error(`  ${role}: ${uses[0].statement}${uses.length > 1 ? ` (and ${uses.length - 1} more)` : ''}`);
  return 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
