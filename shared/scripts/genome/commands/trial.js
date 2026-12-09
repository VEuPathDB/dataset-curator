import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmdirSync, rmSync, statSync, writeSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { join, relative, resolve } from 'node:path';
import {
  connectSandbox, dropSandbox, ensureSandbox, listSandboxes, openSandboxEnv, sandboxName, templateImageInfo
} from '../../lib/sandbox-db.js';
import { removeSandboxFiles, sandboxFiles } from '../../lib/sandbox-files.js';
import { defaultExec } from '../../lib/tools/exec.js';
import { workAreaContext } from '../../lib/validation-workspace.js';
import { finding } from '../checks.js';
import { BUILD_FILES } from '../record.js';
import { partitionName, readGenomeBuild } from '../genome-build.js';
import { containerName, hostUser, inspectImage, readImageFile, removeContainer, runGa, runningContainers, selectRows, tail } from '../trial/gus.js';
import { ensureModelImage } from '../trial/model-image.js';
import { postLoadFindings } from '../trial/post-load.js';
import {
  countsSql, expectedModels, genesSql, internalStopsSql, parseTranscriptInfo, profileDiff, profileEntry,
  profileFindings, profileSource, qaFindings, releasesSql, snapshot, sqlList, sqlString, TABLES_PROBE, transcriptsSql, trialCounts
} from '../trial/qa.js';
import {
  committedFailure, isDone, legacyDatabase, loadedDigests, newTrialRecord, readLegacyRecord, readTrialRecord, recoverInvocationIds, saveTrialRecord,
  staleProblem, trialPaths
} from '../trial/record.js';
import {
  ISF_KINDS, isfFiles, isfMapIn, planSteps, releaseVersion, stepKey, TRANSCRIPT_IDS, TRANSCRIPT_INFO, trialDatabaseName
} from '../trial/steps.js';
import { PipelineError, readText, sha256, sha256File, workPaths } from '../workdir.js';

export const DATABASE_SQL = '-- trial:database\nSELECT current_database() AS name';
export const SO_SQL = '-- trial:soRelease\nSELECT count(*) AS n FROM sres.externaldatabase d'
  + " JOIN sres.externaldatabaserelease r ON r.external_database_id = d.external_database_id WHERE d.name = 'SO_RSRC'";
export const taxonSql = (taxonId) => '-- trial:taxon\nSELECT t.taxon_id, t.genetic_code_id,'
  + ' (SELECT count(*) FROM sres.geneticcode g WHERE g.genetic_code_id = t.genetic_code_id) AS codes'
  + ` FROM sres.taxon t WHERE t.ncbi_tax_id = ${Number(taxonId)}`;

/** Every external database this accession's trials create. A prefix compare, not LIKE, so `_` is not a wildcard. */
export const leftoverDatabasesSql = (accession) => {
  const prefix = `curatorTrial_${accession}_`;
  return '-- trial:leftoverDatabases\nSELECT d.name FROM sres.externaldatabase d'
    + ` WHERE left(d.name, ${prefix.length}) = ${sqlString(prefix)} ORDER BY d.name`;
};
/** Sequences already loaded under these IDs; dots.nasequenceimp.source_id is unique across the whole database. */
export const takenSourceIdsSql = (ids) => '-- trial:takenSourceIds\nSELECT s.source_id, d.name FROM dots.nasequenceimp s'
  + ' LEFT JOIN sres.externaldatabaserelease r ON r.external_database_release_id = s.external_database_release_id'
  + ' LEFT JOIN sres.externaldatabase d ON d.external_database_id = r.external_database_id'
  + ` WHERE s.source_id IN (${sqlList(ids)}) ORDER BY s.source_id`;
const SOURCE_ID_BATCH = 1000;

/** The IDs LoadFastaSequences takes (--regexSourceId '^>(\S+)') from every partition's final FASTA. */
export function fastaSourceIds(build, workDir) {
  return build.partitions.flatMap((part) => headerIds(join(workDir, part.dir, part.final.fasta)));
}

/** Read in chunks: a genome FASTA can be larger than a string may be. */
function headerIds(file) {
  const ids = [];
  const fd = openSync(file, 'r');
  const buffer = Buffer.alloc(1 << 20);
  let carry = '';
  try {
    for (let n; (n = readSync(fd, buffer, 0, buffer.length, null)) > 0;) {
      const lines = (carry + buffer.toString('latin1', 0, n)).split('\n');
      carry = lines.pop();
      if (carry.length > 1 << 16 && !carry.startsWith('>')) carry = '';
      for (const line of lines) if (line.startsWith('>')) ids.push(line.match(/^>(\S+)/)?.[1] ?? '');
    }
    if (carry.startsWith('>')) ids.push(carry.match(/^>(\S+)/)?.[1] ?? '');
  } finally {
    closeSync(fd);
  }
  return ids.filter(Boolean);
}
const hasContent = (file) => existsSync(file) && statSync(file).size > 0;
const DATASET_TYPE = 'genome-assembly';
const FIX_ENV = 'fix the "sandbox" block of env.json, then run trial again';
const SANDBOX_NEXT = 'fix what it names, then run trial again';

export function checkTrialOptions({ taxonId }) {
  if (!(Number.isInteger(taxonId) && taxonId > 0)) {
    throw new PipelineError('trial', '--taxonId', 'must be an NCBI taxon id', 'pass --taxonId <ncbi taxon id>');
  }
}

/**
 * sandbox-db and validation-workspace throw plain Errors; the CLI prints a PipelineError as its problem and next step.
 * A sandbox-db error with its own hint makes that hint the next step.
 */
function asPipelineError(file, next, fn) {
  try {
    return fn();
  } catch (e) {
    if (e.constructor !== Error) throw e;
    throw new PipelineError('trial', file, e.hint ? e.problem : e.message, e.hint ?? next);
  }
}

/** workDir is always <root>/<validation workspace>/proposals/<id>/preprocess: { root, typeDir, proposalId }. */
function proposalOf(workDir) {
  try {
    return workAreaContext(workDir);
  } catch {
    throw new PipelineError('trial', workDir, 'is not a proposal work area (<root>/<validation workspace>/proposals/<id>/preprocess)',
      'pass --workDir <root>/annotated-genome-validation/proposals/<proposal id>/preprocess');
  }
}

function sandboxOf({ root, typeDir }) {
  const env = asPipelineError(join(typeDir, 'env.json'), FIX_ENV, () => openSandboxEnv({ root, datasetType: DATASET_TYPE }));
  if (env.typeDir !== typeDir) {
    throw new PipelineError('trial', typeDir, `is not the ${DATASET_TYPE} validation workspace ${env.typeDir}`, 'pass a genome work area as --workDir');
  }
  return env.sandbox;
}

export function imageInfo(image, { exec }) {
  const info = inspectImage(image, { exec });
  if (!info) throw new PipelineError('trial', image, 'is not a local Docker image', 'build gus_isf (docker-tools gus_isf/Dockerfile) and tag it, or fix "sandbox.image" in env.json');
  if (!info.gusHome) throw new PipelineError('trial', image, 'sets no GUS_HOME', 'pass a gus_isf image');
  return info;
}

export function checkImageMap(image, gusHome, build, { exec }) {
  const text = readImageFile(image, isfMapIn(gusHome), { exec });
  if (text === null || sha256(text) !== build.apiCommonData.isfMap.sha256) {
    throw new PipelineError('trial', `${image}:${isfMapIn(gusHome)}`, 'differs from the ISF map genome-build.json was built against',
      'point "sandbox.image" in env.json at a gus_isf image built at the ApiCommonData commit finalize used, or run build and finalize with this one');
  }
}

export const contextOf = ({ workDir, image, gusConfig, serviceFile, user }, gusHome) =>
  ({ workDir: resolve(workDir), image, gusHome, gusConfig: resolve(gusConfig), serviceFile: resolve(serviceFile), user });

export function currentDatabase(ctx, expected, { exec }) {
  const database = selectRows(ctx, DATABASE_SQL, { exec, mounted: true })[0]?.name ?? null;
  if (database !== expected) {
    throw new PipelineError('trial', ctx.serviceFile, `names database ${database}, not the sandbox database ${expected}`,
      'check the org.veupathdb.isf-template.database label of "sandbox.templateImage", then run trial --undo and trial again');
  }
  return database;
}

/**
 * The global rows the trial reads (SO, taxon, genetic code), and, for a fresh trial, no database, release or sequence an earlier load
 * left. A fresh sandbox is a new container of the template image, so anything found there came from the template.
 */
export function preflightReferenceData(ctx, { database, templateImage, accession, taxonId, names, release, fresh, sourceIds = [] }, { exec }) {
  const select = (sql) => selectRows(ctx, sql, { exec, mounted: true });
  if (Number(select(SO_SQL)[0]?.n ?? 0) === 0) {
    throw new PipelineError('trial', database, 'has no SO_RSRC release', 'load the Sequence Ontology (InsertSequenceOntologyOBO), or use a seeded database');
  }
  const [taxon] = select(taxonSql(taxonId));
  if (!taxon) throw new PipelineError('trial', database, `has no sres.taxon row for NCBI taxon ${taxonId}`, 'check --taxonId, or load the taxon (LoadTaxon or a taxonomy patch)');
  if (taxon.genetic_code_id === null || Number(taxon.codes) === 0) {
    throw new PipelineError('trial', database, `has no genetic code for NCBI taxon ${taxonId}`, 'load NCBI genetic codes with the taxonomy');
  }
  if (!fresh) return;
  const leftover = select(leftoverDatabasesSql(accession));
  const dirty = `template image ${templateImage} is not clean`;
  const cleanTemplate = `rebuild ${templateImage} without the earlier trial's rows, or point "sandbox.templateImage" in env.json at a clean template image; then run trial again`;
  if (leftover.length) {
    throw new PipelineError('trial', database, `already has trial database ${leftover.map((r) => r.name).join(', ')}: ${dirty}`, cleanTemplate);
  }
  const existing = select(releasesSql(names, release));
  if (existing.length) {
    throw new PipelineError('trial', database, `already has release ${release} of ${existing.map((r) => r.name).join(', ')}: ${dirty}`, cleanTemplate);
  }
  const taken = [];
  for (let i = 0; i < sourceIds.length; i += SOURCE_ID_BATCH) taken.push(...select(takenSourceIdsSql(sourceIds.slice(i, i + SOURCE_ID_BATCH))));
  if (taken.length) {
    const holders = [...new Set(taken.map((r) => r.name ?? 'no external database'))].join(', ');
    const sample = taken.slice(0, 3).map((r) => r.source_id).join(', ');
    throw new PipelineError('trial', database,
      `already has ${taken.length} of this genome's ${sourceIds.length} sequence IDs (${sample}${taken.length > 3 ? ', ...' : ''}) in ${holders}: template image ${templateImage} already holds them`,
      `source_id is unique in dots.nasequenceimp: point "sandbox.templateImage" in env.json at a template image without this genome, or rebuild ${templateImage} without that load`);
  }
}

const RESUME = 'fix the cause, then run trial again; it resumes in the same sandbox';
const FRESH = 'run trial again; it starts from a fresh sandbox';

/** O_EXCL makes the lock exclusive; whoever creates it removes it, and a refused run leaves the holder's alone. */
export function acquireTrialLock(paths) {
  const lock = join(paths.trialDir, '.lock');
  mkdirSync(paths.trialDir, { recursive: true });
  let fd;
  try {
    fd = openSync(lock, 'wx');
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const held = readLock(lock);
    if (!held) throw new PipelineError('trial', lock, 'is held by another trial', 'wait for the process that wrote it to end; once it is gone, delete this lock file');
    const holder = `trial process ${held.pid}, started ${held.startedAt}`;
    if (!processExists(held.pid)) {
      throw new PipelineError('trial', lock, `is stale: ${holder}, and that process is gone`, `delete ${lock}, then run trial again`);
    }
    throw new PipelineError('trial', lock, `is held by ${holder}`, `wait for process ${held.pid} to end; once it is gone, delete this lock file`);
  }
  try {
    writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  } catch (e) {
    rmSync(lock, { force: true });
    throw e;
  } finally {
    closeSync(fd);
  }
  return () => {
    if (readLock(lock)?.pid === process.pid) rmSync(lock, { force: true });
    try {
      rmdirSync(paths.trialDir);
    } catch { /* it holds the record, logs or another run's lock */ }
  };
}

function readLock(lock) {
  try {
    const { pid, startedAt } = JSON.parse(readFileSync(lock, 'utf-8'));
    return Number.isInteger(pid) ? { pid, startedAt } : null;
  } catch {
    return null;
  }
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== 'ESRCH';
  }
}

function useModelImage(record, ctx, env) {
  const model = ensureModelImage(ctx, record.sandbox.database, { exec: env.exec, logPath: env.paths.logOf('modelImage') });
  record.image = { ...record.image, modelTag: model.modelTag, schemaFingerprint: model.schemaFingerprint };
  env.save();
  return { ...ctx, image: model.modelTag };
}

/** One ga run, recorded as an attempt saved as `running` first, so a crash leaves its log to recover the invocation from. */
function runStep(record, step, ctx, env, next, { onSuccess = null } = {}) {
  const logPath = env.paths.logOf(step.key);
  const committing = step.commit;
  const interruptedError = () => Object.assign(
    new PipelineError('trial', logPath, `${step.key} (${step.plugin}) was interrupted by ${env.interrupted}; its container was removed`, committing ? FRESH : next),
    { exitCode: env.interrupted === 'SIGINT' ? 130 : 143 }
  );
  if (env.interrupted) throw interruptedError();
  const started = env.now();
  const attempt = {
    key: step.key, kind: step.kind, plugin: step.plugin, partition: step.partition, commit: step.commit,
    status: 'running', exitCode: null, algInvocationId: null, container: containerName(step.key), log: relative(env.workDir, logPath),
    startedAt: started.toISOString(), seconds: null
  };
  record.steps.push(attempt);
  env.save();
  let result;
  try {
    result = runGa(ctx, step, logPath, { exec: env.exec });
  } catch (e) {
    if (env.interrupted) {
      removeContainer(attempt.container, { exec: env.exec });
      throw interruptedError();
    }
    if (!(e instanceof PipelineError)) throw e;
    if (e.neverStarted) {
      Object.assign(attempt, { status: 'failed', seconds: 0 });
      env.save();
      throw e;
    }
    const log = existsSync(logPath) ? readFileSync(logPath, 'utf-8') : '';
    throw new PipelineError('trial', logPath, `${step.key} (${step.plugin}) ${e.problem}; last lines of its log:\n${tail(log)}`, committing ? FRESH : next);
  }
  if (env.interrupted) {
    removeContainer(attempt.container, { exec: env.exec });
    throw interruptedError();
  }
  const { exitCode, algInvocationId, log } = result;
  let ok = exitCode === 0 && algInvocationId !== null;
  let failure = null;
  if (ok && onSuccess) {
    try {
      onSuccess();
    } catch (e) {
      ok = false;
      failure = e;
    }
  }
  Object.assign(attempt, { status: ok ? 'done' : 'failed', exitCode, algInvocationId, seconds: (env.now() - started) / 1000 });
  env.save();
  if (ok) return attempt;
  if (failure) throw failure;
  const loadedRows = committing && (algInvocationId != null || exitCode === 0);
  const why = exitCode === 0 ? 'logged no AlgInvocationId' : `exited ${exitCode}`;
  throw new PipelineError('trial', logPath, `${step.key} (${step.plugin}) ${why}; last lines of its log:\n${tail(log)}`, loadedRows ? FRESH : next);
}

/** The printed IDs go to a temp name beside the destination and are renamed, so a half copy is never mistaken for the file. */
function copyTranscriptIds(from, to) {
  if (!hasContent(from)) {
    throw new PipelineError('trial', from, 'is missing or empty after a successful PRINT_TRANSCRIPT_IDS run', RESUME);
  }
  const temp = `${to}.tmp-${process.pid}`;
  try {
    copyFileSync(from, temp);
    renameSync(temp, to);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Whole-database statistics around one ISF run; a probe or snapshot that fails never aborts the trial. */
function profiler(select) {
  const attempt = (probe) => {
    try {
      return { probe, rows: snapshot(probe, select) };
    } catch (e) {
      return { probe, error: e.problem ?? e.message };
    }
  };
  let probe = null;
  let fallback = null;
  return {
    before() {
      if (!probe) {
        try {
          probe = profileSource(select);
        } catch (e) {
          probe = TABLES_PROBE;
          fallback = e.problem ?? e.message;
        }
      }
      let taken = attempt(probe);
      if (taken.error && probe !== TABLES_PROBE) {
        fallback = taken.error;
        probe = TABLES_PROBE;
        taken = attempt(probe);
      }
      return taken;
    },
    entry(before, { seconds, genes }) {
      let diff = before.error ? { error: before.error } : null;
      if (!diff) {
        const after = attempt(before.probe);
        diff = after.error ? { error: after.error } : profileDiff(before.probe.source, before.rows, after.rows);
      }
      return { scope: 'database', ...(fallback && !diff.error ? { fallback } : {}), ...profileEntry(diff, { seconds, genes }) };
    }
  };
}

function runForward(record, build, ctx, env) {
  const select = (sql) => selectRows(ctx, sql, { exec: env.exec });
  const profile = profiler(select);
  for (const step of planSteps(build, { taxonId: record.taxonId, release: record.release, gusHome: ctx.gusHome })) {
    const printed = join(env.workDir, step.dir, TRANSCRIPT_INFO);
    const isPrint = step.kind === 'isfPrint';
    const needed = !isDone(record, step.key) || (isPrint && !hasContent(printed) && !isDone(record, stepKey('isfSet', step.partition)));
    if (!needed) continue;
    const isf = ISF_KINDS.has(step.kind);
    const transcriptIds = join(env.paths.partitionDir(step.partition), TRANSCRIPT_IDS);
    if (isf) mkdirSync(env.paths.partitionDir(step.partition), { recursive: true });
    if (isPrint) {
      rmSync(transcriptIds, { force: true });
      rmSync(printed, { force: true });
      delete record.outputs[step.partition];
    }
    const before = isf ? profile.before() : null;
    const keepPrinted = () => {
      copyTranscriptIds(transcriptIds, printed);
      record.outputs[step.partition] = { transcriptInfoAndIds: sha256File(printed) };
    };
    const attempt = runStep(record, step, ctx, env, RESUME, { onSuccess: isPrint ? keepPrinted : null });
    if (isf) {
      const genes = build.partitions.find((part) => partitionName(part) === step.partition).featureCount;
      record.profile[step.key] = profile.entry(before, { seconds: attempt.seconds, genes });
      env.save();
    }
  }
}

function runQa(record, build, ctx, env) {
  if (isDone(record, 'qa')) return;
  const started = env.now();
  const select = (sql) => selectRows(ctx, sql, { exec: env.exec });
  const readIfThere = (rel) => {
    const file = join(env.workDir, rel);
    return existsSync(file) ? readFileSync(file, 'utf-8') : '';
  };
  const names = build.partitions.map((part) => record.trialDatabases[partitionName(part)]).filter(Boolean);
  const releases = new Map(names.length ? select(releasesSql(names, record.release)).map((r) => [r.name, r.release_id]) : []);
  const releaseOf = (name) => releases.get(record.trialDatabases[name]) ?? null;
  const loaded = build.partitions.map((part) => ({ name: partitionName(part), releaseId: releaseOf(partitionName(part)) }));
  const parts = build.partitions.filter((part) => part.featureCount > 0).map((part) => {
    const name = partitionName(part);
    return {
      name, featureCount: part.featureCount, releaseId: releaseOf(name),
      expected: expectedModels(readText(join(workPaths(env.workDir).buildDir, name, BUILD_FILES.gff3))),
      transcriptInfo: parseTranscriptInfo(readIfThere(join(part.dir, TRANSCRIPT_INFO))),
      validationLogs: ['isfPrint', 'isfSet'].map((kind) => ({ key: stepKey(kind, name), text: readIfThere(isfFiles(kind, name).validationLog) }))
    };
  });
  const ids = parts.map((p) => p.releaseId).filter((id) => id !== null);
  const rows = ids.length
    ? { genes: select(genesSql(ids)), transcripts: select(transcriptsSql(ids)), internalStops: select(internalStopsSql(ids)) }
    : { genes: [], transcripts: [], internalStops: [] };
  const loadedIds = loaded.map((p) => p.releaseId).filter((id) => id !== null);
  const countsUnavailable = [];
  try {
    record.counts = trialCounts(loaded, loadedIds.length ? select(countsSql(loadedIds)) : []);
  } catch (e) {
    countsUnavailable.push(finding('trial', 'trialCountsUnavailable', 'info', [], `counts unavailable: ${String(e.message).split('\n')[0]}`, null, 1));
  }
  record.findings = [...qaFindings(parts, rows), ...postLoadFindings(parts, select), ...countsUnavailable, ...profileFindings(record.profile)];
  record.steps.push({
    key: 'qa', kind: 'qa', plugin: null, partition: null, commit: false, status: 'done', exitCode: null, algInvocationId: null, log: null,
    startedAt: started.toISOString(), seconds: (env.now() - started) / 1000
  });
  env.save();
}

/** A run cut off by SIGTERM or SIGKILL can leave its container running; it may still be loading rows. */
function assertNoRunningContainers(record, exec) {
  const recorded = new Set(record.steps.filter((s) => s.status === 'running' && s.container).map((s) => s.container));
  if (recorded.size === 0) return;
  const running = runningContainers({ exec }).filter((name) => recorded.has(name));
  if (running.length) {
    throw new PipelineError('trial', 'docker', `container ${running.join(', ')} of this trial is still running`, `wait for it, or docker rm -f ${running.join(' ')}`);
  }
}

const settleRunning = (record) => {
  for (const attempt of record.steps) if (attempt.status === 'running') attempt.status = 'failed';
};

/** This proposal's sandbox container of that name, as Docker lists it, or null. */
function listedSandbox({ proposalId, exec }, container) {
  return asPipelineError('sandbox', SANDBOX_NEXT, () => listSandboxes({ allUsers: true, exec }))
    .find((s) => s.container === container && s.proposalId === proposalId) ?? null;
}

/**
 * Why the previous trial cannot be resumed, or null when it can: unfinished, current, no committed failure, same images, this host,
 * and the very container it loaded into. It only reads; connecting to the container is the caller's.
 */
function restartReason(previous, { workDir, genomeBuildSha256, loaded, taxonId, info, template, sandbox, proposalId, host, exec }) {
  if (isDone(previous, 'qa')) return 'trial already finished';
  const stale = staleProblem(previous, { genomeBuildSha256, loaded, taxonId });
  if (stale) return stale;
  recoverInvocationIds(previous, workDir);
  const failed = committedFailure(previous);
  if (failed) return `${failed.key} failed after loading rows (AlgInvocationId ${failed.algInvocationId ?? 'not logged'})`;
  if (info.id !== previous.image.digest) return `image ${sandbox.image} is ${info.id}, not ${previous.image.digest} the trial started with`;
  const { container, createdAt } = previous.sandbox;
  if (previous.sandbox.templateImage !== template.id) return `template image changed from ${previous.sandbox.templateImage} to ${template.id}`;
  if (previous.sandbox.host !== host) {
    const there = previous.sandbox.host;
    return `sandbox ${container} is on host ${there}, not this one; it stays there until removed on ${there} (sandbox.js list, or docker rm -f -v ${container})`;
  }
  if (previous.steps.length === 0) return `no step ran in ${container}; starting from a fresh container`;
  const listed = listedSandbox({ proposalId, exec }, container);
  if (!listed) return `sandbox ${container} no longer exists`;
  if (listed.createdAt !== createdAt) return `sandbox ${container} was created again at ${listed.createdAt}; the trial loaded into the one created at ${createdAt}`;
  return null;
}

/** Starts the container if it stopped and rewrites its port; a container or gus.config gone since makes a restart reason instead. */
function connectResumed(previous, { typeDir, proposalId, exec, sleep }) {
  const { container } = previous.sandbox;
  const connected = asPipelineError('sandbox', SANDBOX_NEXT, () => connectSandbox({ typeDir, proposalId, container, exec, sleep }));
  if (connected.missing === 'container') return { reason: `sandbox ${container} no longer exists` };
  if (connected.missing === 'gusConfig') return { reason: `${sandboxFiles(typeDir, proposalId).gusConfig} is missing; the sandbox password cannot be recovered` };
  const { files, login, database } = connected;
  return { files, login, database, started: connected.started ? { was: connected.started, port: connected.port } : null };
}

/** A restart by another user makes a container of another name; the earlier one on this host, still this proposal's, is removed rather than orphaned. */
function removeEarlierSandbox(previous, { proposalId, sandboxUser, host, exec }) {
  const { container } = previous.sandbox;
  const ours = asPipelineError('sandbox', SANDBOX_NEXT, () => sandboxName(sandboxUser, proposalId));
  if (container === ours || previous.sandbox.host !== host) return null;
  const result = asPipelineError('sandbox', `remove ${container} with sandbox.js drop ${proposalId}, then run trial again`,
    () => dropSandbox({ container, proposalId, exec }));
  return result === 'removed' ? container : null;
}

/** A fresh record is saved as soon as its container exists, so whatever fails next, trial --undo and disposal can still find it. */
function startOrResume({ workDir, taxonId, exec, now, user, sandboxUser, host, newPassword, sleep }, { build, genomeBuildSha256, paths, where }) {
  const { typeDir, proposalId, sandbox } = where;
  const loaded = loadedDigests(build, workDir);
  const previous = readTrialRecord(paths.trialJson);
  if (previous) assertNoRunningContainers(previous, exec);
  const info = imageInfo(sandbox.image, { exec });
  checkImageMap(sandbox.image, info.gusHome, build, { exec });
  const template = asPipelineError(join(typeDir, 'env.json'), FIX_ENV, () => templateImageInfo(sandbox.templateImage, { exec }));
  let restarted = previous ? restartReason(previous, { workDir, genomeBuildSha256, loaded, taxonId, info, template, sandbox, proposalId, host, exec }) : null;
  const connected = previous && restarted === null ? connectResumed(previous, { typeDir, proposalId, exec, sleep }) : null;
  if (connected?.reason) restarted = connected.reason;
  const resuming = previous !== null && restarted === null;
  const startedAt = now();
  let record;
  let files;
  let login;
  if (resuming) {
    settleRunning(previous);
    record = previous;
    ({ files, login } = connected);
  } else {
    const removed = previous ? removeEarlierSandbox(previous, { proposalId, sandboxUser, host, exec }) : null;
    if (removed) restarted = `${restarted}; removed the earlier sandbox ${removed}`;
    const made = asPipelineError('sandbox', SANDBOX_NEXT, () => ensureSandbox({
      typeDir, sandbox, proposalId, user: sandboxUser, host, exec, now: () => startedAt.toISOString(), newPassword, sleep
    }));
    ({ files, login } = made);
    const { container, database, templateImage, templateImageRef, createdAt } = made;
    record = newTrialRecord({
      genomeBuildSha256, loaded, taxonId, release: releaseVersion(startedAt), startedAt: startedAt.toISOString(),
      sandbox: { container, host: made.host, database, templateImage, templateImageRef, createdAt },
      trialDatabases: Object.fromEntries(build.partitions.map((part) => [partitionName(part), trialDatabaseName(build.accession, part)])),
      image: {
        name: sandbox.image, digest: info.id, apiCommonDataCommit: readImageFile(sandbox.image, `${info.gusHome}/APICOMMONDATA_COMMIT`, { exec })?.trim() ?? null,
        modelTag: null, schemaFingerprint: null
      }
    });
    saveTrialRecord(paths.trialJson, record);
  }
  const ctx = contextOf({ workDir, image: sandbox.image, gusConfig: files.gusConfig, serviceFile: files.serviceFile, user }, info.gusHome);
  currentDatabase(ctx, record.sandbox.database, { exec });
  preflightReferenceData(ctx, {
    database: record.sandbox.database, templateImage: record.sandbox.templateImageRef, accession: build.accession, taxonId,
    names: Object.values(record.trialDatabases), release: record.release, fresh: !resuming, sourceIds: resuming ? [] : fastaSourceIds(build, workDir)
  }, { exec });
  const started = resuming && connected.started ? { started: connected.started } : {};
  return { record, ctx, restarted, connect: { container: record.sandbox.container, login, database: record.sandbox.database, ...started } };
}

/** Loads into this proposal's sandbox container: resumed when it can be, otherwise a fresh one with `restarted` saying why. */
export async function runTrial(options) {
  const {
    workDir, taxonId, exec = defaultExec, now = () => new Date(), user = hostUser(), sandboxUser = userInfo().username, host = hostname(), newPassword, sleep
  } = options;
  checkTrialOptions({ taxonId });
  const where = proposalOf(workDir);
  const sandbox = sandboxOf(where);
  const paths = trialPaths(workDir);
  const { build, sha256: genomeBuildSha256 } = readGenomeBuild(workDir, 'trial');
  const release = acquireTrialLock(paths);
  let record = null;
  const env = { exec, now, workDir, paths, interrupted: null, save: () => saveTrialRecord(paths.trialJson, record) };
  const stopWatching = watchInterrupts(env);
  try {
    const started = startOrResume({ workDir, taxonId, exec, now, user, sandboxUser, host, newPassword, sleep },
      { build, genomeBuildSha256, paths, where: { ...where, sandbox } });
    record = started.record;
    const modelCtx = useModelImage(record, started.ctx, env);
    runForward(record, build, modelCtx, env);
    checkInterrupted(env);
    runQa(record, build, modelCtx, env);
    checkInterrupted(env);
    return { record, restarted: started.restarted, connect: started.connect };
  } finally {
    stopWatching();
    release();
  }
}

/**
 * Exec is synchronous, so a handler only runs once the blocked docker call returns. A terminal Ctrl-C reaches docker too, which ends
 * that call; the handler then keeps Node alive long enough to remove the container and release the lock. SIGTERM sent to Node alone
 * cannot be served this way, so it keeps its default: the process dies at once.
 */
function watchInterrupts(env) {
  const onSigint = () => { env.interrupted = 'SIGINT'; };
  process.on('SIGINT', onSigint);
  return () => process.off('SIGINT', onSigint);
}

function checkInterrupted(env) {
  if (!env.interrupted) return;
  throw Object.assign(new PipelineError('trial', env.paths.trialJson, `was interrupted by ${env.interrupted}`, RESUME), { exitCode: 130 });
}

/**
 * `trial --undo`: removes the container the record names and forgets the trial. A schema 3 record names a server database, which is
 * left for the loader to drop by hand.
 */
export async function dropTrial({ workDir, exec = defaultExec, host = hostname() }) {
  const { typeDir, proposalId } = proposalOf(workDir);
  const paths = trialPaths(workDir);
  const release = acquireTrialLock(paths);
  const forget = () => {
    rmSync(paths.trialJson, { force: true });
    removeSandboxFiles(typeDir, proposalId);
  };
  try {
    const legacy = readLegacyRecord(paths.trialJson);
    if (legacy) {
      assertNoRunningContainers({ steps: Array.isArray(legacy.steps) ? legacy.steps : [] }, exec);
      const database = legacyDatabase(paths.trialJson);
      forget();
      return { legacy: database };
    }
    const record = readTrialRecord(paths.trialJson);
    if (!record) return { dropped: null };
    assertNoRunningContainers(record, exec);
    const { container, host: recordedHost } = record.sandbox;
    if (recordedHost !== host) {
      throw new PipelineError('trial', paths.trialJson, `sandbox ${container} is on host ${recordedHost}`,
        `run trial --undo on ${recordedHost}, or drop it there with sandbox.js drop`);
    }
    const result = asPipelineError('sandbox', `remove ${container} with sandbox.js drop ${proposalId}, then delete trial/trial.json`,
      () => dropSandbox({ container, proposalId, exec }));
    forget();
    return result === 'absent' ? { dropped: container, absent: true } : { dropped: container };
  } finally {
    release();
  }
}
