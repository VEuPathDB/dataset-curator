#!/usr/bin/env node
/**
 * fetch-proteomics-metadata.js - Study metadata from PRIDE (PXD...) or MassIVE (MSV...)
 *
 * Usage: node fetch-proteomics-metadata.js <accession>
 *
 * Writes .curation/tmp/<accession>_repository.json and prints it. The metadata only seeds
 * suggestions; when the repository cannot be read it records { unavailable } and exits 0.
 */

import { mkdirSync, writeFileSync } from 'fs';
import { resolve } from 'path';
import { assertRepositoryAccession, fetchRepositoryRecord, repositoryInputName } from './lib/proteomics-repositories.js';

async function main() {
  const accession = process.argv[2];
  if (!accession) {
    console.error('Usage: node fetch-proteomics-metadata.js <PXD... | MSV...>');
    process.exit(1);
  }
  assertRepositoryAccession(accession);
  const record = await fetchRepositoryRecord(accession);
  const dir = resolve('.curation/tmp');
  mkdirSync(dir, { recursive: true });
  const path = resolve(dir, repositoryInputName(accession));
  writeFileSync(path, JSON.stringify(record, null, 2) + '\n');
  if (record.unavailable) console.error(`Warning: repository metadata unavailable (${record.unavailable}); continuing without it`);
  console.log(JSON.stringify(record, null, 2));
  console.error(`Wrote ${path}`);
}

main().catch(err => { console.error(`Error: ${err.message}`); process.exit(1); });
