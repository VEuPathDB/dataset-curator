import { DATASET_TYPE_META } from './meta.js';
import { SAMPLES_FILENAME } from './proteomics/curated.js';

export { deriveEntries, checkCurated, assertCuratedAgree, entryOrganisms } from './proteomics/curated.js';
export const datasetClasses = ['quantitativeMassSpecProfiles', 'massSpecPreprocessedNoOrfs'];
export const { validationWorkspace } = DATASET_TYPE_META.proteomics;
export const ownRecordFiles = [SAMPLES_FILENAME];
export const requiredOrganismConstants = { genomeVersion: /^\S+$/ };
export { datasetNameFor, presenterNames, derivePresenter, renderPresenters, entryProblems, requiredFields, presenterProblems } from './proteomics/presenters.js';
export { preprocessedFiles, stagingProblems, stagedCopies } from './proteomics/delivery.js';
