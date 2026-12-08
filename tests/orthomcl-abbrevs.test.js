import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orthomclAbbrevProblem, suggestOrthomclAbbrev, takenOrthomclAbbrevs, ORTHOMCL_FILE } from '../shared/scripts/lib/orthomcl-abbrevs.js';

const FUNGI = 'Datasets/lib/xml/datasets/FungiDB.xml';
const LINES = [
  { path: FUNGI, text: '    <prop name="orthomclAbbrev">cglo</prop>' },
  { path: FUNGI, text: '    <prop name="abbrev">notme</prop>' },
  { path: ORTHOMCL_FILE, text: '    <prop name="abbrev">ahos</prop>' },
  { path: ORTHOMCL_FILE, text: '    <prop name="oldAbbrevsList">1:aae, 2:aaeo</prop>' },
  { path: ORTHOMCL_FILE, text: '    <prop name="oldAbbrevsList"></prop>' },
  { path: 'Proposals/GCA_1.1/curated/organism.json', text: '  "orthomclAbbrev": "cfru",' },
  { path: 'Proposals/GCA_2.1/curated/organism.json', text: '  "orthomclAbbrev": "tfak",' }
];

test('takenOrthomclAbbrevs reads project files, OrthoMCL.xml abbrevs and old abbrevs, and other proposals', () => {
  const taken = takenOrthomclAbbrevs(LINES, { exceptProposal: 'GCA_2.1' });
  assert.deepEqual([...taken], [
    ['cglo', FUNGI], ['ahos', ORTHOMCL_FILE], ['aae', ORTHOMCL_FILE], ['aaeo', ORTHOMCL_FILE], ['cfru', 'Proposals/GCA_1.1']
  ]);
});

test('suggestOrthomclAbbrev takes genus initial and three species letters, then varies the fourth', () => {
  assert.deepEqual(suggestOrthomclAbbrev('Colletotrichum fructicola Nara gc5', new Map()),
    { abbrev: 'cfru', rule: 'genus initial and first three letters of the species', taken: [] });
  const taken = new Map([['cglo', FUNGI], ['cgle', 'Proposals/GCA_1.1']]);
  assert.deepEqual(suggestOrthomclAbbrev('Colletotrichum gloeosporioides', taken),
    { abbrev: 'cgls', rule: 'fourth letter varied through the species', taken: [['cglo', FUNGI], ['cgle', 'Proposals/GCA_1.1']] });
  assert.equal(suggestOrthomclAbbrev('Testus fak', new Map([['tfak', FUNGI]])).abbrev, null);
  assert.equal(suggestOrthomclAbbrev('Testus sp.', new Map()).abbrev, null);
});

test('orthomclAbbrevProblem names a missing or taken abbrev with the suggestion, and passes a free one', () => {
  const taken = new Map([['cglo', FUNGI]]);
  assert.equal(orthomclAbbrevProblem('cgls', 'Colletotrichum gloeosporioides', taken), null);
  assert.equal(orthomclAbbrevProblem('', 'Colletotrichum gloeosporioides', taken), null);
  assert.match(orthomclAbbrevProblem(undefined, 'Colletotrichum gloeosporioides', taken),
    /^orthomclAbbrev is never derived; suggested: cgle \(fourth letter varied through the species; taken: cglo in .*FungiDB\.xml\); once the user agrees/);
  assert.match(orthomclAbbrevProblem('cglo', 'Colletotrichum gloeosporioides', taken), /^orthomclAbbrev cglo is already used in .*FungiDB\.xml; suggested: cgle/);
  assert.match(orthomclAbbrevProblem(undefined, 'Testus sp.', taken), /never derived; no suggestion: "Testus sp\." has no genus/);
});
