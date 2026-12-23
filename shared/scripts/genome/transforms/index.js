import { features, idOf } from '../gff.js';
import { levelOf } from '../feature-types.js';
import { addExonPerCds } from './add-exon-per-cds.js';
import { addPseudogenicTranscript } from './add-pseudogenic-transcript.js';
import { addMrnaToGeneCds } from './add-mrna-to-gene-cds.js';
import { addTranslations, addTranslationsProblems } from './add-translations.js';
import { collapseSplitGenes } from './collapse-split-genes.js';
import { dropFeaturesOn, dropFeaturesOnProblems } from './drop-features-on.js';
import { ecFromNote, ecFromNoteProblems } from './ec-from-note.js';
import { keepLongestProtein } from './keep-longest-protein.js';
import { mergeFrameshiftCds } from './merge-frameshift-cds.js';
import { missingAsDot } from './missing-as-dot.js';
import { parentOrphanRnas } from './parent-orphan-rnas.js';
import { segmentToMrna } from './segment-to-mrna.js';
import { stripAttributes, stripAttributesProblems } from './strip-attributes.js';

const noArgs = (args) => (Object.keys(args).length ? ['takes no args'] : []);

/**
 * In canonical order: the order survey suggests them in. `handFixCodes` are the error codes
 * a transform throws when only a hand edit of the input GFF can fix the genome.
 */
export const TRANSFORMS = {
  missingAsDot: { kind: 'columns', run: missingAsDot, argProblems: noArgs, handFixCodes: [] },
  dropFeaturesOn: { kind: 'structural', run: dropFeaturesOn, argProblems: dropFeaturesOnProblems, handFixCodes: [] },
  collapseSplitGenes: { kind: 'structural', run: collapseSplitGenes, argProblems: noArgs, handFixCodes: ['SPLIT_ACROSS'] },
  addMrnaToGeneCds: { kind: 'structural', run: addMrnaToGeneCds, argProblems: noArgs, handFixCodes: [] },
  parentOrphanRnas: { kind: 'structural', run: parentOrphanRnas, argProblems: noArgs, handFixCodes: ['ORPHAN_OPPOSITE_STRANDS'] },
  addPseudogenicTranscript: { kind: 'structural', run: addPseudogenicTranscript, argProblems: noArgs, handFixCodes: [] },
  addExonPerCds: { kind: 'structural', run: addExonPerCds, argProblems: noArgs, handFixCodes: [] },
  mergeFrameshiftCds: { kind: 'structural', run: mergeFrameshiftCds, argProblems: noArgs, handFixCodes: [] },
  segmentToMrna: { kind: 'structural', run: segmentToMrna, argProblems: noArgs, handFixCodes: [] },
  keepLongestProtein: { kind: 'structural', run: keepLongestProtein, argProblems: noArgs, handFixCodes: [] },
  ecFromNote: { kind: 'attributes', run: ecFromNote, argProblems: ecFromNoteProblems, handFixCodes: [] },
  addTranslations: { kind: 'attributes', run: addTranslations, argProblems: addTranslationsProblems, handFixCodes: [] },
  stripAttributes: { kind: 'attributes', run: stripAttributes, argProblems: stripAttributesProblems, handFixCodes: [] }
};
export const CANONICAL_ORDER = Object.keys(TRANSFORMS);
export const STRUCTURAL_TRANSFORMS = CANONICAL_ORDER.filter((name) => TRANSFORMS[name].kind === 'structural');
export const COLUMN_TRANSFORMS = CANONICAL_ORDER.filter((name) => TRANSFORMS[name].kind === 'columns');

export function transformProblems(steps) {
  const firstStrip = steps.findIndex((step) => step?.name === 'stripAttributes');
  return steps.flatMap((step, i) => {
    const transform = TRANSFORMS[step?.name];
    if (!transform) return [`transforms[${i}]: unknown transform ${step?.name}; known: ${CANONICAL_ORDER.join(', ')}`];
    const problems = transform.argProblems(step.args ?? {});
    if (step.name === 'addTranslations' && firstStrip !== -1 && firstStrip < i) problems.push('must come before stripAttributes, which may remove protein_id');
    const laterStructural = step.name === 'addTranslations' ? steps.slice(i + 1).map((s) => s?.name).filter((n) => STRUCTURAL_TRANSFORMS.includes(n)) : [];
    if (laterStructural.length) problems.push(`must come after ${laterStructural.join(', ')}, which may add or change transcripts`);
    return problems.map((p) => `transforms[${i}] ${step.name}: ${p}`);
  });
}

function sourceLevel(graph, id) {
  const feature = features(graph).find((f) => idOf(f) === id);
  return (feature && levelOf(feature.type)) ?? 'sequence';
}

/**
 * `created` maps each created ID to the root input `{ level, id }` it derives from, through any chain of created IDs.
 * A thrown error is tagged: `from` on an ID_COLLISION, `handFix` on one of the transform's handFixCodes.
 * Each transform gets `context` plus `created` so far; its `findings` are collected. `removed` counts the exons and
 * CDS lines it dropped, where that differs from its number of changes.
 */
export function runTransforms(graph, steps, context = {}) {
  let current = graph;
  const results = [];
  const warnings = [];
  const findings = [];
  const created = new Map();
  for (const step of steps) {
    const transform = TRANSFORMS[step.name];
    let outcome;
    try {
      outcome = transform.run(current, step.args ?? {}, { ...context, created });
    } catch (e) {
      if (e.code === 'ID_COLLISION') e.from = created.get(e.source) ?? { level: sourceLevel(current, e.source), id: e.source };
      if (transform.handFixCodes.includes(e.code)) e.handFix = true;
      throw e;
    }
    const { graph: next, changes, findings: stepFindings = [], via, removed } = outcome;
    current = next;
    findings.push(...stepFindings);
    for (const change of changes) for (const id of change.created ?? []) created.set(id, created.get(change.from.id) ?? change.from);
    if (!changes.length) warnings.push(`${step.name} changed nothing; the recipe declares a transform this genome does not need`);
    results.push({ name: step.name, ...(step.args && { args: step.args }), changes: changes.length, sample: changes.slice(0, 20).map((c) => c.id), ...(via && { via }), ...(removed && { removed }) });
  }
  return { graph: current, results, warnings, findings, created };
}
