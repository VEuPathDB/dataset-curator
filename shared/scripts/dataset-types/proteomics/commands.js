import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { extname, join } from 'node:path';
import { writeJsonAtomic } from '../../genome/workdir.js';
import { sha256File } from '../../lib/file-hash.js';
import { listSheets, readSheet } from '../../lib/xlsx.js';
import { pullStaging } from '../../lib/staging-pull.js';

export const FETCH_SCHEMA_VERSION = 1;
export const INVENTORY_SCHEMA_VERSION = 1;
const HEADER_SCAN = 20;
const DESCRIPTION_TEXT_LIMIT = 2000;

export const workFiles = (workArea) => ({
  inputDir: join(workArea, 'input'), fetchJson: join(workArea, 'fetch.json'), inventoryJson: join(workArea, 'inventory.json')
});

/**
 * Pulls every staged file (manifest.staging: [{ path, sha256 }]) into input/, refusing any whose digest differs from the
 * proposal's, and writes fetch.json last. remote.pull(path, dest, { files }) is lib/remote.js's.
 */
export function runFetch({ workArea, proposalId, staging, stagingHost, stagingPath, remote, against, pendingGenomes = [] }) {
  if (!staging?.length) throw new Error(`proposal ${proposalId} stages no files`);
  for (const s of staging) if (!s?.sha256) throw new Error(`the proposal records no sha256 for ${s?.path ?? 'a staged file'}; it cannot be checked`);
  const files = workFiles(workArea);
  mkdirSync(workArea, { recursive: true });
  for (const stale of [files.fetchJson, files.inventoryJson]) rmSync(stale, { force: true });
  rmSync(files.inputDir, { recursive: true, force: true });
  pullStaging({ remote, staging: { host: stagingHost }, proposalId, path: stagingPath, listed: staging, dest: files.inputDir });
  for (const s of staging) chmodSync(join(files.inputDir, s.path), 0o444);
  const record = {
    schemaVersion: FETCH_SCHEMA_VERSION, proposalId, against, pendingGenomes,
    files: staging.map((s) => ({ path: s.path, sha256: s.sha256 })), fetchedAt: new Date().toISOString()
  };
  writeJsonAtomic(files.fetchJson, record);
  return record;
}

const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;
const isNumber = (v) => NUMBER.test(v.trim());

/** A guess, from a numeric column's range, of whether its values are raw or logged; always for the data loader to confirm. */
export function loggedGuess(min, max, { integers = false } = {}) {
  if (max > 100 || integers) return 'raw';
  if (min >= 10 && max <= 45) return 'log2?';
  if (min >= 2 && max <= 14) return 'log10?';
  return null;
}

const DESCRIPTION_SHEET = /desc|read\s*me|about|info|legend|notes/i;
const SIZE_MENTIONS = [/\b(\d+)\s*-?\s*plex\b/gi, /\b(\d+)\s+(?:samples?|channels?)\b/gi];

/** Study-size phrases in a description-like sheet that name a count other than the proposal's sample count. */
export function descriptionMentions(sheetName, text, sampleCount) {
  if (!DESCRIPTION_SHEET.test(sheetName)) return [];
  return SIZE_MENTIONS.flatMap((re) => [...text.matchAll(re)])
    .filter((m) => Number(m[1]) !== sampleCount)
    .sort((a, b) => a.index - b.index)
    .map((m) => m[0]);
}

function splitCsvLine(line) {
  const cells = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"' && quoted && line[i + 1] === '"') { cur += '"'; i++; }
    else if (ch === '"') quoted = !quoted;
    else if (ch === ',' && !quoted) { cells.push(cur); cur = ''; }
    else cur += ch;
  }
  cells.push(cur);
  return cells;
}

function delimitedRows(text, csv) {
  const lines = text.split(/\r?\n/);
  while (lines.length && lines.at(-1) === '') lines.pop();
  return lines.map((l) => (csv ? splitCsvLine(l) : l.split('\t')));
}

const XLSX = new Set(['.xlsx', '.xlsm']);

async function* sheetsOf(path, file) {
  if (XLSX.has(extname(file).toLowerCase())) {
    for (const { name } of listSheets(path)) yield { name, rows: (await readSheet(path, name)).rows };
    return;
  }
  yield { name: file, rows: delimitedRows(readFileSync(path, 'utf-8'), extname(file).toLowerCase() === '.csv') };
}

const filled = (row) => row.filter((c) => c.trim() !== '');

function describeSheet(name, rawRows) {
  const rows = [...rawRows];
  while (rows.length && !filled(rows.at(-1)).length) rows.pop();
  const width = rows.reduce((w, r) => Math.max(w, r.length), 0);
  const widest = rows.slice(0, HEADER_SCAN).reduce((w, r) => Math.max(w, filled(r).length), 0);
  const header = rows.slice(0, HEADER_SCAN).findIndex((r) => {
    const cells = filled(r);
    return cells.length && cells.length >= Math.ceil(widest / 2) && !cells.some(isNumber);
  });
  const stats = Array.from({ length: width }, () => ({ nonEmpty: 0, numeric: 0, integers: true, min: Infinity, max: -Infinity }));
  for (let r = header + 1; r < rows.length; r++) {
    for (let i = 0; i < width; i++) {
      const v = (rows[r][i] ?? '').trim();
      if (v === '') continue;
      const st = stats[i];
      st.nonEmpty++;
      if (!isNumber(v)) continue;
      const n = Number(v);
      st.numeric++;
      if (n < st.min) st.min = n;
      if (n > st.max) st.max = n;
      if (!Number.isInteger(n)) st.integers = false;
    }
  }
  const columns = stats.map((st, i) => {
    const mostlyNumeric = st.numeric > 0 && st.numeric * 2 >= st.nonEmpty;
    const min = mostlyNumeric ? st.min : null;
    const max = mostlyNumeric ? st.max : null;
    return {
      column: i + 1, header: header >= 0 ? (rows[header][i] ?? '').trim() : '', nonEmpty: st.nonEmpty, numeric: st.numeric,
      min, max, logged: mostlyNumeric ? loggedGuess(min, max, { integers: st.integers }) : null
    };
  });
  const text = rows.map((r) => filled(r).join(' ')).filter(Boolean).join('\n');
  return { sheet: { name, rows: rows.length, headerRow: header >= 0 ? header + 1 : null, columns }, text };
}

/** Describes every sheet of every fetched file (a delimited file is one sheet) and writes inventory.json. */
export async function runInventory({ workArea, sampleCount }) {
  const files = workFiles(workArea);
  if (!existsSync(files.fetchJson)) throw new Error(`no fetch.json in ${workArea}; run proteomics.js fetch first`);
  const fetched = JSON.parse(readFileSync(files.fetchJson, 'utf-8'));
  const out = [];
  const flags = [];
  for (const { path: file, sha256 } of fetched.files) {
    const path = join(files.inputDir, file);
    if (!existsSync(path)) throw new Error(`input/${file} is missing from ${workArea}; run proteomics.js fetch again`);
    if (sha256File(path) !== sha256) throw new Error(`input/${file} changed since fetch; run proteomics.js fetch again`);
    const sheets = [];
    for await (const { name, rows } of sheetsOf(path, file)) {
      const { sheet, text } = describeSheet(name, rows);
      sheets.push(sheet);
      const mentions = descriptionMentions(name, text, sampleCount);
      if (mentions.length) flags.push({ file, sheet: name, sampleCount, mentions, text: text.slice(0, DESCRIPTION_TEXT_LIMIT) });
    }
    out.push({ file, sha256, sheets });
  }
  rmSync(files.inventoryJson, { force: true });
  const record = { schemaVersion: INVENTORY_SCHEMA_VERSION, proposalId: fetched.proposalId, sampleCount, files: out, flags };
  writeJsonAtomic(files.inventoryJson, record);
  return record;
}

const range = (c) => (c.min === null ? '' : `, ${c.min}..${c.max}${c.logged ? `, ${c.logged}` : ''}`);

/** inventory.json as lines for the data loader. */
export function formatInventory(record) {
  const lines = [];
  for (const f of record.files) {
    for (const s of f.sheets) {
      lines.push(`${f.file} / ${s.name}: ${s.rows} rows, header row ${s.headerRow ?? 'none'}, ${s.columns.length} columns`);
      for (const c of s.columns) if (c.nonEmpty) lines.push(`  ${c.column} ${c.header || '(no header)'}: ${c.nonEmpty} values${range(c)}`);
    }
  }
  for (const fl of record.flags) {
    lines.push(`FLAG ${fl.file} / ${fl.sheet} mentions ${fl.mentions.join(', ')}; the proposal has ${fl.sampleCount} samples. Check it is not another study's text:`);
    lines.push(`  ${fl.text.replace(/\n/g, '\n  ')}`);
  }
  return lines.join('\n');
}
