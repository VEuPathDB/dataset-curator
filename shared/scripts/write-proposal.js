#!/usr/bin/env node
/**
 * write-proposal.js - Writes Proposals/<proposalId>/ in VEuPathDatasets.
 *
 * Usage:
 *   node write-proposal.js --accession GCA_1.1 [--proposal <id>] [--external-id kind=id ...] --type genome-assembly --project FungiDB \
 *     --organism tfakST1 [--also-organism <abbrev> ...] --rebuild-branch rebuildNN --primary-contact jane.doe [--contact ravi.kumar ...] \
 *     --skill propose-genome-assembly --input .curation/tmp/a.json [--input .curation/tmp/b.json ...] \
 *     [--curated .curation/tmp/c.json ...] [--overrides .curation/tmp/overrides.json] \
 *     [--keep-edits | --replace-edits | --keep-edit <file> ... --replace-edit <file> ...] [--ticket <issue url>]
 *
 * --proposal is the id start-proposal.js printed; it defaults to the accession.
 * --project names the first organism's project; each --also-organism takes the
 * project the rebuild branch (or a pending genome proposal) has it in.
 *
 * Derives curated/presenter.json, curated/datasets.json (one entry for a
 * single-entry type, none for a genome, whose entries come from preprocessing)
 * and the curated loading artifacts, and prints
 * the proposal directory. Curated loading artifacts that differ from what it
 * would derive are refused unless the curator's choice is given: for all of
 * them (--keep-edits, --replace-edits) or per file (--keep-edit, --replace-edit).
 * --ticket attaches an existing open issue in the configured ticket repository as the
 * proposal's ticket, at an updatable status or with none yet (a hand-opened issue may never
 * have been added to the project); publish then reuses it instead of filing one.
 */
import { parseArgs } from 'node:util';
import { openWorkspace } from './lib/config.js';
import { createGit } from './lib/git-ops.js';
import { writeProposal } from './lib/proposal-ops.js';
import { parseExternalIds } from './lib/manifest.js';
import { pluginVersion } from './lib/plugin-version.js';
import { createTicketClient } from './lib/ticket/index.js';

async function main() {
  const { values } = parseArgs({
    options: {
      accession: { type: 'string' }, proposal: { type: 'string' }, 'external-id': { type: 'string', multiple: true, default: [] }, type: { type: 'string' }, project: { type: 'string' },
      organism: { type: 'string' }, 'rebuild-branch': { type: 'string' }, 'also-organism': { type: 'string', multiple: true, default: [] },
      'primary-contact': { type: 'string' },
      contact: { type: 'string', multiple: true, default: [] }, skill: { type: 'string' },
      input: { type: 'string', multiple: true, default: [] }, curated: { type: 'string', multiple: true, default: [] },
      overrides: { type: 'string' },
      'keep-edits': { type: 'boolean' }, 'replace-edits': { type: 'boolean' },
      'keep-edit': { type: 'string', multiple: true, default: [] }, 'replace-edit': { type: 'string', multiple: true, default: [] },
      ticket: { type: 'string' }
    }
  });
  for (const k of ['accession', 'type', 'project', 'organism', 'rebuild-branch', 'primary-contact', 'skill']) {
    if (!values[k]) { console.error(`Missing --${k}`); process.exit(1); }
  }
  const perFile = values['keep-edit'].length + values['replace-edit'].length > 0;
  if ([values['keep-edits'], values['replace-edits'], perFile].filter(Boolean).length > 1) {
    console.error('Pass one of --keep-edits, --replace-edits, or per-file --keep-edit/--replace-edit');
    process.exit(1);
  }
  const config = openWorkspace();
  const git = createGit(config.repoPath);
  const { dir } = await writeProposal({
    git,
    repoPath: config.repoPath,
    proposalId: values.proposal ?? values.accession,
    rebuildBranch: values['rebuild-branch'],
    curator: git.userEmail(),
    inputs: values.input,
    curated: values.curated,
    overrides: values.overrides,
    ticketUrl: values.ticket,
    ticket: values.ticket === undefined ? undefined : createTicketClient(config),
    curatedEdits: values['keep-edits'] ? 'keep' : values['replace-edits'] ? 'replace'
      : perFile ? { keep: values['keep-edit'], replace: values['replace-edit'] } : undefined,
    manifestInput: {
      accession: values.accession, externalIds: parseExternalIds(values['external-id'], values.accession), datasetType: values.type, project: values.project,
      organism: values.organism, additionalOrganisms: values['also-organism'],
      contacts: { primary: values['primary-contact'], additional: values.contact },
      skill: { name: values.skill, version: pluginVersion() }
    }
  });
  console.log(dir);
}

main().catch(err => { console.error(`Error: ${err.message}`); process.exit(1); });
