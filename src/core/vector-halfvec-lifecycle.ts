/**
 * Local-operator lifecycle manager for the opt-in Postgres halfvec expression
 * HNSW index (`idx_chunks_embedding_halfvec`, HALFVEC-289839).
 *
 * Canonical storage (`content_chunks.embedding vector(N)`) is never altered.
 * All index builds and drops run CONCURRENTLY on a reserved Postgres connection
 * so reads and writes continue uninterrupted:
 *   - Phase 1 (`build`): builds `idx_chunks_embedding_halfvec` beside
 *     `idx_chunks_embedding` (~1.33x peak HNSW disk during coexistence).
 *   - Phase 2 (`build --drop-fp32-index`): drops `idx_chunks_embedding` ONLY
 *     after `idx_chunks_embedding_halfvec` is verified valid and dim-matched.
 *   - Rollback (`drop --restore-fp32-index`): rebuilds `idx_chunks_embedding`
 *     CONCURRENTLY from canonical `fp32` vectors FIRST and verifies it valid
 *     before dropping `idx_chunks_embedding_halfvec`.
 */
import type { BrainEngine } from './engine.ts';
import { opError } from './ops/contract.ts';
import { annIndexValidity } from './embedding-ann-build.ts';
import { rethrowCapabilityRefusal } from './engine-capability-refusal.ts';
import {
  HALFVEC_CHUNK_INDEX_NAME,
  MIN_VECTOR_HALFVEC_VERSION,
  PGVECTOR_HNSW_HALFVEC_MAX_DIMS,
  checkActiveBuild,
  halfvecChunkIndexSql,
  hnswIndexExpected,
  isPostgresEngineKind,
  parseHalfvecChunkIndexDef,
  stripChunkEmbeddingHnswIndexSql,
  supportsHalfvec,
} from './vector-index.ts';
import { quoteIdentifier } from './search/embedding-column.ts';
import { invalidateHalfvecCatalogCache, isFullCorpusHalfvecWhere } from './search/vector-halfvec-index.ts';

export interface ChunkIndexEntry {
  name: string;
  valid: boolean;
  ready: boolean;
  bytes: number;
  dims?: number;
  def: string;
}

export interface HalfvecIndexStatus {
  pgvector_version: string | null;
  halfvec_supported: boolean;
  column_type: string | null;
  column_dims: number | null;
  fp32_index: ChunkIndexEntry | null;
  halfvec_index: ChunkIndexEntry | null;
  halfvec_ready_for_search: boolean;
  estimated_halfvec_bytes: number | null;
  estimated_peak_temp_bytes: number | null;
}

export interface HalfvecBuildOpts {
  dryRun?: boolean;
  dropFp32Index?: boolean;
  force?: boolean;
}

export interface HalfvecBuildResult {
  action: 'build';
  dry_run: boolean;
  built: boolean;
  already_valid: boolean;
  dropped_fp32_index: boolean;
  elapsed_ms: number;
  status: HalfvecIndexStatus;
}

export interface HalfvecDropOpts {
  dryRun?: boolean;
  restoreFp32Index?: boolean;
  force?: boolean;
}

export interface HalfvecDropResult {
  action: 'drop';
  dry_run: boolean;
  dropped_halfvec_index: boolean;
  restored_fp32_index: boolean;
  elapsed_ms: number;
  status: HalfvecIndexStatus;
}

export function vectorHalfvecUnsupportedEngine() {
  return opError(
    'vector_halfvec_unsupported_engine',
    'Halfvec expression HNSW indexing is only supported on Postgres brains; nothing was changed.',
    'Nothing to do on PGLite; PGLite uses the standard in-process vector index.',
  );
}

export function vectorHalfvecExtensionUnsupported(installedVersion: string | null) {
  return opError(
    'vector_halfvec_extension_unsupported',
    installedVersion
      ? `This Postgres database has pgvector ${installedVersion}, which predates halfvec (needs ${MIN_VECTOR_HALFVEC_VERSION} or newer); nothing was changed.`
      : `This Postgres database does not have pgvector ${MIN_VECTOR_HALFVEC_VERSION}+ with the halfvec type installed; nothing was changed.`,
    `Upgrade the pgvector extension to ${MIN_VECTOR_HALFVEC_VERSION} or newer on the database host, or keep search.vector_halfvec_index off to use canonical fp32 indexing.`,
  );
}

/** Read-only catalog inspection of content_chunks HNSW indexes and pgvector halfvec readiness. */
export async function inspectHalfvecChunkIndexState(
  engine: Pick<BrainEngine, 'kind' | 'executeRaw'>,
): Promise<HalfvecIndexStatus> {
  if (!isPostgresEngineKind(engine.kind)) throw vectorHalfvecUnsupportedEngine();
  const [meta] = await engine.executeRaw<{
    extversion: string | null;
    has_halfvec_type: boolean;
    col_type: string | null;
    col_dims: number | null;
    row_est: number | null;
  }>(
    `SELECT
       (SELECT extversion FROM pg_extension WHERE extname = 'vector') AS extversion,
       EXISTS (SELECT 1 FROM pg_type WHERE typname = 'halfvec') AS has_halfvec_type,
       (SELECT t.typname FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
         WHERE a.attrelid = to_regclass('content_chunks') AND a.attname = 'embedding'
           AND a.attnum > 0 AND NOT a.attisdropped) AS col_type,
       (SELECT a.atttypmod FROM pg_attribute a
         WHERE a.attrelid = to_regclass('content_chunks') AND a.attname = 'embedding'
           AND a.attnum > 0 AND NOT a.attisdropped) AS col_dims,
       (SELECT GREATEST(c.reltuples, 0)::bigint FROM pg_class c WHERE c.oid = to_regclass('content_chunks')) AS row_est`,
  );
  const rawIndexes = await engine.executeRaw<{
    name: string;
    valid: boolean;
    ready: boolean;
    bytes: string | number;
    def: string;
  }>(
    `SELECT c.relname AS name, i.indisvalid AS valid, i.indisready AS ready,
            pg_relation_size(c.oid)::bigint AS bytes,
            pg_get_indexdef(i.indexrelid) AS def
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_am am ON am.oid = c.relam
      WHERE i.indrelid = to_regclass('content_chunks') AND am.amname = 'hnsw'
      ORDER BY c.relname`,
  );

  const colDims = meta?.col_dims !== null && meta?.col_dims !== undefined && Number(meta.col_dims) > 0
    ? Number(meta.col_dims)
    : null;
  let fp32Index: ChunkIndexEntry | null = null;
  let halfvecIndex: ChunkIndexEntry | null = null;

  for (const row of rawIndexes) {
    const parsedHv = parseHalfvecChunkIndexDef(row.def);
    if (parsedHv) {
      const preferRow = !halfvecIndex
        || row.name === HALFVEC_CHUNK_INDEX_NAME
        || (halfvecIndex.name !== HALFVEC_CHUNK_INDEX_NAME && row.valid && !halfvecIndex.valid);
      if (preferRow) {
        halfvecIndex = {
          name: row.name,
          valid: row.valid === true,
          ready: row.ready === true,
          bytes: Number(row.bytes),
          dims: parsedHv.dims,
          def: row.def,
        };
      }
      continue;
    }
    if (row.name === 'idx_chunks_embedding' || /USING hnsw \(embedding vector_cosine_ops\)/i.test(row.def)) {
      fp32Index ??= {
        name: row.name,
        valid: row.valid === true,
        ready: row.ready === true,
        bytes: Number(row.bytes),
        def: row.def,
      };
    }
  }

  const halfvecSupported = supportsHalfvec(meta?.extversion ?? undefined) && meta?.has_halfvec_type === true;
  const parsedExistingHv = halfvecIndex ? parseHalfvecChunkIndexDef(halfvecIndex.def) : null;
  const halfvecReady = Boolean(
    halfvecSupported
    && meta?.col_type === 'vector'
    && colDims !== null
    && colDims <= PGVECTOR_HNSW_HALFVEC_MAX_DIMS
    && halfvecIndex?.valid
    && halfvecIndex.ready
    && halfvecIndex.dims === colDims
    && parsedExistingHv
    && isFullCorpusHalfvecWhere(parsedExistingHv.whereClause),
  );

  // Offline PG16 measurement: halfvec(D) packs ~3x denser than vector(D) for D=1024;
  // fall back to element-size heuristic (~2*D + 640 bytes/row) when fp32 index is absent.
  const estHalfvecBytes = halfvecIndex
    ? halfvecIndex.bytes
    : fp32Index && fp32Index.bytes > 0
      ? Math.ceil(fp32Index.bytes / 3)
      : colDims !== null && meta?.row_est
        ? Math.ceil(Number(meta.row_est) * (colDims * 2 + 640))
        : null;
  const estPeakTempBytes = estHalfvecBytes !== null
    ? (fp32Index?.bytes ?? 0) + (halfvecIndex ? 0 : estHalfvecBytes)
    : null;

  return {
    pgvector_version: meta?.extversion ?? null,
    halfvec_supported: halfvecSupported,
    column_type: meta?.col_type ?? null,
    column_dims: colDims,
    fp32_index: fp32Index,
    halfvec_index: halfvecIndex,
    halfvec_ready_for_search: halfvecReady,
    estimated_halfvec_bytes: estHalfvecBytes,
    estimated_peak_temp_bytes: estPeakTempBytes,
  };
}

async function runReservedConcurrentDdl(engine: BrainEngine, sql: string): Promise<void> {
  await engine.withReservedConnection(async conn => {
    await conn.executeRaw('SET statement_timeout = 0');
    try {
      await conn.executeRaw(sql);
    } finally {
      try {
        await conn.executeRaw('RESET statement_timeout');
      } catch (err) { // silent-read-ok: best-effort session timeout reset during reserved connection cleanup
        rethrowCapabilityRefusal(err);
      }
    }
  }, { selfContained: true });
}

/**
 * Schema-replay guard (HALFVEC-289839): when an existing Postgres brain has
 * intentionally dropped idx_chunks_embedding (Phase 2 --drop-fp32-index) and
 * maintains a valid, dimension-matched, full-corpus halfvec expression HNSW
 * index on content_chunks.embedding, strip the canonical fp32 HNSW CREATE INDEX
 * from the replayed schema SQL so upgrades and forced schema replays never
 * silently recreate or table-lock content_chunks with the dropped fp32 index.
 */
export async function stripCanonicalChunkEmbeddingIndexIfHalfvecOnly(
  conn: { unsafe(sql: string): PromiseLike<unknown> } | (<T>(sql: string) => Promise<T[]>),
  sqlText: string,
): Promise<string> {
  const run = typeof (conn as { unsafe?: unknown })?.unsafe === 'function'
    ? <T>(sql: string) => Promise.resolve((conn as { unsafe(sql: string): PromiseLike<unknown> }).unsafe(sql)) as Promise<T[]>
    : (conn as <T>(sql: string) => Promise<T[]>);
  try {
    const rows = await run<{
      col_type: string | null;
      col_dims: number | null;
      has_fp32: boolean;
      indexdef: string | null;
    }>(
      `SELECT
         (SELECT t.typname FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
           WHERE a.attrelid = to_regclass('content_chunks') AND a.attname = 'embedding'
             AND a.attnum > 0 AND NOT a.attisdropped) AS col_type,
         (SELECT a.atttypmod FROM pg_attribute a
           WHERE a.attrelid = to_regclass('content_chunks') AND a.attname = 'embedding'
             AND a.attnum > 0 AND NOT a.attisdropped) AS col_dims,
         EXISTS (
           SELECT 1 FROM pg_index i2
           JOIN pg_class c2 ON c2.oid = i2.indexrelid
           WHERE i2.indrelid = to_regclass('content_chunks')
             AND c2.relname = 'idx_chunks_embedding'
         ) AS has_fp32,
         pg_get_indexdef(i.indexrelid) AS indexdef
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_am am ON am.oid = c.relam
       WHERE i.indrelid = to_regclass('content_chunks')
         AND am.amname = 'hnsw'
         AND i.indisvalid = true
         AND i.indisready = true
       ORDER BY c.relname`,
    );
    const first = rows[0];
    const dims = Number(first?.col_dims);
    if (!first || first.has_fp32 === true || first.col_type !== 'vector' || !Number.isInteger(dims) || dims < 1) {
      return sqlText;
    }
    const hasReadyHalfvec = rows.some(r => {
      const parsed = typeof r.indexdef === 'string' ? parseHalfvecChunkIndexDef(r.indexdef) : null;
      return !!parsed && parsed.dims === dims && isFullCorpusHalfvecWhere(parsed.whereClause);
    });
    return hasReadyHalfvec ? stripChunkEmbeddingHnswIndexSql(sqlText) : sqlText;
  } catch (err) { // silent-read-ok: fresh or restricted DB without content_chunks falls through to canonical schema replay
    rethrowCapabilityRefusal(err);
    return sqlText;
  }
}

/**
 * Build `idx_chunks_embedding_halfvec` CONCURRENTLY on Postgres.
 * Optionally drops `idx_chunks_embedding` ONLY after the halfvec index is verified valid.
 */
export async function buildHalfvecChunkIndex(
  engine: BrainEngine,
  opts: HalfvecBuildOpts = {},
): Promise<HalfvecBuildResult> {
  if (!isPostgresEngineKind(engine.kind)) throw vectorHalfvecUnsupportedEngine();
  const started = performance.now();
  const before = await inspectHalfvecChunkIndexState(engine);
  if (!before.halfvec_supported) throw vectorHalfvecExtensionUnsupported(before.pgvector_version);
  if (before.column_type !== 'vector' || !before.column_dims || !hnswIndexExpected('halfvec', before.column_dims)) {
    throw opError(
      'invalid_params',
      `content_chunks.embedding is ${before.column_type ?? 'missing'}(${before.column_dims ?? '?'}); halfvec expression HNSW requires vector(1..${PGVECTOR_HNSW_HALFVEC_MAX_DIMS}).`,
      'Check the column width with `gbrain doctor --only vector_plan --json`.',
    );
  }
  if (opts.dryRun) {
    return {
      action: 'build',
      dry_run: true,
      built: false,
      already_valid: before.halfvec_ready_for_search,
      dropped_fp32_index: false,
      elapsed_ms: Math.round(performance.now() - started),
      status: before,
    };
  }

  const active = await checkActiveBuild(engine, HALFVEC_CHUNK_INDEX_NAME);
  if (active.active && !opts.force) {
    throw opError(
      'invalid_params',
      `An active index build for ${HALFVEC_CHUNK_INDEX_NAME} is already running (pid ${active.pid}).`,
      'Wait for the in-flight index build to finish before retrying.',
    );
  }

  let built = false;
  let alreadyValid = false;
  const existing = before.halfvec_index;
  const existingParsed = existing ? parseHalfvecChunkIndexDef(existing.def) : null;
  const existingCanonical = existing?.name === HALFVEC_CHUNK_INDEX_NAME ? existing : null;
  if (
    existingCanonical
    && existingCanonical.valid
    && existingCanonical.ready
    && existingCanonical.dims === before.column_dims
    && existingParsed
    && !isFullCorpusHalfvecWhere(existingParsed.whereClause)
  ) {
    throw opError(
      'invalid_params',
      `${HALFVEC_CHUNK_INDEX_NAME} already exists as a partial index (${existingParsed.whereClause}), which cannot serve full-corpus vector search.`,
      `Drop it explicitly with 'gbrain embeddings halfvec drop' (or DROP INDEX CONCURRENTLY ${HALFVEC_CHUNK_INDEX_NAME}) before running 'gbrain embeddings halfvec build', so search does not stay on fp32 fallback.`,
    );
  }
  const needsBuild = !existingCanonical
    || !existingCanonical.valid
    || !existingCanonical.ready
    || existingCanonical.dims !== before.column_dims
    || !before.halfvec_ready_for_search;

  if (!needsBuild) {
    alreadyValid = true;
  } else {
    const canonicalValidity = await annIndexValidity(engine, HALFVEC_CHUNK_INDEX_NAME);
    if (canonicalValidity === false || (existingCanonical && existingCanonical.dims !== before.column_dims)) {
      await runReservedConcurrentDdl(engine, `DROP INDEX CONCURRENTLY IF EXISTS ${HALFVEC_CHUNK_INDEX_NAME}`);
    }
    const createSql = halfvecChunkIndexSql(before.column_dims, { concurrently: true, ifNotExists: true });
    await runReservedConcurrentDdl(engine, createSql);
    if (await annIndexValidity(engine, HALFVEC_CHUNK_INDEX_NAME) !== true) {
      throw new Error(`${HALFVEC_CHUNK_INDEX_NAME} is not valid after CONCURRENTLY build; retry build or drop it.`);
    }
    built = true;
  }

  let droppedFp32 = false;
  if (opts.dropFp32Index) {
    const afterBuild = await inspectHalfvecChunkIndexState(engine);
    if (!afterBuild.halfvec_ready_for_search) {
      throw new Error(`Refusing to drop idx_chunks_embedding: ${HALFVEC_CHUNK_INDEX_NAME} is not verified valid and ready.`);
    }
    if (afterBuild.fp32_index) {
      await runReservedConcurrentDdl(engine, `DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdentifier(afterBuild.fp32_index.name)}`);
      droppedFp32 = true;
    }
  }

  invalidateHalfvecCatalogCache(engine);
  const status = await inspectHalfvecChunkIndexState(engine);
  return {
    action: 'build',
    dry_run: false,
    built,
    already_valid: alreadyValid,
    dropped_fp32_index: droppedFp32,
    elapsed_ms: Math.round(performance.now() - started),
    status,
  };
}

/**
 * Roll back `idx_chunks_embedding_halfvec` CONCURRENTLY on Postgres.
 * When `restoreFp32Index` is set, rebuilds `idx_chunks_embedding` FIRST and
 * verifies it valid before dropping the halfvec expression index.
 */
export async function dropHalfvecChunkIndex(
  engine: BrainEngine,
  opts: HalfvecDropOpts = {},
): Promise<HalfvecDropResult> {
  if (!isPostgresEngineKind(engine.kind)) throw vectorHalfvecUnsupportedEngine();
  const started = performance.now();
  const before = await inspectHalfvecChunkIndexState(engine);
  if (opts.dryRun) {
    return {
      action: 'drop',
      dry_run: true,
      dropped_halfvec_index: false,
      restored_fp32_index: false,
      elapsed_ms: Math.round(performance.now() - started),
      status: before,
    };
  }

  if (before.halfvec_index) {
    const activeHv = await checkActiveBuild(engine, before.halfvec_index.name);
    if (activeHv.active && !opts.force) {
      throw opError(
        'invalid_params',
        `An active index build for ${before.halfvec_index.name} is already running (pid ${activeHv.pid}).`,
        `Wait for the in-flight ${before.halfvec_index.name} build to finish before dropping it.`,
      );
    }
  }
  if (
    opts.restoreFp32Index
    && (before.column_type !== 'vector' || before.column_dims === null || !hnswIndexExpected('vector', before.column_dims))
  ) {
    throw opError(
      'invalid_params',
      `Refusing to drop ${before.halfvec_index?.name ?? HALFVEC_CHUNK_INDEX_NAME} with --restore-fp32-index: content_chunks.embedding is ${before.column_type ?? 'missing'}(${before.column_dims ?? '?'}), which exceeds pgvector's 2000-dimension fp32 HNSW cap so no fp32 HNSW replacement can be built.`,
      'Keep the halfvec index, or re-run gbrain embeddings halfvec drop without --restore-fp32-index only if you explicitly accept exact vector scans.',
    );
  }

  let restoredFp32 = false;
  if (
    opts.restoreFp32Index
    && (!before.fp32_index || !before.fp32_index.valid || !before.fp32_index.ready)
  ) {
    const activeFp32 = await checkActiveBuild(engine, 'idx_chunks_embedding');
    if (activeFp32.active && !opts.force) {
      throw opError(
        'invalid_params',
        `An active index build for idx_chunks_embedding is already running (pid ${activeFp32.pid}).`,
        'Wait for the in-flight idx_chunks_embedding build to finish before retrying.',
      );
    }
    if (before.fp32_index && !before.fp32_index.valid) {
      await runReservedConcurrentDdl(engine, `DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdentifier(before.fp32_index.name)}`);
    }
    await runReservedConcurrentDdl(
      engine,
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chunks_embedding ON content_chunks USING hnsw (embedding vector_cosine_ops)',
    );
    if (await annIndexValidity(engine, 'idx_chunks_embedding') !== true) {
      throw new Error('idx_chunks_embedding is not valid after restore; kept halfvec index intact.');
    }
    restoredFp32 = true;
  }

  let droppedHalfvec = false;
  if (before.halfvec_index) {
    await runReservedConcurrentDdl(engine, `DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdentifier(before.halfvec_index.name)}`);
    droppedHalfvec = true;
  }

  invalidateHalfvecCatalogCache(engine);
  const status = await inspectHalfvecChunkIndexState(engine);
  return {
    action: 'drop',
    dry_run: false,
    dropped_halfvec_index: droppedHalfvec,
    restored_fp32_index: restoredFp32,
    elapsed_ms: Math.round(performance.now() - started),
    status,
  };
}
