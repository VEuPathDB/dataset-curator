#!/usr/bin/env node
/**
 * proteomics.js - Preprocesses a proteomics proposal in its work area
 * (<workspace>/proteomics-validation/proposals/<proposal>/preprocess/).
 *
 *   fetch     <proposal> --workspace <root> --against origin/rebuildRR   pull every staged file into input/, checking digests
 *   inventory <proposal> --workspace <root>                              describe every sheet; writes inventory.json
 *   map       <proposal> --workspace <root> --entry <class>/<name> [--write --from <json>]
 *             without --write: print the proposed mapping for the data loader to edit and confirm
 *   convert   <proposal> --workspace <root> [--entry <class>/<name>]       write final/ and convert.json for each entry
 *             (peptide entries run the validation workspace's parseSimpleMassSpec.pl)
 */
import { parseArgs } from 'node:util';
import { openWorkspace } from './lib/config.js';
import { createGit } from './lib/git-ops.js';
import { readOnRef, proposalRelativePath } from './lib/manifest.js';
import { createRemote } from './lib/remote.js';
import { openDeliveryDir, openVerifyWorkspace, workAreaOf } from './lib/validation-workspace.js';
import { createToolResolver } from './lib/validation-env.js';
import { pendingGenomesNaming } from './lib/organisms.js';
import { readFileSync } from 'node:fs';
import { datasetsOf, readerOnRef } from './dataset-types/_common.js';
import { runFetch, runInventory, formatInventory, proposeMapping, writeMapping, runQuantConvert, runPeptideConvert, entrySamples } from './dataset-types/proteomics/commands.js';
import { SAMPLES_FILENAME } from './dataset-types/proteomics/curated.js';
import { PEPTIDE_CLASS } from './dataset-types/proteomics/peptides.js';

const TYPE = 'proteomics';
const QUANT = 'quantitativeMassSpecProfiles';

function curatedEntries(git, proposalId, manifest) {
  const read = readerOnRef(git, 'origin/master');
  const samplesJson = JSON.parse(read(`${proposalRelativePath(proposalId)}/curated/${SAMPLES_FILENAME}`) ?? '{}');
  return datasetsOf(proposalRelativePath(proposalId), manifest, { read }).map((e) => {
    const entry = { datasetClass: e.datasetClass, name: e.name };
    return { entry, samples: entrySamples(samplesJson, entry) };
  });
}

function proposalSampleCount(git, proposalId) {
  const text = readerOnRef(git, 'origin/master')(`${proposalRelativePath(proposalId)}/curated/${SAMPLES_FILENAME}`);
  if (!text) throw new Error(`${proposalId} has no curated/${SAMPLES_FILENAME} on origin/master`);
  const ids = Object.values(JSON.parse(text).entries ?? {}).flatMap((e) => (e.samples ?? []).map((s) => s.sampleId));
  return new Set(ids).size;
}

async function main() {
  const { values, positionals: [command, proposalId] } = parseArgs({
    options: {
      workspace: { type: 'string' }, against: { type: 'string' }, entry: { type: 'string' },
      write: { type: 'boolean', default: false }, from: { type: 'string' }
    },
    allowPositionals: true
  });
  if (!['fetch', 'inventory', 'map', 'convert'].includes(command) || !proposalId || !values.workspace) {
    console.error('Usage: node proteomics.js fetch|inventory|map|convert <proposal> --workspace <root> [--against origin/rebuildRR] [--entry <class>/<name>] [--write --from <json>]');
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
  if (command === 'map' || command === 'convert') {
    const all = curatedEntries(git, proposalId, manifest);
    const chosen = values.entry ? all.filter((e) => `${e.entry.datasetClass}/${e.entry.name}` === values.entry) : all;
    if (values.entry && !chosen.length) throw new Error(`${proposalId} has no entry ${values.entry}; entries: ${all.map((e) => `${e.entry.datasetClass}/${e.entry.name}`).join(', ')}`);
    if (command === 'map') {
      if (chosen.length !== 1 || !values.entry) throw new Error('map needs --entry <class>/<name>');
      const [{ entry, samples }] = chosen;
      if (!values.write) {
        if (entry.datasetClass !== QUANT) throw new Error(`map proposes ${QUANT} mappings only; write the ${entry.datasetClass} mapping by hand and pass it with --write --from`);
        console.log(JSON.stringify(proposeMapping({ workArea, entry, samples }), null, 2));
        return;
      }
      if (!values.from) throw new Error('map --write needs --from <json file> holding the confirmed mapping');
      const parsed = JSON.parse(readFileSync(values.from, 'utf-8'));
      console.log(writeMapping({ workArea, entry, samples, mapping: parsed.mapping ?? parsed }));
      return;
    }
    let errors = false;
    let massSpecTransform;
    const transformTool = () => {
      if (!massSpecTransform) {
        const resolved = createToolResolver(openVerifyWorkspace({ root: values.workspace, datasetType: TYPE, proposalId })).resolveTool('massSpecTransform');
        if (resolved.missing) throw new Error(`massSpecTransform is missing: ${resolved.missing}`);
        massSpecTransform = resolved.tool;
      }
      return massSpecTransform;
    };
    for (const { entry, samples } of chosen) {
      const peptide = entry.datasetClass === PEPTIDE_CLASS;
      if (!peptide && entry.datasetClass !== QUANT) { console.error(`${entry.datasetClass}/${entry.name}: neither a quant nor a peptide entry; skipped`); continue; }
      const record = peptide
        ? await runPeptideConvert({ workArea, entry, samples, tool: transformTool() })
        : await runQuantConvert({ workArea, entry, samples });
      for (const f of record.findings) console.error(`${f.severity} ${f.check} (${f.count}): ${f.message}${f.sample.length ? ` [${f.sample.join(', ')}]` : ''}`);
      console.error(peptide
        ? `${record.entry}: ${Object.entries(record.proteins).map(([id, n]) => `${id} ${n} proteins`).join(', ')} (ApiCommonData ${record.apiCommonData})`
        : `${record.entry}: ${record.rows} IDs, ${record.filtered} rows filtered out`);
      errors ||= record.findings.some((f) => f.severity === 'error');
    }
    console.log(workArea);
    if (errors) process.exit(1);
    return;
  }
  const record = await runInventory({ workArea, sampleCount: proposalSampleCount(git, proposalId) });
  console.error(formatInventory(record));
  console.log(workArea);
}

main().catch((err) => { console.error(`Error: ${err.message}`); process.exit(1); });
