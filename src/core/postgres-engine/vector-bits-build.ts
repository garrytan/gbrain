/**
 * Builds the sign-bit vector index (search/vector-bits-index.ts) on Postgres brains whose full vector index is larger
 * than half of `shared_buffers`, the rule the half-precision index uses too. It takes about a sixth of that one's disk, and
 * searches keep their canonical scores.
 *
 * The build is `CREATE INDEX CONCURRENTLY` in one process, so searches and saves go on, no shared memory is needed and
 * the server keeps its other cores. A build that ended early leaves an invalid index; the next run drops it and starts
 * again, three times at most. When the process that started a build ends, Postgres still finishes it.
 */
import type { BrainEngine } from '../engine.ts';
import { readSwitch } from '../config-switches.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { opError } from '../ops/contract.ts';
import { BITS_PLAN_TTL_MS, VECTOR_BITS_INDEX_KEY, VECTOR_BITS_STATE_KEY, invalidateBitsPlan } from '../search/vector-bits-index.ts';
import { DATE_FILTER_MATERIAL_OFF_MIN_CHUNKS } from '../search/vector-statement.ts';
import { BITS_CHUNK_INDEX_NAME, PGVECTOR_HNSW_VECTOR_MAX_DIMS, bitsChunkIndexSql, isPostgresEngineKind, parseBitsChunkIndexDims, supportsHnswIterativeScan } from '../vector-index.ts';
import {
  HALFVEC_BUILD_MAX_ATTEMPTS,
  checkHalfvecDiskHeadroom,
  evaluateHalfvecAutoEligibility,
  inspectHalfvecChunkIndexState,
  makeConnBackedEngine,
  parseHalfvecRetryAttempts,
  resolveHalfvecRootEngine,
  runReservedConcurrentDdl,
  withHalfvecBuildAdvisoryLock,
  type HalfvecDiskCheckOpts,
  type HalfvecIndexStatus,
} from '../vector-halfvec-lifecycle.ts';
import { isTransactionModePostgresPool } from './session-ddl-connection.ts';
import { checkIncompatibleHalfvecMigrationInFlight } from './vector-halfvec-upgrade.ts';

/** Index bytes per chunk beyond its bits, and the memory pgvector's graph takes per chunk while it builds. */
const INDEX_BYTES_PER_CHUNK = 306;
const GRAPH_BYTES_PER_CHUNK = 720;
const BUILD_CHUNKS_PER_SECOND = 4_000;
/** Where free space can't be read (managed databases), a build may need at most this share of the database's size. */
const UNREAD_DISK_MAX_SHARE = 0.1;
const SETTING_POLL_MS = 15_000;
/** How long a detached start waits after sending the statement, so it reaches Postgres before the process may exit. */
const DETACH_AFTER_MS = 2_000;

export interface BitsIndexStatus {
  enabled: boolean;
  /** False on a brain too small for the filtered walk: only searches of one source walk the index there. */
  serves_date_and_type: boolean;
  /** `ready` serves searches; `building` and `invalid` don't yet; `absent`: no index. */
  index: 'ready' | 'building' | 'invalid' | 'absent';
  dims: number | null;
  bytes: number;
  /** Searches that walked it since the statistics were last reset, and the last time (Postgres 16+). */
  scans: number;
  last_scan: string | null;
  progress: { phase: string; percent: number | null } | null;
  state: string | null;
  estimated_bytes: number;
  estimated_minutes: number;
}

export interface BitsBuildResult {
  status: 'ready' | 'would_build' | 'skipped';
  built?: boolean;
  reason?: string;
  estimated_bytes?: number;
  estimated_minutes?: number;
  elapsed_ms?: number;
}

export interface BitsBuildOpts extends Pick<HalfvecDiskCheckOpts, 'availableDiskBytes'> {
  /** Size of the full index above which a brain gets this one (default: half of `shared_buffers`). */
  autoThresholdBytes?: number;
  /** Chunks from which date and type searches walk an index first; a smaller brain gets this one only when asked. */
  minChunks?: number;
  dryRun?: boolean;
  /** Asked for by a person: any size of brain, attempts start again, unread free space doesn't stop it, and searches use it again if the setting was off. */
  manual?: boolean;
  /** Called once the CREATE INDEX statement is on its way. */
  onStart?: (estimate: { bytes: number; minutes: number }) => void;
}

interface BitsIndexRow { name: string; valid: boolean; ready: boolean; bytes: string | number; def: string; scans: string | number | null; last_scan: string | null }

async function readBitsIndexes(engine: Pick<BrainEngine, 'executeRaw'>): Promise<Array<BitsIndexRow & { dims: number | null }>> {
  const rows = await engine.executeRaw<BitsIndexRow>(
    `SELECT c.relname AS name, i.indisvalid AS valid, i.indisready AS ready, pg_relation_size(c.oid)::bigint AS bytes,
            pg_get_indexdef(i.indexrelid) AS def, s.idx_scan::bigint AS scans, to_jsonb(s) ->> 'last_idx_scan' AS last_scan
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       LEFT JOIN pg_stat_all_indexes s ON s.indexrelid = i.indexrelid
      WHERE i.indrelid = to_regclass('content_chunks')
      ORDER BY (c.relname = '${BITS_CHUNK_INDEX_NAME}') DESC, c.relname`);
  return rows.map(row => ({ ...row, dims: parseBitsChunkIndexDims(row.def) })).filter(row => row.dims !== null || row.name === BITS_CHUNK_INDEX_NAME);
}

function usable(row: { valid: boolean; ready: boolean; dims: number | null }, dims: number | null): boolean {
  return row.valid && row.ready && row.dims === dims;
}

function estimate(status: Pick<HalfvecIndexStatus, 'embedded_chunks_estimate' | 'column_dims'>): { bytes: number; minutes: number } {
  const chunks = status.embedded_chunks_estimate;
  return { bytes: Math.ceil(chunks * ((status.column_dims ?? 0) / 8 + INDEX_BYTES_PER_CHUNK)), minutes: Math.max(1, Math.ceil(chunks / BUILD_CHUNKS_PER_SECOND / 60)) };
}

export async function readBitsIndexStatus(engine: BrainEngine): Promise<BitsIndexStatus> {
  const [chunks, rows, enabled, state, progress] = await Promise.all([
    inspectHalfvecChunkIndexState(engine), readBitsIndexes(engine), readSwitch(engine, VECTOR_BITS_INDEX_KEY, true), engine.getConfig(VECTOR_BITS_STATE_KEY),
    engine.executeRaw<{ phase: string; done: string | number; total: string | number }>(
      `SELECT phase, blocks_done AS done, blocks_total AS total FROM pg_stat_progress_create_index
        WHERE datname = current_database() AND index_relid = to_regclass('${BITS_CHUNK_INDEX_NAME}')`),
  ]);
  const row = rows.find(r => usable(r, chunks.column_dims)) ?? rows[0], running = progress[0], size = estimate(chunks);
  const ready = !!row && usable(row, chunks.column_dims);
  return {
    enabled, serves_date_and_type: chunks.embedded_chunks_estimate >= DATE_FILTER_MATERIAL_OFF_MIN_CHUNKS,
    index: ready ? 'ready' : running ? 'building' : row ? 'invalid' : 'absent',
    dims: row?.dims ?? chunks.column_dims, bytes: Number(row?.bytes ?? 0), scans: Number(row?.scans ?? 0), last_scan: row?.last_scan ?? null,
    progress: !ready && running ? { phase: running.phase, percent: Number(running.total) > 0 ? Math.floor(100 * Number(running.done) / Number(running.total)) : null } : null,
    state, estimated_bytes: size.bytes, estimated_minutes: size.minutes,
  };
}

export function bitsStatusLine(s: BitsIndexStatus): string {
  const off = s.enabled ? '' : ` It is off (${VECTOR_BITS_INDEX_KEY} false), so searches don't use it and nothing builds it.`;
  if (s.index === 'ready') return `The fast search index ${BITS_CHUNK_INDEX_NAME} is ready for searches limited by ${s.serves_date_and_type ? 'date, type or source' : 'source; those limited by date or type need no index on a brain this small'}: ${Math.ceil(s.bytes / 1048576)} MB, ${s.dims} dimensions, ${s.scans} index walks so far${s.last_scan ? `, the last at ${s.last_scan}` : ''}.${off}`;
  if (s.index === 'building') return `The fast search index is being built (${s.progress!.phase}${s.progress!.percent === null ? '' : `, ${s.progress!.percent}%`}; about ${s.estimated_minutes} min in all). Until then, searches limited by date, type or source use the old index.${off}`;
  if (s.state === 'failed_exhausted') return `The fast search index failed to build three times and isn't tried again. Searches limited by date, type or source use the old index. Try once more: gbrain embeddings bits build.${off}`;
  return `The fast search index is ${s.index === 'invalid' ? 'broken and will be built again' : 'not there'}; it would take about ${Math.ceil(s.estimated_bytes / 1048576)} MB and ${s.estimated_minutes} min.${off}`;
}

/** Free space first; where nobody can read it, the build must be small beside the database. */
async function diskProblem(engine: BrainEngine, status: HalfvecIndexStatus, bytes: number, opts: BitsBuildOpts): Promise<string | null> {
  const disk = await checkHalfvecDiskHeadroom(engine, { ...status, estimated_halfvec_bytes: bytes }, { availableDiskBytes: opts.availableDiskBytes });
  if (disk.ok) return null;
  if (disk.source !== 'unverified') return 'insufficient_disk';
  if (opts.manual) return null;
  const [row] = await engine.executeRaw<{ bytes: string | number }>('SELECT pg_database_size(current_database())::bigint AS bytes');
  return disk.required_bytes <= Number(row?.bytes ?? 0) * UNREAD_DISK_MAX_SHARE ? null : 'disk_unknown';
}

/** Why this brain doesn't get the index, or null. */
async function buildProblem(engine: BrainEngine, status: HalfvecIndexStatus, opts: BitsBuildOpts): Promise<{ reason: string } | null> {
  if (!opts.manual && !await readSwitch(engine, VECTOR_BITS_INDEX_KEY, true)) return { reason: 'opted_out' };
  if (status.column_type !== 'vector' || !status.column_dims || status.column_dims > PGVECTOR_HNSW_VECTOR_MAX_DIMS) return { reason: 'dims_unsupported' };
  if (!supportsHnswIterativeScan(status.pgvector_version ?? undefined)) return { reason: 'extension_unsupported' };
  if (!opts.manual) {
    if (status.embedded_chunks_estimate < (opts.minChunks ?? DATE_FILTER_MATERIAL_OFF_MIN_CHUNKS)) return { reason: 'below_size_threshold' };
    const size = evaluateHalfvecAutoEligibility(status, { enabled: true, via: null }, { autoThresholdBytes: opts.autoThresholdBytes });
    if (!size.eligible) return { reason: size.reason };
    if (parseHalfvecRetryAttempts(await engine.getConfig(VECTOR_BITS_STATE_KEY)) >= HALFVEC_BUILD_MAX_ATTEMPTS) return { reason: 'retry_exhausted' };
  }
  if (isTransactionModePostgresPool(resolveHalfvecRootEngine(engine))) return { reason: 'transaction_pooler_unsupported' };
  const busy = await checkIncompatibleHalfvecMigrationInFlight(engine);
  if (busy) return { reason: busy };
  const disk = await diskProblem(engine, status, estimate(status).bytes, opts);
  return disk ? { reason: disk } : null;
}

/** A person who asks for the index wants searches to use it, also after `drop` turned it off. */
async function turnOn(engine: BrainEngine): Promise<void> {
  if (await readSwitch(engine, VECTOR_BITS_INDEX_KEY, true)) return;
  await engine.setConfig(VECTOR_BITS_INDEX_KEY, 'true');
  invalidateBitsPlan(engine);
}

/** One build on `conn`'s session. Turning the setting off cancels it; whatever stops it, the broken index goes at once. */
async function buildOn(engine: BrainEngine, exec: BrainEngine, conn: Parameters<Parameters<typeof withHalfvecBuildAdvisoryLock>[1]>[0], status: HalfvecIndexStatus, broken: boolean, cancel: AbortController, opts: BitsBuildOpts): Promise<void> {
  const size = estimate(status), before = await exec.getConfig(VECTOR_BITS_STATE_KEY);
  if (opts.manual) await turnOn(engine);
  const attempt = opts.manual ? 1 : parseHalfvecRetryAttempts(before) + 1;
  const drop = () => runReservedConcurrentDdl(engine, `DROP INDEX CONCURRENTLY IF EXISTS ${BITS_CHUNK_INDEX_NAME}`, conn);
  await exec.setConfig(VECTOR_BITS_STATE_KEY, attempt >= HALFVEC_BUILD_MAX_ATTEMPTS ? 'failed_exhausted' : `retry:${attempt}`);
  await exec.executeRaw(
    `SELECT set_config('lock_timeout', '0', false), set_config('max_parallel_maintenance_workers', '0', false),
            set_config('maintenance_work_mem', GREATEST(pg_size_bytes(current_setting('maintenance_work_mem')),
              LEAST($1::bigint, GREATEST(1073741824, pg_size_bytes(current_setting('shared_buffers')) / 4))) / 1024 || 'kB', false)`,
    [Math.ceil(status.embedded_chunks_estimate * (GRAPH_BYTES_PER_CHUNK + status.column_dims! / 8) * 1.1)]);
  if (broken) await drop();
  const watch = opts.manual ? undefined : setInterval(() => {
    readSwitch(engine, VECTOR_BITS_INDEX_KEY, true).then(on => { if (!on) cancel.abort(); }, () => { /* the next poll asks again */ });
  }, SETTING_POLL_MS);
  watch?.unref?.();
  try {
    const built = runReservedConcurrentDdl(engine, bitsChunkIndexSql(status.column_dims!), conn);
    opts.onStart?.(size);
    await built;
    await exec.setConfig(VECTOR_BITS_STATE_KEY, 'ready');
  } catch (error) {
    await drop().catch(() => { /* the connection is gone; the next run or the next engine start drops it */ });
    if (cancel.signal.aborted) await exec.setConfig(VECTOR_BITS_STATE_KEY, before ?? 'retry:0').catch(() => {});
    throw error;
  } finally {
    clearInterval(watch);
    invalidateBitsPlan(engine);
  }
}

/** Builds the index where this brain needs it and nothing stands in the way; otherwise says why not. */
export async function advanceBitsIndexBuild(engine: BrainEngine, opts: BitsBuildOpts = {}): Promise<BitsBuildResult> {
  if (!isPostgresEngineKind(engine.kind)) return { status: 'skipped', reason: 'not_postgres' };
  const started = performance.now();
  const look = async (db: BrainEngine): Promise<{ status: HalfvecIndexStatus; broken: boolean; result?: BitsBuildResult }> => {
    const status = await inspectHalfvecChunkIndexState(db), rows = await readBitsIndexes(db);
    if (rows.some(row => usable(row, status.column_dims)) && (opts.manual || await readSwitch(db, VECTOR_BITS_INDEX_KEY, true))) {
      if (!opts.dryRun && await db.getConfig(VECTOR_BITS_STATE_KEY) !== 'ready') await db.setConfig(VECTOR_BITS_STATE_KEY, 'ready');
      if (opts.manual && !opts.dryRun) await turnOn(db);
      return { status, broken: false, result: { status: 'ready', built: false } };
    }
    const problem = await buildProblem(db, status, opts);
    return { status, broken: rows.some(row => row.name === BITS_CHUNK_INDEX_NAME), ...(problem ? { result: { status: 'skipped', ...problem } } : {}) };
  };
  const first = await look(engine);
  if (first.result) return first.result;
  const size = estimate(first.status), estimates = { estimated_bytes: size.bytes, estimated_minutes: size.minutes };
  if (opts.dryRun) return { status: 'would_build', ...estimates };
  const cancel = new AbortController();
  try {
    const locked = await withHalfvecBuildAdvisoryLock(engine, async (conn): Promise<BitsBuildResult> => {
      const exec = makeConnBackedEngine(engine, conn), now = await look(exec);
      if (now.result) return now.result;
      await buildOn(engine, exec, conn, now.status, now.broken, cancel, opts);
      return { status: 'ready', built: true, ...estimates, elapsed_ms: Math.round(performance.now() - started) };
    }, { signal: cancel.signal });
    if (locked.acquired) return locked.value;
    return { status: 'skipped', reason: locked.reason ?? 'build_lock_held' };
  } catch (error) {
    if (cancel.signal.aborted) return { status: 'skipped', reason: 'opted_out' };
    throw error;
  }
}

/**
 * Starts a build that is due and returns without waiting for its end, for callers that have other work or may exit.
 */
export async function startBitsIndexBuild(engine: BrainEngine, log: (line: string) => void = line => process.stderr.write(`${line}\n`), opts: Pick<BitsBuildOpts, 'autoThresholdBytes' | 'minChunks' | 'availableDiskBytes'> = {}): Promise<BitsBuildResult> {
  let sent: (() => void) | undefined;
  const detached = new Promise<BitsBuildResult>(resolve => { sent = () => setTimeout(() => resolve({ status: 'skipped', reason: 'build_started' }), DETACH_AFTER_MS); });
  const run = advanceBitsIndexBuild(engine, {
    ...opts,
    onStart: ({ bytes, minutes }) => { log(bitsBuildNotice(bytes, minutes, 'is building')); sent?.(); },
  });
  run.then(result => { if (result.built) log(`[gbrain] The fast search index is ready after ${Math.max(1, Math.round((result.elapsed_ms ?? 0) / 60_000))} min; searches use it within a minute.`); },
    error => log(`[gbrain] The fast search index was not built: ${error instanceof Error ? error.message : String(error)}. Searches go on with the old index.`));
  return Promise.race([run, detached]);
}

/** Reasons that mean this brain simply doesn't need the index, so nobody has to hear them. */
export const BITS_QUIET_REASONS: ReadonlySet<string> = new Set(['not_postgres', 'opted_out', 'dims_unsupported', 'extension_unsupported', 'below_size_threshold', 'cache_capacity_unknown']);

export function bitsBuildNotice(bytes: number, minutes: number, verb: 'is building' | 'will build'): string {
  return `[gbrain] GBrain ${verb} a small index for this large brain; it makes searches limited by date, type or source faster: about ${Math.ceil(bytes / 1048576)} MB of disk, about ${minutes} min, in the background. `
    + `Searches and saves go on meanwhile. Progress: gbrain embeddings bits status. Stop it: gbrain config set ${VECTOR_BITS_INDEX_KEY} false`;
}

/** After an upgrade: says once per upgrade that the index will be built, and doesn't build it. */
export async function noticeBitsBuildOnUpgrade(engine: BrainEngine, json: boolean): Promise<void> {
  try {
    const result = await advanceBitsIndexBuild(engine, { dryRun: true });
    if (result.status === 'would_build' && !json) console.log(bitsBuildNotice(result.estimated_bytes!, result.estimated_minutes!, 'will build'));
  } catch (error) { // silent-read-ok: a notice never fails an upgrade; the background build reports its own problems
    rethrowCapabilityRefusal(error);
  }
}

/**
 * Stops a running build, whoever started it: Postgres goes on with one whose process ended. A stop somebody
 * asked for is no failed attempt. The next engine start drops what is left.
 */
export async function cancelBitsBuild(engine: BrainEngine): Promise<boolean> {
  if (!isPostgresEngineKind(engine.kind)) return false;
  const stopped = (await engine.executeRaw(`SELECT pg_cancel_backend(pid) FROM pg_stat_progress_create_index WHERE datname = current_database() AND index_relid = to_regclass('${BITS_CHUNK_INDEX_NAME}')`)).length > 0;
  if (stopped) await engine.unsetConfig(VECTOR_BITS_STATE_KEY);
  return stopped;
}

/**
 * Turns the index off and removes it. Searches in other processes may use it for another minute, so it goes after
 * that; a build that is running is cancelled first.
 */
export async function dropBitsIndex(engine: BrainEngine, opts: { waitMs?: number; log?: (line: string) => void } = {}): Promise<{ dropped: boolean }> {
  await engine.setConfig(VECTOR_BITS_INDEX_KEY, 'false');
  invalidateBitsPlan(engine);
  await cancelBitsBuild(engine);
  const rows = (await readBitsIndexes(engine)).filter(row => row.name === BITS_CHUNK_INDEX_NAME);
  if (rows[0]?.valid) {
    const waitMs = opts.waitMs ?? BITS_PLAN_TTL_MS + 5_000;
    opts.log?.(`Searches stop using the index within a minute; it is dropped in ${Math.round(waitMs / 1000)} s.`);
    await new Promise(resolve => setTimeout(resolve, waitMs));
  }
  const locked = await withHalfvecBuildAdvisoryLock(engine, conn => runReservedConcurrentDdl(engine, `DROP INDEX CONCURRENTLY IF EXISTS ${BITS_CHUNK_INDEX_NAME}`, conn));
  if (!locked.acquired) throw opError('invalid_params', locked.reason === 'transaction_pooler_unsupported'
    ? 'The index is off, but dropping it needs a direct Postgres connection; this one goes through a transaction pooler.'
    : 'The index is off, but a build of a vector index is still ending, so it was not dropped yet.', locked.reason === 'transaction_pooler_unsupported'
    ? 'Set GBRAIN_DIRECT_DATABASE_URL to a direct connection and run it again.' : 'Run it again in a minute.');
  await engine.unsetConfig(VECTOR_BITS_STATE_KEY);
  return { dropped: rows.length > 0 };
}
