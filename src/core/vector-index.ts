/**
 * pgvector HNSW index policy + lifecycle manager (v0.30.1 Fix 5).
 *
 * Original v0.27 surface: chunkEmbeddingIndexSql / applyChunkEmbeddingIndexPolicy
 * (kept unchanged for back-compat — schema-time index emission).
 *
 * v0.30.1 lifecycle additions:
 *   - dropAndRebuild (A3): atomic-swap pattern; build new index with temp
 *     name, ALTER...RENAME swap atomically, drop old. If rebuild fails the
 *     old index stays intact and search keeps working.
 *   - checkActiveBuild: pre-op probe of pg_stat_activity.
 *   - dropZombieIndexes: startup sweep of indisvalid=false indexes,
 *     guarded against in-progress builds.
 *   - monitorBuild: progress reporter during long-running CREATE INDEX.
 */

import type { BrainEngine } from './engine.ts';
import type { EngineKind } from './sql-engine-kind.ts';
import { opError } from './ops/contract.ts';
import { rethrowCapabilityRefusal } from './engine-capability-refusal.ts';
import { isTransactionModePostgresPool, withSessionDdlConnection, type SessionDdlResult } from './postgres-engine/session-ddl-connection.ts';

export { isTransactionModePostgresPool, withSessionDdlConnection, type SessionDdlResult };

export const PGVECTOR_HNSW_VECTOR_MAX_DIMS = 2000;
export const PGVECTOR_HNSW_HALFVEC_MAX_DIMS = 4000;

const CHUNK_EMBEDDING_HNSW_INDEX =
  'CREATE INDEX IF NOT EXISTS idx_chunks_embedding ON content_chunks USING hnsw (embedding vector_cosine_ops);';

export function chunkEmbeddingIndexSql(dims: number): string {
  if (dims <= PGVECTOR_HNSW_VECTOR_MAX_DIMS) return CHUNK_EMBEDDING_HNSW_INDEX;
  return [
    '-- idx_chunks_embedding skipped: pgvector HNSW vector indexes support',
    `-- at most ${PGVECTOR_HNSW_VECTOR_MAX_DIMS} dimensions; exact vector scans remain available.`,
  ].join('\n');
}

export function hnswMaxDimsForType(columnType: 'vector' | 'halfvec'): number {
  return columnType === 'halfvec' ? PGVECTOR_HNSW_HALFVEC_MAX_DIMS : PGVECTOR_HNSW_VECTOR_MAX_DIMS;
}

export async function readExistingEmbeddingShape(
  engine: BrainEngine, table: 'facts' | 'query_cache',
): Promise<{ type: 'vector' | 'halfvec'; dimensions: number } | null> {
  const [column] = await engine.executeRaw<{ type: string | null; dimensions: number | null }>(
    `SELECT t.typname AS type,a.atttypmod AS dimensions
       FROM pg_class c
       LEFT JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='embedding'
         AND a.attnum>0 AND NOT a.attisdropped
       LEFT JOIN pg_type t ON t.oid=a.atttypid
      WHERE c.oid=to_regclass($1)`, [table]);
  if (!column) return null;
  if ((column.type !== 'vector' && column.type !== 'halfvec')
    || typeof column.dimensions !== 'number' || !Number.isSafeInteger(column.dimensions) || column.dimensions <= 0) {
    throw new Error(`Cannot replay ${table} migration: existing embedding column must be vector(n) or halfvec(n) with a positive dimension`);
  }
  return { type: column.type, dimensions: column.dimensions };
}

/** Whether pgvector can build an HNSW index for this exact column shape. */
export function hnswIndexExpected(columnType: 'vector' | 'halfvec', dims: number): boolean {
  return dims <= hnswMaxDimsForType(columnType);
}

export function applyChunkEmbeddingIndexPolicy(sql: string, dims: number): string {
  return sql.replaceAll(CHUNK_EMBEDDING_HNSW_INDEX, chunkEmbeddingIndexSql(dims));
}

export function stripChunkEmbeddingHnswIndexSql(sql: string): string {
  return sql.replaceAll(
    CHUNK_EMBEDDING_HNSW_INDEX,
    '-- idx_chunks_embedding skipped: halfvec-only Postgres brain keeps canonical fp32 column without fp32 HNSW index.',
  );
}

/**
 * PGLite HNSW builds. pglite.wasm caps its heap at 2 GiB; an open brain uses
 * about 184 MB of it (128 MB shared_buffers included) and pgvector keeps the
 * whole graph in maintenance_work_mem until it writes the index. PGLite's
 * 64 MB default holds about 14k 1024-dim elements; past that pgvector inserts
 * the rest one by one into the on-disk index (hours at 250k chunks). The graph
 * budget leaves the rest of the heap to the backend. Measured on 248,802
 * 1024-dim chunks: 4,669 B per element (565 B beyond the stored vector),
 * a 1,300 MB build peaked the heap at 1,320 MB, the index was 1.9 GB.
 */
// Not search/embedding-column.ts's quoteIdentifier: this module is a schema-snapshot input, and that one is not.
const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`;
export const PGLITE_HNSW_GRAPH_BUDGET_BYTES = 1536 * 1024 * 1024;
const HNSW_ELEMENT_OVERHEAD_BYTES = 640;
const PGLITE_DEFAULT_MAINTENANCE_WORK_MEM_MB = 64;

/** The maintenance_work_mem (MB) an in-memory build of `rows` elements of `vectorBytes` each needs, with 10% headroom. */
export function hnswBuildMemoryMb(rows: number, vectorBytes: number): number {
  const mb = Math.ceil(rows * (vectorBytes + HNSW_ELEMENT_OVERHEAD_BYTES) * 1.1 / (1024 * 1024));
  return Math.max(PGLITE_DEFAULT_MAINTENANCE_WORK_MEM_MB, mb);
}

/**
 * GST-4084: the share of the graph budget at which doctor's pglite_scale warns that the vector index is near its
 * PGLite ceiling, about 200k 1024-dimension chunks. Sized builds finish in minutes below it (248,802 chunks: 11
 * minutes); an unsized build of 375k chunks had not finished after 10.8 hours.
 */
export const PGLITE_HNSW_WARN_FRACTION = 0.65;

export interface HnswBuildNeed { rows: number; dims: number; mb: number }

/** The embedded rows of `table.column` and the maintenance_work_mem (MB) an in-memory HNSW build of them needs; null when the column does not exist. */
export async function hnswBuildNeed(engine: Pick<BrainEngine, 'executeRaw'>, table: string, column: string): Promise<HnswBuildNeed | null> {
  const [shape] = await engine.executeRaw<{ rows: number; type: string; dims: number }>(
    `SELECT (SELECT count(*) FROM ${quoted(table)} WHERE ${quoted(column)} IS NOT NULL)::int AS rows,
            t.typname AS type, a.atttypmod AS dims
       FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
      WHERE a.attrelid = to_regclass($1) AND a.attname = $2`, [table, column]);
  if (!shape) return null;
  const rows = Number(shape.rows), dims = Number(shape.dims);
  return { rows, dims, mb: hnswBuildMemoryMb(rows, 8 + Math.max(0, dims) * (shape.type === 'halfvec' ? 2 : 4)) };
}

/**
 * Run a PGLite HNSW build of `table.column` with maintenance_work_mem sized to
 * hold its whole graph, or refuse before building when that graph cannot fit
 * the WASM heap. Postgres runs `build` unchanged.
 */
export async function withHnswBuildMemory<T>(
  engine: Pick<BrainEngine, 'kind' | 'executeRaw'>, table: string, column: string, build: () => Promise<T>,
): Promise<T> {
  if (engine.kind !== 'pglite') return build();
  const shape = await hnswBuildNeed(engine, table, column);
  if (!shape) return build();
  const { mb } = shape;
  if (mb * 1024 * 1024 > PGLITE_HNSW_GRAPH_BUDGET_BYTES) {
    const budgetMb = PGLITE_HNSW_GRAPH_BUDGET_BYTES / (1024 * 1024);
    throw opError('pglite_vector_index_too_large',
      `The vector index on ${table}.${column} needs about ${mb} MB to build and PGLite can give it ${budgetMb} MB; nothing was built.`,
      'Vector search still works here with exact scans. Preview a move to Postgres, which builds this index without the limit: gbrain migrate --to postgres --plan --json',
      {
        why: `PGLite runs Postgres inside WebAssembly with a 2 GiB memory ceiling, and pgvector holds the whole HNSW graph in memory while it builds: ${shape.rows} vectors of ${shape.dims} dimensions do not fit.`,
        fix: {
          argv: ['gbrain', 'migrate', '--to', 'postgres', '--plan', '--json'], consent: [], actor: 'agent', requires_exclusive: false,
          why: 'The plan is read-only: it lists what moves to Postgres, the blockers and the exact run command.',
          user_message: `Your brain has ${shape.rows} embedded chunks, more than PGLite can index for vector search (search still works, unindexed). Should I preview a move to Postgres? Nothing changes yet.`,
          verify: { argv: ['gbrain', 'doctor', '--only', 'pglite_scale', '--json'] },
        },
      });
  }
  await engine.executeRaw(`SET maintenance_work_mem = '${mb}MB'`);
  try { return await build(); } finally { await engine.executeRaw('RESET maintenance_work_mem'); }
}

/** pgvector defaults hnsw.ef_search to 40; the GUC's hard ceiling is 1000. */
export const HNSW_EF_SEARCH_DEFAULT = 40;
export const HNSW_EF_SEARCH_MAX = 1000;

/**
 * `hnsw.ef_search` value for a vector search that wants `candidateLimit`
 * candidates back.
 *
 * This sizes the initial candidate list. Supported iterative scans can
 * continue beyond it, so the GUC ceiling is not a SQL output/offset limit.
 * Both engines use the same initial-list policy independently of their
 * bounded iterative work and per-page pooling.
 */
export function hnswEfSearchFor(candidateLimit: number): number {
  const wanted = Math.ceil(candidateLimit);
  return Math.min(Math.max(wanted, HNSW_EF_SEARCH_DEFAULT), HNSW_EF_SEARCH_MAX);
}

export function isPostgresEngineKind(kind: EngineKind): boolean {
  switch (kind) {
    case 'postgres': return true;
    case 'pglite':
    case 'rust': return false;
    default: {
      const unreachable: never = kind;
      return unreachable;
    }
  }
}

export const HALFVEC_CHUNK_INDEX_NAME = 'idx_chunks_embedding_halfvec';
/** pgvector release that added halfvec (facts.embedding, query_cache.embedding, halfvec expression HNSW). */
export const MIN_VECTOR_HALFVEC_VERSION = '0.7.0';

export function supportsHalfvec(extensionVersion: string | undefined): boolean {
  const match = extensionVersion?.match(/^(\d+)\.(\d+)(?:\.|$)/);
  return !!match && (Number(match[1]) > 0 || Number(match[2]) >= 7);
}

export function supportsHnswIterativeScan(extensionVersion: string | undefined): boolean {
  const match = extensionVersion?.match(/^(\d+)\.(\d+)(?:\.|$)/);
  return !!match && (Number(match[1]) > 0 || Number(match[2]) >= 8);
}

export interface ParsedHalfvecChunkIndexDef {
  name: string;
  table: 'content_chunks';
  column: 'embedding';
  dims: number;
  opclass: 'halfvec_cosine_ops';
  withClause?: string;
  whereClause?: string;
}

const HALFVEC_SAFE_WHERE_ATOM =
  `(?:\\(?[a-z_][a-z0-9_]*\\s+IS\\s+(?:NOT\\s+)?NULL\\)?|\\(?[a-z_][a-z0-9_]*\\s*(?:=|<>|!=)\\s*(?:'[A-Za-z0-9_.:/-]*'|true|false|[0-9]+)(?:::[a-z_][a-z0-9_]*)?\\)?)`;

/** Closed allowlist grammar for partial index WHERE clauses: column IS [NOT] NULL / simple comparisons joined by AND; zero function calls. */
export const HALFVEC_SAFE_WHERE_CLAUSE = new RegExp(
  `^WHERE\\s+\\(?${HALFVEC_SAFE_WHERE_ATOM}(?:\\s+AND\\s+${HALFVEC_SAFE_WHERE_ATOM})*\\)?$`,
  'i',
);

const HALFVEC_CHUNK_INDEX_DEF =
  /^CREATE INDEX (?:IF NOT EXISTS )?([a-z_][a-z0-9_]{0,62}) ON (?:ONLY )?(?:public\.)?content_chunks USING hnsw \(\s*\(\s*(?:\(embedding\)|embedding)::(?:(?:public|extensions)\.)?halfvec\((\d+)\)\s*\)\s+(?:(?:public|extensions)\.)?halfvec_cosine_ops\s*\)( WITH \([a-z_]+ ?= ?'?[0-9]+'?(?:, ?[a-z_]+ ?= ?'?[0-9]+'?)*\))?( WHERE .+)?$/i;

/**
 * Strictly parses an HNSW expression index definition on `content_chunks.embedding`
 * cast to `halfvec(D)` with `halfvec_cosine_ops`, handling both hand-written SQL
 * and PostgreSQL's `pg_get_indexdef` parenthesization (`(((embedding)::halfvec(D)) halfvec_cosine_ops)`).
 * Rejects any arbitrary expression, function call in WHERE, other table/column, or unsafe syntax.
 */
export function parseHalfvecChunkIndexDef(rawDef: string): ParsedHalfvecChunkIndexDef | null {
  if (typeof rawDef !== 'string' || rawDef.includes(';') || rawDef.includes('--') || rawDef.includes('/*')) return null;
  const normalized = rawDef.replace(/\s+/g, ' ').trim();
  const match = HALFVEC_CHUNK_INDEX_DEF.exec(normalized);
  if (!match) return null;
  const name = match[1]!;
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) return null;
  const dims = Number(match[2]);
  if (!Number.isInteger(dims) || dims < 1 || dims > PGVECTOR_HNSW_HALFVEC_MAX_DIMS) return null;
  const withClause = match[3]?.trim() || undefined;
  const whereClause = match[4]?.trim() || undefined;
  if (whereClause && !HALFVEC_SAFE_WHERE_CLAUSE.test(whereClause)) return null;
  return { name, table: 'content_chunks', column: 'embedding', dims, opclass: 'halfvec_cosine_ops', withClause, whereClause };
}

export function halfvecChunkIndexUsing(dims: number): string {
  if (!Number.isInteger(dims) || dims < 1 || dims > PGVECTOR_HNSW_HALFVEC_MAX_DIMS) {
    throw new Error(`halfvecChunkIndexUsing: dims must be an integer in 1..${PGVECTOR_HNSW_HALFVEC_MAX_DIMS}, got ${String(dims)}`);
  }
  return `hnsw (((embedding)::halfvec(${dims})) halfvec_cosine_ops)`;
}

export function halfvecChunkIndexSql(
  dims: number,
  opts: { concurrently?: boolean; ifNotExists?: boolean; name?: string; withClause?: string; whereClause?: string } = {},
): string {
  const name = opts.name ?? HALFVEC_CHUNK_INDEX_NAME;
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) {
    throw new Error(`halfvecChunkIndexSql: invalid index name '${name}'`);
  }
  const using = halfvecChunkIndexUsing(dims);
  const conc = opts.concurrently ? 'CONCURRENTLY ' : '';
  const ine = opts.ifNotExists ? 'IF NOT EXISTS ' : '';
  const withPart = opts.withClause ? ` ${opts.withClause.trim()}` : '';
  const normalizedWhere = opts.whereClause ? opts.whereClause.replace(/\s+/g, ' ').trim() : '';
  const wherePart = normalizedWhere ? ` ${normalizedWhere}` : '';
  if (withPart && !/^ WITH \([a-z_]+ ?= ?'?[0-9]+'?(?:, ?[a-z_]+ ?= ?'?[0-9]+'?)*\)$/i.test(withPart)) {
    throw new Error(`halfvecChunkIndexSql: invalid WITH clause '${opts.withClause}'`);
  }
  if (normalizedWhere && (normalizedWhere.includes(';') || normalizedWhere.includes('--') || normalizedWhere.includes('/*') || !HALFVEC_SAFE_WHERE_CLAUSE.test(normalizedWhere))) {
    throw new Error(`halfvecChunkIndexSql: invalid WHERE clause '${opts.whereClause}'`);
  }
  return `CREATE INDEX ${conc}${ine}${name} ON content_chunks USING ${using}${withPart}${wherePart}`;
}

export const BITS_CHUNK_INDEX_NAME = 'idx_chunks_embedding_bits';

/** One sign bit per number of each chunk's vector: about a twentieth of the full index, so it stays in memory where that one can't. */
export function bitsChunkIndexSql(dims: number): string {
  if (!Number.isInteger(dims) || dims < 1 || dims > PGVECTOR_HNSW_VECTOR_MAX_DIMS) {
    throw new Error(`bitsChunkIndexSql: dims must be an integer in 1..${PGVECTOR_HNSW_VECTOR_MAX_DIMS}, got ${String(dims)}`);
  }
  return `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${BITS_CHUNK_INDEX_NAME} ON content_chunks USING hnsw ((binary_quantize(embedding)::bit(${dims})) bit_hamming_ops)`;
}

/** The dimensions of a sign-bit index over every chunk vector, from its `pg_get_indexdef`; null for any other index. */
export function parseBitsChunkIndexDims(def: string): number | null {
  const match = /^CREATE INDEX \S+ ON (?:\w+\.)?content_chunks USING hnsw \(\(\((?:\w+\.)?binary_quantize\(embedding\)\)::bit\((\d+)\)\) (?:\w+\.)?bit_hamming_ops\)$/.exec(def.trim());
  return match ? Number(match[1]) : null;
}

// ---------------------------------------------------------------------------
// v0.30.1 Lifecycle Manager (Fix 5)
// ---------------------------------------------------------------------------

export interface IndexSpec {
  /** The CURRENT (production) index name. */
  name: string;
  table: string;
  column: string;
  /** USING clause body — e.g. `hnsw (embedding vector_cosine_ops)`. */
  using: string;
  /** Optional WHERE predicate (without WHERE keyword). */
  condition?: string;
}

export interface ActiveBuildInfo {
  active: boolean;
  /** True when pg_stat_activity was unreadable or hid other backends' queries ('<insufficient privilege>'). */
  restricted?: boolean;
  pid?: number;
  query?: string;
  application_name?: string;
}

/**
 * Probe pg_stat_activity and pg_stat_progress_create_index for an active
 * CREATE INDEX / REINDEX on this index name. Sets `restricted: true` when
 * pg_stat_activity is unreadable or contains hidden active backend queries so
 * destructive/startup sweeps (like dropZombieIndexes) fail closed.
 */
export async function checkActiveBuild(
  engine: Pick<BrainEngine, 'kind' | 'executeRaw'>,
  indexName: string,
): Promise<ActiveBuildInfo> {
  if (!isPostgresEngineKind(engine.kind)) return { active: false };
  let restricted = false;
  try {
    // On PostgreSQL 16+, hidden pg_stat_activity rows have query = '<insufficient privilege>'
    // and state IS NULL — do NOT gate hidden-row detection behind state = 'active'.
    const rows = await engine.executeRaw<{ pid: number; query: string | null; application_name: string | null; state?: string | null }>(
      `SELECT pid, query, application_name, state
       FROM pg_stat_activity
       WHERE pid != pg_backend_pid()
         AND datname = current_database()
         AND (
           (state = 'active' AND (query ILIKE $1 OR query ILIKE $2))
           OR query = '<insufficient privilege>'
           OR (state IS NULL AND query IS NULL)
         )
       ORDER BY (query = '<insufficient privilege>' OR state IS NULL) ASC
       LIMIT 1`,
      [`%CREATE INDEX%${indexName}%`, `%REINDEX%${indexName}%`],
    );
    const r = rows[0];
    if (r) {
      const hidden = r.query === '<insufficient privilege>' || (!r.query && r.state === null);
      if (hidden) {
        restricted = true;
      } else {
        return {
          active: true,
          pid: r.pid,
          query: r.query ?? undefined,
          application_name: r.application_name ?? undefined,
        };
      }
    }
  } catch (err) { // silent-read-ok: restricted pg_stat_activity returns fail-closed restricted=true marker
    rethrowCapabilityRefusal(err);
    return { active: false, restricted: true };
  }
  try {
    const prog = await engine.executeRaw<{ pid: number; command?: string | null; index_relid?: number | string | null }>(
      `SELECT pid, command, index_relid
       FROM pg_stat_progress_create_index
       WHERE pid != pg_backend_pid()
         AND datname = current_database()
         AND (index_relid = to_regclass($1) OR index_relid IS NULL)
       ORDER BY (index_relid IS NULL) ASC
       LIMIT 1`,
      [indexName],
    );
    if (prog.length > 0 && prog[0]) {
      if (prog[0].index_relid === null) {
        restricted = true;
      } else {
        return {
          active: true,
          pid: prog[0].pid,
          query: prog[0].command ?? `CREATE INDEX ${indexName}`,
        };
      }
    } else {
      restricted = false;
    }
  } catch (err) { // silent-read-ok: fail closed whenever pg_stat_progress_create_index visibility cannot be established
    rethrowCapabilityRefusal(err);
    return { active: false, restricted: true };
  }
  return restricted ? { active: false, restricted: true } : { active: false };
}

/**
 * Sweep invalid HNSW indexes on startup. Drops any pg_index row with
 * indisvalid=false on tables we care about using DROP INDEX CONCURRENTLY on a
 * reserved connection (never taking an ACCESS EXCLUSIVE lock on content_chunks),
 * failing closed whenever an active build is detected OR pg_stat_activity is restricted.
 *
 * Postgres-only. PGLite returns { dropped: [] }.
 */
export async function dropZombieIndexes(
  engine: BrainEngine,
  tableNames: string[] = ['content_chunks', 'pages', 'takes'],
): Promise<{ dropped: string[] }> {
  if (engine.kind !== 'postgres') return { dropped: [] };
  const dropped: string[] = [];
  try {
    // Find invalid indexes on our tables.
    const rows = await engine.executeRaw<{ indexname: string; tablename: string }>(
      `SELECT i.relname AS indexname, t.relname AS tablename
       FROM pg_index ix
       JOIN pg_class i ON i.oid = ix.indexrelid
       JOIN pg_class t ON t.oid = ix.indrelid
       WHERE ix.indisvalid = false
         AND t.relname = ANY($1)`,
      [tableNames],
    );
    for (const r of rows) {
      // Fail-closed guard: skip if an active build is visible OR pg_stat_activity is restricted.
      const active = await checkActiveBuild(engine, r.indexname);
      if (active.active || active.restricted) {
        process.stderr.write(
          active.active
            ? `[hnsw] skipping zombie cleanup of ${r.indexname} — active build (pid ${active.pid})\n`
            : `[hnsw] skipping zombie cleanup of ${r.indexname} — pg_stat_activity restricted (fail-closed)\n`,
        );
        continue;
      }
      const dropSql = `DROP INDEX CONCURRENTLY IF EXISTS ${quoted(r.indexname)}`;
      try {
        const session = await withSessionDdlConnection(engine, async conn => {
          await conn.executeRaw("SET lock_timeout = '5s'");
          try {
            await conn.executeRaw(dropSql);
          } finally {
            try { await conn.executeRaw('RESET lock_timeout'); } catch (err) { // silent-read-ok: best-effort session lock_timeout reset during reserved connection cleanup
              rethrowCapabilityRefusal(err);
            }
          }
        });
        if (!session.supported) {
          await engine.executeRaw(dropSql);
        }
        dropped.push(r.indexname);
        process.stderr.write(`[hnsw] dropped zombie index ${r.indexname} on ${r.tablename}\n`);
      } catch (err) {
        process.stderr.write(`[hnsw] failed to drop ${r.indexname}: ${(err as Error).message}\n`);
      }
    }
  } catch (err) {
    // Best-effort: pg_stat_activity / pg_index queries may be restricted
    // on managed Postgres tiers. Don't fail engine.connect() over it.
    process.stderr.write(`[hnsw] zombie-index probe failed: ${(err as Error).message}\n`);
  }
  return { dropped };
}

/**
 * Atomic-swap rebuild (A3): build new index with temp name, swap atomically.
 *
 *   1. Probe pg_stat_activity → bail if another build is active
 *   2. Compose temp name: <name>_rebuild_<unix-ms>
 *   3. CREATE INDEX <temp> with the spec's USING clause + condition
 *   4. In a single transaction:
 *        DROP INDEX <name>
 *        ALTER INDEX <temp> RENAME TO <name>
 *   5. If step 3 fails (OOM, timeout, conn drop), the old index is intact
 *      and search keeps serving queries. Caller can retry.
 *
 * The CREATE INDEX uses CONCURRENTLY so it doesn't block writes during the
 * build; this requires `transaction:false` semantics so we route through
 * engine.withReservedConnection.
 */
export async function dropAndRebuild(
  engine: BrainEngine,
  spec: IndexSpec,
  opts: { reason: string; force?: boolean } = { reason: 'manual' },
): Promise<{ rebuilt: boolean; tempName: string }> {
  if (engine.kind !== 'postgres') {
    return { rebuilt: false, tempName: spec.name };
  }

  const active = await checkActiveBuild(engine, spec.name);
  if (active.active && !opts.force) {
    process.stderr.write(
      `[hnsw] dropAndRebuild ${spec.name} aborted: active build pid ${active.pid} (${active.application_name ?? 'unknown'}). Pass --force to proceed anyway.\n`,
    );
    return { rebuilt: false, tempName: spec.name };
  }

  const ts = Date.now();
  const tempName = `${spec.name}_rebuild_${ts}`;
  const where = spec.condition ? ` WHERE ${spec.condition}` : '';

  process.stderr.write(`[hnsw] rebuild ${spec.name} → ${tempName} (reason=${opts.reason})\n`);

  // Step 3: build the new index (CONCURRENTLY) under a reserved connection.
  await engine.withReservedConnection(async conn => {
    await conn.executeRaw(
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${tempName} ON ${spec.table} USING ${spec.using}${where}`,
    );
  });

  // Step 4: atomic swap inside a transaction, sent through the engine so a shadowed transaction sees it.
  await engine.transaction(async (tx) => {
    await tx.executeRaw(`DROP INDEX IF EXISTS ${spec.name}`);
    await tx.executeRaw(`ALTER INDEX ${tempName} RENAME TO ${spec.name}`);
  });

  process.stderr.write(`[hnsw] rebuild complete: ${spec.name}\n`);
  return { rebuilt: true, tempName };
}

/**
 * Poll pg_stat_activity to monitor a CREATE INDEX in progress. Reports
 * elapsed time + progress (rows-built proxy via pg_stat_progress_create_index
 * when available; falls back to relation size growth otherwise).
 *
 * Caller wraps a CREATE INDEX in a separate code path; this function is
 * orthogonal — it just polls and emits progress lines.
 */
export interface BuildProgress {
  elapsed_ms: number;
  size_bytes?: number;
  workers?: number;
  pid?: number;
}

export async function monitorBuild(
  engine: BrainEngine,
  indexName: string,
  onProgress: (status: BuildProgress) => void,
  opts: { intervalMs?: number; maxIterations?: number } = {},
): Promise<void> {
  if (engine.kind !== 'postgres') return;
  const interval = opts.intervalMs ?? 30000;
  const maxIterations = opts.maxIterations ?? 240; // 240 * 30s = 2h cap
  const t0 = Date.now();
  for (let i = 0; i < maxIterations; i++) {
    const active = await checkActiveBuild(engine, indexName);
    if (!active.active) return;
    let size_bytes: number | undefined;
    try {
      const rows = await engine.executeRaw<{ size: number }>(
        `SELECT pg_relation_size(c.oid) AS size FROM pg_class c WHERE c.relname = $1 LIMIT 1`,
        [indexName],
      );
      if (rows[0]) size_bytes = Number(rows[0].size);
    } catch { /* size probe optional */ }
    onProgress({ elapsed_ms: Date.now() - t0, size_bytes, pid: active.pid });
    await new Promise(r => setTimeout(r, interval));
  }
}

/**
 * Detect whether a CREATE INDEX query in pg_stat_activity is from Supabase
 * auto-maintenance (vs. our gbrain process). Used by dropAndRebuild to
 * back off when auto-maintenance is doing the rebuild for us.
 */
export function isSupabaseAutoMaintenance(active: ActiveBuildInfo): boolean {
  if (!active.active) return false;
  const appName = (active.application_name ?? '').toLowerCase();
  return appName.includes('supabase') || appName.includes('postgres-meta');
}
