import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandsText } from '../shared/scripts/dataset-types/genome-assembly/commands.js';
import { readPreprocessed } from '../shared/scripts/dataset-types/genome-assembly/preprocess.js';
import { genomeWorkArea, ACCESSION, FETCH_URLS, PROTEIN_URL, SANDBOX } from './genome-work-area.js';

const sectionOf = (text, step) => text.split('\n## ').find((s) => s.startsWith(`${step}\n`));
const line = (text, prefix) => text.split('\n').find((l) => l.startsWith(prefix));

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
  assert.ok(!text.includes(PROTEIN_URL));
  assert.doesNotMatch(text, /--preprocessGFF3/);
});

test('commandsText lists a fetched protein file and addTranslations with its via counts', () => {
  const records = readPreprocessed(genomeWorkArea({ protein: 'fetched' }));
  records.genomeBuild.transforms = [{ name: 'addTranslations', changes: 3, sample: [], via: { proteinId: 2, transcriptId: 1 } }];
  const text = commandsText(records);
  assert.ok(text.includes(PROTEIN_URL));
  assert.match(text, /addTranslations: 3 changes \(proteinId 2, transcriptId 1\)/);
  assert.ok(line(sectionOf(text, 'fetch'), '- writes:').includes('`fromProvider/GCA_000001.1_Tfak_protein.faa.gz`'));
  assert.ok(line(sectionOf(text, 'build'), '- reads:').includes('`fromProvider/GCA_000001.1_Tfak_protein.faa.gz`'));
});

test('commandsText says which workspace and fromProvider files each step read and wrote', () => {
  const text = commandsText(readPreprocessed(genomeWorkArea()));
  const fetchWrites = line(sectionOf(text, 'fetch'), '- writes:');
  assert.ok(fetchWrites.includes('`fromProvider/GCA_000001.1_Tfak_genomic.gff.gz`') && fetchWrites.includes('`workspace/fetch.json`'));
  assert.equal(line(sectionOf(text, 'survey'), '- reads:'), '- reads: `fromProvider/GCA_000001.1_Tfak_genomic.gff.gz`');
  const buildReads = line(sectionOf(text, 'build'), '- reads:');
  assert.ok(buildReads.includes('`workspace/recipe.json`') && buildReads.includes('`workspace/ids.tsv`'));
  assert.equal(line(sectionOf(text, 'build'), '- writes:'),
    '- writes: `workspace/normalized.gff3`, `workspace/build.json`, `workspace/primary_chromosome/genome.gff3`, `workspace/secondary_contig/genome.gff3`');
  assert.ok(line(sectionOf(text, 'finalize'), '- reads:').includes('`workspace/primary_chromosome/genome.gff3`'));
  assert.equal(line(sectionOf(text, 'trial'), '- writes:'), '- writes: `workspace/trial.json`');
  assert.equal(line(sectionOf(text, 'functional'), '- reads:'),
    '- reads: `workspace/genome-build.json`, `workspace/primary_chromosome/genome.gff3`, `workspace/secondary_contig/genome.gff3`');
  assert.ok(line(sectionOf(text, 'functional'), "- writes (the functional entries' own final files):").includes('`final/function/geneName/GenBank/geneName.txt`'));
  assert.match(text, /`workspace\/<partition>\/genome\.gff3` is in that partition's own entry workspace/);
});

test('commandsText names --preprocessGFF3 on finalize when it was overridden', () => {
  const records = readPreprocessed(genomeWorkArea());
  records.genomeBuild.apiCommonData.preprocessGFF3.override = true;
  assert.match(commandsText(records), /genome-pipeline\.js finalize .*--preprocessGFF3 <script>/);
});

test('commandsText counts one transform change in the singular', () => {
  const records = readPreprocessed(genomeWorkArea());
  records.genomeBuild.transforms = [{ name: 'dropPseudo', changes: 1, sample: [] }];
  assert.match(commandsText(records), /dropPseudo: 1 change$/m);
});
