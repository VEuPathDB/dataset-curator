import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { writeFileAtomic, writeJsonAtomic } from '../../genome/workdir.js';
import { sha256File } from '../../lib/file-hash.js';
import { listSheets, readSheet, sheetToTsv } from '../../lib/xlsx.js';
import { guessMapping, mappingProblems, quantAnalysisConfig, quantTab } from './quant.js';
import { pullStaging } from '../../lib/staging-pull.js';
import { PEPTIDE_CLASS, peptideMappingProblems, peptideProps, proteinCount, transformClasses } from './peptides.js';
import { defaultExec, failureOutput } from '../../lib/tools/exec.js';

export const FETCH_SCHEMA_VERSION = 1;
export const INVENTORY_SCHEMA_VERSION = 1;
export const MAPPING_SCHEMA_VERSION = 1;
export const CONVERT_SCHEMA_VERSION = 1;
const HEADER_SCAN = 20;
const DESCRIPTION_TEXT_LIMIT = 2000;

export const workFiles = (workArea) => ({
  inputDir: join(workArea, 'input'), fetchJson: join(workArea, 'fetch.json'), inventoryJson: join(workArea, 'inventory.json'), convertJson: join(workArea, 'convert.json')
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

const entryKey = (entry) => `${entry.datasetClass}/${entry.name}`;
const entryDir = (entry) => `${entry.datasetClass}__${entry.name}`;
export const mappingPath = (workArea, entry) => join(workArea, 'mapping', `${entryDir(entry)}.json`);
const readJson = (path) => JSON.parse(readFileSync(path, 'utf-8'));

function readRecord(path, what, step) {
  if (!existsSync(path)) throw new Error(`no ${what} in ${dirname(path)}; run proteomics.js ${step} first`);
  return readJson(path);
}

/** An entry's samples from samples.json; throws when the entry has none. */
export function entrySamples(samplesJson, entry) {
  const samples = samplesJson?.entries?.[entryKey(entry)]?.samples;
  if (!Array.isArray(samples) || !samples.length) throw new Error(`entry ${entryKey(entry)} has no samples in samples.json`);
  return samples;
}

/** The entry's proposed quant mapping, guessed from inventory.json, for the data loader to edit and confirm. */
export function proposeMapping({ workArea, samples }) {
  return guessMapping(readRecord(workFiles(workArea).inventoryJson, 'inventory.json', 'inventory'), samples);
}

/** Saves a confirmed mapping (with the fetched input's digest) as mapping/<class>__<name>.json. */
const problemsOf = (entry) => (entry.datasetClass === PEPTIDE_CLASS ? peptideMappingProblems : mappingProblems);

export function writeMapping({ workArea, entry, samples, mapping }) {
  const { input, ...rest } = mapping;
  const problems = problemsOf(entry)(rest, samples);
  if (problems.length) throw new Error(`mapping for ${entryKey(entry)}:\n  - ${problems.join('\n  - ')}`);
  const fetched = readRecord(workFiles(workArea).fetchJson, 'fetch.json', 'fetch');
  const file = fetched.files.find((f) => f.path === rest.file);
  if (!file) throw new Error(`mapping for ${entryKey(entry)} names ${rest.file}, which fetch.json does not list`);
  const path = mappingPath(workArea, entry);
  mkdirSync(dirname(path), { recursive: true });
  writeJsonAtomic(path, { schemaVersion: MAPPING_SCHEMA_VERSION, entry: entryKey(entry), ...rest, input: { file: file.path, sha256: file.sha256 } });
  return path;
}

async function rowsOf(path, file, sheet) {
  for await (const s of sheetsOf(path, file)) if (s.name === sheet) return s.rows;
  throw new Error(`${file} has no sheet ${sheet}`);
}

/** The entry's confirmed mapping and its input's rows, refusing a mapping or input stale against fetch.json. */
async function confirmedInput(workArea, entry, samples) {
  const files = workFiles(workArea);
  const key = entryKey(entry);
  const mPath = mappingPath(workArea, entry);
  const mapping = readRecord(mPath, `mapping for ${key}`, 'map --write');
  const problems = problemsOf(entry)(mapping, samples);
  if (problems.length) throw new Error(`mapping for ${key} cannot convert:\n  - ${problems.join('\n  - ')}`);
  const fetched = readRecord(files.fetchJson, 'fetch.json', 'fetch');
  const current = fetched.files.find((f) => f.path === mapping.input?.file);
  if (!current || current.sha256 !== mapping.input.sha256) {
    throw new Error(`mapping for ${key} was confirmed against ${mapping.input?.file} ${mapping.input?.sha256}, but fetch.json has ${current?.sha256 ?? 'no such file'}; run proteomics.js map again`);
  }
  const inputPath = join(files.inputDir, current.path);
  if (sha256File(inputPath) !== current.sha256) throw new Error(`input/${current.path} changed since fetch; run proteomics.js fetch again`);
  return { key, mPath, mapping, fetched, rows: await rowsOf(inputPath, current.path, mapping.sheet) };
}

function freshDirs(workArea, entry) {
  const dirs = { finalDir: join(workArea, 'final', entryDir(entry)), wsDir: join(workArea, 'workspace', entryDir(entry)) };
  for (const dir of Object.values(dirs)) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
  }
  return dirs;
}

function recordConvert(workArea, proposalId, key, record) {
  const { convertJson } = workFiles(workArea);
  const previous = existsSync(convertJson) ? readJson(convertJson) : null;
  const entries = previous?.schemaVersion === CONVERT_SCHEMA_VERSION ? previous.entries : {};
  writeJsonAtomic(convertJson, { schemaVersion: CONVERT_SCHEMA_VERSION, proposalId, entries: { ...entries, [key]: record } });
  return record;
}

const flattened = (replaced) => (replaced ? [{ check: 'cells-flattened', severity: 'info', count: replaced, message: 'cells with tabs or newlines had them replaced by spaces in the extracted TSV', sample: [] }] : []);
const digests = (workArea, rels) => Object.fromEntries(rels.map((rel) => [rel, sha256File(join(workArea, rel))]));

/** Converts a quant entry by its confirmed mapping into final/<class>__<name>/ and records it in convert.json. */
export async function runQuantConvert({ workArea, entry, samples }) {
  const { key, mPath, mapping, fetched, rows } = await confirmedInput(workArea, entry, samples);
  const tab = quantTab(rows, mapping);
  const tabName = `${entry.name}.tab`;
  const { tsv, replaced } = sheetToTsv(rows);
  const outputs = {
    [join('final', entryDir(entry), tabName)]: tab.text,
    [join('final', entryDir(entry), 'analysisConfig.xml')]: quantAnalysisConfig(entry.name, tabName, mapping.logged),
    [join('workspace', entryDir(entry), `${mapping.sheet}.tsv`)]: tsv,
    [join('workspace', entryDir(entry), 'mapping.json')]: readFileSync(mPath, 'utf-8')
  };
  freshDirs(workArea, entry);
  for (const [rel, text] of Object.entries(outputs)) writeFileAtomic(join(workArea, rel), text);
  return recordConvert(workArea, fetched.proposalId, key, {
    entry: key, input: mapping.input, mapping: sha256File(mPath), rows: tab.rows, filtered: tab.filtered, logged: mapping.logged,
    outputs: digests(workArea, Object.keys(outputs)), findings: [...tab.findings, ...flattened(replaced)]
  });
}

/**
 * Converts a peptide entry through the build's parseSimpleMassSpec.pl, one output per sample, into
 * final/<class>__<name>/<sampleId>.tab; tool is the massSpecTransform tool. A class the build lacks stops.
 */
export async function runPeptideConvert({ workArea, entry, samples, tool, exec = defaultExec }) {
  const { key, mPath, mapping, fetched, rows } = await confirmedInput(workArea, entry, samples);
  if (!transformClasses(readFileSync(tool.module, 'utf-8')).includes(mapping.class)) {
    throw new Error(`${key} needs a new MassSpecTransform subclass in ApiCommonData (${mapping.class} not in ${tool.version})`);
  }
  const { finalDir, wsDir } = freshDirs(workArea, entry);
  const { tsv, replaced } = sheetToTsv(rows);
  const tsvPath = join(wsDir, `${mapping.sheet}.tsv`);
  writeFileAtomic(tsvPath, tsv);
  writeFileAtomic(join(wsDir, 'mapping.json'), readFileSync(mPath, 'utf-8'));
  const rels = [join('workspace', entryDir(entry), `${mapping.sheet}.tsv`), join('workspace', entryDir(entry), 'mapping.json')];
  const proteins = {};
  for (const sample of mapping.samples) {
    const propsPath = join(wsDir, `${sample.sampleId}.props`);
    const outPath = join(finalDir, `${sample.sampleId}.tab`);
    writeFileAtomic(propsPath, peptideProps(mapping, sample));
    try {
      exec(tool.perl, [tool.script, '-data_file', tsvPath, '-output_file', outPath, '-config_file', propsPath], { env: tool.env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { throw new Error(`${key} ${sample.sampleId}: parseSimpleMassSpec.pl failed: ${failureOutput(e)}`); }
    proteins[sample.sampleId] = existsSync(outPath) ? proteinCount(readFileSync(outPath, 'utf-8')) : 0;
    rels.push(join('workspace', entryDir(entry), `${sample.sampleId}.props`), join('final', entryDir(entry), `${sample.sampleId}.tab`));
  }
  const empty = Object.keys(proteins).filter((id) => !proteins[id]);
  const findings = empty.length
    ? [{ check: 'no-proteins', severity: 'error', count: empty.length, message: 'MassSpecTransform wrote no proteins; check the class, skip lines, header regex and columns', sample: empty }]
    : [];
  return recordConvert(workArea, fetched.proposalId, key, {
    entry: key, input: mapping.input, mapping: sha256File(mPath), class: mapping.class, apiCommonData: tool.version, proteins,
    outputs: digests(workArea, rels.filter((rel) => existsSync(join(workArea, rel)))), findings: [...findings, ...flattened(replaced)]
  });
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
