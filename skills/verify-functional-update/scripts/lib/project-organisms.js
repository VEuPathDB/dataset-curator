export const DATASETS_DIR = 'Datasets/lib/xml/datasets';
export const projectFileRelativePath = (project) => `${DATASETS_DIR}/${project}.xml`;

const DATASET = /<dataset\s+class="(\w+)"\s*>([\s\S]*?)<\/dataset>/g;
const PROP = /<prop\s+name="(\w+)">([^<]*)<\/prop>/g;

/** The props of each className dataset of a dataset file, as written; commented-out ones are skipped. */
function datasetProps(xml, className) {
  const live = xml.replace(/<!--[\s\S]*?-->/g, '');
  return [...live.matchAll(DATASET)].filter(([, name]) => name === className)
    .map(([, , body]) => Object.fromEntries([...body.matchAll(PROP)].map(([, k, v]) => [k, v.trim()])));
}

/** The props of each organism dataset of a project file, as written; commented-out ones are skipped. */
export const organismDatasetProps = (xml) => datasetProps(xml, 'organism');

/** The organism datasets of a project file; commented-out ones are skipped. */
export function readProjectOrganisms(xml) {
  return organismDatasetProps(xml).map((p) => ({
    organismAbbrev: p.organismAbbrev,
    speciesNcbiTaxonId: p.speciesNcbiTaxonId,
    isReferenceStrain: p.isReferenceStrain === 'true',
    isFamilyRepresentative: p.isFamilyRepresentative === 'true',
    familyNcbiTaxonIds: (p.familyNcbiTaxonIds ?? '').split(/[\s,]+/).filter(Boolean)
  }));
}

/** The abbreviation of the species' reference strain in the project, or null if it has none. */
export function referenceStrainFor(organisms, speciesNcbiTaxonId) {
  return organisms.find((o) => o.isReferenceStrain && o.speciesNcbiTaxonId === speciesNcbiTaxonId)?.organismAbbrev ?? null;
}

/**
 * The family representative for a lineage ordered most specific first: the
 * representative listing the first lineage taxon any representative lists.
 * Several listing that taxon is ambiguous and names none.
 */
export function familyRepFor(organisms, lineage) {
  const reps = organisms.filter((o) => o.isFamilyRepresentative);
  for (const taxonId of lineage.map(String)) {
    const hits = reps.filter((o) => o.familyNcbiTaxonIds.includes(taxonId));
    if (hits.length === 1) return { abbrev: hits[0].organismAbbrev, taxonId };
    if (hits.length > 1) return { abbrev: null, taxonId, ambiguous: hits.map((o) => o.organismAbbrev) };
  }
  return { abbrev: null, taxonId: null };
}

/** The core organisms OrthoMCL.xml takes from UniProt; one commented out is loaded by its own project instead. */
export const readOrthomclCore = (xml) => datasetProps(xml, 'orthomclCoreFromUniprot')
  .map(({ abbrev, organismName, ncbiTaxonId, proteomeId }) => ({ abbrev, organismName, ncbiTaxonId, proteomeId }));

const binomialOf = (name) => /^([a-z]+ [a-z]{3,})(?![\w.-])/.exec((name ?? '').trim().toLowerCase().replace(/\s+/g, ' '))?.[1] ?? null;

/**
 * The core organism of the same species, or null: one of taxonIds, else the same genus and species name,
 * since a core entry may record a subspecies or strain taxon.
 */
export function orthomclCoreFor(core, { species, taxonIds }) {
  const binomial = binomialOf(species);
  return core.find((c) => taxonIds.includes(c.ncbiTaxonId))
    ?? (binomial && core.find((c) => binomialOf(c.organismName) === binomial)) ?? null;
}
