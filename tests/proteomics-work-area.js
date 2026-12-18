import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { runFetch, writeMapping, runQuantConvert, runPeptideConvert } from '../shared/scripts/dataset-types/proteomics/commands.js';
import { fixtures } from './helpers.js';

export const ID = 'MSV000101814';
export const TMT = { datasetClass: 'quantitativeMassSpecProfiles', name: 'Stefely_Encystation_TMT' };
export const LFQ = { datasetClass: 'quantitativeMassSpecProfiles', name: 'Stefely_Encystation_LFQ' };
export const PEP = { datasetClass: 'massSpecPreprocessedNoOrfs', name: 'Stefely_Encystation_TMT_peptides' };
export const INPUTS = {
  'tmt.tab': 'Accession\tT0\tT8\tT24\nP1\t1\t2\t3\nP2\t4\t\t6\n',
  'lfq.tab': 'Gene\tA\tB\nG1\t1.5\t2.5\n',
  'peptides.tab': 'Sequence\tProtein\tSpectra\nPEPTIDE\tP1\t3\n'
};
const sha = (b) => createHash('sha256').update(b).digest('hex');
export const STAGING = Object.entries(INPUTS).map(([path, text]) => ({ path, sha256: sha(text) }));

const quant = (file, ids, cols) => ({
  file, sheet: file, headerRow: 1, idColumn: 1, level: 'gene', measure: 'abundance', logged: 'no',
  samples: ids.map((sampleId, i) => ({ sampleId, column: cols[i] }))
});
const MAPPINGS = [
  [TMT, quant('tmt.tab', ['T0', 'T8', 'T24'], [2, 3, 4])],
  [LFQ, quant('lfq.tab', ['T0', 'T24'], [2, 3])],
  [PEP, {
    file: 'peptides.tab', sheet: 'peptides.tab', skipLines: 0, headerRegex: '^Sequence', delimiter: '\t',
    class: 'ApiCommonData::Load::MassSpecTransform', proteinIdColumn: 2, peptideSequenceColumn: 1,
    samples: [{ sampleId: 'TMT_peptides', peptideSpectrumColumn: 3 }]
  }]
];

export const fakePerl = (cmd, args) => {
  writeFileSync(args[args.indexOf('-output_file') + 1], '# source_id\tdescription\nP1\t\nPEPTIDE\t3\n');
  return '';
};

/** The fixture proposal with STAGING in its manifest, in a fresh directory, or written into dir. */
export function proteomicsProposal(dir = join(mkdtempSync(join(tmpdir(), 'prot-proposal-')), ID)) {
  cpSync(join(fixtures, 'proposals', ID), dir, { recursive: true });
  const path = join(dir, 'manifest.json');
  const m = JSON.parse(readFileSync(path, 'utf-8'));
  m.staging = STAGING;
  writeFileSync(path, JSON.stringify(m, null, 2) + '\n');
  return { proposalDir: dir, manifest: m };
}

/** A work area fetched, mapped and converted for every fixture entry, Perl faked. */
export async function proteomicsWorkArea(workArea = join(mkdtempSync(join(tmpdir(), 'prot-work-')), 'preprocess')) {
  const stagingPath = mkdtempSync(join(tmpdir(), 'prot-staging-'));
  for (const [f, text] of Object.entries(INPUTS)) writeFileSync(join(stagingPath, f), text);
  const remote = { pull: (path, dest, { files }) => { mkdirSync(dest, { recursive: true }); for (const f of files) cpSync(join(path, f), join(dest, f)); } };
  runFetch({ workArea, proposalId: ID, staging: STAGING, stagingHost: 'yew', stagingPath, remote, against: 'origin/rebuild02' });
  const samplesJson = JSON.parse(readFileSync(join(fixtures, 'proposals', ID, 'curated/samples.json'), 'utf-8'));
  const toolDir = mkdtempSync(join(tmpdir(), 'prot-mst-'));
  const tool = { perl: '/usr/bin/perl', env: {}, version: 'acd5ha', script: '/build/bin/parseSimpleMassSpec.pl', module: join(toolDir, 'MassSpecTransform.pm') };
  writeFileSync(tool.module, 'package ApiCommonData::Load::MassSpecTransform;\n1;\n');
  for (const [entry, mapping] of MAPPINGS) {
    const samples = samplesJson.entries[`${entry.datasetClass}/${entry.name}`].samples;
    writeMapping({ workArea, entry, samples, mapping });
    if (entry === PEP) await runPeptideConvert({ workArea, entry, samples, tool, exec: fakePerl });
    else await runQuantConvert({ workArea, entry, samples });
  }
  return workArea;
}
