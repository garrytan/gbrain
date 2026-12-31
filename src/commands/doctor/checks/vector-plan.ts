/**
 * vector_plan (#5824): EXPLAINs (no ANALYZE) the statement `searchVector`
 * would run for the active embedding column, through the same builder,
 * scoped read transaction and scan settings (PostgresEngine.explainVectorSearch),
 * and warns when an HNSW-indexed column's plan does not use its HNSW index.
 * A sequential scan there can push vector candidates past the 8 s budget, and
 * hybrid search then answers from the keyword arm alone.
 *
 * Skipped on PGLite, on columns wider than pgvector's HNSW cap (exact scan by
 * design) and below 10,000 embedded chunks (`pg_class.reltuples`; a seq scan
 * is the right plan for a small brain). The legacy guard rollback is reported
 * as configured, because a running service only picks it up on restart.
 */
import type { BrainEngine } from '../../../core/engine.ts';
import type { PostgresEngine } from '../../../core/postgres-engine.ts';
import type { ResolvedColumn } from '../../../core/types.ts';
import type { Check } from '../../doctor.ts';
import { BITS_CHUNK_INDEX_NAME, HALFVEC_CHUNK_INDEX_NAME, hnswIndexExpected, parseHalfvecChunkIndexDef, supportsHalfvec } from '../../../core/vector-index.ts';
import { readPgvectorExtensionVersion } from '../../../core/postgres-engine/session-ddl-connection.ts';
import { readContentChunksColumnDim } from '../../../core/embedding-dim-check.ts';
import { loadConfigWithEngine, type GBrainConfig } from '../../../core/config.ts';
import { tryLoadConfig } from '../../../cli/safe-config.ts';
import { resolveEmbeddingColumn } from '../../../core/search/embedding-column.ts';
import { readVectorLegacyGuard, VECTOR_LEGACY_GUARD_ENV, VECTOR_LEGACY_GUARD_KEY } from '../../../core/search/vector-legacy-guard.ts';
import { isFullCorpusHalfvecWhere, readVectorHalfvecIndex, VECTOR_HALFVEC_INDEX_ENV, VECTOR_HALFVEC_INDEX_KEY, VECTOR_HALFVEC_STATE_KEY } from '../../../core/search/vector-halfvec-index.ts';
import { rethrowCapabilityRefusal } from '../../../core/engine-capability-refusal.ts';

const NAME = 'vector_plan';
const DOCS = 'docs/guides/troubleshooting.md#hybrid-search-returns-only-keyword-hits';
export const VECTOR_PLAN_MIN_CHUNKS = 10_000;
const STALE_SAMPLE = 5_000;
const STALE_WARN = 0.05;

interface PlanNode { 'Node Type'?: string; 'Index Name'?: string; 'Relation Name'?: string; Plans?: PlanNode[] }

function planNodes(node: PlanNode | undefined, out: PlanNode[] = []): PlanNode[] {
  if (!node) return out;
  out.push(node);
  for (const child of node.Plans ?? []) planNodes(child, out);
  return out;
}

/** Scan nodes over content_chunks, e.g. `Index Scan using idx_chunks_embedding` or `Seq Scan`. */
function describeChunkScans(nodes: PlanNode[]): string[] {
  return nodes.filter(n => n['Relation Name'] === 'content_chunks')
    .map(n => n['Index Name'] ? `${n['Node Type']} using ${n['Index Name']}` : String(n['Node Type']));
}

export interface VectorPlanOpts {
  /** Active column override (tests); production resolves it from the brain config. */
  column?: ResolvedColumn;
  env?: NodeJS.ProcessEnv;
}

export async function vectorPlanCheck(engine: BrainEngine, opts: VectorPlanOpts = {}): Promise<Check> {
  if (engine.kind !== 'postgres') {
    return { name: NAME, status: 'ok', message: 'Skipped: PGLite runs vector search in-process; the plan check applies to Postgres brains.',
      details: { outcome: 'skipped', reason: 'pglite' } };
  }
  try {
    const cfg = await loadConfigWithEngine(engine, tryLoadConfig()).catch(() => tryLoadConfig());
    const guard = readVectorLegacyGuard(cfg, opts.env);
    const halfvec = readVectorHalfvecIndex(cfg, opts.env);
    const resolved = opts.column ?? resolveEmbeddingColumn(undefined, cfg ?? { engine: 'postgres' } as GBrainConfig);
    const actual = await readContentChunksColumnDim(engine, resolved.name);
    const column: ResolvedColumn = { ...resolved, dimensions: actual.dims ?? resolved.dimensions };
    const base = { column: column.name, column_type: `${column.type}(${column.dimensions})`, docs: DOCS };
    let halfvecEligible = halfvec.enabled && column.name === 'embedding' && column.type === 'vector' && hnswIndexExpected('halfvec', column.dimensions);
    if (!hnswIndexExpected(column.type, column.dimensions) && halfvecEligible) {
      const extVersion = await readPgvectorExtensionVersion(engine);
      if (!supportsHalfvec(extVersion ?? undefined)) halfvecEligible = false;
    }
    if (!hnswIndexExpected(column.type, column.dimensions) && !halfvecEligible) {
      return { name: NAME, status: 'ok', message: `Skipped: ${column.name} is ${column.type}(${column.dimensions}), wider than pgvector's HNSW cap, so vector search is an exact scan by design.`,
        details: { ...base, outcome: 'skipped', reason: 'not_indexed' } };
    }
    const embedded = await embeddedChunkEstimate(engine, column.name);
    if (embedded < VECTOR_PLAN_MIN_CHUNKS) {
      return { name: NAME, status: 'ok', message: `Skipped: about ${embedded} embedded chunk(s) in ${column.name}; below ${VECTOR_PLAN_MIN_CHUNKS} a sequential scan is the right plan.`,
        details: { ...base, outcome: 'skipped', reason: 'small_brain', embedded_chunks_estimate: embedded } };
    }

    const rawIndexes = await engine.executeRaw<{ name: string; valid: boolean; def: string; attname: string | null }>(
      `SELECT DISTINCT c.relname AS name, i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS def, a.attname AS attname
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_am am ON am.oid = c.relam
         LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) AND a.attnum > 0
        WHERE i.indrelid = to_regclass('content_chunks') AND am.amname = 'hnsw'
          AND (a.attname = $1 OR (a.attnum IS NULL AND $1 = 'embedding'))
        ORDER BY c.relname`, [column.name]);
    const columnIndexes: Array<{ name: string; valid: boolean }> = [];
    const halfvecIndexes: Array<{ name: string; valid: boolean; dims: number; fullCorpus: boolean }> = [];
    for (const row of rawIndexes) {
      if (row.attname === column.name) {
        columnIndexes.push({ name: row.name, valid: row.valid === true });
      } else if (column.name === 'embedding') {
        const parsedHv = parseHalfvecChunkIndexDef(row.def);
        if (parsedHv) {
          halfvecIndexes.push({
            name: row.name,
            valid: row.valid === true,
            dims: parsedHv.dims,
            fullCorpus: isFullCorpusHalfvecWhere(parsedHv.whereClause),
          });
        }
      }
    }
    const indexes = [...columnIndexes, ...halfvecIndexes.map(({ name, valid }) => ({ name, valid }))];
    const plan = await (engine as PostgresEngine).explainVectorSearch(new Float32Array(column.dimensions), {
      limit: 20,
      embeddingColumn: column,
      vectorLegacyGuard: guard.enabled,
      vectorHalfvecIndex: halfvec.enabled,
    });
    const scans = describeChunkScans(planNodes(plan.Plan as PlanNode));
    const usesColumnHnsw = columnIndexes.some(index => scans.some(scan => scan.endsWith(` using ${index.name}`)));
    const usesHalfvecHnsw = halfvecIndexes.some(index => scans.some(scan => scan.endsWith(` using ${index.name}`)));
    const bits = column.name === 'embedding' ? await bitsIndex(engine) : null;
    const usesBits = scans.some(scan => scan.endsWith(` using ${BITS_CHUNK_INDEX_NAME}`));
    const usesHnsw = usesColumnHnsw || usesHalfvecHnsw || usesBits;
    const stale = column.name === 'embedding' ? await staleFraction(engine, embedded) : null;
    const staleNote = stale && stale.fraction > STALE_WARN
      ? ` About ${(stale.fraction * 100).toFixed(1)}% of sampled embedded chunks have stale text; run \`gbrain embed --stale\` to re-embed them.` : '';
    const bitsNote = bits?.note ? ` ${bits.line}` : '';
    const details = { ...base, embedded_chunks_estimate: embedded, plan_scans: scans, hnsw_indexes: indexes, legacy_guard: guard,
      ...(bits ? { bits_index: bits.details } : {}),
      ...(halfvec.enabled ? { halfvec_index: halfvec, halfvec_indexes: halfvecIndexes } : {}),
      stale_fraction: stale?.fraction ?? null, stale_sampled_chunks: stale?.sampled ?? null };

    if (guard.enabled) {
      const via = guard.via === 'env' ? `${VECTOR_LEGACY_GUARD_ENV} (unset it)` : `${VECTOR_LEGACY_GUARD_KEY} (gbrain config set ${VECTOR_LEGACY_GUARD_KEY} false)`;
      return { name: NAME, status: 'warn', details: { ...details, outcome: 'legacy_guard' },
        message: `Vector legacy guard configured via ${via}; active after restarting the owning service (serve, autopilot, workers). `
          + `It restores the pre-#5824 statement, which large brains plan as ${scans.join(', ') || 'a sequential scan'}. `
          + `Legacy guard active; remove after upgrade unless it rolled back a regression, then restart the service. See ${DOCS}.${staleNote}` };
    }
    let halfvecState: string | null = null;
    if (halfvec.enabled && column.name === 'embedding') {
      try { halfvecState = await engine.getConfig(VECTOR_HALFVEC_STATE_KEY); } catch (err) { // silent-read-ok: older/restricted DB without config key
        rethrowCapabilityRefusal(err);
      }
      if (usesHalfvecHnsw) {
        return { name: NAME, status: bits?.warn ? 'warn' : 'ok', details: { ...details, outcome: bits?.warn ? 'bits_not_built' : 'ok', halfvec_state: halfvecState },
          message: `Vector search uses its halfvec HNSW index (${scans.join(', ')}) on ${column.name} (Stage-1 halfvec cosine scores ~1e-3; canonical fp32 column preserved).${bitsNote}${staleNote}` };
      }
      if (halfvecState === 'deferred_disk') {
        return { name: NAME, status: 'warn', details: { ...details, outcome: 'halfvec_deferred_disk', halfvec_state: halfvecState },
          message: `Automatic halfvec HNSW upgrade was deferred because free disk headroom is unknown, above the auto cap, or below the required safety margin; search stays on canonical fp32 (${scans.join(', ') || 'exact scan'}). `
            + `Fix: verify or free disk space on the Postgres data volume and run \`gbrain maintain --safe\` or \`gbrain embeddings halfvec build --available-disk-mb <N>\`, or opt out with \`gbrain config set ${VECTOR_HALFVEC_INDEX_KEY} false\`. See ${DOCS}.${bitsNote}${staleNote}` };
      }
      if (halfvecState === 'deferred_dsm') {
        return { name: NAME, status: 'warn', details: { ...details, outcome: 'halfvec_deferred_dsm', halfvec_state: halfvecState },
          message: `Automatic halfvec HNSW upgrade was deferred because Postgres maintenance_work_mem meets or exceeds available /dev/shm dynamic shared memory; search stays on canonical fp32 (${scans.join(', ') || 'exact scan'}). `
            + `Fix: raise /dev/shm above maintenance_work_mem (or lower maintenance_work_mem / set max_parallel_maintenance_workers = 0) and run \`gbrain maintain --safe\` or \`gbrain embeddings halfvec build --shm-mb <N>\`. See ${DOCS}.${bitsNote}${staleNote}` };
      }
      if (halfvecState === 'failed_exhausted') {
        return { name: NAME, status: 'warn', details: { ...details, outcome: 'halfvec_retry_exhausted', halfvec_state: halfvecState },
          message: `Automatic halfvec HNSW upgrade stopped after exhausting bounded retries; search stays on canonical fp32 (${scans.join(', ') || 'exact scan'}). `
            + `Fix: inspect Postgres logs, run \`gbrain embeddings halfvec status\`, and retry manually with \`gbrain embeddings halfvec build\` or opt out with \`gbrain config set ${VECTOR_HALFVEC_INDEX_KEY} false\`. See ${DOCS}.${bitsNote}${staleNote}` };
      }
      const hasInvalidHalfvec = halfvecIndexes.some(idx => !idx.valid);
      if (hasInvalidHalfvec || !hnswIndexExpected(column.type, column.dimensions) || (usesColumnHnsw && halfvec.via !== null)) {
        const via = halfvec.via === 'env' ? VECTOR_HALFVEC_INDEX_ENV : VECTOR_HALFVEC_INDEX_KEY;
        const hvReason = halfvecIndexes.length === 0
          ? `no valid ${HALFVEC_CHUNK_INDEX_NAME} expression index exists`
          : hasInvalidHalfvec
            ? `${halfvecIndexes.filter(idx => !idx.valid).map(idx => idx.name).join(', ')} is INVALID (an interrupted build)`
            : halfvecIndexes.every(idx => idx.dims !== column.dimensions)
              ? `halfvec index dimension (${halfvecIndexes.map(idx => idx.dims).join(', ')}) does not match content_chunks.embedding (${column.dimensions})`
              : 'pgvector < 0.7 or the planner preferred the fp32 index';
        return { name: NAME, status: 'warn', details: { ...details, outcome: 'halfvec_fallback', halfvec_state: halfvecState },
          message: `Halfvec vector search is enabled (${via}), but search fell back to canonical fp32 (${scans.join(', ')}): ${hvReason}. `
            + `Fix: run \`gbrain maintain --safe\` or \`gbrain embeddings halfvec build\` on the brain host, or opt out with \`gbrain config set ${VECTOR_HALFVEC_INDEX_KEY} false\`. See ${DOCS}.${bitsNote}${staleNote}` };
      }
    }
    if (bits?.note && usesHnsw) {
      return { name: NAME, status: bits.warn ? 'warn' : 'ok', details: { ...details, outcome: bits.warn ? 'bits_not_built' : 'ok' },
        message: `Vector search uses its HNSW index (${scans.join(', ')}) on ${column.name}.${bitsNote}${staleNote}` };
    }
    if (usesHnsw) {
      return { name: NAME, status: 'ok', details: { ...details, outcome: 'ok' },
        message: `Vector search uses its HNSW index (${scans.join(', ')}) on ${column.name}.${staleNote}` };
    }
    const indexState = indexes.length === 0
      ? `no HNSW index exists on content_chunks.${column.name}; create it on the brain host: CREATE INDEX CONCURRENTLY idx_chunks_${column.name} ON content_chunks USING hnsw (${column.name} ${column.type}_cosine_ops)`
      : indexes.every(index => !index.valid)
        ? `${indexes.map(index => index.name).join(', ')} is INVALID (an interrupted build); rebuild it on the brain host: REINDEX INDEX CONCURRENTLY ${indexes[0].name}`
        : `${indexes.filter(index => index.valid).map(index => index.name).join(', ')} exists and is valid`;
    return { name: NAME, status: 'warn', details: { ...details, outcome: 'index_unused' },
      message: `Vector search plan does not use the HNSW index on content_chunks.${column.name}: the planner chose ${scans.join(', ') || 'a non-index plan'}. `
        + `Risk: vector candidates may hit the 8 s budget on large brains, and hybrid search then returns keyword-only results (vector_candidates_incomplete). `
        + `Index: ${indexState}. Fix: upgrade gbrain on the brain host (gbrain upgrade) and rerun gbrain doctor; `
        + `if this started right after an upgrade, roll back with ${VECTOR_LEGACY_GUARD_KEY} and report it on #5824. See ${DOCS}.${staleNote}` };
  } catch (error) {
    return { name: NAME, status: 'warn', message: `Vector plan could not be inspected: ${error instanceof Error ? error.message : String(error)}. Health is unknown.`,
      details: { health: 'unknown', docs: DOCS } };
  }
}

/** What doctor says about the sign-bit index: nothing on a brain that has none and needs none. */
async function bitsIndex(engine: BrainEngine): Promise<{ line: string; note: boolean; warn: boolean; details: Record<string, unknown> } | null> {
  const { advanceBitsIndexBuild, bitsStatusLine, readBitsIndexStatus } = await import('../../../core/postgres-engine/vector-bits-build.ts');
  const status = await readBitsIndexStatus(engine);
  if (status.index === 'absent' && !status.enabled) return null;
  if (status.index === 'ready' || status.index === 'building') return { line: bitsStatusLine(status), note: true, warn: false, details: { ...status } };
  const next = await advanceBitsIndexBuild(engine, { dryRun: true });
  if (next.status === 'would_build') return { line: `${bitsStatusLine(status)} GBrain builds it in the background; to build it now: gbrain embeddings bits build.`, note: true, warn: false, details: { ...status } };
  if (next.reason === 'below_size_threshold' || next.reason === 'cache_capacity_unknown') return null;
  const why = next.reason === 'transaction_pooler_unsupported' ? 'transaction_pooler_unsupported: a build needs a direct Postgres connection, so set GBRAIN_DIRECT_DATABASE_URL' : next.reason;
  return { line: `${bitsStatusLine(status)} It isn't being built (${why}).`, note: true, warn: ['retry_exhausted', 'insufficient_disk', 'disk_unknown', 'transaction_pooler_unsupported'].includes(next.reason ?? ''), details: { ...status, blocked: next.reason } };
}

/** Embedded rows from planner statistics; a never-analyzed table falls back to a count bounded at the threshold. */
async function embeddedChunkEstimate(engine: BrainEngine, column: string): Promise<number> {
  const [stats] = await engine.executeRaw<{ reltuples: number; null_frac: number | null }>(
    `SELECT c.reltuples::float8 AS reltuples, s.null_frac::float8 AS null_frac
       FROM pg_class c
       LEFT JOIN pg_stats s ON s.schemaname = 'public' AND s.tablename = 'content_chunks' AND s.attname = $1
      WHERE c.oid = to_regclass('content_chunks')`, [column]);
  if (stats && stats.reltuples >= 0 && stats.null_frac !== null) return Math.round(stats.reltuples * (1 - stats.null_frac));
  const [bounded] = await engine.executeRaw<{ n: number }>(
    `SELECT count(*)::int AS n FROM (SELECT 1 FROM content_chunks WHERE "${column.replaceAll('"', '""')}" IS NOT NULL LIMIT ${VECTOR_PLAN_MIN_CHUNKS}) bounded`);
  return Number(bounded?.n ?? 0);
}

/** Share of embedded chunks whose text changed after embedding, from a page sample of about 5,000 rows. */
async function staleFraction(engine: BrainEngine, embedded: number): Promise<{ fraction: number; sampled: number } | null> {
  const percent = Math.min(100, Math.max(0.01, (STALE_SAMPLE * 2 * 100) / Math.max(embedded, 1)));
  const [row] = await engine.executeRaw<{ sampled: number; stale: number }>(
    `SELECT count(*)::int AS sampled,
            (count(*) FILTER (WHERE embedded_text_hash IS NOT NULL AND embedded_text_hash <> md5(chunk_text)))::int AS stale
       FROM (SELECT embedded_text_hash, chunk_text FROM content_chunks TABLESAMPLE SYSTEM (${percent.toFixed(4)})
              WHERE embedding IS NOT NULL LIMIT ${STALE_SAMPLE}) sampled`);
  if (!row || !row.sampled) return null;
  return { fraction: row.stale / row.sampled, sampled: row.sampled };
}
