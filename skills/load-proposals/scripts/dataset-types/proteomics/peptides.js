import { isSafeSampleId, unsafeSampleIdMessage } from './curated.js';

export const PEPTIDE_CLASS = 'massSpecPreprocessedNoOrfs';
export const BASE_TRANSFORM = 'ApiCommonData::Load::MassSpecTransform';
const NEVER = '(?!)';

const isColumn = (v) => Number.isInteger(v) && v >= 1;
const PROPS_UNSAFE = /[\r\n]|\$ENV\{|^\s|\s$/;

function regexProblem(name, value) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !value) return `${name} must be a non-empty string`;
  if (PROPS_UNSAFE.test(value)) return `${name} cannot start or end with whitespace, span lines or hold $ENV{`;
  try { new RegExp(value); } catch { return `${name} ${value} is not a regex`; }
  return null;
}

/** Why a peptide mapping cannot convert an entry with samples; [] when it can. Columns are 1-based. */
export function peptideMappingProblems(mapping, samples) {
  const m = mapping ?? {};
  const problems = [];
  if (typeof m.file !== 'string' || !m.file) problems.push('file is required');
  if (typeof m.sheet !== 'string' || !m.sheet) problems.push('sheet is required');
  if (!Number.isInteger(m.skipLines) || m.skipLines < 0) problems.push('skipLines must be 0 or more');
  if (m.delimiter !== '\t') problems.push('delimiter must be a tab: the sheet is extracted to TSV');
  if (typeof m.class !== 'string' || (m.class !== BASE_TRANSFORM && !m.class.startsWith(`${BASE_TRANSFORM}::`)) || !/^[\w:]+$/.test(m.class)) {
    problems.push(`class must be ${BASE_TRANSFORM} or one of its subclasses`);
  }
  for (const name of ['proteinIdColumn', 'peptideSequenceColumn']) if (!isColumn(m[name])) problems.push(`${name} must be a column number`);
  for (const name of ['geneSourceIdColumn', 'peptideIonScoreColumn']) if (m[name] !== undefined && !isColumn(m[name])) problems.push(`${name} must be a column number`);
  for (const name of ['headerRegex', 'trimPeptideRegex']) {
    const p = regexProblem(name, m[name]);
    if (p) problems.push(p);
  }
  const mapped = Array.isArray(m.samples) ? m.samples : [];
  if (!mapped.length) problems.push('samples must list at least one sample');
  for (const s of mapped) if (!isColumn(s?.peptideSpectrumColumn)) problems.push(`sample ${s?.sampleId} needs a peptideSpectrumColumn`);
  for (const s of mapped) if (!isSafeSampleId(s?.sampleId)) problems.push(unsafeSampleIdMessage(s?.sampleId));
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

/** Every MassSpecTransform package declared in the build's MassSpecTransform.pm. */
export function transformClasses(pmText) {
  return [...pmText.matchAll(/^\s*package\s+(ApiCommonData::Load::MassSpecTransform(?:::\w+)*)\s*;/gm)].map((m) => m[1]);
}

const zeroBased = (column) => (column === undefined ? '' : String(column - 1));

/**
 * A CBIL::Util::PropertySet config for one sample. Every column is written (an empty value reads as unset) so the
 * script never prompts for one; without a headerRegex an empty one would match every line, so it never matches.
 */
export function peptideProps(mapping, sample) {
  const lines = [
    `class=${mapping.class}`,
    `skipLines=${mapping.skipLines}`,
    `headerRegex=${mapping.headerRegex ?? NEVER}`,
    'delimiter=\\t',
    `proteinIdColumn=${zeroBased(mapping.proteinIdColumn)}`,
    `geneSourceIdColumn=${zeroBased(mapping.geneSourceIdColumn)}`,
    `peptideSequenceColumn=${zeroBased(mapping.peptideSequenceColumn)}`,
    `peptideSpectrumColumn=${zeroBased(sample.peptideSpectrumColumn)}`,
    `peptideIonScoreColumn=${zeroBased(mapping.peptideIonScoreColumn)}`
  ];
  if (mapping.trimPeptideRegex !== undefined) lines.push(`trimPeptideRegex=${mapping.trimPeptideRegex}`);
  return `${lines.join('\n')}\n`;
}

/** Proteins in a MassSpecTransform output: each starts with its own header line. */
export const proteinCount = (text) => (text.match(/^# source_id\t/gm) ?? []).length;
