import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { read as readManifest, announce, proposalBranch, proposalRelativePath, PROPOSALS_DIR } from './manifest.js';
import { readContactIds, contactsPath } from './contacts.js';
import { assertOnBranch } from './guards.js';
import { memoClassOf } from './dataset-classes.js';
import { typeDirOf, workAreaOf } from './validation-workspace.js';
import { loadDatasetType } from '../dataset-types/index.js';
import { orthomclAbbrevProblem, readTakenOrthomclAbbrevs } from './orthomcl-abbrevs.js';
import {
  assertValidEntries, renderDatasets, readCuratedJson, DATASETS_FILENAME, DATASETS_SCHEMA_VERSION, ORGANISM_RECORD_FILENAME
} from '../dataset-types/_common.js';

/**
 * Writes the type's preprocessedAmendment into the proposal branch's curated/: datasets.json, organism.json when it
 * returns organism props or constants (keeping every other record key and constant), and each of its files (null
 * deletes), staging what it writes so the diff shows new files. Only types with amendsFromWorkArea need a work area.
 * A scratch copy is validated first, so a refusal writes nothing.
 * Returns { dir, entries, constants, organism, sources, diff (against origin/master) }.
 */
export async function amendProposal({ git, repoPath, workspace, proposalId, given = {} }) {
  assertOnBranch(git, proposalBranch(proposalId), 'node scripts/start-proposal.js <accession> --type <datasetType>');
  const dir = join(repoPath, PROPOSALS_DIR, proposalId);
  const manifest = readManifest(dir, { contactIds: readContactIds(contactsPath(repoPath)) });
  announce(proposalId, manifest);
  const datasetType = await loadDatasetType(manifest.datasetType);
  if (!datasetType.preprocessedAmendment) throw new Error(`${manifest.datasetType} proposals are not amended from preprocessing; amend-proposal.js has nothing to write`);
  const workArea = datasetType.amendsFromWorkArea ? workAreaFor(workspace, manifest.datasetType, proposalId) : undefined;

  const taken = readTakenOrthomclAbbrevs(git, 'origin/master', { exceptProposal: proposalId });
  const amendment = datasetType.preprocessedAmendment({
    workArea, proposalDir: dir, manifest, given, orthomclAbbrevProblem: (abbrev, record) => orthomclAbbrevProblem(abbrev, record.organismFullName, taken)
  });
  const files = {
    [DATASETS_FILENAME]: JSON.stringify({ schemaVersion: DATASETS_SCHEMA_VERSION, datasets: amendment.entries }, null, 2) + '\n',
    ...amendment.files
  };
  let organism;
  if (amendment.organism || amendment.constants) {
    const record = readCuratedJson(dir, ORGANISM_RECORD_FILENAME);
    organism = {
      ...record, ...amendment.organism, schemaVersion: datasetType.ORGANISM_RECORD_SCHEMA_VERSION, constants: { ...record.constants, ...amendment.constants }
    };
    files[ORGANISM_RECORD_FILENAME] = JSON.stringify(organism, null, 2) + '\n';
  }
  const scratch = mkdtempSync(join(tmpdir(), 'amend-'));
  try {
    const staged = join(scratch, proposalId);
    cpSync(dir, staged, { recursive: true });
    writeCurated(staged, files);
    const classOf = memoClassOf(repoPath);
    assertValidEntries(staged, manifest, datasetType, { classOf });
    renderDatasets(staged, manifest, datasetType, classOf);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  writeCurated(dir, files);
  const curated = `${proposalRelativePath(proposalId)}/curated`;
  git.add(Object.keys(files).filter((name) => files[name] !== null).map((name) => `${curated}/${name}`));
  return { dir, sources: {}, ...amendment, organism, diff: git.diff('origin/master', curated) };
}

function workAreaFor(workspace, datasetType, proposalId) {
  const t = typeDirOf(workspace, datasetType);
  if (t.error) throw new Error(t.error);
  const workArea = workAreaOf(t.typeDir, proposalId);
  if (!existsSync(workArea)) throw new Error(`No preprocessing work area for ${proposalId} at ${workArea}; run preprocessing there first`);
  return workArea;
}

function writeCurated(proposalDir, files) {
  for (const [name, text] of Object.entries(files)) {
    const path = join(proposalDir, 'curated', name);
    if (text === null) rmSync(path, { force: true });
    else writeFileSync(path, text);
  }
}
