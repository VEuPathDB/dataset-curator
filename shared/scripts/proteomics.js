#!/usr/bin/env node
/**
 * proteomics.js - Preprocesses a proteomics proposal in its work area
 * (<workspace>/proteomics-validation/proposals/<proposal>/preprocess/).
 *
 *   fetch     <proposal> --workspace <root> --against origin/rebuildRR   pull every staged file into input/, checking digests
 *   inventory <proposal> --workspace <root>                              describe every sheet; writes inventory.json
 */
import { parseArgs } from 'node:util';
import { openWorkspace } from './lib/config.js';
import { createGit } from './lib/git-ops.js';
import { readOnRef, proposalRelativePath } from './lib/manifest.js';
import { createRemote } from './lib/remote.js';
import { openDeliveryDir, workAreaOf } from './lib/validation-workspace.js';
import { pendingGenomesNaming } from './lib/organisms.js';
import { readerOnRef } from './dataset-types/_common.js';
import { runFetch, runInventory, formatInventory } from './dataset-types/proteomics/commands.js';
import { SAMPLES_FILENAME } from './dataset-types/proteomics/curated.js';

const TYPE = 'proteomics';

function proposalSampleCount(git, proposalId) {
  const text = readerOnRef(git, 'origin/master')(`${proposalRelativePath(proposalId)}/curated/${SAMPLES_FILENAME}`);
  if (!text) throw new Error(`${proposalId} has no curated/${SAMPLES_FILENAME} on origin/master`);
  const ids = Object.values(JSON.parse(text).entries ?? {}).flatMap((e) => (e.samples ?? []).map((s) => s.sampleId));
  return new Set(ids).size;
}

async function main() {
  const { values, positionals: [command, proposalId] } = parseArgs({
    options: { workspace: { type: 'string' }, against: { type: 'string' } },
    allowPositionals: true
  });
  if (!['fetch', 'inventory'].includes(command) || !proposalId || !values.workspace) {
    console.error('Usage: node proteomics.js fetch|inventory <proposal> --workspace <root> [--against origin/rebuildRR]');
    process.exit(1);
  }
  const config = openWorkspace();
  const git = createGit(config.repoPath);
  git.fetch();
  const manifest = readOnRef(git, 'origin/master', proposalId);
  if (!manifest) throw new Error(`No proposal ${proposalId} on origin/master`);
  if (manifest.datasetType !== TYPE) throw new Error(`${proposalId} is a ${manifest.datasetType} proposal, not ${TYPE}`);
  const { typeDir, staging } = openDeliveryDir({ root: values.workspace, datasetType: TYPE, proposalId });
  const workArea = workAreaOf(typeDir, proposalId);

  if (command === 'fetch') {
    if (!/^origin\/rebuild\d+$/.test(values.against ?? '')) throw new Error('fetch needs --against origin/rebuildRR');
    const pendingGenomes = [...new Set(manifest.organisms.flatMap((o) => pendingGenomesNaming(git, o.proposedOrganismAbbrev)))];
    const record = runFetch({
      workArea, proposalId, staging: manifest.staging, stagingHost: staging.host, stagingPath: `${staging.root}/${proposalId}`,
      remote: createRemote({ host: staging.host }), against: values.against, pendingGenomes
    });
    console.error(`Fetched ${record.files.map((f) => f.path).join(', ')}`);
    if (pendingGenomes.length) console.error(`Genome proposal ${pendingGenomes.join(', ')} names an organism of ${proposalId}: validation will fail until it loads`);
    console.log(workArea);
    return;
  }
  const record = await runInventory({ workArea, sampleCount: proposalSampleCount(git, proposalId) });
  console.error(formatInventory(record));
  console.log(workArea);
}

main().catch((err) => { console.error(`Error: ${err.message}`); process.exit(1); });
