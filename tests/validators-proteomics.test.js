import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { validatorsFor, hasValidators } from '../shared/scripts/dataset-types/validators.js';
import { converted } from '../shared/scripts/dataset-types/proteomics/validators/converted.js';
import { quantShape } from '../shared/scripts/dataset-types/proteomics/validators/quant-shape.js';
import { peptideShape } from '../shared/scripts/dataset-types/proteomics/validators/peptide-shape.js';
import { analysisConfig } from '../shared/scripts/dataset-types/proteomics/validators/analysis-config.js';
import { referenceStrain } from '../shared/scripts/dataset-types/proteomics/validators/reference-strain.js';
import { createGit } from '../shared/scripts/lib/git-ops.js';
import { initRepo, stubGh } from './helpers.js';
import { proteomicsProposal, proteomicsWorkArea, STAGING } from './proteomics-work-area.js';

const sha = (b) => createHash('sha256').update(b).digest('hex');
const TMT_DIR = 'final/quantitativeMassSpecProfiles__Stefely_Encystation_TMT';
const PEP_DIR = 'final/massSpecPreprocessedNoOrfs__Stefely_Encystation_TMT_peptides';

async function ctx() {
  const { proposalDir, manifest } = proteomicsProposal();
  const workArea = await proteomicsWorkArea();
  return { proposalDir, manifest, workArea, extras: {} };
}
const errors = (findings) => findings.filter((f) => f.severity === 'error').map((f) => f.message);
const editConvert = (workArea, fn) => {
  const path = join(workArea, 'convert.json');
  const record = JSON.parse(readFileSync(path, 'utf-8'));
  fn(record);
  writeFileSync(path, JSON.stringify(record));
};

test('proteomics has validators, registered in order with their kinds', async () => {
  assert.equal(hasValidators('proteomics'), true);
  const vs = await validatorsFor('proteomics');
  assert.deepEqual(vs.map((v) => [v.name, v.kind]), [
    ['converted', 'preprocess'], ['quantShape', 'preprocess'], ['peptideShape', 'preprocess'], ['analysisConfig', 'preprocess'], ['referenceStrain', 'content']
  ]);
  assert.deepEqual(vs.find((v) => v.name === 'analysisConfig').tools, ['apiCommonData']);
});

test('converted passes a current work area and records the convert.json sha256', async () => {
  const c = await ctx();
  assert.deepEqual(errors(await converted.run(c)), []);
  assert.equal(c.extras.preprocess.convert, sha(readFileSync(join(c.workArea, 'convert.json'))));
});

test('converted refuses a missing convert.json, a missing entry, and records nothing', async () => {
  const c = await ctx();
  editConvert(c.workArea, (r) => { delete r.entries['quantitativeMassSpecProfiles/Stefely_Encystation_LFQ']; });
  assert.deepEqual(errors(await converted.run(c)), ['quantitativeMassSpecProfiles/Stefely_Encystation_LFQ is not converted; run proteomics.js convert']);
  assert.equal(c.extras.preprocess, undefined);
  rmSync(join(c.workArea, 'convert.json'));
  assert.match(errors(await converted.run(c)).join('\n'), /no convert\.json in the work area/);
});

test('converted treats an entry with an error finding as not converted', async () => {
  const c = await ctx();
  editConvert(c.workArea, (r) => {
    r.entries['quantitativeMassSpecProfiles/Stefely_Encystation_TMT'].findings.push({ check: 'no-rows', severity: 'error', count: 0, message: 'the converted tab has no data rows', sample: [] });
  });
  assert.deepEqual(errors(await converted.run(c)), ['quantitativeMassSpecProfiles/Stefely_Encystation_TMT did not convert: no-rows (0): the converted tab has no data rows']);
  assert.equal(c.extras.preprocess, undefined);
});

test('converted refuses an output changed since convert, and input/ that differs from the proposal\'s staging', async () => {
  const c = await ctx();
  writeFileSync(join(c.workArea, PEP_DIR, 'TMT_peptides.tab'), 'edited');
  assert.match(errors(await converted.run(c)).join('\n'), /massSpecPreprocessedNoOrfs__Stefely_Encystation_TMT_peptides\/TMT_peptides\.tab changed since convert/);
  const staged = { ...c.manifest, staging: [{ ...STAGING[0], sha256: 'a'.repeat(64) }, ...STAGING.slice(1)] };
  const msgs = errors(await converted.run({ ...c, manifest: staged })).join('\n');
  assert.match(msgs, /input\/tmt\.tab differs from the proposal's staged sha256/);
  assert.match(msgs, /Stefely_Encystation_TMT was converted from tmt\.tab [0-9a-f]{64}, which the proposal no longer stages/);
});

test('quantShape passes converted tabs, blank values included', async () => {
  const c = await ctx();
  assert.match(readFileSync(join(c.workArea, TMT_DIR, 'Stefely_Encystation_TMT.tab'), 'utf-8'), /P2\t4\t\t6/);
  assert.deepEqual(await quantShape.run(c), []);
});

test('quantShape reports a wrong header, empty and duplicate IDs, non-numeric values and ragged rows', async () => {
  const c = await ctx();
  writeFileSync(join(c.workArea, TMT_DIR, 'Stefely_Encystation_TMT.tab'), 'ID\tT0\tT8\nP1\t1\t2\n\t1\t2\nP1\t3\tx\nP3\t1\n');
  assert.deepEqual(errors(await quantShape.run(c)), [
    'quantitativeMassSpecProfiles/Stefely_Encystation_TMT: the header is ID, T0, T8; expected ID and T0, T8, T24',
    'quantitativeMassSpecProfiles/Stefely_Encystation_TMT: 1 rows with an empty ID [line 3]',
    'quantitativeMassSpecProfiles/Stefely_Encystation_TMT: 1 repeated IDs [P1]',
    'quantitativeMassSpecProfiles/Stefely_Encystation_TMT: 1 non-numeric values [line 4: x]',
    'quantitativeMassSpecProfiles/Stefely_Encystation_TMT: 1 rows without one value per column [line 5]'
  ]);
});

test('quantShape reports a missing or header-only tab', async () => {
  const c = await ctx();
  writeFileSync(join(c.workArea, TMT_DIR, 'Stefely_Encystation_TMT.tab'), 'ID\tT0\tT8\tT24\n');
  rmSync(join(c.workArea, 'final/quantitativeMassSpecProfiles__Stefely_Encystation_LFQ/Stefely_Encystation_LFQ.tab'));
  assert.deepEqual(errors(await quantShape.run(c)), [
    'quantitativeMassSpecProfiles/Stefely_Encystation_TMT: Stefely_Encystation_TMT.tab has no data rows',
    'quantitativeMassSpecProfiles/Stefely_Encystation_LFQ: Stefely_Encystation_LFQ.tab is missing; run proteomics.js convert'
  ]);
});

test('peptideShape passes one protein-bearing tab per sample', async () => {
  assert.deepEqual(await peptideShape.run(await ctx()), []);
});

test('peptideShape reports a missing, empty, protein-less or extra tab', async () => {
  const c = await ctx();
  const dir = join(c.workArea, PEP_DIR);
  writeFileSync(join(dir, 'TMT_peptides.tab'), 'PEPTIDE\t3\n');
  writeFileSync(join(dir, 'stray.tab'), '');
  assert.deepEqual(errors(await peptideShape.run(c)), [
    'massSpecPreprocessedNoOrfs/Stefely_Encystation_TMT_peptides: TMT_peptides.tab has no "# " protein block',
    'massSpecPreprocessedNoOrfs/Stefely_Encystation_TMT_peptides: stray.tab is not a sample of the entry'
  ]);
  rmSync(join(dir, 'TMT_peptides.tab'));
  writeFileSync(join(dir, 'stray.tab'), '');
  assert.match(errors(await peptideShape.run(c)).join('\n'), /TMT_peptides\.tab is missing; run proteomics\.js convert/);
});

const parsed = (args) => JSON.stringify({ steps: [{ class: 'ApiCommonData::Load::QuantitativeProteomicsAnalysis', arguments: args }], groups: [] });
const argsOf = (name, extra = {}) => ({ profileSetName: name, inputFile: `${name}.tab`, makePercentiles: '1', isLogged: '0', ...extra });
const TOOL = { apiCommonData: { perl: '/usr/bin/perl', env: { PERL5LIB: '/b' } } };

test('analysisConfig parses each quant entry\'s analysisConfig.xml through ApiCommonData and checks its step', async () => {
  const c = await ctx();
  const calls = [];
  const exec = (cmd, args) => {
    calls.push(args.at(-1));
    return parsed(argsOf(/Stefely_Encystation_(TMT|LFQ)/.exec(args.at(-1))[0]));
  };
  assert.deepEqual(await analysisConfig.run({ ...c, tools: TOOL, exec }), []);
  assert.deepEqual(calls, [
    join(c.workArea, TMT_DIR, 'analysisConfig.xml'),
    join(c.workArea, 'final/quantitativeMassSpecProfiles__Stefely_Encystation_LFQ/analysisConfig.xml')
  ]);
});

test('analysisConfig reports a wrong step class, a property that differs, and a parse failure', async () => {
  const c = await ctx();
  const tmt = 'quantitativeMassSpecProfiles/Stefely_Encystation_TMT';
  const lfq = 'quantitativeMassSpecProfiles/Stefely_Encystation_LFQ';
  const wrongClass = () => JSON.stringify({ steps: [{ class: 'ApiCommonData::Load::Other', arguments: {} }], groups: [] });
  assert.deepEqual(errors(await analysisConfig.run({ ...c, tools: TOOL, exec: wrongClass })), [
    `${tmt}: expected one ApiCommonData::Load::QuantitativeProteomicsAnalysis step, got ApiCommonData::Load::Other`,
    `${lfq}: expected one ApiCommonData::Load::QuantitativeProteomicsAnalysis step, got ApiCommonData::Load::Other`
  ]);
  const logged = (cmd, args) => parsed(argsOf(/Stefely_Encystation_(TMT|LFQ)/.exec(args.at(-1))[0], { isLogged: '1', makePercentiles: '0' }));
  assert.deepEqual(errors(await analysisConfig.run({ ...c, tools: TOOL, exec: logged })), [
    `${tmt}: makePercentiles is 0, expected 1`, `${tmt}: isLogged is 1, expected 0`,
    `${lfq}: makePercentiles is 0, expected 1`, `${lfq}: isLogged is 1, expected 0`
  ]);
  const boom = () => { throw Object.assign(new Error('x'), { stderr: 'parse error' }); };
  assert.match(errors(await analysisConfig.run({ ...c, tools: TOOL, exec: boom }))[0], /^quantitativeMassSpecProfiles\/Stefely_Encystation_TMT: AnalysisConfigParser could not read analysisConfig\.xml: /);
});

function amoebaRepo(reference) {
  const { repo } = initRepo('ref-strain-');
  const amoeba = 'Datasets/lib/xml/datasets/AmoebaDB';
  const organism = (a, taxon, ref) => `  <dataset class="organism">\n    <prop name="organismAbbrev">${a}</prop>\n    <prop name="projectName">$$projectName$$</prop>\n    <prop name="ncbiTaxonId">${taxon}</prop>\n    <prop name="speciesNcbiTaxonId">5755</prop>\n    <prop name="isReferenceStrain">${ref}</prop>\n  </dataset>\n`;
  mkdirSync(join(repo, amoeba), { recursive: true });
  writeFileSync(join(repo, `${amoeba}.xml`), `<?xml version="1.0"?>\n<datasets>\n  <constant name="projectName" value="AmoebaDB"/>\n${organism('acasNeff2021', 1257118, reference)}${organism('acasC32023', 1257119, !reference)}</datasets>\n`);
  for (const a of ['acasNeff2021', 'acasC32023']) {
    writeFileSync(join(repo, amoeba, `${a}.xml`), `<?xml version="1.0"?>\n<datasets>\n  <constant name="organismAbbrev" value="${a}"/>\n  <constant name="projectName" value="AmoebaDB"/>\n</datasets>\n`);
  }
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'AmoebaDB']);
  execFileSync('git', ['-C', repo, 'push', '-q', 'origin', 'HEAD', 'HEAD:rebuild02']);
  const git = createGit(repo, { exec: stubGh().exec });
  git.fetch();
  return git;
}

test('referenceStrain re-checks the organisms against the rebuild branch', async () => {
  const { proposalDir, manifest } = proteomicsProposal();
  assert.deepEqual(await referenceStrain.run({ proposalDir, manifest, git: amoebaRepo(true), against: 'origin/rebuild02' }), []);
  assert.deepEqual(errors(await referenceStrain.run({ proposalDir, manifest, git: amoebaRepo(false), against: 'origin/rebuild02' })), [
    'acasNeff2021 is not the reference strain of its species; proteomics aligns to the reference strain (acasC32023)'
  ]);
});

test('referenceStrain needs --against at verify and is skipped at load, where it has no git', async () => {
  const { proposalDir, manifest } = proteomicsProposal();
  assert.deepEqual(errors(await referenceStrain.run({ proposalDir, manifest, git: amoebaRepo(true), against: null })), [
    'the organisms are checked against a rebuild branch; validate with --against origin/rebuild<RR>'
  ]);
  assert.deepEqual(await referenceStrain.run({ proposalDir, manifest }), []);
});
