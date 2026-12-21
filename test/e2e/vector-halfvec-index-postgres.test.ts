/**
 * HALFVEC-289839 real Postgres E2E proof:
 * 1. Real PG catalog round-trip (pg_get_indexdef / pg_indexes) for parseDeferredAnnIndexes & deferredAnnHnswTarget
 * 2. Stage-1 halfvec EXPLAIN plan proof + bounded Stage-2 exact fp32 rerank tie-flip proof + peak disk measurement
 * 3. Security/visibility/source-isolation/soft-delete/archived/stale-hash/filter/RLS/supersession parity
 * 4. Recovery after interruption at every material lifecycle transition (INVALID halfvec, INVALID fp32 restore,
 *    --drop-fp32-index -> --restore-fp32-index rollback, reindex --vectors, runSchemaTransition + deferred rebuild)
 * 5. #12952 outcome-telemetry enum invariance
 *
 * Runs in a dedicated 64-dim database created on the E2E server and dropped in afterAll.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from '#postgres';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import {
  HALFVEC_CHUNK_INDEX_NAME,
  dropZombieIndexes,
  parseHalfvecChunkIndexDef,
} from '../../src/core/vector-index.ts';
import {
  annIndexValidity,
  buildDeferredAnnIndexes,
  deferredAnnHnswTarget,
  parseDeferredAnnIndexes,
  type DeferredAnnIndex,
} from '../../src/core/embedding-ann-build.ts';
import {
  buildHalfvecChunkIndex,
  dropHalfvecChunkIndex,
  inspectHalfvecChunkIndexState,
} from '../../src/core/vector-halfvec-lifecycle.ts';
import {
  _resetVectorHalfvecIndexForTests,
  invalidateHalfvecCatalogCache,
} from '../../src/core/search/vector-halfvec-index.ts';
import { runSchemaTransition } from '../../src/core/embedding-migration.ts';
import { runReindexVectors } from '../../src/commands/reindex-vectors.ts';
import { vectorPlanCheck } from '../../src/commands/doctor/checks/vector-plan.ts';
import { embeddingColumnRegistryEntry } from '../../src/commands/doctor/checks/embedding-health.ts';
import { withSearchOutcome, withSearchOutcomeObserver, type SearchOutcomeRecord } from '../../src/core/search/outcome-telemetry.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { hasDatabase } from './helpers.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';

const DIM = 256;
const MODEL = 'openai:text-embedding-3-small';
const PAGES = 3_000;
const column = { name: 'embedding', type: 'vector' as const, dimensions: DIM, embeddingModel: MODEL };

const adminUrl = process.env.GBRAIN_PGBOUNCER_DIRECT_URL ?? process.env.DATABASE_URL ?? '';
const dbName = `gbrain_test_halfvec_${randomUUID().replaceAll('-', '')}`;
const rlsRole = `gbrain_hv_rls_${randomUUID().replaceAll('-', '').slice(0, 12)}`;

let admin: ReturnType<typeof postgres> | undefined;
let seedEngine: PostgresEngine;
let rlsEngine: PostgresEngine;

function dbUrlFor(name: string, auth?: { user: string; password: string }): string {
  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  if (auth) { u.username = auth.user; u.password = auth.password; }
  return u.toString();
}

function planText(plan: unknown): string {
  return JSON.stringify(plan);
}

function unitVec(coords: Record<number, number>): Float32Array {
  const v = new Float32Array(DIM);
  for (const [idx, val] of Object.entries(coords)) v[Number(idx)] = val;
  let norm = 0;
  for (let i = 0; i < DIM; i++) norm += v[i]! * v[i]!;
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < DIM; i++) v[i] = v[i]! / norm;
  return v;
}

function toPgVec(v: Float32Array): string {
  return '[' + Array.from(v).join(',') + ']';
}

(hasDatabase() ? describe : describe.skip)('HALFVEC-289839 opt-in Postgres halfvec expression HNSW', () => {
  // Genuine IEEE-754 fp16 rounding reversal (verified directly in Postgres):
  // fp32WinnerVec is strictly closer in fp32 (~5.7e-5 margin), while fp16WinnerVec is strictly closer in halfvec (~4.0e-5 margin).
  const tieQuery = unitVec({ 0: 0.9, 1: 0.43589, 2: 0.1 });
  const fp32WinnerVec = unitVec({ 0: 0.50004, 1: 0.866, 2: 0.00005 });
  const fp16WinnerVec = unitVec({ 0: 0.49984, 1: 0.866, 2: 0.00045 });

  async function ensureHalfvecIndexReady(): Promise<void> {
    const st = await inspectHalfvecChunkIndexState(seedEngine);
    if (!st.halfvec_ready_for_search) await buildHalfvecChunkIndex(seedEngine);
  }

  beforeAll(async () => {
    assertSafeE2eDatabaseUrl(adminUrl);
    assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
    admin = postgres(adminUrl, { max: 1, prepare: false });
    await admin.unsafe(`CREATE DATABASE ${dbName}`);
    for (const [name, value] of [['random_page_cost', '4'], ['seq_page_cost', '1'], ['cpu_tuple_cost', '0.01'], ['cpu_index_tuple_cost', '0.005'],
      ['cpu_operator_cost', '0.0025'], ['effective_cache_size', "'4GB'"], ['jit', 'off'], ['max_parallel_maintenance_workers', '0']]) {
      await admin.unsafe(`ALTER DATABASE ${dbName} SET ${name} = ${value}`);
    }
    configureGateway({ embedding_model: MODEL, embedding_dimensions: DIM, env: {} });

    seedEngine = new PostgresEngine();
    await seedEngine.connect({ engine: 'postgres', database_url: dbUrlFor(dbName), poolSize: 2 });
    await seedEngine.initSchema();
    await seedEngine.setConfig('embedding_model', MODEL);
    await seedEngine.setConfig('embedding_dimensions', String(DIM));
    await seedEngine.executeRaw('DROP INDEX IF EXISTS idx_chunks_embedding');

    // Seed background corpus: 3,000 pages x 4 chunks = 12,000 chunks (> VECTOR_PLAN_MIN_CHUNKS)
    await seedEngine.executeRaw(`INSERT INTO sources (id, name, local_path, archived)
      VALUES ('other-source', 'Other Source', '/tmp/other', false),
             ('archived-source', 'Archived Source', '/tmp/archived', true)
      ON CONFLICT (id) DO NOTHING`);

    await seedEngine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
      SELECT 'bg/page-' || i, 'default', 'note', 'Background ' || i, 'body ' || i,
        '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4
      FROM generate_series(1, ${PAGES}) i`);

    await seedEngine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, model, embedded_text_hash, embedding)
      SELECT p.id, c, 'bg text ' || p.id || '-' || c, 'compiled_truth', '${MODEL}',
        md5('bg text ' || p.id || '-' || c), e.v
      FROM pages p
      CROSS JOIN generate_series(0, 3) c
      CROSS JOIN LATERAL (
        SELECT array_agg((random()::real - 0.5) ORDER BY d)::vector AS v
        FROM generate_series(1, ${DIM}) d
        WHERE p.id > 0 AND c >= 0
      ) e
      WHERE p.slug LIKE 'bg/page-%'`);

    // Seed controlled tie-flip pair & security/visibility/filter/supersession test pages near tieQuery
    const specials: Array<{
      slug: string;
      source_id: string;
      type: string;
      frontmatter?: Record<string, unknown>;
      deleted?: boolean;
      staleHash?: boolean;
      effectiveDate?: string;
      chunkSource?: string;
      language?: string;
      vec: Float32Array;
    }> = [
      { slug: 'hv/tie-fp32-wins', source_id: 'default', type: 'note', vec: fp32WinnerVec },
      { slug: 'hv/tie-fp16-wins', source_id: 'default', type: 'note', vec: fp16WinnerVec },
      { slug: 'hv/private-secret', source_id: 'default', type: 'note', frontmatter: { visibility: 'private' }, vec: tieQuery },
      { slug: 'hv/other-source-hit', source_id: 'other-source', type: 'note', vec: tieQuery },
      { slug: 'hv/soft-deleted', source_id: 'default', type: 'note', deleted: true, vec: tieQuery },
      { slug: 'hv/archived-source-hit', source_id: 'archived-source', type: 'note', vec: tieQuery },
      { slug: 'hv/stale-chunk', source_id: 'default', type: 'note', staleHash: true, vec: tieQuery },
      { slug: 'hv/meeting-filtered', source_id: 'default', type: 'meeting', effectiveDate: '2026-06-15T00:00:00Z', language: 'typescript', vec: unitVec({ 0: 0.70, 1: 0.70, 3: 0.14 }) },
      { slug: 'hv/superseded-old', source_id: 'default', type: 'note', vec: unitVec({ 0: 0.69, 1: 0.69, 3: 0.21 }) },
      { slug: 'hv/superseding-new', source_id: 'default', type: 'note', vec: unitVec({ 0: 0.68, 1: 0.68, 3: 0.27 }) },
    ];

    for (const sp of specials) {
      const text = `special text for ${sp.slug}`;
      const hash = sp.staleHash ? '0000000000000000000000000000dead' : null;
      const [page] = await seedEngine.executeRaw<{ id: number }>(
        `INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, deleted_at, effective_date, knowledge_revision, text_projection_revision, chunker_version)
         VALUES ($1, $2, $3, $4, $5, $6::text::jsonb, CASE WHEN $7 THEN NOW() ELSE NULL END, $8::timestamptz,
                 '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4)
         RETURNING id`,
        [sp.slug, sp.source_id, sp.type, sp.slug, text, JSON.stringify(sp.frontmatter ?? {}), Boolean(sp.deleted), sp.effectiveDate ?? null],
      );
      await seedEngine.executeRaw(
        `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, language, model, embedded_text_hash, embedding)
         VALUES ($1, 0, $2, $3, $4, $5, COALESCE($6, md5($2)), $7::text::vector)`,
        [page!.id, text, sp.chunkSource ?? 'compiled_truth', sp.language ?? null, MODEL, hash, toPgVec(sp.vec)],
      );
    }

    // Add supersedes link: hv/superseding-new supersedes hv/superseded-old
    await seedEngine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source)
      SELECT pnew.id, pold.id, 'supersedes', 'manual'
      FROM pages pnew, pages pold
      WHERE pnew.slug = 'hv/superseding-new' AND pold.slug = 'hv/superseded-old'`);

    await seedEngine.executeRaw('CREATE INDEX idx_chunks_embedding ON content_chunks USING hnsw (embedding vector_cosine_ops)');
    await seedEngine.executeRaw('ANALYZE pages');
    await seedEngine.executeRaw('ANALYZE content_chunks');
    await seedEngine.executeRaw('ANALYZE sources');

    // Create a non-superuser role with RLS enabled on pages to verify RLS + halfvec parity
    const rlsPass = 'hv_rls_pass_123';
    await seedEngine.executeRaw(`CREATE ROLE ${rlsRole} LOGIN PASSWORD '${rlsPass}'`);
    await seedEngine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${rlsRole}`);
    await seedEngine.executeRaw(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${rlsRole}`);
    await seedEngine.executeRaw(`ALTER TABLE pages ENABLE ROW LEVEL SECURITY`);
    await seedEngine.executeRaw(`CREATE POLICY hv_rls_default_only ON pages FOR SELECT TO ${rlsRole} USING (source_id = 'default')`);

    rlsEngine = new PostgresEngine();
    await rlsEngine.connect({ engine: 'postgres', database_url: dbUrlFor(dbName, { user: rlsRole, password: rlsPass }), poolSize: 1 });
  }, 180_000);

  afterEach(() => {
    _resetVectorHalfvecIndexForTests();
  });

  afterAll(async () => {
    resetGateway();
    await rlsEngine?.disconnect().catch(() => {});
    await seedEngine?.disconnect().catch(() => {});
    if (admin) {
      await admin.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]).catch(() => {});
      await admin.unsafe(`DROP DATABASE IF EXISTS ${dbName}`).catch(() => {});
      await admin.unsafe(`DROP ROLE IF EXISTS ${rlsRole}`).catch(() => {});
      await admin.end().catch(() => {});
    }
  }, 60_000);

  test('1. real PG catalog round-trip (pg_get_indexdef & pg_indexes) parses and rebuilds halfvec expression index', async () => {
    await seedEngine.executeRaw(
      `CREATE INDEX idx_chunks_embedding_hv ON content_chunks USING hnsw ((embedding::halfvec(${DIM})) halfvec_cosine_ops) WITH (m = 16, ef_construction = 64)`,
    );
    try {
      const [cat] = await seedEngine.executeRaw<{ indexdef: string; pg_def: string }>(
        `SELECT p.indexdef, pg_get_indexdef(c.oid) AS pg_def
           FROM pg_indexes p JOIN pg_class c ON c.relname = p.indexname
          WHERE p.indexname = 'idx_chunks_embedding_hv'`,
      );
      expect(cat).toBeDefined();
      const parsedFromPgIndexes = parseDeferredAnnIndexes([{ name: 'idx_chunks_embedding_hv', def: cat!.indexdef }]);
      const parsedFromGetIndexdef = parseDeferredAnnIndexes([{ name: 'idx_chunks_embedding_hv', def: cat!.pg_def }]);
      expect(parsedFromPgIndexes.length).toBe(1);
      expect(parsedFromGetIndexdef.length).toBe(1);
      expect(parsedFromGetIndexdef[0]!.recipe).toBe('chunks_embedding_halfvec');
      expect(parsedFromGetIndexdef[0]!.dims).toBe(DIM);
      expect(deferredAnnHnswTarget(cat!.pg_def)).toEqual({ table: 'content_chunks', column: 'embedding' });

      // Drop and rebuild strictly via buildDeferredAnnIndexes
      await seedEngine.executeRaw('DROP INDEX idx_chunks_embedding_hv');
      expect(await annIndexValidity(seedEngine, 'idx_chunks_embedding_hv')).toBeNull();
      let pending: DeferredAnnIndex[] = parsedFromGetIndexdef;
      const res = await buildDeferredAnnIndexes(seedEngine, {
        targetDims: DIM,
        readPending: async () => pending,
        writePending: async next => { pending = next; },
        log: () => {},
      });
      expect(res.built).toEqual(['idx_chunks_embedding_hv']);
      expect(pending).toEqual([]);
      expect(await annIndexValidity(seedEngine, 'idx_chunks_embedding_hv')).toBe(true);
    } finally {
      await seedEngine.executeRaw('DROP INDEX IF EXISTS idx_chunks_embedding_hv');
    }
  }, 90_000);

  test('2. Stage-1 halfvec EXPLAIN plan, bounded fp32 rerank tie-flip, canonical fp32 preservation & peak disk accounting', async () => {
    // First confirm our tie pair actually flips between halfvec and fp32 in PostgreSQL itself
    const [tieCheck] = await seedEngine.executeRaw<{
      fp32_win_dist: number;
      fp16_win_dist: number;
      hv_fp32_win_dist: number;
      hv_fp16_win_dist: number;
    }>(
      `SELECT
         ($1::text::vector <=> $3::text::vector) AS fp32_win_dist,
         ($2::text::vector <=> $3::text::vector) AS fp16_win_dist,
         ($1::text::halfvec(${DIM}) <=> $3::text::halfvec(${DIM})) AS hv_fp32_win_dist,
         ($2::text::halfvec(${DIM}) <=> $3::text::halfvec(${DIM})) AS hv_fp16_win_dist`,
      [toPgVec(fp32WinnerVec), toPgVec(fp16WinnerVec), toPgVec(tieQuery)],
    );
    expect(tieCheck!.fp32_win_dist).toBeLessThan(tieCheck!.fp16_win_dist);
    expect(tieCheck!.hv_fp16_win_dist).toBeLessThan(tieCheck!.hv_fp32_win_dist);

    // Default OFF baseline: uses idx_chunks_embedding
    const offPlan = await seedEngine.explainVectorSearch(tieQuery, { limit: 10, embeddingColumn: column, vectorHalfvecIndex: false });
    expect(planText(offPlan)).toContain('"Index Name":"idx_chunks_embedding"');
    expect(planText(offPlan)).not.toContain(HALFVEC_CHUNK_INDEX_NAME);

    // Dry-run build reports estimates without mutating catalogs
    const dry = await buildHalfvecChunkIndex(seedEngine, { dryRun: true });
    expect(dry.dry_run).toBe(true);
    expect(dry.built).toBe(false);
    expect(dry.status.halfvec_index).toBeNull();
    expect(dry.status.fp32_index?.valid).toBe(true);
    expect((dry.status.estimated_peak_temp_bytes ?? 0)).toBeGreaterThan(0);

    // Measure actual peak disk & temp_bytes across CONCURRENTLY build (coexistence of both indexes)
    const [tempBefore] = await seedEngine.executeRaw<{ temp_bytes: string | number }>(
      `SELECT temp_bytes FROM pg_stat_database WHERE datname = current_database()`,
    );
    const buildRes = await buildHalfvecChunkIndex(seedEngine);
    const [tempAfter] = await seedEngine.executeRaw<{ temp_bytes: string | number }>(
      `SELECT temp_bytes FROM pg_stat_database WHERE datname = current_database()`,
    );
    expect(buildRes.built).toBe(true);
    expect(buildRes.status.halfvec_ready_for_search).toBe(true);
    expect(buildRes.status.column_type).toBe('vector');
    expect(buildRes.status.column_dims).toBe(DIM);
    const fp32Bytes = buildRes.status.fp32_index!.bytes;
    const hvBytes = buildRes.status.halfvec_index!.bytes;
    const coexistenceBytes = fp32Bytes + hvBytes;
    const buildTempBytes = Number(tempAfter!.temp_bytes) - Number(tempBefore!.temp_bytes);
    expect(hvBytes).toBeGreaterThan(0);
    expect(hvBytes).toBeLessThan(fp32Bytes);
    expect(coexistenceBytes).toBeGreaterThan(fp32Bytes);
    expect(buildTempBytes).toBeGreaterThanOrEqual(0);

    // Opt-in ON: Stage 1 uses idx_chunks_embedding_halfvec (index walk AND joined type-filtered path)
    const onPlan = await seedEngine.explainVectorSearch(tieQuery, { limit: 10, embeddingColumn: column, vectorHalfvecIndex: true });
    expect(planText(onPlan)).toContain(`"Index Name":"${HALFVEC_CHUNK_INDEX_NAME}"`);

    const onJoinedPlan = await seedEngine.explainVectorSearch(tieQuery, { limit: 10, type: 'note', embeddingColumn: column, vectorHalfvecIndex: true });
    expect(planText(onJoinedPlan)).toContain(`"Index Name":"${HALFVEC_CHUNK_INDEX_NAME}"`);

    // Default OFF still uses idx_chunks_embedding even while halfvec index exists
    const offStillPlan = await seedEngine.explainVectorSearch(tieQuery, { limit: 10, embeddingColumn: column, vectorHalfvecIndex: false });
    expect(planText(offStillPlan)).toContain('"Index Name":"idx_chunks_embedding"');

    // Bounded exact fp32 rerank returns exact fp32 ordering on tie pair and exact fp32 scores
    const fp32Hits = await seedEngine.searchVector(tieQuery, { limit: 10, embeddingColumn: column, sourceId: 'default', excludePrivate: true, vectorHalfvecIndex: false });
    const hvHits = await seedEngine.searchVector(tieQuery, { limit: 10, embeddingColumn: column, sourceId: 'default', excludePrivate: true, vectorHalfvecIndex: true, vectorHalfvecRerankLimit: 100 });
    const fp32Slugs = fp32Hits.map(r => r.slug);
    const hvSlugs = hvHits.map(r => r.slug);
    expect(hvSlugs.indexOf('hv/tie-fp32-wins')).toBeGreaterThanOrEqual(0);
    expect(hvSlugs.indexOf('hv/tie-fp16-wins')).toBeGreaterThanOrEqual(0);
    expect(hvSlugs.indexOf('hv/tie-fp32-wins')).toBeLessThan(hvSlugs.indexOf('hv/tie-fp16-wins'));
    expect(hvSlugs.slice(0, 5)).toEqual(fp32Slugs.slice(0, 5));

    // Exact fp32 score parity for top reranked hit
    const fp32Top = fp32Hits.find(r => r.slug === 'hv/tie-fp32-wins')!;
    const hvTop = hvHits.find(r => r.slug === 'hv/tie-fp32-wins')!;
    expect(Math.abs(hvTop.score - fp32Top.score)).toBeLessThan(1e-6);

    // Doctor vector_plan confirms halfvec index usage when opted in
    const docOn = await vectorPlanCheck(seedEngine, { column, env: { GBRAIN_VECTOR_HALFVEC_INDEX: 'true' } });
    expect(docOn.status).toBe('ok');
    expect(docOn.message).toContain(HALFVEC_CHUNK_INDEX_NAME);
  }, 120_000);

  test('3. security, visibility, source isolation, deletion, stale-hash, filters, RLS & supersession parity', async () => {
    await ensureHalfvecIndexReady();
    const activePlan = await seedEngine.explainVectorSearch(tieQuery, { limit: 10, embeddingColumn: column, vectorHalfvecIndex: true });
    expect(planText(activePlan)).toContain(`"Index Name":"${HALFVEC_CHUNK_INDEX_NAME}"`);
    const common = { limit: 20, embeddingColumn: column };

    // remote=true / excludePrivate + source isolation: private, other-source, soft-deleted, archived, stale MUST NEVER leak
    const offSec = await seedEngine.searchVector(tieQuery, { ...common, excludePrivate: true, sourceId: 'default', vectorHalfvecIndex: false });
    const onSec = await seedEngine.searchVector(tieQuery, { ...common, excludePrivate: true, sourceId: 'default', vectorHalfvecIndex: true });
    const forbidden = ['hv/private-secret', 'hv/other-source-hit', 'hv/soft-deleted', 'hv/archived-source-hit', 'hv/stale-chunk'];
    expect(offSec.filter(r => forbidden.includes(r.slug)).map(r => r.slug)).toEqual([]);
    expect(onSec.filter(r => forbidden.includes(r.slug)).map(r => r.slug)).toEqual([]);
    // Top semantic cluster (all 5 non-forbidden hv/* hits) must match identically in order
    expect(onSec.slice(0, 5).map(r => r.slug)).toEqual(offSec.slice(0, 5).map(r => r.slug));
    expect(onSec.slice(0, 5).map(r => r.slug)).toContain('hv/tie-fp32-wins');
    expect(onSec.slice(0, 5).map(r => r.slug)).toContain('hv/superseded-old');

    // Type + date + language filter parity (joined halfvec path)
    const offFilt = await seedEngine.searchVector(tieQuery, {
      ...common, type: 'meeting', afterDate: '2026-06-01T00:00:00Z', language: 'typescript', excludePrivate: true, vectorHalfvecIndex: false,
    });
    const onFilt = await seedEngine.searchVector(tieQuery, {
      ...common, type: 'meeting', afterDate: '2026-06-01T00:00:00Z', language: 'typescript', excludePrivate: true, vectorHalfvecIndex: true,
    });
    expect(onFilt.map(r => r.slug)).toEqual(['hv/meeting-filtered']);
    expect(onFilt.map(r => r.slug)).toEqual(offFilt.map(r => r.slug));

    // RLS role parity: rlsEngine can only see source_id = 'default'
    const rlsOff = await rlsEngine.searchVector(tieQuery, { ...common, excludePrivate: true, vectorHalfvecIndex: false });
    const rlsOn = await rlsEngine.searchVector(tieQuery, { ...common, excludePrivate: true, vectorHalfvecIndex: true });
    expect(rlsOn.some(r => r.slug === 'hv/other-source-hit')).toBe(false);
    expect(rlsOn.some(r => r.slug === 'hv/private-secret')).toBe(false);
    expect(rlsOn.slice(0, 5).map(r => r.slug)).toEqual(rlsOff.slice(0, 5).map(r => r.slug));

    // Supersession metadata read parity over halfvec-returned page IDs
    const oldHit = onSec.find(r => r.slug === 'hv/superseded-old');
    expect(oldHit).toBeDefined();
    expect(await seedEngine.hasSupersedeEdges()).toBe(true);
    const supMap = await seedEngine.supersedingPageSlugs([oldHit!.page_id]);
    expect(supMap.get(oldHit!.page_id)).toBe('hv/superseding-new');

    // #12952 telemetry enum invariance: identical outcome, attempt kinds, and arm statuses
    const obsCtx = { engine: seedEngine, config: {}, remote: false } as unknown as OperationContext;
    const recOff: SearchOutcomeRecord[] = [];
    await withSearchOutcomeObserver(r => recOff.push(r), () =>
      withSearchOutcome('search', obsCtx, { source_id: 'default' }, () =>
        seedEngine.searchVector(tieQuery, { ...common, excludePrivate: true, sourceId: 'default', vectorHalfvecIndex: false }),
      ),
    );
    const recOn: SearchOutcomeRecord[] = [];
    await withSearchOutcomeObserver(r => recOn.push(r), () =>
      withSearchOutcome('search', obsCtx, { source_id: 'default' }, () =>
        seedEngine.searchVector(tieQuery, { ...common, excludePrivate: true, sourceId: 'default', vectorHalfvecIndex: true }),
      ),
    );
    expect(recOff.length).toBe(1);
    expect(recOn.length).toBe(1);
    expect(recOn[0]!.outcome).toBe(recOff[0]!.outcome);
    expect(recOn[0]!.attempts).toEqual(recOff[0]!.attempts);
    expect(recOn[0]!.arm_statuses).toEqual(recOff[0]!.arm_statuses);
  }, 120_000);

  test('4. interruption recovery, schema-replay preservation, reindex --vectors, 3072d rollback safety & schema migration', async () => {
    await ensureHalfvecIndexReady();
    // Transition A: interrupted halfvec build (INVALID) -> silent fallback to fp32 + doctor warn -> recovery
    await seedEngine.executeRaw(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${HALFVEC_CHUNK_INDEX_NAME}'::regclass`);
    invalidateHalfvecCatalogCache(seedEngine);

    const fallbackPlan = await seedEngine.explainVectorSearch(tieQuery, { limit: 10, embeddingColumn: column, vectorHalfvecIndex: true });
    expect(planText(fallbackPlan)).toContain('"Index Name":"idx_chunks_embedding"');
    const docWarn = await vectorPlanCheck(seedEngine, { column, env: { GBRAIN_VECTOR_HALFVEC_INDEX: 'true' } });
    expect(docWarn.status).toBe('warn');
    expect((docWarn.details as Record<string, unknown>)?.outcome).toBe('halfvec_fallback');

    // dropZombieIndexes sweeps invalid halfvec index cleanly, then rebuild succeeds
    const swept = await dropZombieIndexes(seedEngine, ['content_chunks']);
    expect(swept.dropped).toContain(HALFVEC_CHUNK_INDEX_NAME);
    const rebuiltA = await buildHalfvecChunkIndex(seedEngine);
    expect(rebuiltA.built).toBe(true);
    expect(rebuiltA.status.halfvec_ready_for_search).toBe(true);

    // Transition B: reindex --vectors discovers and rebuilds BOTH fp32 and halfvec expression indexes
    const reindexDry = await runReindexVectors(seedEngine, ['--dry-run', '--json']);
    expect(reindexDry.indexes.map(i => i.index)).toContain('idx_chunks_embedding');
    expect(reindexDry.indexes.map(i => i.index)).toContain(HALFVEC_CHUNK_INDEX_NAME);
    const reindexRun = await runReindexVectors(seedEngine, ['--json']);
    expect(reindexRun.rebuilt).toBeGreaterThanOrEqual(2);
    expect(await annIndexValidity(seedEngine, HALFVEC_CHUNK_INDEX_NAME)).toBe(true);

    // Transition C: --drop-fp32-index reclaims fp32 HNSW -> interrupted fp32 restore -> --restore-fp32-index rollback
    const reclaim = await buildHalfvecChunkIndex(seedEngine, { dropFp32Index: true });
    expect(reclaim.dropped_fp32_index).toBe(true);
    expect(reclaim.status.fp32_index).toBeNull();
    expect(reclaim.status.halfvec_ready_for_search).toBe(true);

    const onlyHvPlan = await seedEngine.explainVectorSearch(tieQuery, { limit: 10, embeddingColumn: column, vectorHalfvecIndex: true });
    expect(planText(onlyHvPlan)).toContain(`"Index Name":"${HALFVEC_CHUNK_INDEX_NAME}"`);

    // Mandatory COO proof #1: forced/normal schema replay at <=2000d retains halfvec-only state
    // (does NOT recreate idx_chunks_embedding with a blocking CREATE INDEX) and doctor embedding_columns stays clean.
    await seedEngine.initSchema({ forceReplay: true });
    expect(await annIndexValidity(seedEngine, 'idx_chunks_embedding')).toBeNull();
    expect(await annIndexValidity(seedEngine, HALFVEC_CHUNK_INDEX_NAME)).toBe(true);
    const colChecks = await embeddingColumnRegistryEntry.run({ engine: seedEngine, progress: { heartbeat: () => {} } } as never);
    expect(Array.isArray(colChecks)).toBe(true);
    if (Array.isArray(colChecks)) {
      expect(colChecks.every(c => !c.message.includes('no HNSW index'))).toBe(true);
    }

    // Simulate interrupted fp32 restore (INVALID idx_chunks_embedding) -> rollback cleans & restores valid fp32 FIRST
    await seedEngine.executeRaw('CREATE INDEX idx_chunks_embedding ON content_chunks USING hnsw (embedding vector_cosine_ops)');
    await seedEngine.executeRaw("UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'idx_chunks_embedding'::regclass");
    const rolledBack = await dropHalfvecChunkIndex(seedEngine, { restoreFp32Index: true });
    expect(rolledBack.restored_fp32_index).toBe(true);
    expect(rolledBack.dropped_halfvec_index).toBe(true);
    expect(rolledBack.status.fp32_index?.valid).toBe(true);
    expect(rolledBack.status.halfvec_index).toBeNull();

    // Clean opt-out state: doctor vector_plan with flag OFF is ok on idx_chunks_embedding
    const docOptOut = await vectorPlanCheck(seedEngine, { column, env: { GBRAIN_VECTOR_HALFVEC_INDEX: undefined } });
    expect(docOptOut.status).toBe('ok');
    expect(docOptOut.message).toContain('idx_chunks_embedding');

    // Transition D: runSchemaTransition (256 -> 128) rewrites halfvec recipe to 128d + interrupted deferred build resumes
    // Clear the test-only soft-deleted & archived rows so retained-vector safety check permits schema transition
    await seedEngine.executeRaw("DELETE FROM content_chunks WHERE page_id IN (SELECT id FROM pages WHERE slug IN ('hv/soft-deleted', 'hv/archived-source-hit'))");
    await seedEngine.executeRaw("DELETE FROM pages WHERE slug IN ('hv/soft-deleted', 'hv/archived-source-hit')");
    await buildHalfvecChunkIndex(seedEngine);
    const deferred = await runSchemaTransition(seedEngine, 128);
    const hvDeferred = deferred.find(d => d.name === HALFVEC_CHUNK_INDEX_NAME);
    expect(hvDeferred).toBeDefined();
    expect(hvDeferred!.recipe).toBe('chunks_embedding_halfvec');
    expect(hvDeferred!.dims).toBe(128);

    // Simulate an interrupted deferred CONCURRENTLY build (INVALID remnant), then resume buildDeferredAnnIndexes
    await seedEngine.executeRaw(`CREATE INDEX ${HALFVEC_CHUNK_INDEX_NAME} ON content_chunks USING hnsw (((embedding)::halfvec(128)) halfvec_cosine_ops)`);
    await seedEngine.executeRaw(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${HALFVEC_CHUNK_INDEX_NAME}'::regclass`);
    let pending = deferred;
    const resumed = await buildDeferredAnnIndexes(seedEngine, {
      targetDims: 128,
      readPending: async () => pending,
      writePending: async next => { pending = next; },
      log: () => {},
    });
    expect(resumed.built).toContain(HALFVEC_CHUNK_INDEX_NAME);
    expect(pending).toEqual([]);
    const postMigrate = await inspectHalfvecChunkIndexState(seedEngine);
    expect(postMigrate.column_dims).toBe(128);
    expect(postMigrate.halfvec_index?.valid).toBe(true);
    expect(postMigrate.halfvec_index?.dims).toBe(128);
    expect(parseHalfvecChunkIndexDef(postMigrate.halfvec_index!.def)?.dims).toBe(128);

    // Mandatory COO proof #2: 3072d rollback safety on real Postgres —
    // drop --restore-fp32-index refuses BEFORE dropping anything and keeps idx_chunks_embedding_halfvec valid.
    const deferred3072 = await runSchemaTransition(seedEngine, 3072);
    expect(deferred3072.some(d => d.name === 'idx_chunks_embedding')).toBe(false);
    expect(deferred3072.some(d => d.name === HALFVEC_CHUNK_INDEX_NAME && d.dims === 3072)).toBe(true);
    let pending3072 = deferred3072;
    await buildDeferredAnnIndexes(seedEngine, {
      targetDims: 3072,
      readPending: async () => pending3072,
      writePending: async next => { pending3072 = next; },
      log: () => {},
    });
    expect(await annIndexValidity(seedEngine, HALFVEC_CHUNK_INDEX_NAME)).toBe(true);
    expect(await annIndexValidity(seedEngine, 'idx_chunks_embedding')).toBeNull();
    await expect(dropHalfvecChunkIndex(seedEngine, { restoreFp32Index: true })).rejects.toThrow(/2000-dimension/);
    expect(await annIndexValidity(seedEngine, HALFVEC_CHUNK_INDEX_NAME)).toBe(true);

    // Real PG16 proof for Capy R1 #3: narrow partial canonical index is refused by build (never falsely reported already valid)
    await seedEngine.executeRaw(`DROP INDEX IF EXISTS ${HALFVEC_CHUNK_INDEX_NAME}`);
    await seedEngine.executeRaw(`CREATE INDEX ${HALFVEC_CHUNK_INDEX_NAME} ON content_chunks USING hnsw (((embedding)::halfvec(3072)) halfvec_cosine_ops) WHERE (chunk_source = 'compiled_truth')`);
    await expect(buildHalfvecChunkIndex(seedEngine)).rejects.toThrow(/partial index/);
  }, 180_000);
});
