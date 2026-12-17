import { escapeXml } from '../_common.js';

export const LEVELS = ['protein-group', 'gene'];
export const LOGGED = ['no', 'log2', 'log10'];
const SAMPLE_LIMIT = 5;

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const tokenMatch = (header, word) => new RegExp(`(^|[^A-Za-z0-9])${escapeRegex(word)}($|[^A-Za-z0-9])`, 'i').test(header);
const ID_HEADER = /accession|protein|gene|\bid\b/i;
const LOGGED_OF = { raw: 'no', 'log2?': 'log2', 'log10?': 'log10' };

/** A first guess at an entry's quant mapping from inventory.json, with the evidence for each choice; the loader confirms it. */
export function guessMapping(inventory, samples) {
  const evidence = [];
  let best = null;
  for (const f of inventory.files) {
    for (const s of f.sheets) {
      const numeric = s.columns.filter((c) => c.min !== null).length;
      if (!best || numeric > best.numeric) best = { file: f.file, sheet: s, numeric };
    }
  }
  if (!best) throw new Error('inventory.json describes no sheets');
  const { sheet } = best;
  evidence.push(`${best.file} / ${sheet.name}: most numeric columns (${best.numeric}); header row ${sheet.headerRow ?? 'none'}`);
  const text = sheet.columns.filter((c) => c.min === null && c.nonEmpty);
  const id = text.find((c) => ID_HEADER.test(c.header)) ?? text[0];
  evidence.push(id ? `ID column ${id.column} (${id.header || 'no header'})` : 'no text column for IDs');
  const mapped = samples.map((s) => {
    const c = sheet.columns.find((col) => col.min !== null && (tokenMatch(col.header, s.label) || tokenMatch(col.header, s.sampleId)));
    evidence.push(c ? `${s.sampleId} (${s.label}) -> column ${c.column} (${c.header})` : `${s.sampleId} (${s.label}): no column header names it`);
    return { sampleId: s.sampleId, column: c?.column ?? null };
  });
  const cols = mapped.map((m) => sheet.columns[m.column - 1]).filter(Boolean);
  const guesses = [...new Set(cols.map((c) => c.logged))];
  const logged = guesses.length === 1 ? LOGGED_OF[guesses[0]] ?? null : null;
  evidence.push(`logged: column guesses ${guesses.join(', ') || 'none'}; always confirm`);
  const measure = cols.length ? commonWords(cols.map((c) => c.header), samples) : null;
  return {
    mapping: {
      file: best.file, sheet: sheet.name, headerRow: sheet.headerRow, idColumn: id?.column ?? null, level: 'gene',
      measure, logged, samples: mapped
    },
    evidence
  };
}

function commonWords(headers, samples) {
  const strip = new Set(samples.flatMap((s) => [s.label, s.sampleId].map((w) => w.toLowerCase())));
  const words = headers.map((h) => h.split(/\s+/).filter((w) => !strip.has(w.toLowerCase())));
  return words[0].filter((w) => words.every((ws) => ws.includes(w))).join(' ') || null;
}

const isInt = (v) => Number.isInteger(v) && v >= 1;

/** Why mapping cannot convert an entry with samples; [] when it can. */
export function mappingProblems(mapping, samples) {
  const m = mapping ?? {};
  const problems = [];
  if (typeof m.file !== 'string' || !m.file) problems.push('file is required');
  if (typeof m.sheet !== 'string' || !m.sheet) problems.push('sheet is required');
  if (!isInt(m.headerRow)) problems.push('headerRow must be a row number');
  if (!isInt(m.idColumn)) problems.push('idColumn must be a column number');
  if (!LEVELS.includes(m.level)) problems.push(`level must be one of ${LEVELS.join(', ')}`);
  if (m.groupSeparator !== undefined && (typeof m.groupSeparator !== 'string' || !m.groupSeparator)) problems.push('groupSeparator must be a non-empty string');
  for (const re of m.idStrip ?? []) {
    try { new RegExp(re); } catch { problems.push(`idStrip ${re} is not a regex`); }
  }
  if (m.rowFilter !== undefined && (!isInt(m.rowFilter?.column) || typeof m.rowFilter?.equals !== 'string')) problems.push('rowFilter needs column (a number) and equals (a string)');
  if (typeof m.measure !== 'string' || !m.measure) problems.push('measure is required');
  if (!LOGGED.includes(m.logged)) problems.push(`logged must be one of ${LOGGED.join(', ')}`);
  const mapped = Array.isArray(m.samples) ? m.samples : [];
  if (!mapped.length) problems.push('samples must list at least one sample');
  for (const s of mapped) if (!isInt(s?.column)) problems.push(`sample ${s?.sampleId} needs a column number`);
  const ids = mapped.map((s) => s?.sampleId);
  const want = samples.map((s) => s.sampleId);
  const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (dup.length) problems.push(`samples repeat ${[...new Set(dup)].join(', ')}`);
  const missing = want.filter((id) => !ids.includes(id));
  if (missing.length) problems.push(`samples are missing ${missing.join(', ')}`);
  const extra = ids.filter((id) => !want.includes(id));
  if (extra.length) problems.push(`samples ${extra.join(', ')} are not the entry's`);
  return problems;
}

const finding = (check, severity, message, items) => ({ check, severity, count: items.length, message, sample: items.slice(0, SAMPLE_LIMIT) });

const NA_LIKE = /^(NA|N\/A|#N\/A|NaN|[-+]?Inf(inity)?)$/i;

/** The gene x sample tab from a sheet's rows, values as written (NA-like cells blanked): an ID's own row wins; an ID only in protein groups takes its first group's. */
export function quantTab(rows, mapping) {
  const strip = (mapping.idStrip ?? []).map((re) => new RegExp(re));
  const cell = (row, col) => (row[col - 1] ?? '').trim();
  const byId = new Map();
  const dups = [];
  const empty = [];
  let filtered = 0;
  let blanked = 0;
  for (const row of rows.slice(mapping.headerRow)) {
    const raw = cell(row, mapping.idColumn);
    if (!raw) continue;
    if (mapping.rowFilter && cell(row, mapping.rowFilter.column) !== mapping.rowFilter.equals) { filtered++; continue; }
    const values = mapping.samples.map((s) => cell(row, s.column)).map((v) => (NA_LIKE.test(v) ? (blanked++, '') : v));
    if (values.every((v) => v === '')) { empty.push(raw); continue; }
    const members = mapping.level === 'protein-group' && mapping.groupSeparator ? raw.split(mapping.groupSeparator) : [raw];
    const ids = [...new Set(members.map((m) => strip.reduce((acc, re) => acc.replace(re, ''), m.trim())).filter(Boolean))];
    const own = ids.length === 1;
    for (const id of ids) {
      const seen = byId.get(id) ?? byId.set(id, {}).get(id);
      if (!own) { seen.group ??= values; continue; }
      if (seen.own) dups.push(id);
      else seen.own = values;
    }
  }
  const out = [];
  const fromGroups = [];
  for (const [id, { own, group }] of byId) {
    if (!own) fromGroups.push(id);
    out.push([id, ...(own ?? group)].join('\t'));
  }
  const findings = [];
  if (!out.length) findings.push(finding('no-rows', 'error', 'the converted tab has no data rows; check the sheet, header row, ID column and row filter', []));
  if (dups.length) findings.push(finding('duplicate-id', 'warning', 'IDs with more than one row of their own after stripping; the first was kept', dups));
  if (fromGroups.length) findings.push(finding('group-values', 'warning', 'IDs with no row of their own carry the values of the first protein group naming them', fromGroups));
  if (empty.length) findings.push(finding('no-values', 'warning', 'rows with no value in any mapped sample column were left out', empty));
  if (blanked) findings.push({ check: 'na-blanked', severity: 'info', count: blanked, message: 'NA-like cells (NA, NaN, #N/A, Inf, -Inf) were written as blanks, which load as NA', sample: [] });
  const header = ['ID', ...mapping.samples.map((s) => s.sampleId)].join('\t');
  return { text: `${[header, ...out].join('\n')}\n`, rows: out.length, filtered, findings };
}

/** analysisConfig.xml with the one QuantitativeProteomicsAnalysis step for a quant entry. */
export function quantAnalysisConfig(name, file, logged) {
  const prop = (n, v) => `    <property name="${n}" value="${escapeXml(v)}"/>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<xml>
  <step class="ApiCommonData::Load::QuantitativeProteomicsAnalysis">
${[prop('profileSetName', name), prop('inputFile', file), prop('makePercentiles', '1'), prop('isLogged', logged === 'no' ? '0' : '1')].join('\n')}
  </step>
</xml>
`;
}
