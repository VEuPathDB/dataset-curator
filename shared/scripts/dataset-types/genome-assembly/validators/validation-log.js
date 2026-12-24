import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ISF_KINDS, isfFiles, stepKey } from '../../../genome/trial/record.js';

const SAMPLE = 20;
const MISMATCH = /^\*{3}ERROR\*+ [^\n]*?transcript (\S+) protein sequence does not match[^\n]*\n The provided sequence: (\S*)\n The translated sequence (\S*)$/gm;

const readIfThere = (path) => {
  try { return readFileSync(path, 'utf-8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
};

/** A protein mismatch of equal length is not worth a review; what else ISF wrote to the log is. */
export function reviewValidationLog(text) {
  const otherLength = [];
  const rest = text.replace(MISMATCH, (_, id, provided, translated) => {
    if (provided.length !== translated.length) otherLength.push(`${id} (${provided.length} and ${translated.length} aa)`);
    return '';
  });
  return { otherLength, otherLines: rest.split('\n').filter((l) => l.trim() !== '') };
}

/** The trial's validationLog findings, reduced to what reviewValidationLog keeps; unchanged when the log is not the one it counted. */
export function reviewedTrialFindings(trial, workArea) {
  const partitions = [...new Set(trial.steps.map((s) => s.partition).filter(Boolean))];
  const logs = partitions.flatMap((name) => [...ISF_KINDS].map((kind) => ({ name, key: stepKey(kind, name), file: isfFiles(kind, name).validationLog })));
  return trial.findings.flatMap((f) => {
    if (f.check !== 'validationLog') return [f];
    const log = logs.find((l) => f.message.startsWith(`${l.name}: ${l.key} `));
    const text = log ? readIfThere(join(workArea, log.file)) : null;
    if (text === null || text.trimEnd().split('\n').length !== f.count) return [f];
    const { otherLength, otherLines } = reviewValidationLog(text);
    const kept = (check, items, message) => ({ ...f, check, count: items.length, sample: items.slice(0, SAMPLE), message: `${log.name}: ${log.key}${message}` });
    return [
      kept('proteinLength', otherLength, ': provided and translated proteins of different lengths'),
      kept('validationLog', otherLines, ' wrote other lines to its validation.log')
    ].filter((g) => g.count > 0);
  });
}
