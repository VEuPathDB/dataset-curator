import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readProjectOrganisms, referenceStrainFor, familyRepFor, readOrthomclCore, orthomclCoreFor } from '../shared/scripts/lib/project-organisms.js';

const organism = (props) => `  <dataset class="organism">\n${Object.entries(props).map(([k, v]) => `    <prop name="${k}">${v}</prop>`).join('\n')}\n  </dataset>`;
const projectXml = (...blocks) => `<?xml version="1.0"?>\n<datasets>\n${blocks.join('\n\n')}\n</datasets>\n`;

const fgra = organism({ organismAbbrev: 'fgraPH-1', speciesNcbiTaxonId: '5518', isReferenceStrain: 'true', isFamilyRepresentative: 'true', familyNcbiTaxonIds: '5506' });
const fgra2 = organism({ organismAbbrev: 'fgraDAOM', speciesNcbiTaxonId: '5518', isReferenceStrain: 'false', isFamilyRepresentative: 'false', familyNcbiTaxonIds: '' });
const nect = organism({ organismAbbrev: 'nhaeMPVI', speciesNcbiTaxonId: '140110', isReferenceStrain: 'true', isFamilyRepresentative: 'true', familyNcbiTaxonIds: '110618, 5125' });

test('readProjectOrganisms reads the organism datasets, skipping commented-out ones and other classes', () => {
  const xml = projectXml(fgra, `<!--\n${fgra2}\n-->`, '  <dataset class="referenceStrain">\n    <prop name="organismAbbrev">fgraPH-1</prop>\n  </dataset>', nect)
    .replace('<prop name="familyNcbiTaxonIds">5506</prop>', '<prop name="familyNcbiTaxonIds">5506</prop>  <!-- use genus here -->');
  assert.deepEqual(readProjectOrganisms(xml), [
    { organismAbbrev: 'fgraPH-1', speciesNcbiTaxonId: '5518', isReferenceStrain: true, isFamilyRepresentative: true, familyNcbiTaxonIds: ['5506'] },
    { organismAbbrev: 'nhaeMPVI', speciesNcbiTaxonId: '140110', isReferenceStrain: true, isFamilyRepresentative: true, familyNcbiTaxonIds: ['110618', '5125'] }
  ]);
  assert.deepEqual(readProjectOrganisms(''), []);
});

test('referenceStrainFor names the reference strain loaded for the species, else null', () => {
  const organisms = readProjectOrganisms(projectXml(fgra, fgra2));
  assert.equal(referenceStrainFor(organisms, '5518'), 'fgraPH-1');
  assert.equal(referenceStrainFor(organisms, '101028'), null);
});

test('familyRepFor takes the representative of the most specific lineage taxon', () => {
  const organisms = readProjectOrganisms(projectXml(fgra, fgra2, nect));
  const lineage = ['1028729', '101028', '5506', '110618', '5125'];
  assert.deepEqual(familyRepFor(organisms, lineage), { abbrev: 'fgraPH-1', taxonId: '5506' });
  assert.deepEqual(familyRepFor(organisms, ['999', '110618']), { abbrev: 'nhaeMPVI', taxonId: '110618' });
  assert.deepEqual(familyRepFor(organisms, ['999']), { abbrev: null, taxonId: null });
});

test('familyRepFor names every representative when one taxon has several', () => {
  const twin = organism({ organismAbbrev: 'fxyzA', speciesNcbiTaxonId: '1', isReferenceStrain: 'true', isFamilyRepresentative: 'true', familyNcbiTaxonIds: '5506' });
  const organisms = readProjectOrganisms(projectXml(fgra, twin));
  assert.deepEqual(familyRepFor(organisms, ['101028', '5506']), { abbrev: null, taxonId: '5506', ambiguous: ['fgraPH-1', 'fxyzA'] });
});

const coreEntry = (props, className = 'orthomclCoreFromUniprot') => organism(props).replace('class="organism"', `class="${className}"`);
const maize = { proteomeId: 'UP000007305', organismName: 'Zea mays', ncbiTaxonId: '4577', abbrev: 'zmay' };
const rice = { proteomeId: 'UP000059680', organismName: 'Oryza sativa Japonica Group', ncbiTaxonId: '39947', abbrev: 'osat' };

test('readOrthomclCore reads live UniProt core entries, not commented-out, EC or peripheral ones', () => {
  const xml = projectXml(coreEntry(maize), coreEntry({ ncbiTaxonId: '4577', abbrev: 'zmay' }, 'orthomclCoreFromUniprotEC'),
    `<!-- load in HostDB as core\n${coreEntry(rice)}\n-->`, coreEntry({ ...rice, abbrev: 'peri' }, 'orthomclUniprotProteomeForPeripheral'));
  assert.deepEqual(readOrthomclCore(xml), [maize]);
  assert.deepEqual(readOrthomclCore(''), []);
});

test('orthomclCoreFor matches the species by taxon, or by name when the core entry has a subspecies taxon', () => {
  const core = [maize, rice];
  assert.equal(orthomclCoreFor(core, { species: 'renamed', taxonIds: ['4577'] }), maize);
  assert.equal(orthomclCoreFor(core, { species: 'Oryza sativa', taxonIds: ['4530'] }), rice);
  assert.equal(orthomclCoreFor(core, { species: 'Oryza glaberrima', taxonIds: ['4538'] }), null);
});

test('orthomclCoreFor never matches an unnamed species by name', () => {
  const core = [{ ...maize, organismName: 'Leishmania sp. A', ncbiTaxonId: '1' }];
  assert.equal(orthomclCoreFor(core, { species: 'Leishmania sp.', taxonIds: ['2'] }), null);
  assert.equal(orthomclCoreFor(core, { species: undefined, taxonIds: ['2'] }), null);
});
