import { finding } from '../checks.js';
import { idList } from './qa.js';

const SOURCE_TABLES = [
  ['dots.genefeature', 'na_feature_id'], ['dots.externalnasequence', 'na_sequence_id'], ['dots.translatedaafeature', 'aa_feature_id'],
  ['dots.transcript', 'na_feature_id'], ['dots.exonfeature', 'na_feature_id']
];
const PROTEIN_SEQUENCES = 'dots.translatedaafeature a JOIN dots.translatedaasequence s ON s.aa_sequence_id = a.aa_sequence_id';
const CODING_GENES = "('coding_gene', 'protein_coding', 'pseudogene_with_CDS')";
const TRANSCRIPT_EXONS = [
  'dots.transcript t',
  'JOIN dots.rnafeatureexon rfe ON rfe.rna_feature_id = t.na_feature_id',
  'JOIN dots.nalocation nl ON nl.na_feature_id = rfe.exon_feature_id'
];

const scope = (alias, releaseIds) => `${alias}.external_database_release_id IN (${idList(releaseIds)})`;
const tagged = (check, ...lines) => [`-- trial:${check}`, ...lines].join('\n');
const sourceIds = (rows) => [...new Set(rows.map((r) => r.source_id))];
const plain = (text) => (rows) => `${sourceIds(rows).length} ${text}`;
const check = (name, severity, sql, message) => ({ check: name, severity, sql: (ids) => tagged(name, ...sql(ids)), message, ids: sourceIds });

/** Ports of ApiCommonData's postLoadIsfQA, one set-based SELECT each; its check L is not ported. */
export const POST_LOAD_CHECKS = [
  // A
  check('nullSourceId', 'error', (ids) => [[
    ...SOURCE_TABLES.map(([table, key]) =>
      `SELECT x.external_database_release_id AS release_id, '${table} ' || x.${key} AS source_id FROM ${table} x WHERE ${scope('x', ids)} AND x.source_id IS NULL`),
    `SELECT a.external_database_release_id AS release_id, 'dots.translatedaasequence ' || s.aa_sequence_id AS source_id FROM ${PROTEIN_SEQUENCES}`
      + ` WHERE ${scope('a', ids)} AND s.source_id IS NULL`
  ].join('\nUNION ALL\n')], plain('rows with a null source_id (table and primary key); the load cannot be used')),
  // B
  check('duplicateSourceId', 'error', (ids) => [[
    ...SOURCE_TABLES.map(([table, key]) => `SELECT x.external_database_release_id AS release_id, '${table}' AS table_name, x.source_id FROM ${table} x`
      + ` WHERE ${scope('x', ids)} GROUP BY x.external_database_release_id, x.source_id HAVING count(DISTINCT x.${key}) > 1`),
    `SELECT a.external_database_release_id AS release_id, 'dots.translatedaasequence' AS table_name, s.source_id FROM ${PROTEIN_SEQUENCES}`
      + ` WHERE ${scope('a', ids)} GROUP BY a.external_database_release_id, s.source_id HAVING count(DISTINCT s.aa_sequence_id) > 1`
  ].join('\nUNION ALL\n')], (rows) => `${sourceIds(rows).length} source_ids on more than one row of ${[...new Set(rows.map((r) => r.table_name))].join(', ')}`),
  // extraA
  check('exonNoSequence', 'error', (ids) => [
    'SELECT e.external_database_release_id AS release_id, e.source_id FROM dots.exonfeature e',
    `WHERE ${scope('e', ids)} AND e.na_sequence_id IS NULL AND EXISTS (SELECT 1 FROM dots.nafeature p WHERE p.na_feature_id = e.parent_id)`
  ], plain('exons with no na_sequence_id')),
  // extraB
  check('chromosomeOrder', 'warning', (ids) => [
    'SELECT s.external_database_release_id AS release_id, s.source_id FROM dots.externalnasequence s',
    'JOIN sres.ontologyterm o ON o.ontology_term_id = s.sequence_ontology_id',
    `WHERE ${scope('s', ids)} AND o.name = 'chromosome' AND (coalesce(s.chromosome, '') = '' OR coalesce(s.chromosome_order_num, 0) = 0)`
  ], plain('chromosomes without chromosome or chromosome_order_num')),
  // D.2
  check('sequenceIdLength', 'warning', (ids) => [
    `SELECT s.external_database_release_id AS release_id, s.source_id FROM dots.externalnasequence s WHERE ${scope('s', ids)} AND length(s.source_id) >= 50`
  ], plain('sequence IDs of 50 or more characters, the column limit')),
  // I
  check('shortProtein', 'warning', (ids) => [
    `SELECT a.external_database_release_id AS release_id, s.source_id FROM ${PROTEIN_SEQUENCES}`,
    `WHERE ${scope('a', ids)} AND (s.sequence IS NULL OR length(s.sequence) < 10)`
  ], plain('protein sequences missing or shorter than 10 aa')),
  // K
  check('translationBounds', 'warning', (ids) => [
    'SELECT a.external_database_release_id AS release_id, a.source_id FROM dots.translatedaafeature a',
    `WHERE ${scope('a', ids)} AND (a.translation_start IS NULL OR a.translation_start < 0 OR a.translation_stop IS NULL OR a.translation_stop < 0)`
  ], plain('proteins with translation_start or translation_stop null or negative')),
  // J, per transcript rather than as totals
  check('translationCount', 'warning', (ids) => [
    'SELECT t.external_database_release_id AS release_id, t.source_id FROM dots.genefeature g',
    'JOIN dots.transcript t ON t.parent_id = g.na_feature_id',
    'LEFT JOIN dots.translatedaafeature a ON a.na_feature_id = t.na_feature_id',
    'LEFT JOIN dots.translatedaasequence s ON s.aa_sequence_id = a.aa_sequence_id',
    `WHERE ${scope('g', ids)} AND g.name IN ${CODING_GENES} AND coalesce(t.is_pseudo, 0) <> 1`,
    'GROUP BY t.external_database_release_id, t.source_id',
    'HAVING count(DISTINCT a.aa_feature_id) <> 1 OR count(DISTINCT s.aa_sequence_id) <> 1'
  ], plain('coding transcripts without exactly one translatedaafeature and translatedaasequence')),
  // M
  check('geneBeyondSequence', 'warning', (ids) => [
    'SELECT g.external_database_release_id AS release_id, g.source_id FROM dots.genefeature g',
    'JOIN dots.nalocation nl ON nl.na_feature_id = g.na_feature_id',
    'JOIN dots.externalnasequence s ON s.na_sequence_id = g.na_sequence_id',
    `WHERE ${scope('s', ids)} AND nl.end_max > s.length`
  ], plain('genes ending past the end of their sequence')),
  // N
  check('duplicateExon', 'warning', (ids) => [
    'SELECT t.external_database_release_id AS release_id, t.source_id, nl.start_min, nl.end_max, count(*) AS n',
    `FROM ${TRANSCRIPT_EXONS.join(' ')}`,
    `WHERE ${scope('t', ids)}`,
    'GROUP BY t.external_database_release_id, t.source_id, nl.start_min, nl.end_max HAVING count(*) > 1'
  ], plain('transcripts with two exons at the same location')),
  // O: an exon starting at or before one base past the previous exon's end overlaps or abuts it
  check('overlappingExon', 'warning', (ids) => [
    'SELECT release_id, source_id, exon_id, start_min, end_max FROM (',
    '  SELECT t.external_database_release_id AS release_id, t.source_id, e.source_id AS exon_id, nl.start_min, nl.end_max,',
    '    lag(nl.end_max) OVER (PARTITION BY t.na_feature_id ORDER BY nl.start_min, nl.end_max) AS prev_end',
    `  FROM ${TRANSCRIPT_EXONS.join(' ')} JOIN dots.exonfeature e ON e.na_feature_id = rfe.exon_feature_id`,
    `  WHERE ${scope('t', ids)}`,
    ') x WHERE start_min <= prev_end + 1'
  ], plain('transcripts with overlapping or abutting exons')),
  // OOO cases 1-6: coding exons must end at intron boundaries, so only the first and last carry UTR
  check('internalUtr', 'warning', (ids) => [
    'SELECT release_id, source_id, order_number FROM (',
    '  SELECT t.external_database_release_id AS release_id, t.source_id, rfe.order_number, nl.start_min, nl.end_max,',
    '    afe.coding_start, afe.coding_end, coalesce(nl.is_reversed, 0) = 1 AS reversed,',
    '    lag(rfe.order_number) OVER w IS NULL AS is_first, lead(rfe.order_number) OVER w IS NULL AS is_last',
    `  FROM ${TRANSCRIPT_EXONS.join(' ')}`,
    '  JOIN dots.translatedaafeature a ON a.na_feature_id = t.na_feature_id',
    '  JOIN dots.aafeatureexon afe ON afe.aa_feature_id = a.aa_feature_id AND afe.exon_feature_id = rfe.exon_feature_id',
    `  WHERE ${scope('t', ids)} AND afe.coding_start IS NOT NULL AND afe.coding_end IS NOT NULL`,
    '  WINDOW w AS (PARTITION BY a.aa_feature_id ORDER BY rfe.order_number)',
    ') x WHERE NOT (is_first AND is_last) AND CASE',
    '  WHEN NOT is_first AND NOT is_last THEN CASE WHEN reversed THEN start_min <> coding_end OR end_max <> coding_start',
    '    ELSE start_min <> coding_start OR end_max <> coding_end END',
    '  WHEN is_first THEN CASE WHEN reversed THEN start_min <> coding_end ELSE end_max <> coding_end END',
    '  ELSE CASE WHEN reversed THEN end_max <> coding_start ELSE start_min <> coding_start END',
    'END'
  ], plain('transcripts with UTR inside the coding region (a coding exon not ending at its intron)')),
  // MM
  check('transcriptShorterThanExons', 'warning', (ids) => [
    'SELECT t.external_database_release_id AS release_id, t.source_id, abs(tl.end_max - tl.start_min) + 1 AS length,',
    '  sum(abs(nl.end_max - nl.start_min) + 1) AS exon_length',
    `FROM ${TRANSCRIPT_EXONS.join(' ')} JOIN dots.nalocation tl ON tl.na_feature_id = t.na_feature_id`,
    `WHERE ${scope('t', ids)}`,
    'GROUP BY t.external_database_release_id, t.na_feature_id, t.source_id, tl.na_location_id, tl.start_min, tl.end_max',
    'HAVING abs(tl.end_max - tl.start_min) + 1 < sum(abs(nl.end_max - nl.start_min) + 1)'
  ], plain('transcripts shorter than the sum of their exons')),
  // MN
  check('noCodingExon', 'warning', (ids) => [
    'SELECT t.external_database_release_id AS release_id, a.source_id FROM dots.translatedaafeature a',
    'JOIN dots.transcript t ON t.na_feature_id = a.na_feature_id',
    `WHERE ${scope('t', ids)} AND t.is_pseudo IS NULL`,
    'AND NOT EXISTS (SELECT 1 FROM dots.aafeatureexon afe WHERE afe.aa_feature_id = a.aa_feature_id AND afe.coding_start IS NOT NULL AND afe.coding_end IS NOT NULL)'
  ], plain('proteins with no aafeatureexon carrying coding_start and coding_end')),
  // OO: overlapping genes can be biological, so only reported
  check('overlappingGenes', 'info', (ids) => [
    'SELECT release_id, source_id, prev_id, CASE WHEN start_min = prev_start AND end_max = prev_end THEN \'duplicated\' ELSE \'overlapped\' END AS kind FROM (',
    '  SELECT g.external_database_release_id AS release_id, g.source_id, nl.start_min, nl.end_max,',
    '    lag(g.source_id) OVER w AS prev_id, lag(nl.start_min) OVER w AS prev_start, lag(nl.end_max) OVER w AS prev_end',
    '  FROM dots.genefeature g JOIN dots.nalocation nl ON nl.na_feature_id = g.na_feature_id',
    `  WHERE ${scope('g', ids)}`,
    '  WINDOW w AS (PARTITION BY g.na_sequence_id ORDER BY nl.start_min, nl.end_max, g.source_id)',
    ') x WHERE (start_min = prev_start AND end_max = prev_end) OR (start_min < prev_end AND start_min > prev_start)'
  ], (rows) => {
    const n = (kind) => sourceIds(rows.filter((r) => r.kind === kind)).length;
    return `${n('duplicated')} duplicated and ${n('overlapped')} overlapped genes, each against the gene before it on its sequence`;
  })
];

const firstLine = (e) => String(e?.message ?? e).split('\n')[0];

/** parts: [{ name, releaseId }]; select runs one tagged SELECT. A query that fails is a warning, never a failed trial. */
export function postLoadFindings(parts, select) {
  const ids = parts.map((p) => p.releaseId).filter((id) => id != null);
  if (ids.length === 0) return [];
  return POST_LOAD_CHECKS.flatMap((c) => {
    let rows;
    try {
      rows = select(c.sql(ids));
    } catch (e) {
      return [finding('trial', 'postLoadCheckFailed', 'warning', [c.check], `${c.check}: ${firstLine(e)}`)];
    }
    return parts.flatMap((p) => {
      const mine = rows.filter((r) => p.releaseId != null && String(r.release_id) === String(p.releaseId));
      return mine.length ? [finding('trial', c.check, c.severity, c.ids(mine), `${p.name}: ${c.message(mine)}`)] : [];
    });
  });
}
