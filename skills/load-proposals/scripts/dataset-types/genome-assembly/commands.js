const PIPELINE = 'node scripts/genome/genome-pipeline.js';
const WORK = '--workDir <work area>';
const CHECKOUT = '--apiCommonData <checkout>';

const section = (step, args, time, facts) => [
  `## ${step}`, '', '```', `${PIPELINE} ${step} ${args}`, '```', '',
  ...(time ? [`Recorded at ${time}.`, ''] : []),
  ...(facts.length ? [...facts.map((f) => `- ${f}`), ''] : [])
];

const fileFact = (label, file, sha) => `${label} \`${file}\`, sha256 \`${sha}\``;

function fetchFacts(fetch) {
  return Object.entries(fetch.files).filter(([, f]) => f).map(([role, f]) => `${role}: ${f.url}, sha256 \`${f.sha256}\``);
}

function transformFact({ name, changes, via }) {
  const counts = via ? ` (${Object.entries(via).map(([how, n]) => `${how} ${n}`).join(', ')})` : '';
  return `transform ${name}: ${changes} changes${counts}`;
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

const functionalFacts = (functional) => [
  `source ${functional.source}`,
  ...functional.datasets.map((d) => `\`${d.file}\`, sha256 \`${d.sha256}\``)
];

/** The workspace's commands.md: how the work area's records were produced, rendered from readPreprocessed's records. */
export function commandsText({ fetch, genomeBuild, trial, functional }) {
  const { name, version } = genomeBuild.generator;
  return [
    'These commands are reconstructed from the pipeline records in the work area, not a log of typed commands.', '',
    `# Genome pipeline commands for ${fetch.accession}`, '',
    `Generator: ${name} ${version}`, '',
    ...section('fetch', `${fetch.accession} ${WORK}`, fetch.fetchedAt, fetchFacts(fetch)),
    ...section('survey', `${WORK} ${CHECKOUT}`, null, []),
    ...section('build', `${WORK} ${CHECKOUT}`, genomeBuild.builtAt, buildFacts(genomeBuild)),
    ...section('finalize', `${WORK} ${CHECKOUT}`, genomeBuild.finalizedAt, finalizeFacts(genomeBuild)),
    ...section('trial', `${WORK} --taxonId ${trial.taxonId}`, trial.startedAt, trialFacts(trial)),
    ...section('functional', WORK, null, functionalFacts(functional))
  ].join('\n');
}
