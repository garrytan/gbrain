/**
 * Isolated PostgreSQL 16 SQLSTATE 57014 simulation for search timeout fallbacks (GST-7032).
 *
 * Uses a non-superuser role and a restrictive SELECT RLS policy on content_chunks
 * gated on `current_setting('jit', true) = 'off'` (applied only by Postgres search
 * read transactions alongside `SET LOCAL statement_timeout`) and `statement_timeout`
 * (`'1s'` for keyword reads vs `<> '1s'` for vector attempts), leaving non-search
 * metadata/readiness probes and the pages/facts tables unblocked while PostgreSQL 16
 * cancels each targeted search statement with genuine SQLSTATE 57014:
 *   1. search --match keyword (non-CJK) -> degraded empty response, not hard error
 *   2. search with search.mcp_keyword_only = true -> degraded timeout + negative-cache skip
 *   3. operator-bearing keyless recall -> ranked saved facts survive + degraded stamp
 *   4. hybridSearch empty-VectorArm fallback bypass -> searchVectorFallback runs with
 *      vector_enabled = false, lexical/title results survive, degraded carries vector timeout
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { hybridSearch } from '../../src/core/search/hybrid.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { operationsByName } from '../../src/core/operations.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import type { HybridSearchMeta } from '../../src/core/types.ts';
import { hasDatabase } from './helpers.ts';
import { seedPage } from '../helpers/keyword-paging-fixture.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';

const RUN = hasDatabase();
const unitVec = (dims: number): Float32Array => Float32Array.from({ length: dims }, (_, i) => (i === 0 ? 1 : 0));

describe.skipIf(!RUN)('real Postgres 16 SQLSTATE 57014 search timeout fallbacks (GST-7032)', () => {
  let adminEngine: PostgresEngine;
  let searchEngine: PostgresEngine;
  let closeIsolated: () => Promise<void>;
  let rootAdmin: ReturnType<typeof postgres>;
  let roleName: string;
  let embeddingDims = 1536;

  async function setSearchTimeoutSim(mode: 'none' | 'keyword' | 'vector', sleepSec: number): Promise<void> {
    await adminEngine.executeRaw('UPDATE _prb_timeout_sim SET mode = $1, sleep_sec = $2', [mode, sleepSec]);
  }

  beforeAll(async () => {
    const dbUrl = requirePostgresTestDatabase();
    const isolated = await isolatedPersistencePostgres(dbUrl);
    adminEngine = isolated.engine;
    closeIsolated = isolated.close;
    rootAdmin = postgres(dbUrl, { max: 1, prepare: false, onnotice: () => {} });

    await adminEngine.setConfig('search.reranker.enabled', 'false');
    await adminEngine.setConfig('search.keyword_statement_timeout_ms', '1000');
    const configuredDims = Number(await adminEngine.getConfig('embedding_dimensions'));
    if (Number.isInteger(configuredDims) && configuredDims > 0) embeddingDims = configuredDims;
    const configuredModel = (await adminEngine.getConfig('embedding_model')) ?? 'text-embedding-3-large';

    await seedPage(
      adminEngine,
      'notes/acme-quokka',
      'Acme quokka telemetry switches track synthetic latency spikes.',
      { type: 'note', title: 'Acme Quokka Telemetry', sourceId: 'default' },
    );
    await operationsByName.remember.handler({
      engine: adminEngine,
      remote: false,
      sourceId: 'default',
      config: { engine: 'postgres' },
      dryRun: false,
      logger: { info() {}, warn() {}, error() {} },
    } as unknown as OperationContext, {
      entity: 'notes/acme-quokka',
      fact: 'Acme quokka telemetry switch measures synthetic latency.',
      provenance: 'pg16-57014-test',
    });
    const vecLiteral = '[' + Array.from(unitVec(embeddingDims)).join(',') + ']';
    await adminEngine.executeRaw(
      `UPDATE content_chunks
       SET embedding = $1::vector, embedded_text_hash = md5(chunk_text), model = $2
       WHERE page_id = (SELECT id FROM pages WHERE slug = 'notes/acme-quokka' LIMIT 1)`,
      [vecLiteral, configuredModel],
    );

    await adminEngine.executeRaw('CREATE TABLE _prb_timeout_sim (mode text NOT NULL, sleep_sec double precision NOT NULL)');
    await adminEngine.executeRaw("INSERT INTO _prb_timeout_sim (mode, sleep_sec) VALUES ('none', 0)");
    await adminEngine.executeRaw('ANALYZE pages');
    await adminEngine.executeRaw('ANALYZE content_chunks');
    await adminEngine.executeRaw('ANALYZE facts');

    roleName = `gbrain_prb_${randomBytes(6).toString('hex')}`;
    const roleUrl = new URL(isolated.databaseUrl);
    const dbName = roleUrl.pathname.replace(/^\//, '');
    const authClause = roleUrl.password ? ` PASSWORD '${roleUrl.password.replace(/'/g, "''")}'` : '';
    await adminEngine.executeRaw(
      `CREATE ROLE "${roleName}" LOGIN${authClause} NOSUPERUSER NOBYPASSRLS`,
    );
    await adminEngine.executeRaw(`GRANT ALL PRIVILEGES ON DATABASE "${dbName}" TO "${roleName}"`);
    await adminEngine.executeRaw(`GRANT ALL ON SCHEMA public TO "${roleName}"`);
    await adminEngine.executeRaw(`GRANT ALL ON ALL TABLES IN SCHEMA public TO "${roleName}"`);
    await adminEngine.executeRaw(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO "${roleName}"`);
    await adminEngine.executeRaw(`GRANT ALL ON ALL FUNCTIONS IN SCHEMA public TO "${roleName}"`);

    await adminEngine.executeRaw('ALTER TABLE content_chunks ENABLE ROW LEVEL SECURITY');
    await adminEngine.executeRaw('ALTER TABLE content_chunks FORCE ROW LEVEL SECURITY');
    const rlsTables = await adminEngine.executeRaw<{ tablename: string }>(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND rowsecurity ORDER BY tablename",
    );
    for (const { tablename } of rlsTables) {
      await adminEngine.executeRaw(
        `CREATE POLICY prb_allow_all ON public."${tablename}" AS PERMISSIVE FOR ALL USING (true) WITH CHECK (true)`,
      );
    }
    await adminEngine.executeRaw(`
      CREATE POLICY prb_search_timeout_sim ON content_chunks AS RESTRICTIVE FOR SELECT
      USING (
        CASE
          WHEN current_setting('jit', true) = 'off'
               AND (SELECT mode FROM _prb_timeout_sim LIMIT 1) = 'keyword'
               AND current_setting('statement_timeout', true) = '1s'
            THEN pg_sleep((SELECT sleep_sec FROM _prb_timeout_sim LIMIT 1)) IS NOT NULL
          WHEN current_setting('jit', true) = 'off'
               AND (SELECT mode FROM _prb_timeout_sim LIMIT 1) = 'vector'
               AND current_setting('statement_timeout', true) <> '1s'
            THEN pg_sleep((SELECT sleep_sec FROM _prb_timeout_sim LIMIT 1)) IS NOT NULL
          ELSE true
        END
      )
    `);

    roleUrl.username = roleName;
    searchEngine = new PostgresEngine();
    await searchEngine.connect({
      database_url: roleUrl.toString(),
      poolSize: 4,
      keyword_statement_timeout_ms: 1000,
    });
  }, 180_000);

  afterAll(async () => {
    await searchEngine?.disconnect().catch(() => {});
    await closeIsolated?.().catch(() => {});
    if (roleName) {
      await rootAdmin?.unsafe(`DROP ROLE IF EXISTS "${roleName}"`).catch(() => {});
    }
    await rootAdmin?.end({ timeout: 5 }).catch(() => {});
  });

  test('1. search --match keyword (non-CJK) hits real PG16 57014 and degrades cleanly instead of crashing', async () => {
    await setSearchTimeoutSim('keyword', 2.5);
    try {
      const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(searchEngine, 'search', { query: 'telemetry', match: 'keyword', limit: 5 }, {
          remote: true,
          transport: 'http',
          sourceId: 'default',
        }),
      );
      expect(res.isError).toBeUndefined();
      expect(JSON.parse(res.content[0]!.text!)).toEqual([]);
      const meta = res._meta as { retrieval?: { degraded?: unknown[] }; degraded?: { reasons: string[] } };
      expect(meta.retrieval?.degraded).toContainEqual({ stage: 'keyword_arm_failed', reason: 'timeout' });
      expect(meta.degraded?.reasons).toContain('keyword_arm_failed');
      const visible = res.content.map(c => c.text).join('\n');
      expect(visible).not.toContain('No more keyword matches.');
      expect(visible).toContain('Keyword page read timed out');
    } finally {
      await setSearchTimeoutSim('none', 0);
    }
  }, 30_000);

  test('2. search with search.mcp_keyword_only = true hits real PG16 57014, degrades cleanly, and negative-caches repeat calls', async () => {
    await searchEngine.setConfig('search.mcp_keyword_only', 'true');
    await setSearchTimeoutSim('keyword', 2.5);
    try {
      const first = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(searchEngine, 'search', { query: 'quokka', limit: 5 }, {
          remote: true,
          transport: 'http',
          sourceId: 'default',
        }),
      );
      expect(first.isError).toBeUndefined();
      expect(JSON.parse(first.content[0]!.text!)).toEqual([]);
      const firstMeta = first._meta as { retrieval?: { degraded?: unknown[] }; degraded?: { reasons: string[] } };
      expect(firstMeta.retrieval?.degraded).toContainEqual({ stage: 'keyword_arm_failed', reason: 'timeout' });
      expect(firstMeta.degraded?.reasons).toContain('keyword_arm_failed');

      const second = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(searchEngine, 'search', { query: 'quokka', limit: 5 }, {
          remote: true,
          transport: 'http',
          sourceId: 'default',
        }),
      );
      expect(second.isError).toBeUndefined();
      const secondMeta = second._meta as { retrieval?: { degraded?: unknown[] }; degraded?: { reasons: string[] } };
      expect(secondMeta.retrieval?.degraded).toContainEqual({ stage: 'keyword_arm_failed', reason: 'skipped_after_timeout' });
      expect(secondMeta.degraded?.reasons).toContain('keyword_arm_failed');
    } finally {
      await setSearchTimeoutSim('none', 0);
      await searchEngine.setConfig('search.mcp_keyword_only', 'false');
    }
  }, 30_000);

  test('3. operator-bearing keyless recall hits real PG16 57014, returns ranked saved facts, and stamps keyword_arm_failed', async () => {
    await searchEngine.setConfig('embedding.enabled', 'false');
    await setSearchTimeoutSim('keyword', 2.5);
    try {
      const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(searchEngine, 'recall', {
          query: '"acme quokka" -obsolete',
          budget_tokens: 2000,
        }, { remote: false, transport: 'stdio', sourceId: 'default' }),
      );
      expect(res.isError).toBeUndefined();
      const body = JSON.parse(res.content[0]!.text!) as { facts: Array<{ fact: string }> };
      expect(body.facts.length).toBeGreaterThan(0);
      expect(body.facts[0]!.fact).toContain('Acme quokka telemetry switch');
      const meta = res._meta as { retrieval?: { degraded?: unknown[] }; degraded?: { reasons: string[] } };
      expect(meta.retrieval?.degraded).toContainEqual({ stage: 'keyword_arm_failed', reason: 'timeout' });
      expect(meta.degraded?.reasons).toContain('keyword_arm_failed');
    } finally {
      await setSearchTimeoutSim('none', 0);
      await searchEngine.setConfig('embedding.enabled', 'true');
    }
  }, 30_000);

  test('4. hybridSearch on real PG16 57014 vector timeout falls back cleanly via searchVectorFallback with vector_enabled=false and lexical/title survival', async () => {
    await setSearchTimeoutSim('vector', 10);
    try {
      let meta: HybridSearchMeta | undefined;
      const rows = await hybridSearch(searchEngine, 'Acme Quokka Telemetry', {
        expansion: false,
        useCache: false,
        queryEmbedFn: () => unitVec(embeddingDims),
        onMeta: m => { meta = m; },
      });
      // Keyword and title arms (1s timeout) succeed while vector attempts (2s walk + 8s pool) hit real PG16 57014.
      expect(rows.map(r => r.slug)).toContain('notes/acme-quokka');
      expect(meta?.vector_enabled).toBe(false);
      expect(meta?.degraded).toContainEqual({ stage: 'vector_candidates_incomplete', reason: 'timeout' });
      expect(meta?.degraded).toContainEqual({ stage: 'vector_arm_failed', reason: 'timeout' });
      expect(meta?.degraded?.some(d => d.stage === 'keyword_arm_failed')).toBe(false);
    } finally {
      await setSearchTimeoutSim('none', 0);
    }
  }, 45_000);
});
