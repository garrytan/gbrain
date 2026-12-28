/**
 * #11266 on real Postgres:
 * 1. `countKeywordPages` and `searchKeywordPages` keep an `OFFSET 0` GIN candidate fence
 *    (`idx_chunks_search_vector`) instead of flipping to `Index Scan using idx_chunks_page`
 *    on single-source / dominant-source remote MCP counts, broad type filters, and `full_matched`,
 *    while selective small-source / rare-type filters still avoid scanning unrelated chunks.
 * 2. Timed-out ASCII `startKeywordCount` and fixed-deadline `countKeywordMatches` actually cancel
 *    their in-flight Postgres backend statement (0 active count queries in `pg_stat_activity` while
 *    the blocking lock is still held), rather than leaking a 25 s orphan scan.
 * 3. `search.keywordOrFallback = false` suppresses the broad OR retry on Postgres while keeping
 *    `identifierProbe` and `slugHandles` active on `hybridSearch`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from '#postgres';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import type { SearchOpts } from '../../src/core/types.ts';
import { hybridSearch } from '../../src/core/search/hybrid.ts';
import { withReadDeadline } from '../../src/core/read-deadline.ts';
import { withRequestSignal } from '../../src/core/request-signal.ts';
import { holdSearchConnection, SEARCH_CONNECTION_LIMIT, withSearchConnectionBudget } from '../../src/core/search/connection-budget.ts';
import { countKeywordMatches, KEYWORD_COUNT_TIMEOUT_MS, startKeywordCount } from '../../src/core/search/keyword-paging.ts';
import { buildKeywordCountStatement, buildKeywordPagesStatement } from '../../src/core/search/keyword-statement.ts';
import { installFixtureChunks } from '../helpers/page-projection.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase } from '../helpers/test-backends.ts';

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  Plans?: PlanNode[];
};

const flattenPlan = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(flattenPlan)];

const PAGES = 15_000;
const CHUNKS_PER_PAGE = 8;

describe('Postgres countKeywordPages GIN fence + timeout cancel + probe decoupling (#11266)', () => {
  let engine: PostgresEngine;
  let close: () => Promise<void>;
  let side: ReturnType<typeof postgres>;
  let schemaName: string;
  let isolatedUrl: string;

  beforeAll(async () => {
    const dbUrl = requirePostgresTestDatabase();
    ({ engine, databaseUrl: isolatedUrl, close } = await isolatedPersistencePostgres(dbUrl));
    const [{ s }] = await engine.executeRaw<{ s: string }>('SELECT current_schema() AS s');
    schemaName = s!;
    side = postgres(isolatedUrl, { max: 2, prepare: false, onnotice: () => {} });

    await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
      SELECT 'bulk/p-' || i, 'default', 'note', 'Note ' || i, 'x',
        '00000000-0000-4000-8000-000000000001'::uuid,
        '00000000-0000-4000-8000-000000000001'::uuid, 4
      FROM generate_series(1, ${PAGES}) i`);
    await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
      SELECT p.id, c,
        CASE
          WHEN p.id % 10 = 0 THEN 'broadterm midterm commonalpha review ' || repeat('padding ', 18) || p.id || '-' || c
          WHEN p.id % 2 = 0 THEN 'broadterm commonalpha review ' || repeat('padding ', 18) || p.id || '-' || c
          ELSE 'othercontent unrelated ' || repeat('padding ', 18) || p.id || '-' || c
        END,
        'compiled_truth'
      FROM pages p CROSS JOIN generate_series(0, ${CHUNKS_PER_PAGE - 1}) c
      WHERE p.slug LIKE 'bulk/p-%'`);

    await engine.executeRaw("INSERT INTO sources (id, name, archived) VALUES ('tiny-live', 'Tiny Live', false) ON CONFLICT (id) DO NOTHING");
    const tinyPages = await engine.executeRaw<{ id: number }>(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
      SELECT 'tiny/p-' || i, 'tiny-live', 'note', 'Tiny ' || i, 'x',
        '00000000-0000-4000-8000-000000000001'::uuid,
        '00000000-0000-4000-8000-000000000001'::uuid, 4
      FROM generate_series(1, 3) i RETURNING id`);
    for (const p of tinyPages) {
      await engine.executeRaw("INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source) VALUES ($1, 0, 'midterm broadterm tiny content', 'compiled_truth')", [p.id]);
    }

    const rarePages = await engine.executeRaw<{ id: number }>(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
      SELECT 'rare/p-' || i, 'default', 'rare-type', 'Rare ' || i, 'x',
        '00000000-0000-4000-8000-000000000001'::uuid,
        '00000000-0000-4000-8000-000000000001'::uuid, 4
      FROM generate_series(1, 3) i RETURNING id`);
    for (const p of rarePages) {
      await engine.executeRaw("INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source) VALUES ($1, 0, 'midterm broadterm rare content', 'compiled_truth')", [p.id]);
    }

    await engine.executeRaw('ANALYZE pages');
    await engine.executeRaw('ANALYZE content_chunks');
    await engine.executeRaw('ANALYZE sources');
  }, 600_000);

  afterAll(async () => {
    await side?.end({ timeout: 5 }).catch(() => {});
    await close?.();
  });

  async function explainPlan(sql: string, params: unknown[], extraSettings: Record<string, string> = {}): Promise<PlanNode[]> {
    const [row] = await engine.transaction(async tx => {
      await tx.executeRaw("SET LOCAL jit = off");
      await tx.executeRaw("SET LOCAL work_mem = '32MB'");
      for (const [k, v] of Object.entries(extraSettings)) {
        await tx.executeRaw(`SET LOCAL ${k} = '${v}'`);
      }
      return tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
    });
    return flattenPlan(row!['QUERY PLAN'][0]!.Plan);
  }

  test('dominant sourceId and broad types remote counts use GIN idx_chunks_search_vector and never idx_chunks_page', async () => {
    const cases: Array<[string, SearchOpts]> = [
      ['sourceId=default', { sourceId: 'default', excludePrivate: true }],
      ['sourceIds=[default]', { sourceIds: ['default'], excludePrivate: true }],
      ['types=[note]', { types: ['note'], excludePrivate: true }],
    ];
    for (const [label, opts] of cases) {
      const stmt = buildKeywordCountStatement('midterm', opts)!;
      const nodes = await explainPlan(stmt.sql, stmt.params);
      const executed = nodes.filter(n => (n['Actual Loops'] ?? 0) > 0);
      expect(executed.some(n => n['Index Name'] === 'idx_chunks_search_vector'), label).toBe(true);
      expect(executed.some(n => n['Index Name'] === 'idx_chunks_page'), label).toBe(false);
      // No full-table Seq Scan over pages in broadScopeShareSql when pg_stats is populated (any bounded OFFSET 1000 LIMIT 1 probe stops near 1001 rows, never scanning all 15k pages).
      const fullPagesScan = executed.some(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'pages' && (n['Actual Rows'] ?? 0) > 1500);
      expect(fullPagesScan, label).toBe(false);
    }
  }, 120_000);

  test('selective small source and rare type stay on pageJoin without scanning unrelated chunks', async () => {
    const tinyStmt = buildKeywordCountStatement('midterm', { sourceIds: ['tiny-live'], excludePrivate: true })!;
    const tinyNodes = await explainPlan(tinyStmt.sql, tinyStmt.params);
    const tinyChunkRows = tinyNodes
      .filter(n => n['Relation Name'] === 'content_chunks' && (n['Actual Loops'] ?? 0) > 0)
      .reduce((sum, n) => sum + (n['Actual Rows'] ?? 0) * (n['Actual Loops'] ?? 1), 0);
    expect(tinyChunkRows).toBeLessThan(100);
    expect(await engine.countKeywordPages('midterm', { sourceIds: ['tiny-live'], excludePrivate: true })).toBe(3);

    const rareStmt = buildKeywordCountStatement('midterm', { types: ['rare-type'], excludePrivate: true })!;
    const rareNodes = await explainPlan(rareStmt.sql, rareStmt.params);
    const rareChunkRows = rareNodes
      .filter(n => n['Relation Name'] === 'content_chunks' && (n['Actual Loops'] ?? 0) > 0)
      .reduce((sum, n) => sum + (n['Actual Rows'] ?? 0) * (n['Actual Loops'] ?? 1), 0);
    expect(rareChunkRows).toBeLessThan(100);
    expect(await engine.countKeywordPages('midterm', { types: ['rare-type'], excludePrivate: true })).toBe(3);
  }, 120_000);

  test('chunkDriven full_matched and buildKeywordPagesStatement keep GIN even at SSD random_page_cost=1.1', async () => {
    const countStmt = buildKeywordCountStatement('broadterm', { excludePrivate: true })!;
    const countNodes = await explainPlan(countStmt.sql, countStmt.params, { enable_seqscan: 'off', random_page_cost: '1.1' });
    const countExec = countNodes.filter(n => (n['Actual Loops'] ?? 0) > 0);
    expect(countExec.some(n => n['Index Name'] === 'idx_chunks_search_vector')).toBe(true);
    expect(countExec.some(n => n['Index Name'] === 'idx_chunks_page')).toBe(false);

    const pagesStmt = buildKeywordPagesStatement('broadterm', { excludePrivate: true }, { limit: 10 })!;
    const pagesNodes = await explainPlan(pagesStmt.sql, pagesStmt.params, { enable_seqscan: 'off', random_page_cost: '1.1' });
    const pagesExec = pagesNodes.filter(n => (n['Actual Loops'] ?? 0) > 0);
    expect(pagesExec.some(n => n['Index Name'] === 'idx_chunks_search_vector')).toBe(true);
    expect(pagesExec.some(n => n['Index Name'] === 'idx_chunks_page')).toBe(false);

    const scopedPagesStmt = buildKeywordPagesStatement('midterm', { sourceId: 'default', excludePrivate: true }, { limit: 10 })!;
    const scopedPagesNodes = await explainPlan(scopedPagesStmt.sql, scopedPagesStmt.params);
    const scopedPagesExec = scopedPagesNodes.filter(n => (n['Actual Loops'] ?? 0) > 0);
    expect(scopedPagesExec.some(n => n['Index Name'] === 'idx_chunks_search_vector')).toBe(true);
    expect(scopedPagesExec.some(n => n['Index Name'] === 'idx_chunks_page')).toBe(false);
  }, 120_000);

  async function holdTableLock(): Promise<() => Promise<void>> {
    const released = Promise.withResolvers<void>();
    const locked = Promise.withResolvers<void>();
    const held = side.begin(async tx => {
      await tx.unsafe(`LOCK TABLE "${schemaName}".content_chunks, "${schemaName}".pages IN ACCESS EXCLUSIVE MODE`);
      locked.resolve();
      await released.promise;
    }).catch(() => {});
    await locked.promise;
    return async () => { released.resolve(); await held; };
  }

  async function activeCountQueries(): Promise<number> {
    const [row] = await side.unsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database()
         AND state = 'active'
         AND pid <> pg_backend_pid()
         AND query LIKE '%websearch_to_tsquery%'
         AND query LIKE '%content_chunks%'`,
    );
    return Number(row?.n ?? 0);
  }

  async function waitForZeroActive(ms: number): Promise<boolean> {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (await activeCountQueries() === 0) return true;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return (await activeCountQueries()) === 0;
  }

  test('timed-out ASCII startKeywordCount cancels the Postgres backend instead of leaking a 25 s orphan scan', async () => {
    await engine.setConfig('search.keyword_statement_timeout_ms', '25000');
    (engine as unknown as { keywordStatementTimeout?: Promise<string> }).keywordStatementTimeout = undefined;
    const release = await holdTableLock();
    try {
      const started = performance.now();
      const res = await startKeywordCount(engine, 'midterm', undefined, { sourceId: 'default', excludePrivate: true }, Promise.resolve());
      const elapsed = performance.now() - started;
      expect(res).toEqual({ unavailable: 'timeout' });
      // gstack-timing-ok: verifies cancellation fires at KEYWORD_COUNT_TIMEOUT_MS rather than the 25 s operator statement_timeout
      expect(elapsed).toBeGreaterThanOrEqual(KEYWORD_COUNT_TIMEOUT_MS - 300);
      // gstack-timing-ok: verifies cancellation fires at KEYWORD_COUNT_TIMEOUT_MS rather than the 25 s operator statement_timeout
      expect(elapsed).toBeLessThan(KEYWORD_COUNT_TIMEOUT_MS + 2000);
      // Lock is STILL held: an uncancelled query would remain active in pg_stat_activity for ~23 more seconds.
      expect(await waitForZeroActive(1500)).toBe(true);
    } finally {
      await release();
    }
    expect(await engine.countKeywordPages('midterm', { sourceIds: ['tiny-live'], excludePrivate: true })).toBe(3);
  }, 45_000);

  test('fixed-deadline countKeywordMatches and explicit timeoutMs cancel the Postgres backend cleanly', async () => {
    const release = await holdTableLock();
    try {
      const started = performance.now();
      const res = await countKeywordMatches(engine, 'midterm', { sourceId: 'default', excludePrivate: true }, 600);
      const elapsed = performance.now() - started;
      expect(res).toEqual({ unavailable: 'timeout' });
      // gstack-timing-ok: verifies fixed-deadline cancellation fires near 600 ms rather than the 25 s operator timeout
      expect(elapsed).toBeGreaterThanOrEqual(450);
      // gstack-timing-ok: verifies fixed-deadline cancellation fires near 600 ms rather than the 25 s operator timeout
      expect(elapsed).toBeLessThan(2000);
      expect(await waitForZeroActive(1500)).toBe(true);

      const startedExplicit = performance.now();
      await expect(engine.countKeywordPages('midterm', { sourceId: 'default', excludePrivate: true, timeoutMs: 400 })).rejects.toThrow(/statement timeout|canceling statement/i);
      // gstack-timing-ok: verifies explicit timeoutMs=400 cancels via SET LOCAL statement_timeout rather than waiting 25 s
      expect(performance.now() - startedExplicit).toBeLessThan(2000);
      expect(await waitForZeroActive(1500)).toBe(true);
    } finally {
      await release();
    }
    expect(await engine.countKeywordPages('midterm', { sourceIds: ['tiny-live'], excludePrivate: true })).toBe(3);
  }, 45_000);

  test('medium selective source (>1000 pages, <25% corpus share) stays on pageJoin instead of scanning the whole corpus', async () => {
    await engine.executeRaw("INSERT INTO sources (id, name, archived) VALUES ('medium-selective', 'Medium Selective', false) ON CONFLICT (id) DO NOTHING");
    await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
      SELECT 'med/p-' || i, 'medium-selective', 'note', 'Med ' || i, 'x',
        '00000000-0000-4000-8000-000000000001'::uuid,
        '00000000-0000-4000-8000-000000000001'::uuid, 4
      FROM generate_series(1, 1100) i`);
    await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
      SELECT p.id, 0, 'broadterm midterm medium scoped hit ' || p.id, 'compiled_truth'
      FROM pages p WHERE p.source_id = 'medium-selective'`);
    await engine.executeRaw('ANALYZE pages');
    await engine.executeRaw('ANALYZE content_chunks');

    const medStmt = buildKeywordCountStatement('broadterm', { sourceId: 'medium-selective', excludePrivate: true })!;
    const medNodes = await explainPlan(medStmt.sql, medStmt.params);
    const medExecuted = medNodes.filter(n => (n['Actual Loops'] ?? 0) > 0);
    expect(medExecuted.some(n => n['Index Name'] === 'idx_chunks_search_vector')).toBe(false);
    expect(await engine.countKeywordPages('broadterm', { sourceId: 'medium-selective', excludePrivate: true })).toBe(1100);

    const domStmt = buildKeywordCountStatement('midterm', { sourceId: 'default', excludePrivate: true })!;
    const domNodes = await explainPlan(domStmt.sql, domStmt.params);
    const domExecuted = domNodes.filter(n => (n['Actual Loops'] ?? 0) > 0);
    expect(domExecuted.some(n => n['Index Name'] === 'idx_chunks_search_vector')).toBe(true);
    expect(domExecuted.some(n => n['Index Name'] === 'idx_chunks_page')).toBe(false);
    // Broad-scope share probe uses bounded 64-point PK sampling with zero pg_stats or reltuples queries (works under RLS and before ANALYZE).
    expect(domStmt.sql).toContain('generate_series(0, 63)');
    expect(domStmt.sql).not.toContain('pg_stats');
    expect(domStmt.sql).not.toContain('reltuples');
    // Every executed scan on pages stays bounded (<= 1001 rows for the OFFSET 1000 check or 1-row pages_pkey probes), never a full-table scan.
    expect(domExecuted.some(n => n['Index Name'] === 'pages_pkey')).toBe(true);
    expect(domExecuted.every(n => n['Relation Name'] !== 'pages' || (n['Actual Rows'] ?? 0) <= 1001)).toBe(true);
  }, 120_000);

  test('expired queued count on a saturated pool cancels at checkout without discarding the live backend connection', async () => {
    const pool1 = new PostgresEngine();
    await pool1.connect({ database_url: isolatedUrl, poolSize: 1 });
    try {
      const [{ pid: pidBefore }] = await pool1.executeRaw<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const busy = pool1.executeRaw('SELECT pg_sleep(1.0)');
      // gstack-timing-ok: yields one tick so the single pool connection is checked out by pg_sleep before queueing the count
      await new Promise(resolve => setTimeout(resolve, 60));

      const started = performance.now();
      const res = await countKeywordMatches(pool1, 'midterm', { sourceId: 'default', excludePrivate: true }, 200);
      const elapsed = performance.now() - started;
      expect(res).toEqual({ unavailable: 'timeout' });
      // gstack-timing-ok: verifies checkout aborts near 200 ms rather than waiting for the 1.0 s busy holder
      expect(elapsed).toBeLessThan(700);

      await busy;
      const [{ pid: pidAfter }] = await pool1.executeRaw<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      expect(pidAfter).toBe(pidBefore);

      // Verify RLS scope binding (app.scopes) is preserved when requestSignal routes through runDeadlineRead.
      const prevRls = process.env.GBRAIN_RLS_SCOPE_BINDING;
      process.env.GBRAIN_RLS_SCOPE_BINDING = '1';
      try {
        const boundScope = await countKeywordMatches(pool1, 'midterm', { sourceIds: ['tiny-live'], excludePrivate: true }, 2000);
        expect(boundScope).toEqual({ total: 3, capped: false });
        const ac = new AbortController();
        const observedScope = await withRequestSignal(ac.signal, () =>
          (pool1 as unknown as {
            withScopedReadTransaction<T>(
              sourceIds: string[] | undefined,
              sourceId: string | undefined,
              cb: (tx: ReturnType<typeof postgres>) => Promise<T>,
              opts?: { alwaysTransaction?: boolean },
            ): Promise<T>;
          }).withScopedReadTransaction(['tiny-live'], undefined, async (tx) => {
            const rows = await tx.unsafe<{ s: string }[]>("SELECT current_setting('app.scopes', true) AS s");
            return rows[0]?.s;
          }, { alwaysTransaction: true }),
        );
        expect(observedScope).toBe('tiny-live');
      } finally {
        if (prevRls === undefined) delete process.env.GBRAIN_RLS_SCOPE_BINDING;
        else process.env.GBRAIN_RLS_SCOPE_BINDING = prevRls;
      }
    } finally {
      await pool1.disconnect();
    }
  }, 45_000);

  test('RLS-on withReadDeadline without signal is enforced server-side and signalled counts honor the search connection budget', async () => {
    const prevRls = process.env.GBRAIN_RLS_SCOPE_BINDING;
    process.env.GBRAIN_RLS_SCOPE_BINDING = '1';
    const release = await holdTableLock();
    try {
      const started = performance.now();
      await expect(
        withReadDeadline(Date.now() + 350, () => engine.countKeywordPages('midterm', { sourceId: 'default', excludePrivate: true })),
      ).rejects.toThrow(/statement timeout|canceling statement|read_deadline|deadline/i);
      // gstack-timing-ok: verifies RLS-on deadline read without signal is bounded near 350 ms rather than hanging 25 s
      expect(performance.now() - started).toBeLessThan(2000);
      expect(await waitForZeroActive(1500)).toBe(true);
    } finally {
      await release();
      if (prevRls === undefined) delete process.env.GBRAIN_RLS_SCOPE_BINDING;
      else process.env.GBRAIN_RLS_SCOPE_BINDING = prevRls;
    }

    await withSearchConnectionBudget(async () => {
      const releases: Array<() => void> = [];
      const held: Array<Promise<void>> = [];
      const acquired: Array<Promise<void>> = [];
      for (let i = 0; i < SEARCH_CONNECTION_LIMIT; i++) {
        let markAcquired!: () => void;
        let releaseSlot!: () => void;
        acquired.push(new Promise<void>(r => { markAcquired = r; }));
        releases.push(() => releaseSlot());
        held.push(holdSearchConnection(async () => {
          markAcquired();
          await new Promise<void>(r => { releaseSlot = r; });
        }));
      }
      await Promise.all(acquired);
      try {
        const started = performance.now();
        const blocked = await countKeywordMatches(engine, 'midterm', { sourceIds: ['tiny-live'], excludePrivate: true }, 200);
        // gstack-timing-ok: verifies budget-queued signalled count aborts near 200 ms instead of bypassing the 4-slot budget
        expect(performance.now() - started).toBeGreaterThanOrEqual(150);
        expect(blocked).toEqual({ unavailable: 'timeout' });
      } finally {
        for (const r of releases) r();
        await Promise.all(held);
      }
      expect(await countKeywordMatches(engine, 'midterm', { sourceIds: ['tiny-live'], excludePrivate: true }, 2000)).toEqual({ total: 3, capped: false });
    });
  }, 45_000);

  test('hybridSearch on Postgres with search.keywordOrFallback=false still rescues identifierProbe and slugHandles', async () => {
    await engine.putPage('notes/pg-digest-98412', {
      type: 'note',
      title: 'Channel Archive',
      compiled_truth: 'Digest 98412 confirmed budget signoff for alpha-example.',
    });
    await installFixtureChunks(engine, 'notes/pg-digest-98412', [
      { chunk_index: 0, chunk_text: 'Digest 98412 confirmed budget signoff for alpha-example.', chunk_source: 'compiled_truth' },
    ]);
    await engine.putPage('people/dan-example', {
      type: 'person',
      title: 'Dan Example',
      compiled_truth: 'Leads infrastructure procurement reviews.',
    });
    await installFixtureChunks(engine, 'people/dan-example', [
      { chunk_index: 0, chunk_text: 'Leads infrastructure procurement reviews.', chunk_source: 'compiled_truth' },
    ]);
    await engine.putPage('notes/pg-lab-journal', {
      type: 'note',
      title: 'Lab Journal',
      compiled_truth: 'quantum lattice harmonics resonance experiments',
    });
    await installFixtureChunks(engine, 'notes/pg-lab-journal', [
      { chunk_index: 0, chunk_text: 'quantum lattice harmonics resonance experiments', chunk_source: 'compiled_truth' },
    ]);

    await engine.setConfig('search.keywordOrFallback', 'false');
    try {
      const orSuppressed = await hybridSearch(engine, 'quantum lattice harmonics zzzmissingtoken', { limit: 10 });
      expect(orSuppressed.map(r => r.slug)).not.toContain('notes/pg-lab-journal');

      const identRescued = await hybridSearch(engine, 'What did weekly digest (#98412) say about zzzmissing?', { limit: 10 });
      expect(identRescued.map(r => r.slug)).toContain('notes/pg-digest-98412');

      const handleRescued = await hybridSearch(engine, 'what did dan-example say about zzzmissing?', { limit: 10 });
      expect(handleRescued.map(r => r.slug)).toContain('people/dan-example');
    } finally {
      await engine.setConfig('search.keywordOrFallback', 'true');
    }
  }, 60_000);
});
