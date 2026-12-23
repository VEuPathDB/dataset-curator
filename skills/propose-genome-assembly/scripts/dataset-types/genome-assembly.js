import { existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { DATASET_TYPE_META } from './meta.js';
import { organismsOf, homeProject } from '../lib/manifest.js';
import { strainAbbrevOf } from '../lib/organisms.js';
import { referenceStrainFor, familyRepFor, orthomclCoreFor } from '../lib/project-organisms.js';
import {
  loadManifest, parseJson, readInputJson, readCuratedJson, readPresenter, applyOverrides, PRESENTER_SCHEMA_VERSION,
  escapeForCDATA, escapeXml, contactElements, pubmedElements, linkElements, injectorProps, requireBuild, ORGANISM_RECORD_KEYS, ORGANISM_RECORD_FILENAME,
  datasetsOf
} from './_common.js';
import { roleOf } from './genome-assembly/entries.js';
import { preprocessedAmendment as amendmentOf, ORGANISM_RECORD_SCHEMA_VERSION } from './genome-assembly/amendment.js';

export const injectorDefaults = {
  isEuPathDBSite: 'true',
  optionalSpecies: '',
  specialLinkDisplayText: '',
  updatedAnnotationText: '',
  isCurated: 'false',
  specialLinkExternalDbName: '',
  showReferenceTranscriptomics: 'false'
};

export const requiredFields = [];

export const { validationWorkspace } = DATASET_TYPE_META['genome-assembly'];

/** The sequence, feature and functional classes a genome proposal's entries may hold; preprocessing writes them. */
export const datasetClasses = [
  'fasta_primary_genome_sequence', 'fasta_secondary_genome', 'fasta_organelle_genome',
  'NoPreprocess_primary_genome_features', 'NoPreprocess_secondary_genome_features', 'NoPreprocess_organelle_genome_features',
  'productNames', 'GeneOntologyAssociations', 'EnzymeCommissionAssociations', 'geneName', 'dbxref_synonym', 'comments', 'aliases', 'dbxref_simple'
];

/** The curator's strain, else the report's strain, else its isolate (with a warning), else none. */
function strainFrom(overrides, names, warn) {
  if (overrides.strain !== undefined) return overrides.strain;
  if (names?.strain !== undefined) return names.strain;
  if (names?.isolate === undefined) return '';
  warn(`Warning: the assembly report has no strain; using isolate "${names.isolate}" as the strain. Set "organism": { "strain": ... } in --overrides to change it.`);
  return names.isolate;
}

/** Phase 1: species, strain and NCBI taxon id from the assembly report, curator overrides winning. */
export function deriveOrganism(inputs, accession, overrides = {}, warn = () => {}) {
  const reportFile = inputs.find((f) => basename(f) === `${accession}_dataset_report.json`);
  const organism = reportFile ? parseJson(reportFile).reports?.[0]?.organism : undefined;
  const rawTaxId = overrides.ncbiTaxonId ?? organism?.tax_id;
  const taxId = rawTaxId === undefined ? undefined : String(rawTaxId);
  return {
    species: overrides.species ?? (organism?.organism_name ?? '').trim().split(/\s+/).slice(0, 2).join(' '),
    strain: strainFrom(overrides, organism?.infraspecific_names, warn),
    ...(taxId === undefined ? {} : { ncbiTaxonId: taxId })
  };
}

export { ORGANISM_RECORD_FILENAME };
export { ORGANISM_RECORD_SCHEMA_VERSION };
/** Phase 1 writes the record without the props preprocessing adds; amend-proposal.js raises it to ORGANISM_RECORD_SCHEMA_VERSION. */
const PHASE1_RECORD_SCHEMA_VERSION = 1;
const BOOLEAN_RECORD_KEYS = ['hasTemporaryNcbiTaxonId', 'isAnnotatedGenome', 'isReferenceStrain'];

const hasGenBankAnnotation = (report) => Boolean(report?.annotation_info);

/** Phase 1: where the annotation comes from; the report's answer unless the curator chose. */
export function deriveAnnotation(inputs, accession, chosen, warn = () => {}) {
  const reportFile = inputs.find((f) => basename(f) === `${accession}_dataset_report.json`);
  const inGenBank = hasGenBankAnnotation(reportFile ? parseJson(reportFile).reports?.[0] : undefined);
  if (!chosen) return { source: inGenBank ? 'genbank' : 'none' };
  if (chosen.source === 'genbank' && !inGenBank) {
    throw new Error(`${accession} has no GenBank annotation; set "annotation": { "source": "provider" } or { "source": "none" } in --overrides`);
  }
  if (chosen.source === 'provider' && inGenBank) warn(`Warning: ${accession} has GenBank annotation; the provider annotation replaces it`);
  // Structural and functional provenance are the curator's judgement, not GenBank's; a manifest written before 4.2.0 may lack the functional pair.
  if (chosen.source === 'provider' && chosen.functionalProvider === undefined) {
    throw new Error(`${accession}: a provider annotation needs the curator's functional annotation source and version; set "functionalProvider" and "functionalVersion" in "annotation" in --overrides`);
  }
  return chosen;
}

/**
 * The one reader of a proposal's annotation source. A proposal written before
 * manifest "annotation" existed falls back to its organism record, then its report.
 */
export function annotationOf(proposalDir) {
  const m = loadManifest(proposalDir);
  if (m.annotation) return m.annotation;
  const annotated = existsSync(join(proposalDir, 'curated', ORGANISM_RECORD_FILENAME))
    ? readCuratedJson(proposalDir, ORGANISM_RECORD_FILENAME).isAnnotatedGenome === 'true'
    : hasGenBankAnnotation(readInputJson(proposalDir, `${m.accession}_dataset_report.json`).reports?.[0]);
  return { source: annotated ? 'genbank' : 'none' };
}

/** amend-proposal.js: the work area's entries, constants and organism props for this proposal (genome-assembly/amendment.js). */
export const amendsFromWorkArea = true;
export const preprocessedAmendment = (args) => amendmentOf({ ...args, annotation: annotationOf(args.proposalDir) });
export { preprocessedFiles, stagedCopies } from './genome-assembly/delivery.js';
export { newOrganismFiles, newOrganismProblems } from './genome-assembly/organism-file.js';

function readTaxonomy(proposalDir, taxId) {
  const taxonomy = readInputJson(proposalDir, `${taxId}_taxonomy.json`, { optional: true })?.reports?.[0]?.taxonomy;
  if (!taxonomy) throw new Error(`No taxonomy for taxon ${taxId}: run node scripts/fetch-taxonomy.js ${taxId} and pass .curation/tmp/${taxId}_taxonomy.json as an --input`);
  return taxonomy;
}

function familyRepFrom(projectOrganisms, lineage, { taxId, project, checkedAgainst }, warn) {
  const rep = familyRepFor(projectOrganisms, lineage);
  if (rep.ambiguous) {
    warn(`Warning: ${rep.ambiguous.join(' and ')} both represent taxon ${rep.taxonId} in ${project} on ${checkedAgainst}; set "organism": { "familyRepOrganismAbbrev": ... } in --overrides, or leave it for preprocessing (amend-proposal.js --organism familyRepOrganismAbbrev=…)`);
  } else if (!rep.abbrev) {
    warn(`Warning: no family representative in ${project} on ${checkedAgainst} lists a taxon of ${taxId}'s lineage; set "organism": { "familyRepOrganismAbbrev": ... } in --overrides, or leave it for preprocessing (amend-proposal.js --organism familyRepOrganismAbbrev=…)`);
  }
  return rep.abbrev ?? '';
}

function assertValidRecord(r) {
  for (const k of BOOLEAN_RECORD_KEYS) {
    if (r[k] !== 'true' && r[k] !== 'false') throw new Error(`organism record: ${k} must be "true" or "false", got "${r[k]}"`);
  }
  if (r.isReferenceStrain === 'false' && !r.referenceStrainOrganismAbbrev) {
    throw new Error('organism record: isReferenceStrain "false" needs referenceStrainOrganismAbbrev, the species\' reference strain');
  }
}

/**
 * Phase 1: the organism facts Phase 2 renders the organism dataset and file
 * from. Nothing derived from the abbreviation is stored, since Phase 2 settles
 * it; reference strain and family representative are as of checkedAgainst.
 */
export function deriveOrganismRecord(proposalDir, { projectOrganisms, claims, checkedAgainst, orthomclCore = [] }, overrides = {}, warn = () => {}) {
  if (overrides.isAnnotatedGenome !== undefined) {
    throw new Error('isAnnotatedGenome follows manifest "annotation"; set "annotation": { "source": ... } in --overrides instead');
  }
  const m = loadManifest(proposalDir);
  const o = m.organisms.find((x) => x.source === 'new');
  const report = readInputJson(proposalDir, `${m.accession}_dataset_report.json`).reports?.[0] ?? {};
  const taxonomy = readTaxonomy(proposalDir, o.ncbiTaxonId);
  const taxId = String(taxonomy.tax_id);
  const speciesTaxId = String(taxonomy.classification?.species?.id ?? taxId);
  const isTemporary = Boolean(o.strain) && taxId === speciesTaxId;
  const [genus, epithet] = o.species.split(/\s+/);
  const strainAbbrev = strainAbbrevOf(o.strain ?? '');
  const reference = referenceStrainFor(projectOrganisms, speciesTaxId);
  const project = homeProject(m);
  const lineage = [taxId, ...[...(taxonomy.parents ?? [])].reverse().map(String)];

  for (const c of claims) {
    if (c.accession !== m.accession && c.project === project && c.organism?.species === o.species && !reference) {
      warn(`Warning: genome proposal ${c.accession} (${c.organism.proposedOrganismAbbrev}) is also ${o.species} in ${project}; whichever loads first is the reference strain, and Phase 2 rechecks`);
    }
  }

  const isAnnotated = annotationOf(proposalDir).source !== 'none';
  const core = isAnnotated ? orthomclCoreFor(orthomclCore, { species: o.species, taxonIds: [taxId, speciesTaxId] }) : null;
  if (core) {
    warn(`Warning: ${o.species} is already an OrthoMCL core organism on ${checkedAgainst} (${core.abbrev}, ${core.organismName}, taxon ${core.ncbiTaxonId}, UniProt ${core.proteomeId}); this genome would replace it, which needs a full rebuild. Ask the data loading team which build can take it before choosing the target build`);
  }

  const chosen = Object.fromEntries(Object.entries(overrides).filter(([k]) => ORGANISM_RECORD_KEYS.includes(k)));
  const record = {
    schemaVersion: PHASE1_RECORD_SCHEMA_VERSION,
    checkedAgainst,
    organismFullName: isTemporary ? `${o.species} ${o.strain}` : taxonomy.current_scientific_name?.name ?? `${o.species} ${o.strain}`.trim(),
    organismNameForFiles: `${genus[0].toUpperCase()}${epithet}${strainAbbrev}`,
    strainAbbrev,
    speciesNcbiTaxonId: speciesTaxId,
    hasTemporaryNcbiTaxonId: String(isTemporary),
    genomeSource: (report.source_database ?? '').includes('REFSEQ') ? 'RefSeq' : 'GenBank',
    genomeVersion: report.assembly_info?.release_date ?? '',
    isAnnotatedGenome: String(isAnnotated),
    taxonFilterForNRProteinsAlignedToGenome: genus,
    isReferenceStrain: String(!reference),
    ...(reference ? { referenceStrainOrganismAbbrev: reference } : {}),
    familyRepOrganismAbbrev: 'familyRepOrganismAbbrev' in chosen ? '' : familyRepFrom(projectOrganisms, lineage, { taxId, project, checkedAgainst }, warn),
    ...chosen
  };
  assertValidRecord(record);
  return record;
}

/** Publish: which typeLabels entry labels the ticket. */
export function ticketLabelVariant(proposalDir) {
  return annotationOf(proposalDir).source === 'none' ? 'unannotated' : 'annotated';
}

function formatDate(isoDate) {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const [year, month, day] = isoDate.split('-');
  return `${months[parseInt(month, 10) - 1]} ${parseInt(day, 10)}, ${year}`;
}

function methodologyFrom(report) {
  const parts = [];
  if (report.wgs_info?.wgs_project_accession) parts.push(`WGS Project: ${report.wgs_info.wgs_project_accession}`);
  if (report.assembly_info?.assembly_method) parts.push(`Assembly method: ${report.assembly_info.assembly_method}`);
  if (report.assembly_stats?.genome_coverage) parts.push(`Genome coverage: ${report.assembly_stats.genome_coverage}x`);
  if (report.assembly_info?.sequencing_tech) parts.push(`Sequencing technology: ${report.assembly_info.sequencing_tech}`);
  return parts.join('. ');
}

const yearOf = (date) => String(date ?? '').match(/\d{4}/)?.[0] ?? '';

/** PubMed lists authors as "Surname Initials"; the initials are the last word. */
const surnameOf = (name) => name.trim().replace(/\s+[A-Z]{1,4}$/, '');

function paperAttribution(paper) {
  const authors = (paper?.authors ?? []).filter((a) => a.authtype === 'Author' && a.name);
  const year = yearOf(paper?.pubdate);
  if (!authors.length || !year) return '';
  return `${surnameOf(authors[0].name)}${authors.length > 1 ? ' et al.' : ''} ${year}`;
}

/** The first listed paper's authors, else the submitter and release year. */
function shortAttributionFrom(papers, pubmedIds, report) {
  const first = papers.find((p) => String(p.pmid) === pubmedIds[0]);
  const fromPaper = paperAttribution(first);
  if (fromPaper) return fromPaper;
  const submitter = report.assembly_info?.submitter;
  const year = yearOf(report.assembly_info?.release_date);
  return submitter && year ? `${submitter}, ${year}` : '';
}

const ANNOTATED_TITLE = 'Genome Sequence and Annotation';
const SEQUENCE_TITLE = 'Genome Sequence';

function annotationHistory(annotation, report) {
  if (annotation.source === 'none') return { annotationSource: '', annotationVersion: '' };
  if (annotation.source === 'provider') {
    return {
      annotationSource: annotation.provider, annotationVersion: annotation.version,
      ...(annotation.functionalProvider === undefined ? {} : { functionalAnnotationSource: annotation.functionalProvider, functionalAnnotationVersion: annotation.functionalVersion }),
      ...(annotation.note === undefined ? {} : { note: annotation.note })
    };
  }
  const date = report.annotation_info?.release_date || report.assembly_info?.release_date || '';
  return {
    annotationSource: (report.source_database || '').includes('REFSEQ') ? 'RefSeq' : 'GenBank',
    annotationVersion: date ? formatDate(date) : ''
  };
}

/** Phase 1: the presenter record from the proposal's inputs plus curator overrides. */
export function derivePresenter(proposalDir, overrides = {}) {
  const m = loadManifest(proposalDir);
  const reportFilename = `${m.accession}_dataset_report.json`;
  const report = readInputJson(proposalDir, reportFilename).reports?.[0];
  if (!report) throw new Error(`${join(proposalDir, 'inputs', reportFilename)} has no reports[0]`);
  const bioProjectAccession = report.assembly_info?.bioproject_accession;
  if (!bioProjectAccession) throw new Error('BioProject accession not found in assembly report');
  if (!/^[A-Za-z0-9_.]+$/.test(bioProjectAccession)) {
    throw new Error(`Invalid bioproject_accession "${bioProjectAccession}" in assembly report`);
  }

  const bioProject = readInputJson(proposalDir, `${bioProjectAccession}_bioproject.json`, { optional: true });
  const pubmed = readInputJson(proposalDir, `${m.accession}_pubmed.json`, { optional: true });

  const organismName = report.organism?.organism_name || '';
  const strain = report.organism?.infraspecific_names?.strain || '';
  const organismForSummary = strain ? `<i>${organismName}</i> ${strain}` : `<i>${organismName}</i>`;
  const annotation = annotationOf(proposalDir);
  const title = annotation.source === 'none' ? SEQUENCE_TITLE : ANNOTATED_TITLE;
  const papers = pubmed?.papers ?? [];
  const pubmedIds = papers.map((p) => String(p.pmid));

  return applyOverrides({
    schemaVersion: PRESENTER_SCHEMA_VERSION,
    displayName: title,
    shortDisplayName: organismsOf(m)[0],
    shortAttribution: shortAttributionFrom(papers, (Array.isArray(overrides.pubmedIds) ? overrides.pubmedIds : pubmedIds).map(String), report),
    summary: `${title} of ${organismForSummary}`,
    description: bioProject?.description ?? bioProject?.title
      ?? report.assembly_info?.bioproject_lineage?.[0]?.bioprojects?.[0]?.title ?? '',
    methodology: methodologyFrom(report),
    protocol: '', caveat: '', acknowledgement: '', releasePolicy: '',
    pubmedIds,
    links: [
      { text: 'NCBI Bioproject', url: `https://www.ncbi.nlm.nih.gov/bioproject/${bioProjectAccession}` },
      { text: 'GenBank Assembly', url: `https://www.ncbi.nlm.nih.gov/assembly/${m.accession}` }
    ],
    history: {
      genomeSource: 'INSDC',
      genomeVersion: m.accession,
      ...annotationHistory(annotation, report)
    },
    injectorProps: {}
  }, overrides);
}

const nameFor = (m) => `${organismsOf(m)[0]}_primary_genome_RSRC`;

export function presenterNames(proposalDir) {
  return [nameFor(loadManifest(proposalDir))];
}

/** Phase 2: every genome rendered before manifest "annotation" existed was annotated. */
const renderedSource = (m) => m.annotation?.source ?? 'genbank';

function unannotatedInjector(m, projectName, props = {}) {
  const set = Object.keys(props);
  if (set.length) throw new Error(`${m.accession} is unannotated: the UnannotatedGenome injector takes no props, but presenter.json sets ${set.join(', ')}`);
  return `    <templateInjector projectName="${projectName}" className="org.apidb.apicommon.model.datasetInjector.UnannotatedGenome"/>`;
}

/** The history row's end: a provider annotation's functional source and version, and its note as the row's text. */
function historyTail(h) {
  const functional = h.functionalAnnotationSource === undefined ? ''
    : `\n             functionalAnnotationSource="${escapeXml(h.functionalAnnotationSource)}" functionalAnnotationVersion="${escapeXml(h.functionalAnnotationVersion ?? '')}"`;
  return `${functional}${h.note ? `>${escapeXml(h.note)}</history>` : '/>'}`;
}

/** AnnotatedGenomeWithNonNuclear when the amended entries load an organelle partition, else AnnotatedGenome. */
const annotatedInjectorClass = (proposalDir, m) =>
  (datasetsOf(proposalDir, m).some((e) => roleOf(e.datasetClass) === 'organelle') ? 'AnnotatedGenomeWithNonNuclear' : 'AnnotatedGenome');

/** Phase 2: XML from the manifest, the presenter record and the dataset entries. */
export function renderPresenter(proposalDir, { build } = {}) {
  requireBuild(build);
  const m = loadManifest(proposalDir);
  const p = readPresenter(proposalDir, { requiredFields });
  const h = p.history;
  const contacts = contactElements(m.contacts.additional);
  const pubmeds = pubmedElements(p.pubmedIds);
  const projectName = homeProject(m);
  const injector = renderedSource(m) === 'none'
    ? unannotatedInjector(m, projectName, p.injectorProps)
    : `    <templateInjector projectName="${projectName}" className="org.apidb.apicommon.model.datasetInjector.${annotatedInjectorClass(proposalDir, m)}">
${injectorProps(injectorDefaults, p.injectorProps)}
    </templateInjector>`;

  return `  <datasetPresenter name="${escapeXml(nameFor(m))}"
                    >
    <displayName><![CDATA[${escapeForCDATA(p.displayName)}]]></displayName>
    <shortDisplayName>${escapeXml(p.shortDisplayName)}</shortDisplayName>
    <shortAttribution>${escapeXml(p.shortAttribution)}</shortAttribution>
    <summary><![CDATA[${escapeForCDATA(p.summary)}
                  ]]></summary>
    <description><![CDATA[

<b>General Description:</b> ${escapeForCDATA(p.description)}
<br><br><b>Methodology used:</b> ${escapeForCDATA(p.methodology)}

                  ]]></description>
    <protocol>${escapeXml(p.protocol)}</protocol>
    <caveat>${escapeXml(p.caveat)}</caveat>
    <acknowledgement>${escapeXml(p.acknowledgement)}</acknowledgement>
    <releasePolicy>${escapeXml(p.releasePolicy)}</releasePolicy>
    <history buildNumber="${escapeXml(build)}"
             genomeSource="${escapeXml(h.genomeSource ?? '')}" genomeVersion="${escapeXml(h.genomeVersion ?? '')}"
             annotationSource="${escapeXml(h.annotationSource ?? '')}" annotationVersion="${escapeXml(h.annotationVersion ?? '')}"${historyTail(h)}
    <primaryContactId>${escapeXml(m.contacts.primary)}</primaryContactId>
${contacts ? contacts + '\n' : ''}${linkElements(p.links)}
${pubmeds ? pubmeds + '\n' : ''}${injector}
  </datasetPresenter>`;
}
