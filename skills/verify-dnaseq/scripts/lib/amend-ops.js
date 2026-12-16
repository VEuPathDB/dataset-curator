import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { read as readManifest, announce, proposalBranch, proposalRelativePath, PROPOSALS_DIR, MANIFEST_FILENAME } from './manifest.js';
import { readContactIds, contactsPath } from './contacts.js';
import { assertOnBranch } from './guards.js';
import { memoClassOf } from './dataset-classes.js';
import { typeDirOf, workAreaOf } from './validation-workspace.js';
import { loadDatasetType } from '../dataset-types/index.js';
import { orthomclAbbrevProblem, readTakenOrthomclAbbrevs } from './orthomcl-abbrevs.js';
import {
  assertValidEntries, renderDatasets, readCuratedJson, DATASET_FILENAME, DATASETS_FILENAME, DATASETS_SCHEMA_VERSION, ORGANISM_RECORD_FILENAME,
  LEGACY_IDENTITY, readerOnRef
} from '../dataset-types/_common.js';

/**
 * Writes the type's preprocessedAmendment into the proposal branch's curated/: datasets.json, organism.json when it
 * returns organism props or constants (keeping every other record key and constant), and each of its files (null
 * deletes). A proposal of the shape before datasets.json loses curated/dataset.json and its manifest identity keys.
 * What it changes is staged so the diff shows new files. Only types with amendsFromWorkArea need a work area.
 * A scratch copy is validated first, so a refusal writes nothing.
 * Returns { dir, entries, constants, organism, sources, diff (against origin/master) }.
 */
export async function amendProposal({ git, repoPath, workspace, proposalId, given = {} }) {
  assertOnBranch(git, proposalBranch(proposalId), 'node scripts/start-proposal.js <accession> --type <datasetType>');
  const dir = join(repoPath, PROPOSALS_DIR, proposalId);
  const read = readManifest(dir, { contactIds: readContactIds(contactsPath(repoPath)) });
  announce(proposalId, read);
  const datasetType = await loadDatasetType(read.datasetType);
  if (!datasetType.preprocessedAmendment) throw new Error(`${read.datasetType} proposals are not amended from preprocessing; amend-proposal.js has nothing to write`);
  const workArea = datasetType.amendsFromWorkArea ? workAreaFor(workspace, read.datasetType, proposalId) : undefined;

  const taken = readTakenOrthomclAbbrevs(git, 'origin/master', { exceptProposal: proposalId });
  const onMaster = { dir: proposalRelativePath(proposalId), read: readerOnRef(git, 'origin/master') };
  const amendment = datasetType.preprocessedAmendment({
    workArea, proposalDir: dir, manifest: read, given, onMaster, orthomclAbbrevProblem: (abbrev, record) => orthomclAbbrevProblem(abbrev, record.organismFullName, taken)
  });
  const curated = (name) => `curated/${name}`;
  const files = {
    [curated(DATASETS_FILENAME)]: JSON.stringify({ schemaVersion: DATASETS_SCHEMA_VERSION, datasets: amendment.entries }, null, 2) + '\n',
    [curated(DATASET_FILENAME)]: null,
    ...Object.fromEntries(Object.entries(amendment.files ?? {}).map(([name, text]) => [curated(name), text]))
  };
  const manifest = withoutLegacyIdentity(read);
  if (manifest !== read) {
    const raw = withoutLegacyIdentity(JSON.parse(readFileSync(join(dir, MANIFEST_FILENAME), 'utf-8')));
    files[MANIFEST_FILENAME] = JSON.stringify(raw, null, 2) + '\n';
  }
  let organism;
  if (amendment.organism || amendment.constants) {
    const record = readCuratedJson(dir, ORGANISM_RECORD_FILENAME);
    organism = {
      ...record, ...amendment.organism, schemaVersion: datasetType.ORGANISM_RECORD_SCHEMA_VERSION, constants: { ...record.constants, ...amendment.constants }
    };
    files[curated(ORGANISM_RECORD_FILENAME)] = JSON.stringify(organism, null, 2) + '\n';
  }
  const scratch = mkdtempSync(join(tmpdir(), 'amend-'));
  try {
    const staged = join(scratch, proposalId);
    cpSync(dir, staged, { recursive: true });
    writeFiles(staged, files);
    const classOf = memoClassOf(repoPath);
    assertValidEntries(staged, manifest, datasetType, { classOf });
    renderDatasets(staged, manifest, datasetType, classOf);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  const proposalPath = onMaster.dir;
  const changed = writeFiles(dir, files);
  if (changed.length) git.add(changed.map((rel) => `${proposalPath}/${rel}`));
  return { dir, sources: {}, ...amendment, organism, diff: git.diff('origin/master', proposalPath) };
}

function withoutLegacyIdentity(m) {
  if (!LEGACY_IDENTITY.some((k) => k in m)) return m;
  return Object.fromEntries(Object.entries(m).filter(([k]) => !LEGACY_IDENTITY.includes(k)));
}

function workAreaFor(workspace, datasetType, proposalId) {
  const t = typeDirOf(workspace, datasetType);
  if (t.error) throw new Error(t.error);
  const workArea = workAreaOf(t.typeDir, proposalId);
  if (!existsSync(workArea)) throw new Error(`No preprocessing work area for ${proposalId} at ${workArea}; run preprocessing there first`);
  return workArea;
}

/** Writes each file (relative to proposalDir; null deletes); returns the paths written or deleted. */
function writeFiles(proposalDir, files) {
  return Object.entries(files).flatMap(([rel, text]) => {
    const path = join(proposalDir, rel);
    if (text !== null) { writeFileSync(path, text); return [rel]; }
    if (!existsSync(path)) return [];
    rmSync(path);
    return [rel];
  });
}
