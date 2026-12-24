const NOT_RUN = 'not run';
const PER_GENE = ['1', '2', '3+'];

const sum = (tally) => Object.values(tally ?? {}).reduce((n, v) => n + v, 0);
const keysOf = (stages, pick) => [...new Set(stages.flatMap((c) => Object.keys(pick(c) ?? {})))].sort();
const row = (cells) => `| ${cells.join(' | ')} |`;
const isCount = (value) => /^(\*\*)?\d+(\*\*)?$|^–$|^not run$/.test(String(value));
const table = (header, rows) => [
  row(header),
  row(header.map((_, i) => (rows.length && rows.every((r) => isCount(r[i])) ? '---:' : '---'))),
  ...rows.map(row)
];

/** [metric, label, value(counts)]; a value a stage does not record is undefined. */
function metrics(stages) {
  const genes = keysOf(stages, (c) => c.structure.genesByType);
  const transcripts = keysOf(stages, (c) => c.structure.transcriptsByType);
  const soTerms = keysOf(stages, (c) => c.sequences.bySoTerm);
  return [
    ['sequences', 'sequences', (c) => c.sequences.count],
    ['totalLength', 'total length', (c) => c.sequences.totalLength],
    ...soTerms.map((t) => [`sequences.${t}`, `sequences: ${t}`, (c) => (c.sequences.bySoTerm ? c.sequences.bySoTerm[t] ?? 0 : undefined)]),
    ['gaps', 'gaps', (c) => c.sequences.gaps ?? c.gaps],
    ['genes', 'genes', (c) => sum(c.structure.genesByType)],
    ...genes.map((t) => [`genes.${t}`, `genes: ${t}`, (c) => c.structure.genesByType[t] ?? 0]),
    ['transcripts', 'transcripts', (c) => c.structure.transcripts ?? sum(c.structure.transcriptsByType)],
    ...transcripts.map((t) => [`transcripts.${t}`, `transcripts: ${t}`, (c) => (c.structure.transcriptsByType ? c.structure.transcriptsByType[t] ?? 0 : undefined)]),
    ...PER_GENE.map((n) => [`transcriptsPerGene.${n}`, `genes with ${n} transcript${n === '1' ? '' : 's'}`, (c) => c.structure.transcriptsPerGene?.[n]]),
    ['exons', 'exons', (c) => c.structure.exons],
    ['cds', 'CDS features', (c) => c.structure.cds],
    ['codingTranscripts', 'coding transcripts', (c) => c.structure.codingTranscripts],
    ['proteins', 'proteins', (c) => c.structure.proteins],
    ['pseudogenes', 'pseudogenes', (c) => c.structure.pseudogenes],
    ['repeats', 'repeats', (c) => c.repeats],
    ['transposableElements', 'transposable elements', (c) => c.transposableElements]
  ];
}

const cell = (value, dropped) => (value === undefined ? '–' : dropped ? `**${value}**` : String(value));

function stageNames(record) {
  return record.stages.trial === NOT_RUN ? ['provider', 'delivered'] : ['provider', 'delivered', 'trial'];
}

function partitionNames(record) {
  const listed = record.partitions.map((p) => p.name);
  return [...listed, ...Object.keys(record.stages.provider).filter((name) => !listed.includes(name))];
}

const describePartition = (part) => `${part.name} (${[part.role, part.soTerm, part.organelle].filter(Boolean).join(', ')})`;

/** The sum over partitions that record the metric; undefined when none does. */
const total = (values) => values.filter((v) => v !== undefined).reduce((n, v) => (n ?? 0) + v, undefined);

function countsSection(record, level) {
  const names = partitionNames(record);
  const listed = names.map((name) => {
    const part = record.partitions.find((p) => p.name === name);
    return part ? describePartition(part) : `${name} (not delivered)`;
  });
  const stages = stageNames(record);
  const present = stages.map((s) => names.map((name) => record.stages[s][name]).filter(Boolean));
  const dropped = new Set(record.drops.filter((d) => d.partition !== null).map((d) => `${d.metric}\t${d.to}`));
  const rows = metrics(present.flat()).map(([metric, label, value]) =>
    [label, ...stages.map((s, i) => cell(total(present[i].map(value)), dropped.has(`${metric}\t${s}`)))])
    .filter((cells) => cells.slice(1).some((c) => c !== '–'));
  return [`${level} Whole genome`, '', `All partitions together: ${listed.join('; ')}.`, '', ...table(['metric', ...stages], rows), ''];
}

function functionalSection(record, level) {
  const { provider, delivered } = record.functional;
  const notRun = delivered === NOT_RUN;
  const classes = [...new Set([...Object.keys(provider), ...(notRun ? [] : Object.keys(delivered))])].sort();
  const dropped = new Set(record.drops.filter((d) => d.partition === null).map((d) => d.metric));
  const rows = classes.map((c) => {
    const p = provider[c];
    const d = notRun ? null : delivered[c];
    return [c, p?.level ?? d?.level ?? '–', cell(p?.ids), cell(p?.rows),
      notRun ? NOT_RUN : cell(d?.ids ?? 0, dropped.has(c)), notRun ? NOT_RUN : cell(d?.rows ?? 0)];
  });
  return [`${level} Functional annotation`, '', 'Provider ids and rows are what functional would write from the provider GFF under the build\'s IDs; delivered are those it wrote.', '',
    ...table(['class', 'level', 'provider ids', 'provider rows', 'delivered ids', 'delivered rows'], rows), ''];
}

function dropsSection(record, level) {
  if (!record.drops.length) return [`${level} Drops`, '', 'No count drops between stages.', ''];
  const rows = record.drops.map((d) => [d.partition ?? 'genome', d.metric, `${d.from} → ${d.to}`, d.before, d.after,
    `${d.before - d.after} fewer`, d.cause ?? 'unexplained']);
  const findings = record.findings.map((f) => `- ${f.severity}: ${f.message}`);
  return [`${level} Drops`, '', ...table(['partition', 'metric', 'stages', 'before', 'after', 'lost', 'cause'], rows), '',
    ...(findings.length ? [...findings, ''] : [])];
}

/** { type: { features, qualifiers } } summed over partitions. */
function sumQualifiers(byPartition) {
  const out = {};
  for (const types of Object.values(byPartition)) {
    for (const [type, { features, qualifiers }] of Object.entries(types)) {
      const into = (out[type] ??= { features: 0, qualifiers: {} });
      into.features += features;
      for (const [key, n] of Object.entries(qualifiers)) into.qualifiers[key] = (into.qualifiers[key] ?? 0) + n;
    }
  }
  return out;
}

function qualifierSection(record, level) {
  const provider = sumQualifiers(record.qualifiers.provider);
  const delivered = sumQualifiers(record.qualifiers.delivered);
  const types = [...new Set([...Object.keys(provider), ...Object.keys(delivered)])].sort();
  const rows = types.flatMap((type) => {
    const p = provider[type];
    const d = delivered[type];
    const line = (label, before, after) => [type, label, cell(before ?? 0), cell(after ?? 0, (after ?? 0) < (before ?? 0))];
    const keys = [...new Set([...Object.keys(p?.qualifiers ?? {}), ...Object.keys(d?.qualifiers ?? {})])].sort();
    return [line('(features)', p?.features, d?.features), ...keys.map((k) => line(k, p?.qualifiers[k], d?.qualifiers[k]))];
  });
  return [`${level} Qualifier inventory`, '', 'Features per type, and how many carry each qualifier; provider GFF against the delivered build GFF3.', '',
    ...table(['type', 'qualifier', 'provider', 'delivered'], rows), ''];
}

function header(record) {
  return [
    `Generated ${record.generatedAt} by ${record.generator.name} ${record.generator.version}.`,
    ...(record.stages.trial === NOT_RUN ? ['Trial: not run.'] : []),
    ...(record.functional.delivered === NOT_RUN ? ['Functional files: not run.'] : []),
    ''
  ];
}

function body(record, level) {
  return [
    ...countsSection(record, level),
    ...functionalSection(record, level),
    ...dropsSection(record, level)
  ];
}

export function renderReport(record) {
  return [`# Genome report: ${record.accession}`, '', ...header(record), ...body(record, '##'), ...qualifierSection(record, '##')].join('\n').trimEnd() + '\n';
}

/** The report without its qualifier inventory, sized for a ticket comment. */
export function renderSummary(record) {
  return ['### Genome report', '', `Accession ${record.accession}. The full report, with the qualifier inventory, travels with the delivery.`, '',
    ...header(record), ...body(record, '####')].join('\n').trimEnd() + '\n';
}
