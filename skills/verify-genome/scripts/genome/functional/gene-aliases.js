import { finding } from '../checks.js';
import { attrValues } from './values.js';
import { uniqueSorted } from './writers.js';

const NAME = /^[A-Za-z][\w.-]*$/;

/** recipe.json's geneAliases: `{ name, dbxref, prefix }`, an aliases dataset of each gene's `<prefix><value>` for Dbxref `<dbxref>:<value>`. */
export function geneAliasesProblems(spec) {
  if (spec === undefined) return [];
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return ['geneAliases must be an object with name, dbxref and prefix'];
  const problems = [];
  if (typeof spec.name !== 'string' || !NAME.test(spec.name)) problems.push('geneAliases.name must be a dataset name (letters, digits, _ . -)');
  if (typeof spec.dbxref !== 'string' || !spec.dbxref || spec.dbxref.includes(':')) problems.push('geneAliases.dbxref must be a Dbxref prefix without the colon');
  if (spec.prefix !== undefined && typeof spec.prefix !== 'string') problems.push('geneAliases.prefix must be a string');
  const unknown = Object.keys(spec).filter((k) => !['name', 'dbxref', 'prefix'].includes(k));
  if (unknown.length) problems.push(`geneAliases has unknown keys: ${unknown.join(', ')}`);
  return problems;
}

export const GENE_ALIAS_PROPS = Object.freeze({ idType: 'alternate id', target: 'NAFeature', viewName: 'GeneFeature', url: '', urlUsesSecondaryId: 'false' });

/** One row per loaded gene and alias; a gene whose alias would be its own ID gets none, one with no such Dbxref is a warning. */
export function geneAliasesDataset(features, spec) {
  if (!spec) return { dataset: null, findings: [] };
  const tag = `${spec.dbxref}:`;
  const rows = [];
  const missing = [];
  for (const f of features.filter((x) => x.kind === 'gene')) {
    const values = attrValues(f.group, 'Dbxref').filter((v) => v.startsWith(tag)).map((v) => `${spec.prefix ?? ''}${v.slice(tag.length)}`);
    if (!values.length) missing.push(f.gene);
    for (const alias of values) if (alias !== f.gene) rows.push([f.gene, alias]);
  }
  const dataset = {
    datasetClass: 'aliases', name: spec.name, level: 'gene', file: 'aliases.txt', format: null, props: { ...GENE_ALIAS_PROPS }, rows: uniqueSorted(rows)
  };
  const findings = [finding('functional', 'geneAliasMissing', 'warning', missing, `genes with no Dbxref ${spec.dbxref}; ${spec.name} has no alias for them`)]
    .filter((x) => x.count);
  return { dataset, findings };
}
