/**
 * Postgres-only migration v359 and resumable concurrent upgrade builder for
 * size-gated default-ON halfvec expression HNSW indexing
 * (DEFAULT-290115 / HALFVEC-289839 / AUTOPLAN-290144).
 *
 * Design invariants:
 * - Resource-gated default-ON: small warm brains (fp32 HNSW <= 50% of shared_buffers
 *   and dims <= 2,000) stay fp32-only unless explicitly opted in, avoiding any warm
 *   overhead or second-index write amplification. Brains whose fp32 HNSW exceeds the
 *   cache threshold OR whose width is 2,001..4,000 dims (where halfvec is the only
 *   ANN index) enable halfvec automatically.
 * - Fresh empty Postgres installs with dims 2,001..4,000 (or explicit opt-in) get
 *   `idx_chunks_embedding_halfvec` CONCURRENTLY in v359 (< 3 ms, zero lock contention).
 * - Populated Postgres brains NEVER run write-blocking CREATE INDEX inside initSchema()
 *   and NEVER auto-drop existing `idx_chunks_embedding`. v359 records
 *   `search.vector_halfvec_state = 'pending'` when eligible, and
 *   `advancePendingHalfvecIndexBuild` builds `idx_chunks_embedding_halfvec` CONCURRENTLY
 *   under `pg_try_advisory_lock(289839)` after fail-closed disk and /dev/shm DSM
 *   headroom guards, with bounded 3-attempt retry of interrupted INVALID builds.
 * - Explicit opt-out (`search.vector_halfvec_index = false` or
 *   `GBRAIN_VECTOR_HALFVEC_INDEX=0`), PGLite, Rust, pgvector < 0.7.0, and
 *   dims > 4,000 skip cleanly with zero DDL.
 */
import type { BrainEngine } from '../engine.ts';
import { annIndexValidity } from '../embedding-ann-build.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { MERGED_CONFIG_BY_ENGINE } from '../published-config.ts';
import {
  HALFVEC_CHUNK_INDEX_NAME,
  PGVECTOR_HNSW_VECTOR_MAX_DIMS,
  checkActiveBuild,
  halfvecChunkIndexSql,
  hnswIndexExpected,
  isPostgresEngineKind,
  parseHalfvecChunkIndexDef,
} from '../vector-index.ts';
import {
  VECTOR_HALFVEC_INDEX_KEY,
  VECTOR_HALFVEC_STATE_KEY,
  invalidateHalfvecCatalogCache,
  isFullCorpusHalfvecWhere,
  parseVectorHalfvecFlag,
  readVectorHalfvecIndex,
  type VectorHalfvecIndexSetting,
} from '../search/vector-halfvec-index.ts';
import {
  HALFVEC_AUTO_MAX_INDEX_BYTES,
  HALFVEC_BUILD_MAX_ATTEMPTS,
  buildHalfvecChunkIndex,
  checkHalfvecDiskHeadroom,
  checkHalfvecDsmHeadroom,
  evaluateHalfvecAutoEligibility,
  inspectHalfvecChunkIndexState,
  makeConnBackedEngine,
  parseHalfvecRetryAttempts,
  runReservedConcurrentDdl,
  withHalfvecBuildAdvisoryLock,
  type HalfvecAutoEligibility,
  type HalfvecDiskCheckOpts,
  type HalfvecDiskHeadroom,
  type HalfvecDsmCheckOpts,
  type HalfvecDsmHeadroom,
} from '../vector-halfvec-lifecycle.ts';

export interface HalfvecUpgradeOpts extends HalfvecDiskCheckOpts, HalfvecDsmCheckOpts {
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Override resource-gate threshold in bytes (default 50% of shared_buffers). */
  autoThresholdBytes?: number;
  /** Optional abort signal threaded into advisory lock acquisition and DDL execution. */
  signal?: AbortSignal;
  skipLock?: boolean;
}

export interface HalfvecUpgradeResult {
  status: 'ready' | 'would_apply' | 'deferred_disk' | 'deferred_dsm' | 'skipped';
  reason?: string;
  built?: boolean;
  rebuilt_invalid?: boolean;
  attempts?: number;
  eligibility?: HalfvecAutoEligibility;
  headroom?: HalfvecDiskHeadroom;
  dsm?: HalfvecDsmHeadroom;
}

async function readHalfvecSettingForEngine(
  engine: Pick<BrainEngine, 'getConfig'>,
  env?: NodeJS.ProcessEnv,
  publishedEngineKey?: object,
): Promise<VectorHalfvecIndexSetting> {
  // Respect file-plane opt-out/opt-in published onto the engine (takes precedence over DB plane).
  const publishedFlag = parseVectorHalfvecFlag(
    MERGED_CONFIG_BY_ENGINE.get((publishedEngineKey ?? engine) as object)?.search?.vector_halfvec_index,
  );
  if (publishedFlag === false) {
    return readVectorHalfvecIndex({ search: { vector_halfvec_index: false } }, env);
  }
  let rawCfg: string | null = null;
  try {
    rawCfg = await engine.getConfig(VECTOR_HALFVEC_INDEX_KEY);
  } catch (err) { // silent-read-ok: fail safe on DB config read error so an opt-out is never silently overridden
    rethrowCapabilityRefusal(err);
    return { enabled: false, via: 'config' };
  }
  const parsedCfg = parseVectorHalfvecFlag(rawCfg) ?? publishedFlag;
  return readVectorHalfvecIndex(
    parsedCfg === undefined ? undefined : { search: { vector_halfvec_index: parsedCfg } },
    env,
  );
}

/**
 * Migration v359 Postgres handler (kept inside `src/core/postgres-engine/`
 * mirroring `applyChunkFtsMigration` so `v359-vector-halfvec-index.ts` holds
 * zero raw SQL or engine-kind branches).
 */
// engine-sql-ok: Postgres-only migration v359 catalog check and fresh-vs-upgrade state seeding
export async function applyHalfvecChunkIndexMigration(
  engine: BrainEngine,
  opts: { env?: NodeJS.ProcessEnv; autoThresholdBytes?: number } = {},
): Promise<void> {
  if (!isPostgresEngineKind(engine.kind)) return;
  const setting = await readHalfvecSettingForEngine(engine, opts.env);
  if (!setting.enabled) return;

  const status = await inspectHalfvecChunkIndexState(engine);
  if (
    !status.halfvec_supported
    || status.column_type !== 'vector'
    || !status.column_dims
    || !hnswIndexExpected('halfvec', status.column_dims)
  ) {
    return;
  }

  if (status.halfvec_ready_for_search) {
    await engine.executeRaw(
      `INSERT INTO config (key, value) VALUES ($1, 'ready') ON CONFLICT (key) DO UPDATE SET value = 'ready'`,
      [VECTOR_HALFVEC_STATE_KEY],
    );
    invalidateHalfvecCatalogCache(engine);
    return;
  }

  const [probe] = await engine.executeRaw<{ has_rows: boolean }>(
    `-- chunk-visibility-ok: empty-table check only; returns boolean existence, never chunk rows
     SELECT EXISTS (SELECT 1 FROM content_chunks LIMIT 1) AS has_rows`,
  );

  const eligibility = evaluateHalfvecAutoEligibility(status, setting, { autoThresholdBytes: opts.autoThresholdBytes });

  if (!probe?.has_rows) {
    // Fresh empty Postgres install:
    // - For 2,001..4,000 dims (halfvec is the only ANN index) OR explicit opt-in,
    //   build idx_chunks_embedding_halfvec CONCURRENTLY in < 3 ms.
    // - For <= 2,000 dims default (small warm brain), keep fp32-only untouched.
    const shouldBuildFresh = status.column_dims > PGVECTOR_HNSW_VECTOR_MAX_DIMS || (setting.via !== null && setting.enabled);
    if (!shouldBuildFresh) return;

    const existing = status.halfvec_index;
    const existingParsed = existing ? parseHalfvecChunkIndexDef(existing.def) : null;
    const isIncompatibleCustom = Boolean(
      existing
      && existing.name === HALFVEC_CHUNK_INDEX_NAME
      && existing.valid
      && existing.ready
      && existing.dims === status.column_dims
      && existingParsed
      && !isFullCorpusHalfvecWhere(existingParsed.whereClause),
    );
    if (isIncompatibleCustom) return;

    const existingValidity = await annIndexValidity(engine, HALFVEC_CHUNK_INDEX_NAME);
    if (existingValidity === false || (existing && existing.name === HALFVEC_CHUNK_INDEX_NAME && existing.dims !== status.column_dims)) {
      await runReservedConcurrentDdl(engine, `DROP INDEX CONCURRENTLY IF EXISTS ${HALFVEC_CHUNK_INDEX_NAME}`);
    }
    const createSql = halfvecChunkIndexSql(status.column_dims, { concurrently: true, ifNotExists: true });
    await runReservedConcurrentDdl(engine, createSql);
    if (await annIndexValidity(engine, HALFVEC_CHUNK_INDEX_NAME) === true) {
      // Only drop an empty idx_chunks_embedding on explicit opt-in (dims > 2000 has none).
      const [stillEmpty] = await engine.executeRaw<{ has_rows: boolean }>(
        `-- chunk-visibility-ok: empty-table guard before dropping empty fp32 index
         SELECT EXISTS (SELECT 1 FROM content_chunks LIMIT 1) AS has_rows`,
      );
      if (!stillEmpty?.has_rows && status.fp32_index?.name === 'idx_chunks_embedding') {
        await runReservedConcurrentDdl(engine, 'DROP INDEX CONCURRENTLY IF EXISTS idx_chunks_embedding');
      }
      await engine.executeRaw(
        `INSERT INTO config (key, value) VALUES ($1, 'ready') ON CONFLICT (key) DO UPDATE SET value = 'ready'`,
        [VECTOR_HALFVEC_STATE_KEY],
      );
    }
    invalidateHalfvecCatalogCache(engine);
    return;
  }

  // Existing populated Postgres brain: NEVER run blocking CREATE INDEX in initSchema
  // and NEVER drop existing idx_chunks_embedding. Queue pending only when size/dim-eligible.
  if (!eligibility.eligible) return;
  await engine.executeRaw(
    `INSERT INTO config (key, value) VALUES ($1, 'pending') ON CONFLICT (key) DO NOTHING`,
    [VECTOR_HALFVEC_STATE_KEY],
  );
  invalidateHalfvecCatalogCache(engine);
}

/**
 * Resumable, non-blocking concurrent upgrade builder for existing Postgres brains.
 * Enforces size-gated eligibility, bounded 3-attempt retry, fail-closed disk and
 * /dev/shm DSM headroom guards, and single-builder `pg_try_advisory_lock(289839)`;
 * recovers interrupted INVALID builds via DROP INDEX CONCURRENTLY; NEVER drops
 * existing fp32 HNSW.
 */
// engine-sql-ok: Postgres-only upgrade state transitions around CONCURRENTLY halfvec build
export async function advancePendingHalfvecIndexBuild(
  engine: BrainEngine,
  opts: HalfvecUpgradeOpts = {},
): Promise<HalfvecUpgradeResult> {
  if (!isPostgresEngineKind(engine.kind)) {
    return { status: 'skipped', reason: 'not_postgres' };
  }
  const setting = await readHalfvecSettingForEngine(engine, opts.env);
  if (!setting.enabled) {
    return { status: 'skipped', reason: 'opted_out' };
  }

  const status = await inspectHalfvecChunkIndexState(engine);
  if (status.halfvec_ready_for_search) {
    if (status.upgrade_state !== 'ready' && !opts.dryRun) {
      await engine.setConfig(VECTOR_HALFVEC_STATE_KEY, 'ready');
    }
    return { status: 'ready', built: false };
  }

  const eligibility = evaluateHalfvecAutoEligibility(status, setting, { autoThresholdBytes: opts.autoThresholdBytes });
  if (!eligibility.eligible) {
    return { status: 'skipped', reason: eligibility.reason, eligibility };
  }

  const priorAttempts = parseHalfvecRetryAttempts(status.upgrade_state);
  if (priorAttempts >= HALFVEC_BUILD_MAX_ATTEMPTS) {
    return { status: 'skipped', reason: 'retry_exhausted', attempts: priorAttempts, eligibility };
  }

  const existing = status.halfvec_index;
  const existingParsed = existing ? parseHalfvecChunkIndexDef(existing.def) : null;
  if (
    existing
    && existing.name === HALFVEC_CHUNK_INDEX_NAME
    && existing.valid
    && existing.ready
    && existing.dims === status.column_dims
    && existingParsed
    && !isFullCorpusHalfvecWhere(existingParsed.whereClause)
  ) {
    return { status: 'skipped', reason: 'incompatible_existing_index', eligibility };
  }

  if (opts.signal?.aborted) {
    return { status: 'skipped', reason: 'aborted', eligibility };
  }

  const active = await checkActiveBuild(engine, HALFVEC_CHUNK_INDEX_NAME);
  if (active.active || (active.restricted && existing && !existing.valid)) {
    return {
      status: 'skipped',
      reason: active.active ? 'build_in_progress' : 'active_build_check_restricted',
      eligibility,
    };
  }

  const headroom = await checkHalfvecDiskHeadroom(engine, status, {
    ...opts,
    maxAutoIndexBytes: opts.maxAutoIndexBytes ?? HALFVEC_AUTO_MAX_INDEX_BYTES,
  });
  if (!headroom.ok) {
    if (!opts.dryRun && priorAttempts === 0) {
      await engine.setConfig(VECTOR_HALFVEC_STATE_KEY, 'deferred_disk');
      invalidateHalfvecCatalogCache(engine);
    }
    return {
      status: 'deferred_disk',
      reason: headroom.reason ?? 'insufficient_disk_headroom',
      eligibility,
      headroom,
    };
  }

  const dsm = await checkHalfvecDsmHeadroom(engine, status, opts);
  if (!dsm.ok) {
    if (!opts.dryRun && priorAttempts === 0) {
      await engine.setConfig(VECTOR_HALFVEC_STATE_KEY, 'deferred_dsm');
      invalidateHalfvecCatalogCache(engine);
    }
    return {
      status: 'deferred_dsm',
      reason: dsm.reason ?? 'maintenance_work_mem_exceeds_shm',
      eligibility,
      headroom,
      dsm,
    };
  }

  if (opts.dryRun) {
    return { status: 'would_apply', eligibility, headroom, dsm };
  }

  const wasInvalid = Boolean(existing && !existing.valid);
  const runBuild = async (reservedConn?: Parameters<Parameters<typeof withHalfvecBuildAdvisoryLock>[1]>[0]): Promise<HalfvecUpgradeResult> => {
    const exec = makeConnBackedEngine(engine, reservedConn);
    const latest = await inspectHalfvecChunkIndexState(exec);
    if (latest.halfvec_ready_for_search) {
      await exec.setConfig(VECTOR_HALFVEC_STATE_KEY, 'ready');
      invalidateHalfvecCatalogCache(engine);
      return { status: 'ready', built: false, eligibility, headroom, dsm };
    }
    const latestSetting = await readHalfvecSettingForEngine(exec, opts.env, engine);
    if (!latestSetting.enabled) {
      return { status: 'skipped', reason: 'opted_out', eligibility, headroom, dsm };
    }
    const latestAttempts = parseHalfvecRetryAttempts(latest.upgrade_state);
    if (latestAttempts >= HALFVEC_BUILD_MAX_ATTEMPTS) {
      return { status: 'skipped', reason: 'retry_exhausted', attempts: latestAttempts, eligibility, headroom, dsm };
    }
    // Re-check disk & DSM directly on the reserved DDL connection so dual-pool
    // DDL maintenance_work_mem (e.g. 256MB vs read-pool 32MB) and post-lock state are enforced.
    const lockedDisk = await checkHalfvecDiskHeadroom(exec, latest, {
      ...opts,
      maxAutoIndexBytes: opts.maxAutoIndexBytes ?? HALFVEC_AUTO_MAX_INDEX_BYTES,
    });
    if (!lockedDisk.ok) {
      if (latestAttempts === 0) await exec.setConfig(VECTOR_HALFVEC_STATE_KEY, 'deferred_disk');
      invalidateHalfvecCatalogCache(engine);
      return { status: 'deferred_disk', reason: lockedDisk.reason ?? 'insufficient_disk_headroom', eligibility, headroom: lockedDisk, dsm };
    }
    const lockedDsm = await checkHalfvecDsmHeadroom(exec, latest, opts);
    if (!lockedDsm.ok) {
      if (latestAttempts === 0) await exec.setConfig(VECTOR_HALFVEC_STATE_KEY, 'deferred_dsm');
      invalidateHalfvecCatalogCache(engine);
      return { status: 'deferred_dsm', reason: lockedDsm.reason ?? 'maintenance_work_mem_exceeds_shm', eligibility, headroom: lockedDisk, dsm: lockedDsm };
    }
    const nextAttempt = latestAttempts + 1;
    await exec.setConfig(
      VECTOR_HALFVEC_STATE_KEY,
      nextAttempt >= HALFVEC_BUILD_MAX_ATTEMPTS ? 'failed_exhausted' : `retry:${nextAttempt}`,
    );
    try {
      // HARDCODED dropFp32Index: false — automatic upgrades NEVER delete an existing fp32 index.
      const res = await buildHalfvecChunkIndex(engine, {
        dropFp32Index: false,
        skipDiskCheck: true,
        skipDsmCheck: true,
        skipAdvisoryLock: true,
        reservedConn,
        signal: opts.signal,
      });
      await exec.setConfig(VECTOR_HALFVEC_STATE_KEY, 'ready');
      invalidateHalfvecCatalogCache(engine);
      return {
        status: 'ready',
        built: res.built,
        rebuilt_invalid: wasInvalid && res.built,
        attempts: nextAttempt,
        eligibility,
        headroom: lockedDisk,
        dsm: lockedDsm,
      };
    } catch (err) {
      invalidateHalfvecCatalogCache(engine);
      throw err;
    }
  };

  if (opts.skipLock) return runBuild();

  const locked = await withHalfvecBuildAdvisoryLock(engine, conn => runBuild(conn), { signal: opts.signal });
  if (!locked.acquired) {
    return {
      status: 'skipped',
      reason: locked.reason === 'transaction_pooler_unsupported' ? 'transaction_pooler_unsupported' : 'build_lock_held',
      eligibility,
      headroom,
      dsm,
    };
  }
  return locked.value;
}

/** Post-upgrade helper called by `gbrain upgrade` after `initSchema`; non-blocking and resumable. */
export async function advancePendingHalfvecOnUpgrade(engine: BrainEngine, json: boolean): Promise<void> {
  if (!isPostgresEngineKind(engine.kind)) return;
  try {
    const hvState = await engine.getConfig(VECTOR_HALFVEC_STATE_KEY);
    if (hvState === 'ready' || hvState === 'opted_out' || hvState === 'failed_exhausted') return;
    const hvRes = await advancePendingHalfvecIndexBuild(engine);
    if (hvRes.status === 'ready' && hvRes.built && !json) {
      console.log('  Compact halfvec vector HNSW index built CONCURRENTLY (existing fp32 index preserved).');
    } else if (hvRes.status === 'deferred_disk' && !json) {
      console.log(`  Compact halfvec vector HNSW build deferred (${hvRes.reason ?? 'insufficient_disk_headroom'}); fp32 search remains active.`);
    } else if (hvRes.status === 'deferred_dsm' && !json) {
      console.log(`  Compact halfvec vector HNSW build deferred (${hvRes.reason ?? 'maintenance_work_mem_exceeds_shm'}); fp32 search remains active.`);
    }
  } catch (err) { // silent-read-ok: concurrent halfvec upgrade is resumable via gbrain maintain --safe; never fail gbrain upgrade
    rethrowCapabilityRefusal(err);
  }
}
