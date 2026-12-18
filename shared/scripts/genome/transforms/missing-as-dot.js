import { cloneGraph, features, idOf, spanLabel } from '../gff.js';

export const MISSING = 'NA';
const COLUMNS = ['source', 'score', 'strand', 'phase'];

/** Rewrites NA, a missing value some exporters write, to GFF3's `.` in the source, score, strand and phase columns. */
export function missingAsDot(input) {
  const graph = cloneGraph(input);
  const changes = [];
  for (const f of features(graph)) {
    const columns = COLUMNS.filter((c) => f[c] === MISSING);
    if (!columns.length) continue;
    for (const c of columns) f[c] = '.';
    changes.push({ id: idOf(f) ?? spanLabel(f), columns });
  }
  return { graph, changes };
}
