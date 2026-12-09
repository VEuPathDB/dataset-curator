import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandsText } from '../shared/scripts/dataset-types/genome-assembly/commands.js';
import { readPreprocessed } from '../shared/scripts/dataset-types/genome-assembly/preprocess.js';
import { genomeWorkArea, ACCESSION, FETCH_URLS, PROTEIN_URL, SANDBOX } from './genome-work-area.js';

test('commandsText names each step in order with its recorded facts', () => {
  const text = commandsText(readPreprocessed(genomeWorkArea()));
  const at = (step) => text.indexOf(`genome-pipeline.js ${step} `);
  const steps = ['fetch', 'survey', 'build', 'finalize', 'trial', 'functional'];
  for (const step of steps) assert.ok(at(step) >= 0, `${step} line missing`);
  assert.deepEqual(steps.map(at), steps.map(at).toSorted((a, b) => a - b));
  for (const value of [ACCESSION, 'c0ffee', SANDBOX.templateImage, SANDBOX.database, ...Object.values(FETCH_URLS)]) {
    assert.ok(text.includes(value), `${value} missing`);
  }
  assert.match(text.split('\n')[0], /reconstructed/);
  assert.match(text, /4\.0\.0/);
  assert.doesNotMatch(text, /protein/);
});

test('commandsText lists a fetched protein file and addTranslations with its via counts', () => {
  const records = readPreprocessed(genomeWorkArea({ protein: 'fetched' }));
  records.genomeBuild.transforms = [{ name: 'addTranslations', changes: 3, sample: [], via: { proteinId: 2, transcriptId: 1 } }];
  const text = commandsText(records);
  assert.ok(text.includes(PROTEIN_URL));
  assert.match(text, /addTranslations: 3 changes \(proteinId 2, transcriptId 1\)/);
});
