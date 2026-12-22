/**
 * HALFVEC-289839 / DEFAULT-290115 / AUTOPLAN-290144 (COO 260626340020064256)
 * real Postgres 16 + pgvector E2E proof:
 * 0. Resource-gated fresh installs (small <=2000d stays fp32-only; fresh 3072d auto-builds
 *    halfvec CONCURRENTLY with EXPLAIN ANALYZE BUFFERS; explicit opt-in & opt-out honored)
 * 1. Real PG catalog round-trip (pg_get_indexdef / pg_indexes) for parseDeferredAnnIndexes & deferredAnnHnswTarget
 * 2. Resource-gated populated upgrade (size vs shared_buffers budget), fail-closed unknown/insufficient
 *    disk & /dev/shm DSM guards, real pg_try_advisory_lock(289839) cross-connection exclusion,
 *    Stage-1 halfvec EXPLAIN (ANALYZE, BUFFERS), approximate score parity (<2e-3), & canonical fp32 preservation
 * 3. Security/visibility/source-isolation/soft-delete/archived/stale-hash/filter/RLS/supersession
 *    & #12952 outcome-telemetry enum invariance
 * 4. Recovery after interruption (INVALID halfvec, bounded 3-attempt retry, DROP INDEX CONCURRENTLY
 *    zombie sweep, transiently-INVALID schema-replay preservation, opt-out-before-drop rollback,
 *    reindex --vectors, 3072d rollback safety & runSchemaTransition deferred rebuild)
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import {
  HALFVEC_CHUNK_INDEX_NAME,
  checkActiveBuild,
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
  HALFVEC_BUILD_ADVISORY_LOCK_KEY,
  buildHalfvecChunkIndex,
  dropHalfvecChunkIndex,
  inspectHalfvecChunkIndexState,
  stripCanonicalChunkEmbeddingIndexIfHalfvecOnly,
} from '../../src/core/vector-halfvec-lifecycle.ts';
import {
  VECTOR_HALFVEC_INDEX_ENV,
  VECTOR_HALFVEC_INDEX_KEY,
  VECTOR_HALFVEC_STATE_KEY,
  _resetVectorHalfvecIndexForTests,
  invalidateHalfvecCatalogCache,
} from '../../src/core/search/vector-halfvec-index.ts';
import {
  advancePendingHalfvecIndexBuild,
  applyHalfvecChunkIndexMigration,
  checkIncompatibleHalfvecMigrationInFlight,
} from '../../src/core/postgres-engine/vector-halfvec-upgrade.ts';
import { INDEX_WALK_SETTINGS, buildVectorSearchStatement } from '../../src/core/search/vector-statement.ts';
import { MIGRATION_STATE_KEY, runSchemaTransition } from '../../src/core/embedding-migration.ts';
import { embeddingMismatchMessage } from '../../src/core/embedding-dim-check.ts';
import { INIT_SCHEMA_LOCK_KEY } from '../../src/core/postgres-engine/init-schema-lock.ts';
import { FILE_CONFIG_BY_ENGINE, MERGED_CONFIG_BY_ENGINE } from '../../src/core/published-config.ts';
import { loadConfigWithEngine, type GBrainConfig } from '../../src/core/config.ts';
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
const VERIFIED_DISK = 2 * 1024 * 1024 * 1024;
const VERIFIED_SHM = 512 * 1024 * 1024;
const FORCE_OVER_CACHE_THRESHOLD = 1024 * 1024;
const column = { name: 'embedding', type: 'vector' as const, dimensions: DIM, embeddingModel: MODEL };

const adminUrl = (process.env.GBRAIN_TEST_BACKEND === 'pgbouncer' ? process.env.GBRAIN_PGBOUNCER_DIRECT_URL : undefined) ?? process.env.DATABASE_URL ?? '';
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

function unitVec(coords: Record<number, number>, dims: number = DIM): Float32Array {
  const v = new Float32Array(dims);
  for (const [idx, val] of Object.entries(coords)) v[Number(idx)] = val;
  let norm = 0;
  for (let i = 0; i < dims; i++) norm += v[i]! * v[i]!;
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < dims; i++) v[i] = v[i]! / norm;
  return v;
}

function toPgVec(v: Float32Array): string {
  return '[' + Array.from(v).join(',') + ']';
}

(hasDatabase() ? describe : describe.skip)('HALFVEC-289839 / AUTOPLAN-290144 resource-gated default-ON Postgres halfvec expression HNSW', () => {
  const tieQuery = unitVec({ 0: 0.8252944, 1: 0.5646142, 2: 0.01 });
  const fp32WinnerVec = unitVec({ 0: 0.7521307, 1: 0.6589381, 2: 0.01 });
  const fp16WinnerVec = unitVec({ 0: 0.8868028, 1: 0.4620399, 2: 0.01 });

  async function ensureHalfvecIndexReady(): Promise<void> {
    const st = await inspectHalfvecChunkIndexState(seedEngine);
    if (!st.halfvec_ready_for_search) {
      await buildHalfvecChunkIndex(seedEngine, { availableDiskBytes: VERIFIED_DISK, shmAvailableBytes: VERIFIED_SHM });
    }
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
    // Resource-gated default-ON: fresh small <=2000d install stays fp32-only (zero extra HNSW, zero warm overhead)
    expect(await annIndexValidity(seedEngine, 'idx_chunks_embedding')).toBe(true);
    expect(await annIndexValidity(seedEngine, HALFVEC_CHUNK_INDEX_NAME)).toBeNull();
    expect(await seedEngine.getConfig(VECTOR_HALFVEC_STATE_KEY)).toBeNull();

    await seedEngine.setConfig('embedding_model', MODEL);
    await seedEngine.setConfig('embedding_dimensions', String(DIM));
    await seedEngine.executeRaw('DROP INDEX IF EXISTS idx_chunks_embedding');

    // Seed background corpus: 3,000 pages x 4 chunks = 12,000 chunks (> VECTOR_PLAN_MIN_CHUNKS).
    // Background vectors span full-rank pseudo-random 252D tails (preventing near-duplicate HNSW
    // local-minimum traps) with a smooth directional projection on dims 1..2 (max cos ~0.34 to
    // tieQuery vs >= 0.93 for hv/*) so HNSW greedy descent navigates reliably into the hv/* cluster
    // from any random graph seed across both fp32 and halfvec indexes.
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
        SELECT array_agg(
          CASE
            WHEN d = 1 THEN cos((p.id * 4 + c) * 0.6180339887)::real
            WHEN d = 2 THEN sin((p.id * 4 + c) * 0.6180339887)::real
            WHEN d <= 4 THEN 0::real
            ELSE (0.25 * sin(((p.id * 4 + c) + 1) * (d * 0.1731) + d * 1.13))::real
          END
          ORDER BY d
        )::vector AS v
        FROM generate_series(1, ${DIM}) d
        WHERE p.id > 0 AND c >= 0
      ) e
      WHERE p.slug LIKE 'bg/page-%'`);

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
      { slug: 'hv/meeting-filtered', source_id: 'default', type: 'meeting', effectiveDate: '2026-06-15T00:00:00Z', language: 'typescript', vec: unitVec({ 0: 0.80, 1: 0.56, 3: 0.21 }) },
      { slug: 'hv/superseded-old', source_id: 'default', type: 'note', vec: unitVec({ 0: 0.78, 1: 0.55, 3: 0.29 }) },
      { slug: 'hv/superseding-new', source_id: 'default', type: 'note', vec: unitVec({ 0: 0.76, 1: 0.54, 3: 0.36 }) },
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

    await seedEngine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source)
      SELECT pnew.id, pold.id, 'supersedes', 'manual'
      FROM pages pnew, pages pold
      WHERE pnew.slug = 'hv/superseding-new' AND pold.slug = 'hv/superseded-old'`);

    await seedEngine.executeRaw('CREATE INDEX idx_chunks_embedding ON content_chunks USING hnsw (embedding vector_cosine_ops)');
    await seedEngine.executeRaw('ANALYZE pages');
    await seedEngine.executeRaw('ANALYZE content_chunks');
    await seedEngine.executeRaw('ANALYZE sources');

    const rlsPass = 'hv_rls_pass_123';
    await seedEngine.executeRaw(`CREATE ROLE ${rlsRole} LOGIN PASSWORD '${rlsPass}'`);
    await seedEngine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${rlsRole}`);
    await seedEngine.executeRaw(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${rlsRole}`);
    await seedEngine.executeRaw(`ALTER TABLE pages ENABLE ROW LEVEL SECURITY`);
    await seedEngine.executeRaw(`CREATE POLICY hv_rls_default_only ON pages FOR SELECT TO ${rlsRole} USING (source_id = 'default')`);
    const rlsAuxTables = await seedEngine.executeRaw<{ relname: string }>(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity AND c.relname <> 'pages'`,
    );
    for (const { relname } of rlsAuxTables) {
      await seedEngine.executeRaw(`CREATE POLICY hv_rls_read_${relname} ON "${relname}" FOR SELECT TO ${rlsRole} USING (true)`);
    }

    rlsEngine = new PostgresEngine();
    await rlsEngine.connect({ engine: 'postgres', database_url: dbUrlFor(dbName, { user: rlsRole, password: rlsPass }), poolSize: 1 });
  }, 180_000);

  afterEach(() => {
    if (seedEngine) _resetVectorHalfvecIndexForTests(seedEngine);
    if (rlsEngine) _resetVectorHalfvecIndexForTests(rlsEngine);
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

  test('0. Resource-gated fresh installs: 3072d auto-enables halfvec (EXPLAIN ANALYZE BUFFERS), small <=2000d stays fp32-only, explicit opt-in & opt-out honored', async () => {
    const fresh3072Db = `gbrain_test_hv_3072_${randomUUID().replaceAll('-', '')}`;
    const optOut3072Db = `gbrain_test_hv_3072off_${randomUUID().replaceAll('-', '')}`;
    const optInSmallDb = `gbrain_test_hv_optin_${randomUUID().replaceAll('-', '')}`;
    const eng3072 = new PostgresEngine();
    const eng3072Off = new PostgresEngine();
    const engOptIn = new PostgresEngine();
    for (const db of [fresh3072Db, optOut3072Db, optInSmallDb]) {
      await admin!.unsafe(`CREATE DATABASE ${db}`);
      for (const [k, v] of [['random_page_cost', '4'], ['seq_page_cost', '1'], ['jit', 'off'], ['max_parallel_maintenance_workers', '0']]) {
        await admin!.unsafe(`ALTER DATABASE ${db} SET ${k} = ${v}`);
      }
    }
    const prevEnv = process.env[VECTOR_HALFVEC_INDEX_ENV];
    try {
      // 1) Fresh 3072d install with ZERO config flags: halfvec HNSW built automatically (only ANN index above 2000d)
      configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 3072, env: {} });
      await eng3072.connect({ engine: 'postgres', database_url: dbUrlFor(fresh3072Db), poolSize: 2 });
      await eng3072.initSchema();
      expect(await annIndexValidity(eng3072, HALFVEC_CHUNK_INDEX_NAME)).toBe(true);
      expect(await annIndexValidity(eng3072, 'idx_chunks_embedding')).toBeNull();
      const st3072 = await inspectHalfvecChunkIndexState(eng3072);
      expect(st3072.column_type).toBe('vector');
      expect(st3072.column_dims).toBe(3072);
      expect(st3072.halfvec_ready_for_search).toBe(true);
      expect(st3072.auto_eligible).toBe(true);
      expect(st3072.auto_eligibility_reason).toBe('dims_above_fp32_cap');

      await eng3072.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
        SELECT 'f3072/p-' || i, 'default', 'note', 'Fresh3072 ' || i, 'body ' || i,
          '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4
        FROM generate_series(1, 200) i`);
      await eng3072.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, model, embedded_text_hash, embedding)
        SELECT p.id, 0, 'chunk ' || p.id, 'compiled_truth', 'openai:text-embedding-3-large', md5('chunk ' || p.id),
          (SELECT array_agg(CASE WHEN d <= 4 THEN (p.id % 5)::real * 0.1 ELSE sin(p.id * 0.37 + d)::real END ORDER BY d)::vector FROM generate_series(1, 3072) d)
        FROM pages p`);
      await eng3072.executeRaw('ANALYZE pages');
      await eng3072.executeRaw('ANALYZE content_chunks');

      const col3072 = { name: 'embedding', type: 'vector' as const, dimensions: 3072, embeddingModel: 'openai:text-embedding-3-large' };
      const q3072 = unitVec({ 0: 0.8, 1: 0.6 }, 3072);
      const plan3072 = await eng3072.explainVectorSearch(q3072, { limit: 10, embeddingColumn: col3072 });
      expect(planText(plan3072)).toContain(`"Index Name":"${HALFVEC_CHUNK_INDEX_NAME}"`);
      const stmt3072 = buildVectorSearchStatement({ dialect: 'postgres', embedding: q3072, limit: 10, offset: 0, opts: { embeddingColumn: col3072 }, halfvecStage1: { dims: 3072 } });
      const analyze3072 = await eng3072.transaction(async tx => {
        for (const [k, v] of Object.entries(INDEX_WALK_SETTINGS)) await tx.executeRaw(`SET LOCAL ${k} = ${v}`);
        const [row] = await tx.executeRaw<{ 'QUERY PLAN': unknown[] }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${stmt3072.indexWalkSql!}`, [...stmt3072.params]);
        return row!['QUERY PLAN'];
      });
      expect(planText(analyze3072)).toContain(`"Index Name":"${HALFVEC_CHUNK_INDEX_NAME}"`);
      expect(planText(analyze3072)).toContain('Shared Hit Blocks');

      // 2) Fresh 3072d with explicit opt-out (GBRAIN_VECTOR_HALFVEC_INDEX=0): zero halfvec index
      process.env[VECTOR_HALFVEC_INDEX_ENV] = '0';
      await eng3072Off.connect({ engine: 'postgres', database_url: dbUrlFor(optOut3072Db), poolSize: 2 });
      await eng3072Off.initSchema();
      expect(await annIndexValidity(eng3072Off, HALFVEC_CHUNK_INDEX_NAME)).toBeNull();

      // 3) Fresh small 256d with explicit opt-in (GBRAIN_VECTOR_HALFVEC_INDEX=1): builds halfvec-only & schema replay preserves it
      configureGateway({ embedding_model: MODEL, embedding_dimensions: DIM, env: {} });
      process.env[VECTOR_HALFVEC_INDEX_ENV] = '1';
      await engOptIn.connect({ engine: 'postgres', database_url: dbUrlFor(optInSmallDb), poolSize: 2 });
      await engOptIn.initSchema();
      expect(await annIndexValidity(engOptIn, HALFVEC_CHUNK_INDEX_NAME)).toBe(true);
      expect(await annIndexValidity(engOptIn, 'idx_chunks_embedding')).toBeNull();
      await engOptIn.initSchema({ forceReplay: true });
      expect(await annIndexValidity(engOptIn, 'idx_chunks_embedding')).toBeNull();
      expect(await annIndexValidity(engOptIn, HALFVEC_CHUNK_INDEX_NAME)).toBe(true);
    } finally {
      configureGateway({ embedding_model: MODEL, embedding_dimensions: DIM, env: {} });
      if (prevEnv === undefined) delete process.env[VECTOR_HALFVEC_INDEX_ENV];
      else process.env[VECTOR_HALFVEC_INDEX_ENV] = prevEnv;
      await eng3072.disconnect().catch(() => {});
      await eng3072Off.disconnect().catch(() => {});
      await engOptIn.disconnect().catch(() => {});
      for (const db of [fresh3072Db, optOut3072Db, optInSmallDb]) {
        await admin!.unsafe(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`).catch(() => {});
      }
    }
  }, 180_000);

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

      await seedEngine.executeRaw('DROP INDEX CONCURRENTLY idx_chunks_embedding_hv');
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
      await seedEngine.executeRaw('DROP INDEX CONCURRENTLY IF EXISTS idx_chunks_embedding_hv');
    }
  }, 90_000);

  test('2. Resource-gated upgrade, fail-closed disk & /dev/shm guards, advisory-lock exclusion, Stage-1 EXPLAIN & approximate score parity', async () => {
    // Small warm brain (fp32 ~16 MB <= 50% of 128 MB shared_buffers = 64 MB) stays fp32-only by default
    const smallSkip = await advancePendingHalfvecIndexBuild(seedEngine, { availableDiskBytes: VERIFIED_DISK });
    expect(smallSkip.status).toBe('skipped');
    expect(smallSkip.reason).toBe('below_size_threshold');
    expect(await annIndexValidity(seedEngine, HALFVEC_CHUNK_INDEX_NAME)).toBeNull();

    // When fp32 index exceeds measured cache threshold: v359 marks pending with ZERO DDL and keeps fp32 intact
    await applyHalfvecChunkIndexMigration(seedEngine, { autoThresholdBytes: FORCE_OVER_CACHE_THRESHOLD });
    expect(await seedEngine.getConfig(VECTOR_HALFVEC_STATE_KEY)).toBe('pending');
    expect(await annIndexValidity(seedEngine, HALFVEC_CHUNK_INDEX_NAME)).toBeNull();
    expect(await annIndexValidity(seedEngine, 'idx_chunks_embedding')).toBe(true);

    const preUpgradePlan = await seedEngine.explainVectorSearch(tieQuery, { limit: 10, embeddingColumn: column });
    expect(planText(preUpgradePlan)).toContain('"Index Name":"idx_chunks_embedding"');

    // Fail-closed #1: unknown free disk refuses BEFORE any DDL (throwing statfs seam keeps test portable to host-native PG)
    const unverifiedDisk = await advancePendingHalfvecIndexBuild(seedEngine, {
      autoThresholdBytes: FORCE_OVER_CACHE_THRESHOLD,
      statfs: () => { throw new Error('ENOENT'); },
    });
    expect(unverifiedDisk.status).toBe('deferred_disk');
    expect(unverifiedDisk.reason).toBe('disk_headroom_unverified');
    expect(await annIndexValidity(seedEngine, HALFVEC_CHUNK_INDEX_NAME)).toBeNull();

    // Fail-closed #2: insufficient free disk refuses BEFORE any DDL and surfaces doctor warning
    const lowDisk = await advancePendingHalfvecIndexBuild(seedEngine, { autoThresholdBytes: FORCE_OVER_CACHE_THRESHOLD, availableDiskBytes: 1024 * 1024 });
    expect(lowDisk.status).toBe('deferred_disk');
    expect(lowDisk.reason).toBe('insufficient_disk_headroom');
    const docDisk = await vectorPlanCheck(seedEngine, { column, env: {} });
    expect(docDisk.status).toBe('warn');
    expect((docDisk.details as Record<string, unknown>)?.outcome).toBe('halfvec_deferred_disk');

    // Fail-closed #3: maintenance_work_mem >= /dev/shm refuses BEFORE any DDL and surfaces doctor warning
    const lowShm = await advancePendingHalfvecIndexBuild(seedEngine, {
      autoThresholdBytes: FORCE_OVER_CACHE_THRESHOLD,
      availableDiskBytes: VERIFIED_DISK,
      maintenanceWorkMemBytes: 3 * 1024 ** 3,
      maxParallelMaintenanceWorkers: 2,
      shmAvailableBytes: 2 * 1024 ** 3,
    });
    expect(lowShm.status).toBe('deferred_dsm');
    expect(lowShm.reason).toBe('maintenance_work_mem_exceeds_shm');
    const docDsm = await vectorPlanCheck(seedEngine, { column, env: {} });
    expect(docDsm.status).toBe('warn');
    expect((docDsm.details as Record<string, unknown>)?.outcome).toBe('halfvec_deferred_dsm');

    // Real pg_try_advisory_lock(289839) cross-connection exclusion: second session holding lock blocks duplicate build
    const holder = postgres(dbUrlFor(dbName), { max: 1, prepare: false });
    try {
      const [{ locked }] = await holder.unsafe(`SELECT pg_try_advisory_lock(${HALFVEC_BUILD_ADVISORY_LOCK_KEY}) AS locked`);
      expect(locked).toBe(true);
      const lockContended = await advancePendingHalfvecIndexBuild(seedEngine, {
        autoThresholdBytes: FORCE_OVER_CACHE_THRESHOLD,
        availableDiskBytes: VERIFIED_DISK,
        shmAvailableBytes: VERIFIED_SHM,
      });
      expect(lockContended.status).toBe('skipped');
      expect(lockContended.reason).toBe('build_lock_held');
      expect(await annIndexValidity(seedEngine, HALFVEC_CHUNK_INDEX_NAME)).toBeNull();
      await holder.unsafe(`SELECT pg_advisory_unlock(${HALFVEC_BUILD_ADVISORY_LOCK_KEY})`);
    } finally {
      await holder.end().catch(() => {});
    }

    // Explicit opt-out skips upgrade build with zero DDL
    const optOutUpgrade = await advancePendingHalfvecIndexBuild(seedEngine, {
      autoThresholdBytes: FORCE_OVER_CACHE_THRESHOLD,
      availableDiskBytes: VERIFIED_DISK,
      env: { [VECTOR_HALFVEC_INDEX_ENV]: '0' },
    });
    expect(optOutUpgrade).toEqual({ status: 'skipped', reason: 'opted_out' });

    // Resumable non-blocking CONCURRENTLY build succeeds with verified headroom, NEVER drops idx_chunks_embedding,
    // and cuts ZERO-CONFIG search over automatically!
    const [tempBefore] = await seedEngine.executeRaw<{ temp_bytes: string | number }>(
      `SELECT temp_bytes FROM pg_stat_database WHERE datname = current_database()`,
    );
    const upgradeRes = await advancePendingHalfvecIndexBuild(seedEngine, {
      autoThresholdBytes: FORCE_OVER_CACHE_THRESHOLD,
      availableDiskBytes: VERIFIED_DISK,
      shmAvailableBytes: VERIFIED_SHM,
    });
    const [tempAfter] = await seedEngine.executeRaw<{ temp_bytes: string | number }>(
      `SELECT temp_bytes FROM pg_stat_database WHERE datname = current_database()`,
    );
    expect(upgradeRes.status).toBe('ready');
    expect(upgradeRes.built).toBe(true);
    const upgradedStatus = await inspectHalfvecChunkIndexState(seedEngine);
    expect(upgradedStatus.halfvec_ready_for_search).toBe(true);
    expect(upgradedStatus.upgrade_state).toBe('ready');
    expect(upgradedStatus.column_type).toBe('vector');
    expect(upgradedStatus.column_dims).toBe(DIM);
    expect(upgradedStatus.fp32_index?.valid).toBe(true);
    const fp32Bytes = upgradedStatus.fp32_index!.bytes;
    const hvBytes = upgradedStatus.halfvec_index!.bytes;
    expect(hvBytes).toBeGreaterThan(0);
    expect(hvBytes).toBeLessThan(fp32Bytes);
    expect(Number(tempAfter!.temp_bytes) - Number(tempBefore!.temp_bytes)).toBeGreaterThanOrEqual(0);

    // ZERO-CONFIG automatic cutover (EXPLAIN + EXPLAIN ANALYZE BUFFERS)
    const onPlan = await seedEngine.explainVectorSearch(tieQuery, { limit: 10, embeddingColumn: column });
    expect(planText(onPlan)).toContain(`"Index Name":"${HALFVEC_CHUNK_INDEX_NAME}"`);
    const onJoinedPlan = await seedEngine.explainVectorSearch(tieQuery, { limit: 10, type: 'note', embeddingColumn: column });
    expect(planText(onJoinedPlan)).toContain(`"Index Name":"${HALFVEC_CHUNK_INDEX_NAME}"`);

    const upgStmt = buildVectorSearchStatement({
      dialect: 'postgres', embedding: tieQuery, limit: 10, offset: 0,
      opts: { embeddingColumn: column }, halfvecStage1: { dims: DIM },
    });
    const upgAnalyzePlan = await seedEngine.transaction(async tx => {
      for (const [k, v] of Object.entries(INDEX_WALK_SETTINGS)) await tx.executeRaw(`SET LOCAL ${k} = ${v}`);
      const [upgAnalyze] = await tx.executeRaw<{ 'QUERY PLAN': unknown[] }>(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${upgStmt.indexWalkSql!}`,
        [...upgStmt.params],
      );
      return upgAnalyze!['QUERY PLAN'];
    });
    expect(planText(upgAnalyzePlan)).toContain(`"Index Name":"${HALFVEC_CHUNK_INDEX_NAME}"`);
    expect(planText(upgAnalyzePlan)).toContain('Shared Hit Blocks');

    // Explicit opt-out via DB config immediately reverses back to untouched idx_chunks_embedding
    await seedEngine.setConfig(VECTOR_HALFVEC_INDEX_KEY, 'false');
    try {
      const optOutPlan = await seedEngine.explainVectorSearch(tieQuery, { limit: 10, embeddingColumn: column });
      expect(planText(optOutPlan)).toContain('"Index Name":"idx_chunks_embedding"');
    } finally {
      await seedEngine.unsetConfig(VECTOR_HALFVEC_INDEX_KEY);
    }

    // Stage-1 halfvec returns the exact same top-5 cluster with approximate cosine scores (~1e-3 vs fp32)
    const fp32Hits = await seedEngine.searchVector(tieQuery, { limit: 10, embeddingColumn: column, sourceId: 'default', excludePrivate: true, vectorHalfvecIndex: false });
    const hvHits = await seedEngine.searchVector(tieQuery, { limit: 10, embeddingColumn: column, sourceId: 'default', excludePrivate: true });
    const fp32Top5 = fp32Hits.slice(0, 5).map(r => r.slug);
    const hvTop5 = hvHits.slice(0, 5).map(r => r.slug);
    expect([...hvTop5].sort()).toEqual([...fp32Top5].sort());
    expect(hvTop5.slice(2, 5)).toEqual(fp32Top5.slice(2, 5));
    for (const slug of fp32Top5) {
      const fp32Score = fp32Hits.find(r => r.slug === slug)!.score;
      const hvScore = hvHits.find(r => r.slug === slug)!.score;
      expect(Math.abs(hvScore - fp32Score)).toBeLessThan(2e-3);
    }

    const docOn = await vectorPlanCheck(seedEngine, { column, env: {} });
    expect(docOn.status).toBe('ok');
    expect(docOn.message).toContain(HALFVEC_CHUNK_INDEX_NAME);
  }, 120_000);

  test('3. security, visibility, source isolation, deletion, stale-hash, filters, RLS & supersession parity', async () => {
    await ensureHalfvecIndexReady();
    const activePlan = await seedEngine.explainVectorSearch(tieQuery, { limit: 10, embeddingColumn: column, vectorHalfvecIndex: true });
    expect(planText(activePlan)).toContain(`"Index Name":"${HALFVEC_CHUNK_INDEX_NAME}"`);
    const common = { limit: 20, embeddingColumn: column };

    const offSec = await seedEngine.searchVector(tieQuery, { ...common, excludePrivate: true, sourceId: 'default', vectorHalfvecIndex: false });
    const onSec = await seedEngine.searchVector(tieQuery, { ...common, excludePrivate: true, sourceId: 'default', vectorHalfvecIndex: true });
    const forbidden = ['hv/private-secret', 'hv/other-source-hit', 'hv/soft-deleted', 'hv/archived-source-hit', 'hv/stale-chunk'];
    expect(offSec.filter(r => forbidden.includes(r.slug)).map(r => r.slug)).toEqual([]);
    expect(onSec.filter(r => forbidden.includes(r.slug)).map(r => r.slug)).toEqual([]);
    expect([...onSec.slice(0, 5).map(r => r.slug)].sort()).toEqual([...offSec.slice(0, 5).map(r => r.slug)].sort());
    expect(onSec.slice(2, 5).map(r => r.slug)).toEqual(offSec.slice(2, 5).map(r => r.slug));

    const offFilt = await seedEngine.searchVector(tieQuery, {
      ...common, type: 'meeting', afterDate: '2026-06-01T00:00:00Z', language: 'typescript', excludePrivate: true, vectorHalfvecIndex: false,
    });
    const onFilt = await seedEngine.searchVector(tieQuery, {
      ...common, type: 'meeting', afterDate: '2026-06-01T00:00:00Z', language: 'typescript', excludePrivate: true, vectorHalfvecIndex: true,
    });
    expect(onFilt.map(r => r.slug)).toEqual(['hv/meeting-filtered']);
    expect(onFilt.map(r => r.slug)).toEqual(offFilt.map(r => r.slug));

    const rlsOff = await rlsEngine.searchVector(tieQuery, { ...common, excludePrivate: true, vectorHalfvecIndex: false });
    const rlsOn = await rlsEngine.searchVector(tieQuery, { ...common, excludePrivate: true, vectorHalfvecIndex: true });
    expect(rlsOff.length).toBeGreaterThanOrEqual(5);
    expect(rlsOn.length).toBeGreaterThanOrEqual(5);
    expect(rlsOn.some(r => r.slug === 'hv/tie-fp32-wins')).toBe(true);
    expect(rlsOn.some(r => r.slug === 'hv/other-source-hit')).toBe(false);
    expect(rlsOn.some(r => r.slug === 'hv/private-secret')).toBe(false);
    expect([...rlsOn.slice(0, 5).map(r => r.slug)].sort()).toEqual([...rlsOff.slice(0, 5).map(r => r.slug)].sort());
    const rlsPlan = await rlsEngine.explainVectorSearch(tieQuery, { ...common, excludePrivate: true, vectorHalfvecIndex: true });
    expect(JSON.stringify(rlsPlan)).toContain(HALFVEC_CHUNK_INDEX_NAME);

    const oldHit = onSec.find(r => r.slug === 'hv/superseded-old');
    expect(oldHit).toBeDefined();
    expect(await seedEngine.hasSupersedeEdges()).toBe(true);
    const supMap = await seedEngine.supersedingPageSlugs([oldHit!.page_id]);
    expect(supMap.get(oldHit!.page_id)).toBe('hv/superseding-new');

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

  test('4. interruption recovery, bounded retry, CONCURRENTLY zombie sweep, transiently-INVALID schema replay, opt-out-before-drop rollback, 3072d safety & migration', async () => {
    await ensureHalfvecIndexReady();
    // Transition A: interrupted halfvec build (INVALID) -> silent fallback + doctor warn -> recovery
    await seedEngine.executeRaw(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${HALFVEC_CHUNK_INDEX_NAME}'::regclass`);
    invalidateHalfvecCatalogCache(seedEngine);

    const fallbackPlan = await seedEngine.explainVectorSearch(tieQuery, { limit: 10, embeddingColumn: column, vectorHalfvecIndex: true });
    expect(planText(fallbackPlan)).toContain('"Index Name":"idx_chunks_embedding"');
    const docWarn = await vectorPlanCheck(seedEngine, { column, env: { GBRAIN_VECTOR_HALFVEC_INDEX: 'true' } });
    expect(docWarn.status).toBe('warn');
    expect((docWarn.details as Record<string, unknown>)?.outcome).toBe('halfvec_fallback');

    // Bounded retry exhaustion check: when failed_exhausted, background builder stops retrying
    await seedEngine.setConfig(VECTOR_HALFVEC_STATE_KEY, 'failed_exhausted');
    const exhausted = await advancePendingHalfvecIndexBuild(seedEngine, {
      autoThresholdBytes: FORCE_OVER_CACHE_THRESHOLD,
      availableDiskBytes: VERIFIED_DISK,
      shmAvailableBytes: VERIFIED_SHM,
    });
    expect(exhausted.status).toBe('skipped');
    expect(exhausted.reason).toBe('retry_exhausted');
    const docExhausted = await vectorPlanCheck(seedEngine, { column, env: {} });
    expect(docExhausted.status).toBe('warn');
    expect((docExhausted.details as Record<string, unknown>)?.outcome).toBe('halfvec_retry_exhausted');

    // Reset retry state -> resumable upgrade builder recovers interrupted INVALID index CONCURRENTLY (preserving fp32)
    await seedEngine.setConfig(VECTOR_HALFVEC_STATE_KEY, 'retry:1');
    const resumedInvalid = await advancePendingHalfvecIndexBuild(seedEngine, {
      autoThresholdBytes: FORCE_OVER_CACHE_THRESHOLD,
      availableDiskBytes: VERIFIED_DISK,
      shmAvailableBytes: VERIFIED_SHM,
    });
    expect(resumedInvalid.status).toBe('ready');
    expect(resumedInvalid.built).toBe(true);
    expect(resumedInvalid.rebuilt_invalid).toBe(true);
    expect(await annIndexValidity(seedEngine, HALFVEC_CHUNK_INDEX_NAME)).toBe(true);
    expect(await annIndexValidity(seedEngine, 'idx_chunks_embedding')).toBe(true);

    // dropZombieIndexes sweeps invalid halfvec via DROP INDEX CONCURRENTLY, then manual rebuild succeeds
    await seedEngine.executeRaw(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${HALFVEC_CHUNK_INDEX_NAME}'::regclass`);
    const swept = await dropZombieIndexes(seedEngine, ['content_chunks']);
    expect(swept.dropped).toContain(HALFVEC_CHUNK_INDEX_NAME);
    const rebuiltA = await buildHalfvecChunkIndex(seedEngine, { availableDiskBytes: VERIFIED_DISK, shmAvailableBytes: VERIFIED_SHM });
    expect(rebuiltA.built).toBe(true);
    expect(rebuiltA.status.halfvec_ready_for_search).toBe(true);

    // Transition B: reindex --vectors discovers and rebuilds BOTH fp32 and halfvec expression indexes
    const reindexDry = await runReindexVectors(seedEngine, ['--dry-run', '--json']);
    expect(reindexDry.indexes.map(i => i.index)).toContain('idx_chunks_embedding');
    expect(reindexDry.indexes.map(i => i.index)).toContain(HALFVEC_CHUNK_INDEX_NAME);
    const reindexRun = await runReindexVectors(seedEngine, ['--json']);
    expect(reindexRun.rebuilt).toBeGreaterThanOrEqual(2);
    expect(await annIndexValidity(seedEngine, HALFVEC_CHUNK_INDEX_NAME)).toBe(true);

    // Transition C: --drop-fp32-index reclaims fp32 HNSW -> schema replay preserves halfvec-only BOTH when valid AND transiently INVALID (Eng Outside F3)
    const reclaim = await buildHalfvecChunkIndex(seedEngine, { dropFp32Index: true, availableDiskBytes: VERIFIED_DISK, shmAvailableBytes: VERIFIED_SHM });
    expect(reclaim.dropped_fp32_index).toBe(true);
    expect(reclaim.status.fp32_index).toBeNull();
    expect(reclaim.status.halfvec_ready_for_search).toBe(true);

    await seedEngine.initSchema({ forceReplay: true });
    expect(await annIndexValidity(seedEngine, 'idx_chunks_embedding')).toBeNull();
    expect(await annIndexValidity(seedEngine, HALFVEC_CHUNK_INDEX_NAME)).toBe(true);

    // Transiently INVALID halfvec index during forced schema replay MUST NOT recreate blocking idx_chunks_embedding!
    await seedEngine.executeRaw(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${HALFVEC_CHUNK_INDEX_NAME}'::regclass`);
    await seedEngine.initSchema({ forceReplay: true });
    expect(await annIndexValidity(seedEngine, 'idx_chunks_embedding')).toBeNull();
    await buildHalfvecChunkIndex(seedEngine, { availableDiskBytes: VERIFIED_DISK, shmAvailableBytes: VERIFIED_SHM });
    expect(await annIndexValidity(seedEngine, HALFVEC_CHUNK_INDEX_NAME)).toBe(true);

    const colChecks = await embeddingColumnRegistryEntry.run({ engine: seedEngine, progress: { heartbeat: () => {} } } as never);
    expect(Array.isArray(colChecks)).toBe(true);
    if (Array.isArray(colChecks)) {
      expect(colChecks.every(c => !c.message.includes('no HNSW index'))).toBe(true);
    }

    // Rollback with --restore-fp32-index restores valid fp32 FIRST, persists opt-out BEFORE dropping halfvec,
    // and prevents background default-ON builder from ever re-creating halfvec!
    await seedEngine.executeRaw('CREATE INDEX idx_chunks_embedding ON content_chunks USING hnsw (embedding vector_cosine_ops)');
    await seedEngine.executeRaw("UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'idx_chunks_embedding'::regclass");
    const rolledBack = await dropHalfvecChunkIndex(seedEngine, { restoreFp32Index: true });
    expect(rolledBack.restored_fp32_index).toBe(true);
    expect(rolledBack.dropped_halfvec_index).toBe(true);
    expect(rolledBack.persisted_opt_out).toBe(true);
    expect(rolledBack.status.fp32_index?.valid).toBe(true);
    expect(rolledBack.status.halfvec_index).toBeNull();
    expect(await seedEngine.getConfig(VECTOR_HALFVEC_INDEX_KEY)).toBe('false');
    expect(await seedEngine.getConfig(VECTOR_HALFVEC_STATE_KEY)).toBe('opted_out');

    const postRollbackBuilder = await advancePendingHalfvecIndexBuild(seedEngine, {
      autoThresholdBytes: FORCE_OVER_CACHE_THRESHOLD,
      availableDiskBytes: VERIFIED_DISK,
      shmAvailableBytes: VERIFIED_SHM,
    });
    expect(postRollbackBuilder).toEqual({ status: 'skipped', reason: 'opted_out' });
    expect(await annIndexValidity(seedEngine, HALFVEC_CHUNK_INDEX_NAME)).toBeNull();

    const docOptOut = await vectorPlanCheck(seedEngine, { column, env: {} });
    expect(docOptOut.status).toBe('ok');
    expect(docOptOut.message).toContain('idx_chunks_embedding');

    // Clear rollback opt-out before testing Transition D (schema migration + 3072d rollback refusal)
    await seedEngine.unsetConfig(VECTOR_HALFVEC_INDEX_KEY);
    await seedEngine.unsetConfig(VECTOR_HALFVEC_STATE_KEY);

    // Transition D: runSchemaTransition (256 -> 128) rewrites halfvec recipe + interrupted deferred build resumes
    await seedEngine.executeRaw("DELETE FROM content_chunks WHERE page_id IN (SELECT id FROM pages WHERE slug IN ('hv/soft-deleted', 'hv/archived-source-hit'))");
    await seedEngine.executeRaw("DELETE FROM pages WHERE slug IN ('hv/soft-deleted', 'hv/archived-source-hit')");
    await buildHalfvecChunkIndex(seedEngine, { availableDiskBytes: VERIFIED_DISK, shmAvailableBytes: VERIFIED_SHM });
    const deferred = await runSchemaTransition(seedEngine, 128);
    const hvDeferred = deferred.find(d => d.name === HALFVEC_CHUNK_INDEX_NAME);
    expect(hvDeferred).toBeDefined();
    expect(hvDeferred!.recipe).toBe('chunks_embedding_halfvec');
    expect(hvDeferred!.dims).toBe(128);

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

    // 3072d rollback safety on real Postgres: refuses BEFORE touching config or dropping halfvec; leaves ZERO INVALID index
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
    expect(await annIndexValidity(seedEngine, 'idx_chunks_embedding')).toBeNull();
    expect(await seedEngine.getConfig(VECTOR_HALFVEC_INDEX_KEY)).toBeNull();

    // Narrow partial canonical index refused by build
    await seedEngine.executeRaw(`DROP INDEX CONCURRENTLY IF EXISTS ${HALFVEC_CHUNK_INDEX_NAME}`);
    await seedEngine.executeRaw(`CREATE INDEX ${HALFVEC_CHUNK_INDEX_NAME} ON content_chunks USING hnsw (((embedding)::halfvec(3072)) halfvec_cosine_ops) WHERE (chunk_source = 'compiled_truth')`);
    await expect(buildHalfvecChunkIndex(seedEngine, { availableDiskBytes: VERIFIED_DISK, shmAvailableBytes: VERIFIED_SHM })).rejects.toThrow(/partial index/);
  }, 180_000);

  test('5. COO 260681099900981248 proofs (a)+(b), B2 pool=1 dedicated DDL client, & B3 file-vs-DB opt-out', async () => {
    const db5 = `${dbName}_proofs`;
    await admin!.unsafe(`CREATE DATABASE ${db5}`);
    const url5 = dbUrlFor(db5);
    const eng = new PostgresEngine();
    const startupEng = new PostgresEngine();
    const lockHolder = postgres(url5, { max: 1, prepare: false });
    const writer = postgres(url5, { max: 1, prepare: false });
    try {
      await eng.connect({
        engine: 'postgres',
        database_url: url5,
        poolSize: 1,
      });
      await eng.initSchema();

      // Seed pages + chunks so halfvec CIC builds real HNSW entries
      await eng.executeRaw(`
        INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
        SELECT 'proof/p-' || i, 'default', 'note', 'Proof ' || i, 'body ' || i,
               '00000000-0000-4000-8000-000000000001'::uuid,
               '00000000-0000-4000-8000-000000000001'::uuid, 4
        FROM generate_series(1, 300) i
      `);
      await eng.executeRaw(`
        INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, model, embedded_text_hash, embedding)
        SELECT p.id, 0, 'proof chunk ' || p.id, 'compiled_truth', '${MODEL}', md5('proof chunk ' || p.id), e.v
        FROM pages p
        CROSS JOIN LATERAL (
          SELECT array_agg(((sin((p.id + g)::double precision) + 1.0) / 2.0)::real)::vector AS v
          FROM generate_series(1, ${DIM}) g
        ) e
      `);
      await eng.executeRaw('ANALYZE content_chunks');

      // Proof (b.1): active embedding_migration.state defers automatic halfvec build cleanly
      await eng.setConfig(MIGRATION_STATE_KEY, JSON.stringify({ to_model: MODEL, to_dims: DIM, from_model: MODEL, from_dims: DIM, started_at: new Date().toISOString() }));
      const deferEmb = await advancePendingHalfvecIndexBuild(eng, {
        autoThresholdBytes: FORCE_OVER_CACHE_THRESHOLD,
        availableDiskBytes: VERIFIED_DISK,
        shmAvailableBytes: VERIFIED_SHM,
      });
      expect(deferEmb).toEqual({ status: 'skipped', reason: 'embedding_migration_in_flight' });
      expect(await annIndexValidity(eng, HALFVEC_CHUNK_INDEX_NAME)).toBeNull();
      await eng.unsetConfig(MIGRATION_STATE_KEY);

      // Proof (b.2): active schema migration lock (INIT_SCHEMA_LOCK_KEY = 42) in another session defers cleanly
      const [got42] = await lockHolder`SELECT pg_try_advisory_lock(${INIT_SCHEMA_LOCK_KEY}) AS locked`;
      expect(got42?.locked).toBe(true);
      try {
        const deferSchema = await advancePendingHalfvecIndexBuild(eng, {
          autoThresholdBytes: FORCE_OVER_CACHE_THRESHOLD,
          availableDiskBytes: VERIFIED_DISK,
          shmAvailableBytes: VERIFIED_SHM,
        });
        expect(deferSchema).toEqual({ status: 'skipped', reason: 'schema_migration_in_flight' });
        expect(await annIndexValidity(eng, HALFVEC_CHUNK_INDEX_NAME)).toBeNull();
      } finally {
        await lockHolder`SELECT pg_advisory_unlock(${INIT_SCHEMA_LOCK_KEY})`;
      }

      // B2 pool_max=1: once incompatible migrations clear, dedicated DDL client builds cleanly without self-deadlock
      const builtPool1 = await advancePendingHalfvecIndexBuild(eng, {
        autoThresholdBytes: 1,
        availableDiskBytes: VERIFIED_DISK,
        shmAvailableBytes: VERIFIED_SHM,
      });
      expect(builtPool1.status).toBe('ready');
      expect(builtPool1.built).toBe(true);
      expect(await annIndexValidity(eng, HALFVEC_CHUNK_INDEX_NAME)).toBe(true);

      // Proof (a): ordinary schema-current startup (initSchema({ ifNeeded: true })) avoids ShareLock
      // and concurrent content_chunks writes complete cleanly without stalling while SHARE UPDATE EXCLUSIVE
      // (the exact lock held by CREATE INDEX CONCURRENTLY) is active AND during a live halfvec CIC build
      await startupEng.connect({
        engine: 'postgres',
        database_url: url5,
      });
      const prevLockTimeout = process.env.GBRAIN_SCHEMA_LOCK_TIMEOUT_SECONDS;
      process.env.GBRAIN_SCHEMA_LOCK_TIMEOUT_SECONDS = '2';
      try {
        // Deterministic lock check: hold SHARE UPDATE EXCLUSIVE on content_chunks (same lock as CIC)
        await lockHolder.begin(async tx => {
          await tx.unsafe('LOCK TABLE content_chunks IN SHARE UPDATE EXCLUSIVE MODE');
          // Schema-current initSchema({ ifNeeded: true }) must NOT acquire ShareLock or trip 2s lock_timeout
          await startupEng.initSchema({ ifNeeded: true });
          // Concurrent content_chunks write must NOT stall under a strict 2s lock_timeout
          await writer.begin(async wtx => {
            await wtx.unsafe("SET LOCAL lock_timeout = '2s'");
            const [insPage] = await wtx.unsafe<{ id: number }[]>(
              `INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
               VALUES ('proof/concurrent-write', 'default', 'note', 'Concurrent Write', 'ok',
                       '00000000-0000-4000-8000-000000000001'::uuid,
                       '00000000-0000-4000-8000-000000000001'::uuid, 4)
               RETURNING id`,
            );
            await wtx.unsafe(
              `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, model, embedded_text_hash)
               VALUES ($1, 0, 'concurrent write during CIC lock', 'compiled_truth', $2, md5('cw'))`,
              [insPage!.id, MODEL],
            );
          });
        });

        // Live concurrent CIC + parallel initSchema({ ifNeeded: true }) + concurrent write
        await eng.executeRaw(`DROP INDEX CONCURRENTLY IF EXISTS ${HALFVEC_CHUNK_INDEX_NAME}`);
        await Promise.all([
          buildHalfvecChunkIndex(eng, { availableDiskBytes: VERIFIED_DISK, shmAvailableBytes: VERIFIED_SHM }),
          startupEng.initSchema({ ifNeeded: true }),
          writer.begin(async wtx => {
            await wtx.unsafe("SET LOCAL lock_timeout = '2s'");
            await wtx.unsafe(`UPDATE content_chunks SET chunk_text = chunk_text WHERE chunk_index = 0 AND page_id = (SELECT id FROM pages WHERE slug = 'proof/concurrent-write')`);
          }),
        ]);
        expect(await annIndexValidity(eng, HALFVEC_CHUNK_INDEX_NAME)).toBe(true);
      } finally {
        if (prevLockTimeout === undefined) delete process.env.GBRAIN_SCHEMA_LOCK_TIMEOUT_SECONDS;
        else process.env.GBRAIN_SCHEMA_LOCK_TIMEOUT_SECONDS = prevLockTimeout;
      }

      // B3: rollback writes DB opt-out; loading merged config must NOT falsely block --drop-fp32-index,
      // while explicit file-plane opt-out DOES refuse --drop-fp32-index
      await dropHalfvecChunkIndex(eng);
      expect(await eng.getConfig(VECTOR_HALFVEC_INDEX_KEY)).toBe('false');
      const mergedAfterDrop = await loadConfigWithEngine(eng, { engine: 'postgres' } as GBrainConfig);
      expect(mergedAfterDrop).not.toBeNull();
      MERGED_CONFIG_BY_ENGINE.set(eng, mergedAfterDrop!);
      FILE_CONFIG_BY_ENGINE.set(eng, { engine: 'postgres', search: { vector_halfvec_index: false } } as GBrainConfig);
      await expect(buildHalfvecChunkIndex(eng, { dropFp32Index: true, availableDiskBytes: VERIFIED_DISK, shmAvailableBytes: VERIFIED_SHM })).rejects.toThrow(/config file/);
      expect(await annIndexValidity(eng, 'idx_chunks_embedding')).toBe(true);

      FILE_CONFIG_BY_ENGINE.set(eng, { engine: 'postgres' } as GBrainConfig);
      const rebuiltDrop = await buildHalfvecChunkIndex(eng, { dropFp32Index: true, availableDiskBytes: VERIFIED_DISK, shmAvailableBytes: VERIFIED_SHM });
      expect(rebuiltDrop.dropped_fp32_index).toBe(true);
      expect(await eng.getConfig(VECTOR_HALFVEC_INDEX_KEY)).toBe('true');
      expect(await annIndexValidity(eng, HALFVEC_CHUNK_INDEX_NAME)).toBe(true);
      expect(await annIndexValidity(eng, 'idx_chunks_embedding')).toBeNull();
    } finally {
      await lockHolder.end({ timeout: 2 }).catch(() => {});
      await writer.end({ timeout: 2 }).catch(() => {});
      await startupEng.disconnect().catch(() => {});
      await eng.disconnect().catch(() => {});
      await admin!.unsafe(`DROP DATABASE IF EXISTS ${db5} WITH (FORCE)`).catch(() => {});
    }
  }, 120_000);

  test('6. Non-superuser checkActiveBuild/zombie recovery with idle other-role sessions + active other-role fail-closed + cross-DB isolation', async () => {
    const dbApp = `${dbName}_nonsup`;
    const dbSib = `${dbName}_sibling`;
    const appRole = `${rlsRole}_app`;
    const appPass = 'hv_app_pass_123';
    await admin!.unsafe(`CREATE ROLE ${appRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS PASSWORD '${appPass}'`);
    await admin!.unsafe(`CREATE DATABASE ${dbApp}`);
    await admin!.unsafe(`CREATE DATABASE ${dbSib}`);

    const appUrl = dbUrlFor(dbApp, { user: appRole, password: appPass });
    const appSuUrl = dbUrlFor(dbApp);
    const sibUrl = dbUrlFor(dbSib);
    const appSuEng = new PostgresEngine();
    const appEng = new PostgresEngine();
    const sibEng = new PostgresEngine();
    const suIdle = postgres(appSuUrl, { max: 1, prepare: false });
    const suBuilder = postgres(appSuUrl, { max: 1, prepare: false });
    const txBlocker = postgres(appUrl, { max: 1, prepare: false });
    const sibLockHolder = postgres(sibUrl, { max: 1, prepare: false });

    try {
      // Superuser initializes schema once, then transfers table ownership to the non-superuser app role
      await appSuEng.connect({ engine: 'postgres', database_url: appSuUrl, poolSize: 2 });
      await appSuEng.initSchema();
      await appSuEng.executeRaw(`GRANT ALL ON SCHEMA public TO ${appRole}`);
      await appSuEng.executeRaw(`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${appRole}`);
      await appSuEng.executeRaw(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${appRole}`);
      await appSuEng.executeRaw(`ALTER TABLE content_chunks OWNER TO ${appRole}`);
      await appSuEng.executeRaw(`ALTER TABLE pages OWNER TO ${appRole}`);
      await appSuEng.executeRaw(`ALTER TABLE config OWNER TO ${appRole}`);
      await appSuEng.disconnect();

      await appEng.connect({ engine: 'postgres', database_url: appUrl, poolSize: 2 });
      await sibEng.connect({ engine: 'postgres', database_url: sibUrl, poolSize: 2 });
      await sibEng.initSchema();

      // Seed rows so CREATE INDEX CONCURRENTLY runs a real index build
      await appEng.executeRaw(`
        INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
        SELECT 'nonsup/p-' || i, 'default', 'note', 'NonSup ' || i, 'body ' || i,
               '00000000-0000-4000-8000-000000000001'::uuid,
               '00000000-0000-4000-8000-000000000001'::uuid, 4
        FROM generate_series(1, 20) i
      `);
      await appEng.executeRaw(`
        INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, model, embedded_text_hash, embedding)
        SELECT p.id, 0, 'chunk ' || p.id, 'compiled_truth', '${MODEL}', md5('chunk ' || p.id), e.v
        FROM pages p
        CROSS JOIN LATERAL (
          SELECT array_agg(((sin((p.id + g)::double precision) + 1.0) / 2.0)::real)::vector AS v
          FROM generate_series(1, ${DIM}) g
        ) e
      `);

      // Confirm non-superuser really sees '<insufficient privilege>' for the idle superuser backend
      await suIdle`SELECT 1`;
      const actRows = await appEng.executeRaw<{ query: string | null }>(
        `SELECT query FROM pg_stat_activity WHERE pid != pg_backend_pid() AND datname = current_database()`,
      );
      expect(actRows.some(r => r.query === '<insufficient privilege>')).toBe(true);

      // 1) Idle other-role session MUST NOT poison restricted=true: checkActiveBuild clears restricted & zombie drop succeeds
      expect(await checkActiveBuild(appEng, HALFVEC_CHUNK_INDEX_NAME)).toEqual({ active: false });
      await appEng.executeRaw(`CREATE INDEX ${HALFVEC_CHUNK_INDEX_NAME} ON content_chunks USING hnsw (((embedding)::halfvec(${DIM})) halfvec_cosine_ops)`);
      await suIdle.unsafe(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${HALFVEC_CHUNK_INDEX_NAME}'::regclass`);
      expect(await annIndexValidity(appEng, HALFVEC_CHUNK_INDEX_NAME)).toBe(false);
      const sweptNonSup = await dropZombieIndexes(appEng, ['content_chunks']);
      expect(sweptNonSup.dropped).toContain(HALFVEC_CHUNK_INDEX_NAME);
      expect(await annIndexValidity(appEng, HALFVEC_CHUNK_INDEX_NAME)).toBeNull();

      // 2) Active other-role CREATE INDEX CONCURRENTLY in SAME DB MUST still fail closed (restricted=true) for non-superuser,
      //    while a SIBLING DB on the same Postgres cluster sees neither active build nor incompatible migration!
      let releaseBlocker!: () => void;
      const blockerHeld = new Promise<void>(resolve => { releaseBlocker = resolve; });
      let txStarted!: () => void;
      const txReady = new Promise<void>(resolve => { txStarted = resolve; });
      const blockerDone = txBlocker.begin(async tx => {
        // Holding RowExclusiveLock on content_chunks forces CREATE INDEX CONCURRENTLY to enter
        // pg_stat_progress_create_index and pause deterministically in 'waiting for writers before build'
        await tx.unsafe('LOCK TABLE content_chunks IN ROW EXCLUSIVE MODE');
        await tx.unsafe('SELECT pg_current_xact_id()');
        txStarted();
        await blockerHeld;
      });
      await txReady;

      const suBuildDone = suBuilder.unsafe(
        `CREATE INDEX CONCURRENTLY ${HALFVEC_CHUNK_INDEX_NAME} ON content_chunks USING hnsw (((embedding)::halfvec(${DIM})) halfvec_cosine_ops)`,
      ).execute();
      try {
        // Wait until PG exposes the live CREATE INDEX CONCURRENTLY row in pg_stat_progress_create_index
        let sawProg = false;
        for (let i = 0; i < 150; i++) {
          const rows = await suIdle`SELECT pid FROM pg_stat_progress_create_index WHERE datname = current_database() AND pid != pg_backend_pid()`;
          if (rows.length > 0) { sawProg = true; break; }
          // gstack-timing-ok: bounded poll waiting for PG backend to enter pg_stat_progress_create_index
          await Bun.sleep(50);
        }
        if (!sawProg) throw new Error('timed out waiting for pg_stat_progress_create_index row');

        // Non-superuser in SAME DB fails closed (index_relid IS NULL for other role)
        expect(await checkActiveBuild(appEng, HALFVEC_CHUNK_INDEX_NAME)).toEqual({ active: false, restricted: true });

        // Sibling DB on the SAME cluster MUST NOT see dbApp's active build
        expect(await checkActiveBuild(sibEng, HALFVEC_CHUNK_INDEX_NAME)).toEqual({ active: false });
        expect(await checkIncompatibleHalfvecMigrationInFlight(sibEng)).toBeNull();
      } finally {
        releaseBlocker();
        await blockerDone.catch(() => {});
        await suBuildDone;
      }
      expect(await annIndexValidity(appEng, HALFVEC_CHUNK_INDEX_NAME)).toBe(true);

      // 3) Cross-DB pg_locks isolation: INIT_SCHEMA_LOCK_KEY held in dbSib MUST NOT defer dbApp,
      //    while still deferring dbSib itself!
      const [gotSibLock] = await sibLockHolder`SELECT pg_try_advisory_lock(${INIT_SCHEMA_LOCK_KEY}) AS locked`;
      expect(gotSibLock?.locked).toBe(true);
      try {
        expect(await checkIncompatibleHalfvecMigrationInFlight(appEng)).toBeNull();
        expect(await checkIncompatibleHalfvecMigrationInFlight(sibEng)).toBe('schema_migration_in_flight');
      } finally {
        await sibLockHolder`SELECT pg_advisory_unlock(${INIT_SCHEMA_LOCK_KEY})`;
      }

      // 4) Genuine view inaccessibility (42501 permission denied in disposable dbApp) MUST fail closed
      await suIdle.unsafe('REVOKE SELECT ON pg_catalog.pg_stat_progress_create_index FROM PUBLIC');
      try {
        expect(await checkActiveBuild(appEng, HALFVEC_CHUNK_INDEX_NAME)).toEqual({ active: false, restricted: true });
        expect(await checkIncompatibleHalfvecMigrationInFlight(appEng)).toBe('content_chunks_index_build_in_progress');
      } finally {
        await suIdle.unsafe('GRANT SELECT ON pg_catalog.pg_stat_progress_create_index TO PUBLIC').catch(() => {});
      }
      await suIdle.unsafe('REVOKE SELECT ON pg_catalog.pg_locks FROM PUBLIC');
      try {
        expect(await checkIncompatibleHalfvecMigrationInFlight(appEng)).toBe('schema_migration_in_flight');
      } finally {
        await suIdle.unsafe('GRANT SELECT ON pg_catalog.pg_locks TO PUBLIC').catch(() => {});
      }
    } finally {
      await sibLockHolder.end({ timeout: 2 }).catch(() => {});
      await txBlocker.end({ timeout: 2 }).catch(() => {});
      await suBuilder.end({ timeout: 2 }).catch(() => {});
      await suIdle.end({ timeout: 2 }).catch(() => {});
      await sibEng.disconnect().catch(() => {});
      await appEng.disconnect().catch(() => {});
      await appSuEng.disconnect().catch(() => {});
      await admin!.unsafe(`DROP DATABASE IF EXISTS ${dbSib} WITH (FORCE)`).catch(() => {});
      await admin!.unsafe(`DROP DATABASE IF EXISTS ${dbApp} WITH (FORCE)`).catch(() => {});
      await admin!.unsafe(`DROP ROLE IF EXISTS ${appRole}`).catch(() => {});
    }
  }, 120_000);

  test('7. Real Postgres lock-bound proof: ACCESS EXCLUSIVE on content_chunks with active halfvec index never hangs searchVector or explainVectorSearch', async () => {
    const dbLock = `gbrain_test_hv_lock_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    await admin!.unsafe(`CREATE DATABASE ${dbLock}`);
    const lockUrl = dbUrlFor(dbLock);
    const setupEng = new PostgresEngine();
    const locker = postgres(lockUrl, { max: 1, prepare: false });
    try {
      await setupEng.connect({ engine: 'postgres', database_url: lockUrl, poolSize: 2 });
      await setupEng.initSchema();
      await setupEng.executeRaw(`
        INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
        VALUES ('lock/p-1', 'default', 'note', 'Lock P1', 'lock test body',
                '00000000-0000-4000-8000-000000000001'::uuid,
                '00000000-0000-4000-8000-000000000001'::uuid, 4)
      `);
      const qVec = unitVec({ 0: 1, 1: 0.5, 2: 0.25 });
      await setupEng.executeRaw(
        `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, model, embedded_text_hash, embedding)
         SELECT id, 0, 'lock test body', 'compiled_truth', $1, md5('lock test body'), $2::text::vector FROM pages WHERE slug = 'lock/p-1'`,
        [MODEL, toPgVec(qVec)],
      );
      await setupEng.executeRaw(`CREATE INDEX ${HALFVEC_CHUNK_INDEX_NAME} ON content_chunks USING hnsw (((embedding)::halfvec(${DIM})) halfvec_cosine_ops)`);
      await setupEng.executeRaw('ANALYZE pages');
      await setupEng.executeRaw('ANALYZE content_chunks');
      await setupEng.disconnect();

      const underLock = async <T>(fn: (fresh: PostgresEngine) => Promise<T>): Promise<'hung' | { value: T } | { code: string }> => {
        const fresh = new PostgresEngine();
        await fresh.connect({ engine: 'postgres', database_url: lockUrl, poolSize: 2 });
        let release!: () => void;
        const released = new Promise<void>(r => { release = r; });
        let locked!: () => void;
        const lockedUp = new Promise<void>(r => { locked = r; });
        const held = locker.begin(async tx => {
          await tx.unsafe('LOCK TABLE content_chunks IN ACCESS EXCLUSIVE MODE');
          locked();
          await released;
        }).catch(() => {});
        await lockedUp;
        const call = fn(fresh).then(
          value => ({ value }),
          (err: unknown) => ({ code: String((err as { code?: string })?.code ?? (err as Error)?.message) }),
        );
        try {
          return await Promise.race([call, new Promise<'hung'>(r => setTimeout(() => r('hung'), 25_000))]);
        } finally {
          release();
          await held;
          await call;
          await fresh.disconnect();
        }
      };

      const metas: unknown[] = [];
      const searchRes = await underLock(fresh => fresh.searchVector(qVec, { onVectorPoolMeta: m => { metas.push(m); } }));
      expect(searchRes).toEqual({ value: [] });
      expect(metas).toEqual([expect.objectContaining({ underfilled: true, incomplete: true, reason: 'deadline' })]);

      const explainRes = await underLock(fresh => fresh.explainVectorSearch(qVec));
      expect(explainRes).toEqual({ code: '57014' });

      // After lock release, a fresh engine uses idx_chunks_embedding_halfvec cleanly
      const verifyEng = new PostgresEngine();
      await verifyEng.connect({ engine: 'postgres', database_url: lockUrl, poolSize: 2 });
      try {
        const hits = await verifyEng.searchVector(qVec);
        expect(hits.map(h => h.slug)).toEqual(['lock/p-1']);
        const plan = await verifyEng.explainVectorSearch(qVec);
        expect(JSON.stringify(plan)).toContain(HALFVEC_CHUNK_INDEX_NAME);
      } finally {
        await verifyEng.disconnect();
      }

      // CLI writeHalfvec() regression: GBRAIN_DATABASE_URL works env-only (no config.json),
      // overrides a pglite config.json, and bare DATABASE_URL refuses a foreign non-gbrain DB
      const tmpHome = mkdtempSync(join(tmpdir(), 'gbrain-hv-cli-'));
      const dbForeign = `gbrain_test_hv_foreign_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
      await admin!.unsafe(`CREATE DATABASE ${dbForeign}`);
      const foreignConn = postgres(dbUrlFor(dbForeign), { max: 1, prepare: false });
      try {
        await foreignConn.unsafe('CREATE TABLE unrelated_app_records (id integer primary key)');
        await foreignConn.end({ timeout: 2 });

        const runHalfvecCli = (envPatch: Record<string, string | undefined>) => {
          const childEnv: Record<string, string> = {};
          for (const [k, v] of Object.entries(process.env)) {
            if (v !== undefined) childEnv[k] = v;
          }
          delete childEnv.DATABASE_URL;
          delete childEnv.GBRAIN_DATABASE_URL;
          delete childEnv.GBRAIN_BRAIN_ID;
          delete childEnv.GBRAIN_SOURCE;
          childEnv.GBRAIN_HOME = tmpHome;
          childEnv.HOME = tmpHome;
          for (const [k, v] of Object.entries(envPatch)) {
            if (v === undefined) delete childEnv[k];
            else childEnv[k] = v;
          }
          return Bun.spawnSync([process.execPath, 'run', 'src/cli.ts', 'embeddings', 'halfvec', 'status', '--json'], {
            cwd: process.cwd(),
            env: childEnv,
            stdout: 'pipe',
            stderr: 'pipe',
          });
        };

        // 1) Env-only Postgres (no config.json on disk)
        const envOnly = runHalfvecCli({ GBRAIN_DATABASE_URL: lockUrl });
        expect(envOnly.exitCode).toBe(0);
        const envOnlyJson = JSON.parse(new TextDecoder().decode(envOnly.stdout)) as {
          halfvec_index: { valid: boolean } | null;
          halfvec_ready_for_search: boolean;
        };
        expect(envOnlyJson.halfvec_index?.valid).toBe(true);
        expect(envOnlyJson.halfvec_ready_for_search).toBe(true);

        // 2) GBRAIN_DATABASE_URL overrides a pglite config.json in GBRAIN_HOME
        mkdirSync(join(tmpHome, '.gbrain'), { recursive: true });
        writeFileSync(
          join(tmpHome, '.gbrain', 'config.json'),
          JSON.stringify({ engine: 'pglite', pglite_dir: join(tmpHome, '.gbrain', 'pglite') }),
        );
        const overrideRes = runHalfvecCli({ GBRAIN_DATABASE_URL: lockUrl });
        expect(overrideRes.exitCode).toBe(0);
        const overrideJson = JSON.parse(new TextDecoder().decode(overrideRes.stdout)) as {
          halfvec_index: { valid: boolean } | null;
          halfvec_ready_for_search: boolean;
        };
        expect(overrideJson.halfvec_index?.valid).toBe(true);
        expect(overrideJson.halfvec_ready_for_search).toBe(true);

        // 3) Bare DATABASE_URL pointing at a foreign DB is refused by assertNotForeignDatabase
        const foreignRes = runHalfvecCli({ DATABASE_URL: dbUrlFor(dbForeign) });
        expect(foreignRes.exitCode).not.toBe(0);
        const foreignOut = new TextDecoder().decode(foreignRes.stdout) + new TextDecoder().decode(foreignRes.stderr);
        expect(foreignOut).toContain('foreign_database');
      } finally {
        await foreignConn.end({ timeout: 2 }).catch(() => {});
        rmSync(tmpHome, { recursive: true, force: true });
        await admin!.unsafe(`DROP DATABASE IF EXISTS ${dbForeign} WITH (FORCE)`).catch(() => {});
      }
    } finally {
      await locker.end({ timeout: 2 }).catch(() => {});
      await setupEng.disconnect().catch(() => {});
      await admin!.unsafe(`DROP DATABASE IF EXISTS ${dbLock} WITH (FORCE)`).catch(() => {});
    }
  }, 120_000);

  test('8. Real Postgres FORCE ROW LEVEL SECURITY: v359 treats populated table as populated (never runs unguarded CREATE or drops idx_chunks_embedding)', async () => {
    const dbRls = `gbrain_test_hv_rls_${randomUUID().slice(0, 8)}`;
    const roleName = `hv_rls_owner_${randomUUID().slice(0, 8)}`;
    await admin!.unsafe(`CREATE DATABASE ${dbRls}`);
    const suUrl = dbUrlFor(dbRls);
    const suEng = new PostgresEngine();
    const roleUrlObj = new URL(suUrl);
    roleUrlObj.username = roleName;
    roleUrlObj.password = 'rls_test_pw';
    let roleEng: PostgresEngine | null = null;
    try {
      await suEng.connect({ engine: 'postgres', database_url: suUrl, poolSize: 2 });
      await suEng.initSchema();
      await suEng.executeRaw(`
        INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
        VALUES ('rls/p-1', 'default', 'note', 'RLS P1', 'rls test body',
                '00000000-0000-4000-8000-000000000001'::uuid,
                '00000000-0000-4000-8000-000000000001'::uuid, 4)
      `);
      const qVec = unitVec({ 0: 1, 1: 0.5, 2: 0.25 });
      await suEng.executeRaw(
        `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, model, embedded_text_hash, embedding)
         SELECT id, 0, 'rls test body', 'compiled_truth', $1, md5('rls test body'), $2::text::vector FROM pages WHERE slug = 'rls/p-1'`,
        [MODEL, toPgVec(qVec)],
      );
      expect(await annIndexValidity(suEng, 'idx_chunks_embedding')).toBe(true);
      expect(await annIndexValidity(suEng, HALFVEC_CHUNK_INDEX_NAME)).toBeNull();

      // Create a non-superuser role that owns content_chunks & config (docs/reference/engines-internals.md:283 topology)
      await suEng.executeRaw(`CREATE ROLE ${roleName} LOGIN PASSWORD 'rls_test_pw' NOSUPERUSER NOBYPASSRLS`);
      await suEng.executeRaw(`GRANT USAGE, CREATE ON SCHEMA public TO ${roleName}`);
      await suEng.executeRaw(`GRANT ALL ON ALL TABLES IN SCHEMA public TO ${roleName}`);
      await suEng.executeRaw(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${roleName}`);
      await suEng.executeRaw(`ALTER TABLE content_chunks OWNER TO ${roleName}`);
      await suEng.executeRaw(`ALTER TABLE config OWNER TO ${roleName}`);
      await suEng.executeRaw(`ALTER TABLE content_chunks ENABLE ROW LEVEL SECURITY`);
      await suEng.executeRaw(`ALTER TABLE content_chunks FORCE ROW LEVEL SECURITY`);
      await suEng.executeRaw(
        `CREATE POLICY hv_scope_gate ON content_chunks FOR ALL USING (EXISTS (SELECT 1 FROM pages p WHERE p.id = content_chunks.page_id AND p.source_id = ANY(string_to_array(coalesce(current_setting('app.scopes', true), ''), ','))))`,
      );

      roleEng = new PostgresEngine();
      await roleEng.connect({ engine: 'postgres', database_url: roleUrlObj.toString(), poolSize: 2 });

      // Non-vacuous proof: with app.scopes unset, EXISTS returns false while row_security_active is true
      const [vis] = await roleEng.executeRaw<{ has_rows: boolean; rls_active: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM content_chunks LIMIT 1) AS has_rows,
                pg_catalog.row_security_active(to_regclass('content_chunks')) AS rls_active`,
      );
      expect(vis?.has_rows).toBe(false);
      expect(vis?.rls_active).toBe(true);

      // Run v359 migration with explicit opt-in under FORCE RLS: must NOT enter fresh-install branch or drop idx_chunks_embedding
      await applyHalfvecChunkIndexMigration(roleEng, {
        env: { [VECTOR_HALFVEC_INDEX_ENV]: '1' },
        autoThresholdBytes: 1,
      });
      expect(await annIndexValidity(suEng, HALFVEC_CHUNK_INDEX_NAME)).toBeNull();
      expect(await annIndexValidity(suEng, 'idx_chunks_embedding')).toBe(true);
      expect(await suEng.getConfig(VECTOR_HALFVEC_STATE_KEY)).toBe('pending');

      // Requirement 4: No permission broadening or RLS disablement was introduced
      const [roleAfter] = await suEng.executeRaw<{ rolsuper: boolean; rolbypassrls: boolean }>(
        `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1`,
        [roleName],
      );
      expect(roleAfter).toEqual({ rolsuper: false, rolbypassrls: false });
      const [tblRls] = await suEng.executeRaw<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = to_regclass('public.content_chunks')`,
      );
      expect(tblRls).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      const [visAfter] = await roleEng.executeRaw<{ cnt: number; rls_active: boolean }>(
        `SELECT COUNT(*)::int AS cnt, pg_catalog.row_security_active(to_regclass('content_chunks')) AS rls_active FROM content_chunks`,
      );
      expect(visAfter).toEqual({ cnt: 0, rls_active: true });

      // Requirement 2 (real PG16): Missing/ambiguous visibility evidence fails closed (never assumes physical emptiness)
      const ambiguousRoleProxy = {
        kind: roleEng.kind,
        getConfig: (k: string) => roleEng!.getConfig(k),
        withReservedConnection: roleEng.withReservedConnection.bind(roleEng),
        executeRaw: async <T>(sql: string, params?: unknown[]): Promise<T[]> => {
          if (sql.includes('AS has_rows') && sql.includes('AS heap_bytes')) {
            // Simulate missing/ambiguous visibility evidence (NULL from hidden/unresolved relation)
            return [{ has_rows: null, row_security_active: null, heap_bytes: null } as T];
          }
          return roleEng!.executeRaw<T>(sql, params);
        },
      };
      await applyHalfvecChunkIndexMigration(ambiguousRoleProxy as never, {
        env: { [VECTOR_HALFVEC_INDEX_ENV]: '1' },
        autoThresholdBytes: 1,
      });
      expect(await annIndexValidity(suEng, HALFVEC_CHUNK_INDEX_NAME)).toBeNull();
      expect(await annIndexValidity(suEng, 'idx_chunks_embedding')).toBe(true);

      // Sibling guard: stripCanonicalChunkEmbeddingIndexIfHalfvecOnly strips idx_chunks_embedding on populated compact-only brain under FORCE RLS
      await suEng.executeRaw('DROP INDEX CONCURRENTLY IF EXISTS idx_chunks_embedding');
      await suEng.setConfig(VECTOR_HALFVEC_STATE_KEY, 'ready');
      const canonicalSql = 'CREATE INDEX IF NOT EXISTS idx_chunks_embedding ON content_chunks USING hnsw (embedding vector_cosine_ops);';
      const stripped = await stripCanonicalChunkEmbeddingIndexIfHalfvecOnly((sql) => roleEng!.executeRaw(sql), canonicalSql);
      expect(stripped).not.toContain('CREATE INDEX');
      expect(stripped).toContain('idx_chunks_embedding skipped');

      // Requirement 3 (real PG16): Genuinely empty non-RLS table path still works end-to-end
      const dbEmpty = `gbrain_test_hv_empty_${randomUUID().slice(0, 8)}`;
      await admin!.unsafe(`CREATE DATABASE ${dbEmpty}`);
      const emptyEng = new PostgresEngine();
      try {
        await emptyEng.connect({ engine: 'postgres', database_url: dbUrlFor(dbEmpty), poolSize: 2 });
        await emptyEng.initSchema();
        expect(await annIndexValidity(emptyEng, 'idx_chunks_embedding')).toBe(true);
        expect(await annIndexValidity(emptyEng, HALFVEC_CHUNK_INDEX_NAME)).toBeNull();
        await applyHalfvecChunkIndexMigration(emptyEng, { env: { [VECTOR_HALFVEC_INDEX_ENV]: '1' } });
        expect(await annIndexValidity(emptyEng, HALFVEC_CHUNK_INDEX_NAME)).toBe(true);
        expect(await annIndexValidity(emptyEng, 'idx_chunks_embedding')).toBeNull();
        expect(await emptyEng.getConfig(VECTOR_HALFVEC_STATE_KEY)).toBe('ready');
      } finally {
        await emptyEng.disconnect().catch(() => {});
        await admin!.unsafe(`DROP DATABASE IF EXISTS ${dbEmpty} WITH (FORCE)`).catch(() => {});
      }
    } finally {
      await roleEng?.disconnect().catch(() => {});
      await suEng.disconnect().catch(() => {});
      await admin!.unsafe(`DROP DATABASE IF EXISTS ${dbRls} WITH (FORCE)`).catch(() => {});
      await admin!.unsafe(`DROP ROLE IF EXISTS ${roleName}`).catch(() => {});
    }
  }, 120_000);

  test('10. embeddingMismatchMessage SQL recipe drops idx_chunks_embedding_halfvec and clears state so 3072 -> 1536 upsertChunks and searchVector succeed', async () => {
    const dbDim = `gbrain_test_hv_dim_recipe_${randomUUID().slice(0, 8)}`;
    await admin!.unsafe(`CREATE DATABASE ${dbDim}`);
    const eng = new PostgresEngine();
    const rawSql = postgres(dbUrlFor(dbDim), { max: 1, prepare: false });
    try {
      configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 3072, env: {} });
      await eng.connect({ engine: 'postgres', database_url: dbUrlFor(dbDim), poolSize: 2 });
      await eng.initSchema();

      expect(await annIndexValidity(eng, HALFVEC_CHUNK_INDEX_NAME)).toBe(true);
      expect(await annIndexValidity(eng, 'idx_chunks_embedding')).toBeNull();
      expect(await eng.getConfig(VECTOR_HALFVEC_STATE_KEY)).toBe('ready');

      await eng.putPage('hv/dim-recipe-target', {
        type: 'note',
        title: 'Dimension Change Recipe Target',
        compiled_truth: 'Manual Postgres dimension change regression proof.',
      }, { sourceId: 'default' });
      await eng.sealChunks('hv/dim-recipe-target', [{
        chunk_index: 0,
        chunk_text: 'Manual Postgres dimension change regression proof.',
        chunk_source: 'compiled_truth',
        model: 'openai:text-embedding-3-large',
        embedding: unitVec({ 0: 0.9, 1: 0.4 }, 3072),
      }], { sourceId: 'default' });

      const msg = embeddingMismatchMessage({
        currentDims: 3072,
        requestedDims: 1536,
        requestedModel: 'openai:text-embedding-3-large',
        source: 'init',
        engineKind: 'postgres',
      });
      const recipeMatch = msg.match(/\n(  BEGIN;[\s\S]*?  COMMIT;)\n/);
      expect(recipeMatch).not.toBeNull();
      const recipeSql = recipeMatch![1]!.replace(/^  /gm, '');

      await rawSql.unsafe(recipeSql);
      invalidateHalfvecCatalogCache(eng);

      expect(await annIndexValidity(eng, HALFVEC_CHUNK_INDEX_NAME)).toBeNull();
      expect(await annIndexValidity(eng, 'idx_chunks_embedding')).toBe(true);
      expect(await eng.getConfig(VECTOR_HALFVEC_STATE_KEY)).toBeNull();

      configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
      const vec1536 = unitVec({ 0: 0.9, 1: 0.4 }, 1536);
      await eng.upsertChunks('hv/dim-recipe-target', [{
        chunk_index: 0,
        chunk_text: 'Manual Postgres dimension change regression proof.',
        chunk_source: 'compiled_truth',
        model: 'openai:text-embedding-3-large',
        embedding: vec1536,
      }], { sourceId: 'default' });
      await eng.sealChunks('hv/dim-recipe-target', [{
        chunk_index: 0,
        chunk_text: 'Manual Postgres dimension change regression proof.',
        chunk_source: 'compiled_truth',
        model: 'openai:text-embedding-3-large',
        embedding: vec1536,
      }], { sourceId: 'default' });

      const hits = await eng.searchVector(vec1536, {
        limit: 5,
        sourceId: 'default',
        embeddingColumn: {
          name: 'embedding',
          type: 'vector',
          dimensions: 1536,
          embeddingModel: 'openai:text-embedding-3-large',
        },
      });
      expect(hits.map(h => h.slug)).toContain('hv/dim-recipe-target');

      // Explicit opted_out state stays preserved when re-running the recipe
      await eng.setConfig(VECTOR_HALFVEC_STATE_KEY, 'opted_out');
      await rawSql.unsafe(recipeSql);
      expect(await eng.getConfig(VECTOR_HALFVEC_STATE_KEY)).toBe('opted_out');
    } finally {
      configureGateway({ embedding_model: MODEL, embedding_dimensions: DIM, env: {} });
      await rawSql.end().catch(() => {});
      await eng.disconnect().catch(() => {});
      await admin!.unsafe(`DROP DATABASE IF EXISTS ${dbDim} WITH (FORCE)`).catch(() => {});
    }
  }, 120_000);
});
