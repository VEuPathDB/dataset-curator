import { basename } from 'node:path';
import { partitionName } from '../../genome/genome-build.js';

const PIPELINE = 'node scripts/genome/genome-pipeline.js';
const WORK = '--workDir <work area>';
const CHECKOUT = '--apiCommonData <checkout>';

const list = (paths) => paths.map((path) => `\`${path}\``).join(', ');
const ws = (path) => `workspace/${path}`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const section = (step, args, time, { reads = [], writes = [], writesLabel = 'writes', facts = [] }) => {
  const bullets = [...(reads.length ? [`reads: ${list(reads)}`] : []), ...(writes.length ? [`${writesLabel}: ${list(writes)}`] : []), ...facts];
  return [
    `## ${step}`, '', '```', `${PIPELINE} ${step} ${args}`, '```', '',
    ...(time ? [`Recorded at ${time}.`, ''] : []),
    ...(bullets.length ? [...bullets.map((f) => `- ${f}`), ''] : [])
  ];
};

const fileFact = (label, file, sha) => `${label} \`${file}\`, sha256 \`${sha}\``;

function fetchFacts(fetch) {
  const from = (f) => (f.origin === 'provider' ? `provider file copied from ${f.source}` : f.url);
  const annotation = fetch.annotation ? [`annotation: ${fetch.annotation.provider} ${fetch.annotation.version} (provider)`] : [];
  return [...annotation, ...Object.entries(fetch.files).filter(([, f]) => f).map(([role, f]) => `${role}: ${from(f)}, sha256 \`${f.sha256}\``)];
}

function fetchArgs(fetch) {
  if (!fetch.annotation) return `${fetch.accession} ${WORK}`;
  const { gff, protein } = fetch.files;
  const proteinArg = protein?.origin === 'provider' ? ` --providerProtein fetch/${protein.name}` : '';
  return `${fetch.accession} ${WORK} --providerGff fetch/${gff.name} --providerSource ${gff.source} --providerName ${fetch.annotation.provider} --providerVersion ${fetch.annotation.version}${proteinArg}`;
}

function transformFact({ name, changes, via }) {
  const counts = via ? ` (${Object.entries(via).map(([how, n]) => `${how} ${n}`).join(', ')})` : '';
  return `transform ${name}: ${plural(changes, 'change')}${counts}`;
}

function buildFacts(build) {
  return [
    `recipe \`recipe.json\`, sha256 \`${build.recipe.sha256}\``,
    ...(build.ids ? [fileFact('ids', build.ids.file, build.ids.sha256)] : []),
    ...(build.partitionsTsv ? [fileFact('partitions', build.partitionsTsv.file, build.partitionsTsv.sha256)] : []),
    ...(build.transforms ?? []).map(transformFact)
  ];
}

function finalizeFacts({ apiCommonData }) {
  const { commit, dirty, preprocessGFF3 } = apiCommonData;
  return [
    `ApiCommonData commit \`${commit}\`${dirty ? ', with uncommitted changes' : ', clean'}`,
    `preprocessGFF3 sha256 \`${preprocessGFF3.sha256}\`${preprocessGFF3.override ? ', overridden' : ', not overridden'}`
  ];
}

const trialFacts = (trial) => [
  `template image \`${trial.sandbox.templateImage}\``, `database \`${trial.sandbox.database}\``, `release \`${trial.release}\``
];

/** The workspace's commands.md: how the work area's records were produced, rendered from readPreprocessed's records. */
export function commandsText({ fetch, genomeBuild, trial, functional }) {
  const { name, version } = genomeBuild.generator;
  const fetched = Object.values(fetch.files).filter(Boolean).map((f) => `fromProvider/${f.name}`);
  const inputFiles = [genomeBuild.ids, genomeBuild.partitionsTsv].filter(Boolean).map((r) => ws(basename(r.file)));
  const partitionGff3s = genomeBuild.partitions.filter((p) => p.final.gff).map((p) => ws(`${partitionName(p)}/genome.gff3`));
  const { preprocessGFF3 } = genomeBuild.apiCommonData;
  return [
    'These commands are reconstructed from the pipeline records in the work area, not a log of typed commands.', '',
    `# Genome pipeline commands for ${fetch.accession}`, '',
    `Generator: ${name} ${version}`, '',
    'Each `workspace/<partition>/genome.gff3` is in that partition\'s own entry workspace; the other `workspace/` files are in the primary features entry\'s (the primary sequence entry\'s when the primary partition loads no features).', '',
    ...section('fetch', fetchArgs(fetch), fetch.fetchedAt, { writes: [...fetched, ws('fetch.json')], facts: fetchFacts(fetch) }),
    ...section('survey', `${WORK} ${CHECKOUT}`, null, { reads: [`fromProvider/${fetch.files.gff.name}`], writes: [ws('survey.json')] }),
    ...section('build', `${WORK} ${CHECKOUT}`, genomeBuild.builtAt, {
      reads: [ws('recipe.json'), ...inputFiles, ...fetched],
      writes: [ws(basename(genomeBuild.normalized.path)), ws('build.json'), ...partitionGff3s],
      facts: buildFacts(genomeBuild)
    }),
    ...section('finalize', `${WORK} ${CHECKOUT}${preprocessGFF3.override ? ' --preprocessGFF3 <script>' : ''}`, genomeBuild.finalizedAt, {
      reads: [ws('build.json'), ...partitionGff3s], writes: [ws('genome-build.json')], facts: ["also writes each partition's final/ files", ...finalizeFacts(genomeBuild)]
    }),
    ...section('trial', `${WORK} --taxonId ${trial.taxonId}`, trial.startedAt, { reads: [ws('genome-build.json')], writes: [ws('trial.json')], facts: trialFacts(trial) }),
    ...section('functional', WORK, null, {
      reads: [ws('genome-build.json'), ...partitionGff3s],
      writes: functional.datasets.map((d) => d.file), writesLabel: "writes (the functional entries' own final files)", facts: [`source ${functional.source}`]
    })
  ].join('\n');
}
