/**
 * Parameterized multi-process PostgreSQL 16 + PgBouncer transaction-pooler
 * topology regression suite.
 *
 * Reuses the existing CI PgBouncer fixture contract (GBRAIN_PGBOUNCER_URL +
 * GBRAIN_PGBOUNCER_DIRECT_URL, same pattern as test/e2e/reconcile-pgbouncer.test.ts)
 * and verifies all landed pooled-Postgres reliability improvements together on
 * an isolated synthetic database:
 *   - Transaction-pooler search lane (?prepare=false, max_pipeline=0)
 *   - Capped direct control/DDL lane (GBRAIN_DIRECT_DATABASE_URL + GBRAIN_DIRECT_POOL_SIZE)
 *   - Process-isolated background indexing worker (scripts/bench/pooled-pg-topology-regression.ts --job-worker)
 *   - Streaming broad vector index walk (idx_chunks_embedding, zero Materialize) + ACL isolation
 *   - 5-bucket outcome telemetry parity (in-process observer vs flushed search_telemetry DB)
 *   - Concurrent cold starts + warm fast-path DDL skip + forced replay with 0 40P01 deadlocks
 *   - Genuine PG16 SQLSTATE 57014 timeout fallbacks through PgBouncer transaction pooling
 *   - Clean hook for the skinny keyword projection (chunk_fts) verification leg
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import postgres from '#postgres';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { refreshProjectionStatistics } from '../../src/core/search/projection-statistics.ts';
import { hybridSearch } from '../../src/core/search/hybrid.ts';
import type { HybridSearchMeta } from '../../src/core/types.ts';
import { buildVectorSearchStatement, INDEX_WALK_SETTINGS } from '../../src/core/search/vector-statement.ts';
import { getTelemetryWriter, readSearchStats, _resetTelemetryWriterForTest } from '../../src/core/search/telemetry.ts';
import { withSearchOutcomeObserver, type SearchOutcomeRecord } from '../../src/core/search/outcome-telemetry.ts';
import { SCHEMA_REPLAY_FINGERPRINT_KEY } from '../../src/core/postgres-engine/schema-replay.ts';
import { invalidateChunkFtsReadiness, resolveChunkFtsRouting } from '../../src/core/postgres-engine/chunk-fts-readiness.ts';
import { USE_CHUNK_FTS_KEY } from '../../src/core/search/chunk-fts-config.ts';
import {
  COMMON_CORPUS_TERMS,
  SYNTHETIC_PAGE_TYPES,
  SYNTHETIC_SUBTOPICS,
  SYNTHETIC_TOPICS,
  buildQueryWorkload,
  buildSourceShares,
  embedSyntheticQueryText,
  hashSeed,
  summarizeObservedOutcomes,
  syntheticEmbedding,
} from '../../scripts/bench/search-outcome-baseline-lib.ts';
import {
  DEFAULT_E2E_TOPOLOGY_PROFILE,
  assertDistinctPgBouncerEndpoints,
  buildIsolatedBenchWorkerEnv,
  normalizePgEndpoint,
  probeKeywordProjectionLeg,
  topologyProfileFromEnv,
} from '../../scripts/bench/pooled-pg-topology-lib.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { withEnv } from '../helpers/with-env.ts';

if (process.env.GBRAIN_CI_REQUIRE_PGBOUNCER === '1') {
  assertDistinctPgBouncerEndpoints(process.env.GBRAIN_PGBOUNCER_URL, process.env.GBRAIN_PGBOUNCER_DIRECT_URL);
}
const pooled = process.env.GBRAIN_PGBOUNCER_URL ?? process.env.DATABASE_URL;
const direct = process.env.GBRAIN_PGBOUNCER_DIRECT_URL ?? process.env.DATABASE_URL;
const available = Boolean(pooled && direct);

const REPO_ROOT = resolve(import.meta.dir, '..', '..');
const MODEL = 'openai:text-embedding-3-large';
const profile = topologyProfileFromEnv(process.env, DEFAULT_E2E_TOPOLOGY_PROFILE);
const sourceIds = Array.from({ length: profile.sources }, (_, i) => `synth-src-${i}`);

const PRIVATE_CANARY_TOKEN = 'synth_private_canary_7711';
const CROSS_SOURCE_CANARY_TOKEN = 'synth_cross_source_canary_7712';
const TIMEOUT_PROBE_TOKEN = 'quokka_pooled_timeout_beacon';

type PlanNode = {
  'Node Type'?: string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'CTE Name'?: string;
  'Join Filter'?: string;
  Plans?: PlanNode[];
};

function collectPlanNodes(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(collectPlanNodes)];
}

function is40P01(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; sqlState?: unknown; message?: unknown };
  return e.code === '40P01' || e.sqlState === '40P01' || /40P01|deadlock detected/i.test(String(e.message ?? ''));
}

async function dbDeadlockCount(admin: ReturnType<typeof postgres>, dbName: string): Promise<number> {
  const [row] = await admin.unsafe<{ deadlocks: string | number }[]>(
    'SELECT deadlocks FROM pg_stat_database WHERE datname = $1',
    [dbName],
  );
  return Number(row?.deadlocks ?? 0);
}

async function withTableLock<T>(
  url: string,
  lockSql: string,
  fn: () => Promise<T>,
): Promise<T> {
  const holder = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  const locked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const held = holder.begin(async tx => {
    await tx.unsafe("SET LOCAL lock_timeout = '10s'");
    await tx.unsafe("SET LOCAL idle_in_transaction_session_timeout = '30s'");
    await tx.unsafe(lockSql);
    locked.resolve();
    await release.promise;
  }).catch(err => {
    locked.reject(err);
  });
  try {
    await locked.promise;
    return await fn();
  } finally {
    release.resolve();
    await held;
    await holder.end({ timeout: 5 }).catch(() => {});
  }
}

/**
 * Read which keyword table `engine` uses and keep that answer from running out while `fn` runs. It holds for 15 s, and a
 * slow machine can take longer over `fn`: the engine then asks again, hits the lock and reports another reason.
 */
async function withKeptReadiness<T>(engine: PostgresEngine, fn: () => Promise<T>): Promise<T> {
  invalidateChunkFtsReadiness(engine);
  expect((await resolveChunkFtsRouting(engine)).active).toBe(true);
  const slot = Object.getOwnPropertySymbols(engine).find(s => s.description === 'gbrain.chunkFtsReadiness')!;
  const answers = [...(engine as unknown as Record<symbol, Map<string, { at: number }>>)[slot]!.values()];
  for (const answer of answers) answer.at = Number.POSITIVE_INFINITY;
  try {
    return await fn();
  } finally {
    for (const answer of answers) answer.at = Date.now();
  }
}

describe.skipIf(!available)('parameterized multi-process PG16 + PgBouncer topology regression', () => {
  let home = '';
  let database = '';
  let directDbUrl = '';
  let pooledDbUrl = '';
  let admin: ReturnType<typeof postgres> | undefined;
  let controlEngine: PostgresEngine | undefined;
  let searchEngine: PostgresEngine | undefined;

  beforeAll(async () => {
    assertSafeE2eDatabaseUrl(direct!);
    home = mkdtempSync(join(tmpdir(), 'gbrain-pooled-topo-'));
    database = `gbrain_test_pooled_topo_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    admin = postgres(direct!, { max: 2, prepare: false, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE ${database}`);

    const dUrl = new URL(direct!);
    dUrl.pathname = `/${database}`;
    directDbUrl = dUrl.toString();

    const pUrl = new URL(pooled!);
    pUrl.pathname = `/${database}`;
    pUrl.searchParams.set('prepare', 'false');
    pooledDbUrl = pUrl.toString();

    configureGateway({
      embedding_model: MODEL,
      embedding_dimensions: profile.dims,
      env: { OPENAI_API_KEY: 'synthetic-pooled-e2e-no-network' },
    });
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({
      embeddings: values.map(v => Array.from(embedSyntheticQueryText(v, profile.dims, profile.seed))),
      values,
      warnings: [],
      usage: { tokens: values.length },
    })) as never);

    await withEnv({
      GBRAIN_HOME: home,
      GBRAIN_DIRECT_DATABASE_URL: directDbUrl,
      GBRAIN_DIRECT_POOL_SIZE: String(profile.directPoolMax),
    }, async () => {
      controlEngine = new PostgresEngine();
      await controlEngine.connect({ database_url: directDbUrl, poolSize: profile.directPoolMax });
      await controlEngine.initSchema();
      await controlEngine.setConfig('search.reranker.enabled', 'false');
      await controlEngine.setConfig('search.keyword_statement_timeout_ms', String(profile.keywordTimeoutMs));

      for (const sid of sourceIds) {
        await controlEngine.executeRaw(
          "INSERT INTO sources (id, name, config) VALUES ($1, $1, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
          [sid],
        );
      }

      const shares = buildSourceShares(profile.sources);
      let cum = 0;
      const sourceCase = shares.map((s, idx) => {
        cum += s;
        return idx === shares.length - 1
          ? `ELSE '${sourceIds[idx]}'`
          : `WHEN ((i * 2654435761::bigint) % 10000) < ${Math.round(cum * 10000)} THEN '${sourceIds[idx]}'`;
      }).join(' ');
      const typeArr = `ARRAY[${SYNTHETIC_PAGE_TYPES.map(t => `'${t}'`).join(',')}]`;
      const topicArr = `ARRAY[${SYNTHETIC_TOPICS.map(t => `'${t}'`).join(',')}]`;
      const subtopicArr = `ARRAY[${SYNTHETIC_SUBTOPICS.map(t => `'${t}'`).join(',')}]`;
      const commonArr = `ARRAY[${COMMON_CORPUS_TERMS.map(t => `'${t}'`).join(',')}]`;
      const privMod = Math.max(1, Math.round(profile.privateRatio * 1000));

      await controlEngine.executeRaw(
        `INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, knowledge_revision, text_projection_revision, chunker_version)
         SELECT 'synth/' || (${typeArr})[1 + (i % ${SYNTHETIC_PAGE_TYPES.length})] || '/doc-' || i,
                CASE ${sourceCase} END,
                (${typeArr})[1 + (i % ${SYNTHETIC_PAGE_TYPES.length})],
                'Synthetic ' || (${topicArr})[1 + (i % ${SYNTHETIC_TOPICS.length})] || ' ' || (${subtopicArr})[1 + ((i / 3) % ${SYNTHETIC_SUBTOPICS.length})] || ' Doc ' || i,
                'Synthetic ' || (${topicArr})[1 + (i % ${SYNTHETIC_TOPICS.length})] || ' summary for doc-' || i,
                CASE WHEN ((i * 1103515245::bigint) % 1000) < ${privMod} THEN '{"visibility":"private"}'::jsonb ELSE '{}'::jsonb END,
                '00000000-0000-4000-8000-000000000001'::uuid,
                '00000000-0000-4000-8000-000000000001'::uuid,
                4
         FROM generate_series(1, ${profile.pages}) i`,
      );

      // Seed ACL canaries + deterministic timeout probe page
      const privVec = '[' + Array.from(embedSyntheticQueryText(PRIVATE_CANARY_TOKEN, profile.dims, profile.seed), x => x.toFixed(5)).join(',') + ']';
      const crossVec = '[' + Array.from(embedSyntheticQueryText(CROSS_SOURCE_CANARY_TOKEN, profile.dims, profile.seed), x => x.toFixed(5)).join(',') + ']';
      const probeVec = '[' + Array.from(embedSyntheticQueryText(TIMEOUT_PROBE_TOKEN, profile.dims, profile.seed), x => x.toFixed(5)).join(',') + ']';

      await controlEngine.executeRaw(
        `INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, knowledge_revision, text_projection_revision, chunker_version) VALUES
         ('synth/private/canary-0', $1, 'note', 'Private Canary', $2, '{"visibility":"private"}'::jsonb, '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4),
         ('synth/cross/canary-1', $3, 'note', 'Cross Source Canary', $4, '{}'::jsonb, '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4),
         ('synth/probe/timeout-beacon', $1, 'note', $5, $6, '{}'::jsonb, '00000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-000000000001'::uuid, 4)`,
        [
          sourceIds[0],
          `Confidential ${PRIVATE_CANARY_TOKEN} aurora scheduler update`,
          sourceIds[1],
          `Scoped ${CROSS_SOURCE_CANARY_TOKEN} aurora scheduler update`,
          `Synthetic ${TIMEOUT_PROBE_TOKEN} title`,
          `Synthetic ${TIMEOUT_PROBE_TOKEN} telemetry beacon record`,
        ],
      );

      const bankSize = 24;
      await controlEngine.transaction(async tx => {
        await tx.executeRaw(`CREATE TEMP TABLE _e2e_vec_bank (k int PRIMARY KEY, v vector(${profile.dims})) ON COMMIT DROP`);
        for (let k = 0; k < bankSize; k++) {
          const vec = syntheticEmbedding(profile.dims, k % SYNTHETIC_TOPICS.length, k % SYNTHETIC_SUBTOPICS.length, hashSeed(808, profile.seed, k), 0.14);
          await tx.executeRaw('INSERT INTO _e2e_vec_bank (k, v) VALUES ($1, $2::vector)', [k, '[' + Array.from(vec, x => x.toFixed(5)).join(',') + ']']);
        }
        await tx.executeRaw(
          `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, model, embedded_at, embedded_text_hash, embedding)
           SELECT p.id, c, txt, 'compiled_truth', $1, now(), md5(txt), b.v
           FROM pages p
           CROSS JOIN LATERAL generate_series(0, ${Math.max(0, profile.chunksPerPage - 1)}) c
           CROSS JOIN LATERAL (SELECT
             'Synthetic ' || (${topicArr})[1 + (p.id % ${SYNTHETIC_TOPICS.length})] || ' ' ||
             (${subtopicArr})[1 + (((p.id / 3) + c) % ${SYNTHETIC_SUBTOPICS.length})] || ' ' ||
             (${commonArr})[1 + ((p.id + c) % ${COMMON_CORPUS_TERMS.length})] || ' ' ||
             (${commonArr})[1 + ((p.id * 3 + c * 5) % ${COMMON_CORPUS_TERMS.length})] || ' doc-' || p.id || ' seg-' || c AS txt) t
           JOIN _e2e_vec_bank b ON b.k = (p.id % ${bankSize})
           WHERE p.slug LIKE 'synth/%/doc-%'`,
          [MODEL],
        );
      });

      await controlEngine.executeRaw(
        `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, model, embedded_at, embedded_text_hash, embedding)
         SELECT id, 0, compiled_truth, 'compiled_truth', $1, now(), md5(compiled_truth),
           CASE
             WHEN slug = 'synth/private/canary-0' THEN $2::vector
             WHEN slug = 'synth/cross/canary-1' THEN $3::vector
             ELSE $4::vector
           END
         FROM pages
         WHERE slug IN ('synth/private/canary-0', 'synth/cross/canary-1', 'synth/probe/timeout-beacon')`,
        [MODEL, privVec, crossVec, probeVec],
      );

      await controlEngine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, confidence)
         SELECT p.source_id, p.slug, 'Synthetic fact for ' || p.title || ' status update review', 'fact',
                CASE WHEN p.frontmatter->>'visibility' = 'private' THEN 'private' ELSE 'world' END,
                'synthetic-pooled-e2e', 0.9
         FROM pages p WHERE p.slug LIKE 'synth/%/doc-%' LIMIT 40`,
      );
      await controlEngine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, confidence)
         VALUES ($1, 'synth/probe/timeout-beacon', $2, 'fact', 'world', 'synthetic-pooled-e2e', 0.95)`,
        [sourceIds[0], `Saved fact for ${TIMEOUT_PROBE_TOKEN} latency switch verification`],
      );

      await controlEngine.executeRaw('CREATE INDEX IF NOT EXISTS idx_chunks_embedding ON content_chunks USING hnsw (embedding vector_cosine_ops)');
      await controlEngine.executeRaw('VACUUM ANALYZE pages');
      await controlEngine.executeRaw('VACUUM ANALYZE content_chunks');
      await controlEngine.executeRaw('ANALYZE chunk_fts').catch(() => {});
      await controlEngine.executeRaw('ANALYZE sources');
      await controlEngine.executeRaw('ANALYZE facts');
      await refreshProjectionStatistics(controlEngine);

      searchEngine = new PostgresEngine();
      await searchEngine.connect({
        database_url: pooledDbUrl,
        poolSize: profile.txPoolMax,
        keyword_statement_timeout_ms: profile.keywordTimeoutMs,
      });
    });
  }, 180_000);

  afterAll(async () => {
    if (searchEngine) await searchEngine.disconnect().catch(() => {});
    if (controlEngine) await controlEngine.disconnect().catch(() => {});
    _resetTelemetryWriterForTest();
    __setEmbedTransportForTests(null);
    resetGateway();
    if (admin) {
      try {
        if (database) await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
      } finally {
        await admin.end({ timeout: 5 }).catch(() => {});
      }
    }
    if (home) rmSync(home, { recursive: true, force: true });
  });

  test('transaction-pooled lane disables pipelining, streams broad vector index walk without Materialize, and enforces remote ACL isolation', async () => {
    if (process.env.GBRAIN_CI_REQUIRE_PGBOUNCER === '1') {
      expect(normalizePgEndpoint(pooledDbUrl)).not.toBe(normalizePgEndpoint(directDbUrl));
    }
    const db = searchEngine!;
    const maxPipeline = (db.sql as unknown as { options?: { max_pipeline?: number } }).options?.max_pipeline;
    expect(maxPipeline).toBe(0);

    const walkStmt = buildVectorSearchStatement({
      dialect: 'postgres',
      embedding: embedSyntheticQueryText('aurora scheduler update', profile.dims, profile.seed),
      limit: 10,
      offset: 0,
      opts: { excludePrivate: true },
    });
    expect(walkStmt.indexWalkSql).toBeDefined();
    expect(walkStmt.indexWalkSql).toContain('WITH ann AS NOT MATERIALIZED');

    const plan = await db.transaction(async tx => {
      for (const [key, value] of Object.entries(INDEX_WALK_SETTINGS)) {
        await tx.executeRaw(`SET LOCAL ${key} = ${value}`);
      }
      const [row] = await tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(
        `EXPLAIN (ANALYZE, FORMAT JSON) ${walkStmt.indexWalkSql!}`,
        [...walkStmt.params],
      );
      return row!['QUERY PLAN'][0]!.Plan;
    });
    const nodes = collectPlanNodes(plan);
    expect(nodes.some(n => n['Index Name'] === 'idx_chunks_embedding')).toBe(true);
    expect(nodes.some(n => n['Index Name'] === 'content_chunks_pkey')).toBe(true);
    expect(nodes.filter(n => n['CTE Name'] === 'ann')).toEqual([]);
    expect(nodes.filter(n => n['Join Filter']?.includes('ann.id'))).toEqual([]);
    const materializedPagesOrChunks = nodes.filter(
      n => n['Node Type'] === 'Materialize' &&
        collectPlanNodes(n).some(inner => inner['Relation Name'] === 'pages' || inner['Relation Name'] === 'content_chunks'),
    );
    expect(materializedPagesOrChunks).toEqual([]);

    const federatedAuth = {
      token: 'synthetic-pooled-token',
      clientId: 'synthetic-pooled',
      scopes: ['read'],
      sourceId: sourceIds[0],
      allowedSources: sourceIds,
    };
    const privRes = await dispatchToolCall(db, 'search', { query: PRIVATE_CANARY_TOKEN, limit: 10 }, {
      config: { engine: 'postgres' },
      remote: true,
      sourceId: sourceIds[0],
      auth: federatedAuth,
    });
    expect(privRes.isError).not.toBe(true);
    expect(JSON.stringify(privRes.content)).not.toContain(PRIVATE_CANARY_TOKEN);

    const crossRes = await dispatchToolCall(db, 'search', { query: CROSS_SOURCE_CANARY_TOKEN, limit: 10, source_id: sourceIds[0] }, {
      config: { engine: 'postgres' },
      remote: true,
      sourceId: sourceIds[0],
    });
    expect(crossRes.isError).not.toBe(true);
    expect(JSON.stringify(crossRes.content)).not.toContain(CROSS_SOURCE_CANARY_TOKEN);
  }, 90_000);

  test('concurrent pooled search + isolated indexing worker + schema cold starts keep 1:1 outcome telemetry parity and 0 40P01 deadlocks', async () => {
    const db = searchEngine!;
    const ctrl = controlEngine!;
    // Flush and clear outcome rows from earlier tests so DB rollup parity matches this workload 1:1.
    await getTelemetryWriter(db).drain();
    await ctrl.executeRaw("DELETE FROM search_telemetry WHERE mode = 'search_outcome'");

    const stopFile = join(home, 'worker-stop');
    const deadlocksBefore = await dbDeadlockCount(admin!, database);

    // Confirm warm fast-path skips DDL behind a SHARE lock on pages.
    const fp = await ctrl.getConfig(SCHEMA_REPLAY_FINGERPRINT_KEY);
    expect(fp).toMatch(/^[a-f0-9]{64}$/);
    await withTableLock(directDbUrl, 'LOCK TABLE pages IN SHARE MODE', () =>
      withEnv({
        GBRAIN_DIRECT_DATABASE_URL: directDbUrl,
        GBRAIN_DIRECT_POOL_SIZE: String(profile.directPoolMax),
        GBRAIN_SCHEMA_LOCK_TIMEOUT_SECONDS: '1',
      }, async () => {
        await db.initSchema({ ifNeeded: true });
      }),
    );

    // Spawn process-isolated background indexing worker(s) writing through PgBouncer.
    const workerProcs: Array<{
      proc: ReturnType<typeof Bun.spawn>;
      readyFile: string;
      stdoutPromise: Promise<string>;
      stderrPromise: Promise<string>;
    }> = [];
    const starterEngines: PostgresEngine[] = [];
    const observedRecords: SearchOutcomeRecord[] = [];
    let coldStartErrors = 0;
    let coldStart40P01 = 0;

    try {
      for (let w = 0; w < Math.max(1, profile.jobWorkers); w++) {
        const readyFile = join(home, 'worker-ready-' + w + '-' + randomUUID().slice(0, 8));
        // diff-guard-ok: bounded worker fan-out (profile.jobWorkers <= 8)
        const proc = Bun.spawn([
          'bun', '--no-env-file', 'scripts/bench/pooled-pg-topology-regression.ts',
          '--job-worker',
          '--worker-id', String(w),
          '--dims', String(profile.dims),
          '--seed', String(profile.seed),
          '--stop-file', stopFile,
          '--ready-file', readyFile,
          '--worker-source', sourceIds[w % sourceIds.length]!,
          '--worker-pause-ms', String(profile.workerPauseMs),
        ], {
          cwd: REPO_ROOT,
          env: buildIsolatedBenchWorkerEnv(process.env, home, pooledDbUrl, directDbUrl, profile.directPoolMax),
          stdout: 'pipe',
          stderr: 'pipe',
        });
        workerProcs.push({
          proc,
          readyFile,
          stdoutPromise: proc.stdout && typeof proc.stdout !== 'number' ? new Response(proc.stdout).text() : Promise.resolve(''),
          stderrPromise: proc.stderr && typeof proc.stderr !== 'number' ? new Response(proc.stderr).text() : Promise.resolve(''),
        });
      }
      await Promise.all(workerProcs.map(async worker => {
        let exitedCode: number | null = null;
        void worker.proc.exited.then(c => { exitedCode = c; });
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          if (existsSync(worker.readyFile)) return;
          if (exitedCode !== null) {
            const stderr = await worker.stderrPromise;
            throw new Error(`job worker exited ${exitedCode} before ready: ${stderr}`);
          }
          await Bun.sleep(25);
        }
        throw new Error('job worker did not signal readiness within 20s');
      }));

      const starterCount = Math.min(4, profile.schemaColdStarts);
      await withEnv({
        GBRAIN_DIRECT_DATABASE_URL: directDbUrl,
        GBRAIN_DIRECT_POOL_SIZE: String(profile.directPoolMax),
      }, async () => {
        for (let s = 0; s < starterCount; s++) {
          const se = new PostgresEngine();
          await se.connect({ database_url: pooledDbUrl, poolSize: 2 });
          starterEngines.push(se);
        }
      });

      const workload = buildQueryWorkload(profile.queries, sourceIds, profile.queryMix, profile.seed);
      await withEnv({
        GBRAIN_DIRECT_DATABASE_URL: directDbUrl,
        GBRAIN_DIRECT_POOL_SIZE: String(profile.directPoolMax),
      }, async () => {
        await Promise.all([
          withSearchOutcomeObserver(rec => observedRecords.push(rec), async () => {
            let cursor = 0;
            await Promise.all(Array.from({ length: profile.searchConcurrency }, async () => {
              while (true) {
                const idx = cursor++;
                if (idx >= workload.length) break;
                const spec = workload[idx]!;
                const params: Record<string, unknown> = { query: spec.query, limit: 10 };
                if (spec.sourceId) params.source_id = spec.sourceId;
                if (spec.types) params.types = spec.types;
                if (spec.match) params.match = spec.match;
                const dispatchOpts = spec.sourceId
                  ? { config: { engine: 'postgres' as const }, remote: true, sourceId: spec.sourceId }
                  : {
                      config: { engine: 'postgres' as const },
                      remote: true,
                      sourceId: sourceIds[0],
                      auth: { token: 'synthetic-pooled-token', clientId: 'synthetic-pooled', scopes: ['read'], sourceId: sourceIds[0], allowedSources: sourceIds },
                    };
                const res = await dispatchToolCall(db, spec.op, params, dispatchOpts);
                expect(res.isError).not.toBe(true);
              }
            }));
          }),
          Promise.all(Array.from({ length: profile.schemaColdStarts }, async (_, idx) => {
            const se = starterEngines[idx % starterEngines.length]!;
            try {
              await se.initSchema({ ifNeeded: true });
            } catch (err) {
              coldStartErrors += 1;
              if (is40P01(err)) coldStart40P01 += 1;
            }
          })),
        ]);
      });

      writeFileSync(stopFile, 'stop');
      let workerWrites = 0;
      let workerErrors = 0;
      let worker40P01 = 0;
      for (const worker of workerProcs) {
        const [out, stderr, code] = await Promise.all([
          worker.stdoutPromise,
          worker.stderrPromise,
          worker.proc.exited,
        ]);
        expect(code, `job worker failed: ${stderr}`).toBe(0);
        const parsed = JSON.parse(out.trim()) as { completed: number; errors: number; deadlocks_40p01: number; last_error?: string | null };
        workerWrites += parsed.completed;
        workerErrors += parsed.errors;
        worker40P01 += parsed.deadlocks_40p01;
      }

      expect(workerWrites).toBeGreaterThan(0);
      expect(workerErrors).toBe(0);
      expect(worker40P01).toBe(0);
      expect(coldStartErrors).toBe(0);
      expect(coldStart40P01).toBe(0);

      await getTelemetryWriter(db).drain();
      const dbStats = await readSearchStats(ctrl, { days: 1 });
      const observed = summarizeObservedOutcomes(observedRecords);

      expect(observed.total).toBe(profile.queries);
      expect(observed.by_outcome.failed).toBe(0);
      expect(dbStats.outcomes.total_requests).toBe(observed.total);
      expect(dbStats.outcomes.by_outcome).toEqual(observed.by_outcome);
      expect(dbStats.outcomes.speculative_index_walk_timeouts).toBe(observed.speculative_index_walk_timeouts);
      expect(dbStats.outcomes.speculative_scope_scan_timeouts).toBe(observed.speculative_scope_scan_timeouts);

      const deadlocksAfter = await dbDeadlockCount(admin!, database);
      expect(deadlocksAfter - deadlocksBefore).toBe(0);
    } finally {
      if (!existsSync(stopFile)) {
        try { writeFileSync(stopFile, 'stop'); } catch { /* ignore */ }
      }
      for (const worker of workerProcs) {
        try { worker.proc.kill(); } catch { /* ignore */ }
      }
      for (const se of starterEngines) {
        await se.disconnect().catch(() => {});
      }
    }
  }, 120_000);

  test('forced DDL replay under concurrent pooled searches produces 0 40P01 deadlocks', async () => {
    const db = searchEngine!;
    const ctrl = controlEngine!;
    const deadlocksBefore = await dbDeadlockCount(admin!, database);
    let stopReaders = false;
    let readerIterations = 0;
    let readerErrors = 0;
    let readerErrors40P01 = 0;

    const readerLoop = async () => {
      while (!stopReaders) {
        try {
          const res = await dispatchToolCall(db, 'search', { query: 'aurora scheduler update', limit: 5, source_id: sourceIds[0] }, {
            config: { engine: 'postgres' },
            remote: true,
            sourceId: sourceIds[0],
          });
          readerIterations += 1;
          if (res.isError) {
            readerErrors += 1;
            const errText = JSON.stringify(res.content ?? '');
            if (/40P01|deadlock detected/i.test(errText)) readerErrors40P01 += 1;
          }
        } catch (err) {
          readerErrors += 1;
          if (is40P01(err)) readerErrors40P01 += 1;
        }
      }
    };

    const readers = Promise.all([readerLoop(), readerLoop()]);
    try {
      await withEnv({
        GBRAIN_DIRECT_DATABASE_URL: directDbUrl,
        GBRAIN_DIRECT_POOL_SIZE: String(profile.directPoolMax),
      }, async () => {
        await ctrl.initSchema({ ifNeeded: true, forceReplay: true });
      });
    } finally {
      stopReaders = true;
      await readers;
    }

    const deadlocksAfter = await dbDeadlockCount(admin!, database);
    expect(readerIterations).toBeGreaterThan(0);
    expect(readerErrors).toBe(0);
    expect(readerErrors40P01).toBe(0);
    expect(deadlocksAfter - deadlocksBefore).toBe(0);
  }, 90_000);

  test('genuine PG16 SQLSTATE 57014 timeouts through PgBouncer degrade honestly without hard search failures', async () => {
    const db = searchEngine!;
    const ctrl = controlEngine!;
    const observed: SearchOutcomeRecord[] = [];

    // Part A: genuine PG16 57014 through PgBouncer transaction pooler on keyword search and recall.
    // Lock chunk_fts (the active Postgres keyword projection) rather than content_chunks so
    // response-meta projection readiness probes on content_chunks never stall behind an
    // unbounded lock wait when a concurrent write XID makes the readiness cache non-quiescent.
    await ctrl.setConfig('embedding.enabled', 'false');
    try {
      await withKeptReadiness(db, () => withTableLock(directDbUrl, 'LOCK TABLE chunk_fts IN ACCESS EXCLUSIVE MODE', () =>
        withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
          withSearchOutcomeObserver(rec => observed.push(rec), async () => {
            const kwRes = await dispatchToolCall(
              db,
              'search',
              { query: TIMEOUT_PROBE_TOKEN, match: 'keyword', limit: 5, source_id: sourceIds[0] },
              { config: { engine: 'postgres' }, remote: true, sourceId: sourceIds[0] },
            );
            expect(kwRes.isError).toBeUndefined();
            const kwMeta = kwRes._meta as { retrieval?: { degraded?: unknown[] }; degraded?: { reasons: string[] } };
            expect(kwMeta.retrieval?.degraded).toContainEqual({ stage: 'keyword_arm_failed', reason: 'timeout' });
            expect(kwMeta.degraded?.reasons).toContain('keyword_arm_failed');

            const recallRes = await dispatchToolCall(
              db,
              'recall',
              { query: `"${TIMEOUT_PROBE_TOKEN}" -obsolete`, source_id: sourceIds[0] },
              { config: { engine: 'postgres' }, remote: true, sourceId: sourceIds[0] },
            );
            expect(recallRes.isError).toBeUndefined();
            const recallText = recallRes.content.map(c => ('text' in c ? c.text : '')).join('\n');
            expect(recallText).toContain(TIMEOUT_PROBE_TOKEN);
            const recallMeta = recallRes._meta as { retrieval?: { degraded?: unknown[] }; degraded?: { reasons: string[] } };
            expect(recallMeta.retrieval?.degraded).toContainEqual({ stage: 'keyword_arm_failed', reason: 'timeout' });
          }),
        ),
      ));
    } finally {
      await ctrl.setConfig('embedding.enabled', 'true');
    }

    const summary = summarizeObservedOutcomes(observed);
    expect(summary.total).toBe(2);
    expect(summary.by_outcome.failed).toBe(0);
    expect(summary.by_outcome.empty_legitimate).toBe(0);
    expect(summary.by_outcome.partial_degraded).toBe(2);

    // Part B: genuine PG16 57014 vector-only timeout in hybridSearch falls back cleanly
    // to lexical/title survival with vector_enabled=false and zero keyword_arm_failed.
    const roleName = `gbrain_topo_rls_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
    const roleUrl = new URL(directDbUrl);
    const authClause = roleUrl.password ? ` PASSWORD '${roleUrl.password.replace(/'/g, "''")}'` : '';
    let roleEngine: PostgresEngine | undefined;
    const allowAllTables: string[] = [];
    const [priorRls] = await ctrl.executeRaw<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.content_chunks'::regclass",
    );
    try {
      await ctrl.executeRaw(`CREATE ROLE "${roleName}" LOGIN${authClause} NOSUPERUSER NOBYPASSRLS`);
      await ctrl.executeRaw(`GRANT ALL PRIVILEGES ON DATABASE "${database}" TO "${roleName}"`);
      await ctrl.executeRaw(`GRANT ALL ON SCHEMA public TO "${roleName}"`);
      await ctrl.executeRaw(`GRANT ALL ON ALL TABLES IN SCHEMA public TO "${roleName}"`);
      await ctrl.executeRaw(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO "${roleName}"`);
      await ctrl.executeRaw(`GRANT ALL ON ALL FUNCTIONS IN SCHEMA public TO "${roleName}"`);

      await ctrl.executeRaw('ALTER TABLE content_chunks ENABLE ROW LEVEL SECURITY');
      await ctrl.executeRaw('ALTER TABLE content_chunks FORCE ROW LEVEL SECURITY');
      const rlsTables = await ctrl.executeRaw<{ tablename: string }>(
        "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND rowsecurity ORDER BY tablename",
      );
      for (const { tablename } of rlsTables) {
        await ctrl.executeRaw(
          `CREATE POLICY topo_allow_all ON public."${tablename}" AS PERMISSIVE FOR ALL USING (true) WITH CHECK (true)`,
        );
        allowAllTables.push(tablename);
      }
      await ctrl.executeRaw(`
        CREATE POLICY topo_vector_timeout_sim ON content_chunks AS RESTRICTIVE FOR SELECT
        USING (
          CASE
            WHEN current_setting('jit', true) = 'off'
                 AND current_setting('statement_timeout', true) !~ '^(1s|[0-9]{1,3}ms)$'
              THEN pg_sleep(10) IS NOT NULL
            ELSE true
          END
        )
      `);

      roleUrl.username = roleName;
      roleEngine = new PostgresEngine();
      await roleEngine.connect({
        database_url: roleUrl.toString(),
        poolSize: 3,
        keyword_statement_timeout_ms: 1000,
      });

      let meta: HybridSearchMeta | undefined;
      const rows = await hybridSearch(roleEngine, TIMEOUT_PROBE_TOKEN, {
        expansion: false,
        useCache: false,
        sourceIds: [sourceIds[0]!],
        queryEmbedFn: () => embedSyntheticQueryText(TIMEOUT_PROBE_TOKEN, profile.dims, profile.seed),
        onMeta: m => { meta = m; },
      });
      expect(rows.map(r => r.slug)).toContain('synth/probe/timeout-beacon');
      expect(meta?.vector_enabled).toBe(false);
      expect(meta?.degraded).toContainEqual({ stage: 'vector_candidates_incomplete', reason: 'timeout' });
      expect(meta?.degraded).toContainEqual({ stage: 'vector_arm_failed', reason: 'timeout' });
      expect(meta?.degraded?.some(d => d.stage === 'keyword_arm_failed')).toBe(false);
    } finally {
      await roleEngine?.disconnect().catch(() => {});
      await ctrl.executeRaw('DROP POLICY IF EXISTS topo_vector_timeout_sim ON content_chunks').catch(() => {});
      for (const tablename of allowAllTables) {
        await ctrl.executeRaw(`DROP POLICY IF EXISTS topo_allow_all ON public."${tablename}"`).catch(() => {});
      }
      if (!priorRls?.relforcerowsecurity) {
        await ctrl.executeRaw('ALTER TABLE content_chunks NO FORCE ROW LEVEL SECURITY').catch(() => {});
      }
      if (!priorRls?.relrowsecurity) {
        await ctrl.executeRaw('ALTER TABLE content_chunks DISABLE ROW LEVEL SECURITY').catch(() => {});
      }
      await ctrl.executeRaw(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM "${roleName}"`).catch(() => {});
      await ctrl.executeRaw(`REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM "${roleName}"`).catch(() => {});
      await ctrl.executeRaw(`REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA public FROM "${roleName}"`).catch(() => {});
      await ctrl.executeRaw(`REVOKE ALL ON SCHEMA public FROM "${roleName}"`).catch(() => {});
      await ctrl.executeRaw(`REVOKE ALL ON DATABASE "${database}" FROM "${roleName}"`).catch(() => {});
      await admin!.unsafe(`DROP ROLE IF EXISTS "${roleName}"`).catch(() => {});
    }
  }, 90_000);

  test('skinny keyword projection (chunk_fts) is ready, indexed, parity-verified, and reversible through PgBouncer', async () => {
    const db = searchEngine!;
    const ctrl = controlEngine!;
    const leg = await probeKeywordProjectionLeg(ctrl, {
      searchEngine: db,
      ensureBuilt: false,
      verifyKillSwitch: true,
    });
    expect(leg.leg).toBe('chunk_fts_projection');
    expect(leg.status).toBe('verified');
    expect(leg.table_present).toBe(true);
    expect(leg.details.state).toBe('ready');
    expect(leg.details.index_valid).toBe(true);
    expect(leg.details.sampled_drift_total).toBe(0);
    expect(leg.details.routing_active).toBe(true);
    expect(leg.details.projection_rows).toBe(leg.details.source_chunks);
    expect(leg.checks.map(c => c.name)).toEqual([
      'table_exists',
      'state_ready',
      'index_valid',
      'readable',
      'row_parity',
      'zero_sampled_drift',
      'pooled_routing_active',
      'kill_switch_reversible',
    ]);
    expect(leg.checks.every(c => c.passed)).toBe(true);

    // Verify exact keyword search slug parity through PgBouncer with chunk_fts on vs off.
    const onHits = await db.searchKeyword('aurora scheduler update', { sourceId: sourceIds[0], limit: 10 });
    expect(onHits.length).toBeGreaterThan(0);
    try {
      await ctrl.setConfig(USE_CHUNK_FTS_KEY, 'off');
      invalidateChunkFtsReadiness(db as never);
      const offHits = await db.searchKeyword('aurora scheduler update', { sourceId: sourceIds[0], limit: 10 });
      expect(onHits.map(r => r.slug)).toEqual(offHits.map(r => r.slug));
    } finally {
      await ctrl.setConfig(USE_CHUNK_FTS_KEY, 'on');
      invalidateChunkFtsReadiness(db as never);
    }
  }, 60_000);
});
