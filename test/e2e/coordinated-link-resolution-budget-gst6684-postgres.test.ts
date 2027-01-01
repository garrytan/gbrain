/**
 * GST-6684 (Postgres e2e): coordinated kindless put_page under realistic remote-PG RTT
 * (25 ms via LatencyProxy), default 30,000 ms foreground budget, healthy pool (poolSize=10),
 * and all optional flags OFF.
 *
 * Protects:
 * 1. Red-first regression: a rollup page with 370 default-path .md links (350 singleton
 *    buckets + 20 colliding 50-page buckets = 1,350 candidates, plus a global '*' row in
 *    fact_purges) previously issued >2,000 serial getPage() calls, exceeding the 30,000 ms
 *    foreground preparation budget twice and failing terminally with preparation_stalled.
 *    With typed batch metadata + equivalent prefiltering, it commits cleanly well inside
 *    the default budget with all 370 exact edges persisted and zero getPage() storm.
 * 2. Deadline & lock-stall safety: readReflexPages, readSiblingGroupRows, and
 *    readRetirementHop run inside TYPED_PREPARATION_READS under boundedReads, terminate
 *    server-side on an ACCESS EXCLUSIVE lock without leaving zombie queries, and a real
 *    lock stall during coordinated put_page still fails terminally with preparation_stalled
 *    and caches deterministic same-request_id replay with zero late publication.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from '#postgres';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { boundedReads, PreparationDeadlineError, TYPED_PREPARATION_READS } from '../../src/core/persistence/bounded-reads.ts';
import { startClaimPhase } from '../../src/core/persistence/claim-phase.ts';
import { submissionAuthority } from '../../src/core/persistence/authority.ts';
import { registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { PersistenceConsumer } from '../../src/core/persistence/consumer.ts';
import { admitWrite, getWriteRequestById } from '../../src/core/persistence/journal.ts';
import { submitPageMutation } from '../../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer, preparePersistedMutation } from '../../src/core/persistence/service.ts';
import { resetWriteSwitches } from '../../src/core/persistence/switches.ts';
import { LatencyProxy } from '../helpers/latency-proxy.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { waitFor } from '../helpers/wait-for.ts';
import { withEnv } from '../helpers/with-env.ts';
import { useRealDurability } from '../helpers/real-durability.ts';
import { hasDatabase } from './helpers.ts';

useRealDurability();

function makeCtx(engine: BrainEngine): OperationContext {
  return {
    engine,
    config: { engine: engine.kind },
    sourceId: 'default',
    remote: false,
    dryRun: false,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  } as unknown as OperationContext;
}

describe.skipIf(!hasDatabase())('GST-6684 coordinated link resolution budget and deadline safety (Postgres)', () => {
  let seedEngine: PostgresEngine;
  let databaseUrl = '';
  let closeDb: (() => Promise<void>) | undefined;
  let proxy: LatencyProxy;
  let remoteEngine: PostgresEngine;

  beforeAll(async () => {
    resetWriteSwitches();
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 10);
    seedEngine = pg.engine;
    databaseUrl = pg.databaseUrl;
    closeDb = pg.close;

    // Seed 350 singleton .md targets + 20 colliding basenames x 50 buckets (1,000 pages) + 20 page-relative targets
    await seedEngine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await seedEngine.executeRaw(
      `INSERT INTO pages(source_id, slug, type, title, compiled_truth, frontmatter)
       SELECT 'default', 'rollups/items/item-' || lpad(i::text, 3, '0'), 'note', 'Item ' || i, 'Synthetic item ' || i, '{}'::jsonb
         FROM generate_series(1, 350) AS s(i)`,
    );
    await seedEngine.executeRaw(
      `INSERT INTO pages(source_id, slug, type, title, compiled_truth, frontmatter)
       SELECT 'default', 'bucket-' || lpad(b::text, 2, '0') || '/shared-' || lpad(c::text, 2, '0'), 'note', 'Shared ' || c, 'Synthetic bucket page', '{}'::jsonb
         FROM generate_series(1, 20) AS c(c), generate_series(1, 50) AS b(b)`,
    );
    await seedEngine.executeRaw(
      `INSERT INTO pages(source_id, slug, type, title, compiled_truth, frontmatter)
       SELECT 'default', 'rollups/sub/shared-' || lpad(c::text, 2, '0'), 'note', 'Rollup Shared ' || c, 'Synthetic rollup target', '{}'::jsonb
         FROM generate_series(1, 20) AS c(c)`,
    );
    // Add a source-wide '*' fact_purges row (amplifies per-page snapshot reads on master)
    await seedEngine.executeRaw(
      `INSERT INTO fact_purges(source_id, visibility, subject, fact_hash, actor, reason)
       VALUES('default', 'world', '*', 'synthetic-global-purge-hash', 'test', 'synthetic')`,
    );
    await seedEngine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');

    // Connect a second PostgresEngine (poolSize=10) through LatencyProxy (12.5ms one-way = 25ms RTT)
    const parsed = new URL(databaseUrl);
    proxy = new LatencyProxy({ host: parsed.hostname || '127.0.0.1', port: Number(parsed.port || 5432) }, 12.5);
    await proxy.listen();
    const proxiedUrl = new URL(databaseUrl);
    proxiedUrl.hostname = '127.0.0.1';
    proxiedUrl.port = String(proxy.port);
    remoteEngine = new PostgresEngine();
    await remoteEngine.connect({ database_url: proxiedUrl.toString(), poolSize: 10 });
  }, 120_000);

  afterAll(async () => {
    try { await disposePersistenceConsumer(remoteEngine); } catch { /* ignore */ }
    try { await remoteEngine?.disconnect(); } catch { /* ignore */ }
    try { await proxy?.close(); } catch { /* ignore */ }
    try { await disposePersistenceConsumer(seedEngine); } catch { /* ignore */ }
    await closeDb?.();
  }, 60_000);

  test('default 30s foreground budget commits 370 default-path .md links under 25ms RTT without getPage storm', async () => {
    const pad3 = (n: number) => String(n).padStart(3, '0');
    const pad2 = (n: number) => String(n).padStart(2, '0');
    const lines = [
      ...Array.from({ length: 350 }, (_, i) => `- Singleton [Item ${pad3(i + 1)}](items/item-${pad3(i + 1)}.md)`),
      ...Array.from({ length: 20 }, (_, i) => `- Colliding [Shared ${pad2(i + 1)}](sub/shared-${pad2(i + 1)}.md)`),
    ];
    const content = `---\ntype: note\ntitle: Weekly Rollup\n---\n\n${lines.join('\n')}\n`;
    const getPageSpy = spyOn(remoteEngine, 'getPage');
    const started = performance.now();
    let result: Awaited<ReturnType<typeof submitPageMutation>>;
    try {
      result = await withEnv(
        {
          GBRAIN_LINK_RESOLUTION_GLOBAL_BASENAME: undefined,
          GBRAIN_LINK_RESOLUTION_CROSS_SOURCE: undefined,
          GBRAIN_WRITER_LINT_ON_PUT_PAGE: undefined,
        },
        () => submitPageMutation(makeCtx(remoteEngine), {
          operation: 'put_page',
          waitMs: 90_000,
          params: { slug: 'rollups/weekly-rollup', content, request_id: randomUUID() },
        }),
      );
    } finally {
      getPageSpy.mockRestore();
      await disposePersistenceConsumer(remoteEngine);
    }
    const elapsedMs = performance.now() - started;

    expect(result.status).toBe('created_or_updated');
    expect(getPageSpy.mock.calls.length).toBeLessThanOrEqual(5);
    // gstack-timing-ok: verifies coordinated commit completes comfortably inside the 30s default foreground preparation budget under 25ms LatencyProxy RTT
    expect(elapsedMs).toBeLessThan(15_000);

    // Verify all 370 exact edges committed to PG16 (350 rollups/items/* + 20 rollups/sub/*, zero bucket-*)
    const edges = await seedEngine.executeRaw<{ to_slug: string }>(
      `SELECT t.slug AS to_slug
         FROM links l
         JOIN pages f ON f.id = l.from_page_id
         JOIN pages t ON t.id = l.to_page_id
        WHERE f.source_id = 'default' AND f.slug = 'rollups/weekly-rollup' AND l.link_source = 'markdown'
        ORDER BY t.slug`,
    );
    expect(edges).toHaveLength(370);
    expect(edges.some(e => e.to_slug.startsWith('bucket-'))).toBe(false);
    expect(edges.filter(e => e.to_slug.startsWith('rollups/items/item-'))).toHaveLength(350);
    expect(edges.filter(e => e.to_slug.startsWith('rollups/sub/shared-'))).toHaveLength(20);
  }, 120_000);

  test('typed batch metadata reads respect server-side preparation deadlines under ACCESS EXCLUSIVE lock and leave no active queries', async () => {
    for (const member of ['readReflexPages', 'readSiblingGroupRows', 'readRetirementHop']) {
      expect(TYPED_PREPARATION_READS.has(member), `${member} must be in TYPED_PREPARATION_READS`).toBe(true);
    }

    const holder = postgres(databaseUrl, { max: 2, prepare: false, onnotice: () => {} });
    const dropped = Promise.withResolvers<void>();
    const acquired = Promise.withResolvers<void>();
    const tx = holder.begin(async sql => {
      await sql.unsafe('LOCK TABLE pages IN ACCESS EXCLUSIVE MODE');
      acquired.resolve();
      await dropped.promise;
    }).catch(err => { acquired.reject(err); });

    try {
      await acquired.promise;
      const calls: Array<[string, (e: BrainEngine) => Promise<unknown>]> = [
        ['readReflexPages', e => e.readReflexPages({ sourceIds: ['default'], privacy: 'none' }, { kind: 'slugs', slugs: ['rollups/items/item-001'] })],
        ['readSiblingGroupRows', e => e.readSiblingGroupRows('default', ['rollups/items/item-001'])],
        ['readRetirementHop', e => e.readRetirementHop('default', 'rollups/items/item-001', 'none')],
      ];
      for (const [name, fn] of calls) {
        const reads = boundedReads(seedEngine, startClaimPhase(Date.now(), undefined, 400));
        const err = await fn(reads).then(() => null, e => e);
        expect(err, name).toBeInstanceOf(PreparationDeadlineError);
        expect((err as PreparationDeadlineError).code, name).toBe('preparation_deadline');
      }
      let active: unknown[] = [];
      for (let attempt = 0; attempt < 60; attempt++) {
        active = Array.from(await holder.unsafe(
          `SELECT pid, query FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'active' AND query LIKE '%FROM pages%'`,
        ));
        if (active.length === 0) break;
        await Bun.sleep(50);
      }
      expect(active).toEqual([]);
    } finally {
      dropped.resolve();
      await tx;
      await holder.end();
    }
  }, 30_000);

  test('real lock stall fails safely with preparation_stalled and deterministic same-request_id replay with no late publication', async () => {
    const [src] = await seedEngine.executeRaw<{ incarnation: string }>(`SELECT incarnation FROM sources WHERE id = 'default'`);
    const reqId = randomUUID();
    const content = '---\ntype: note\ntitle: Locked Write\n---\n\n[Item 1](items/item-001.md)\n';
    await registerLocalWriter(seedEngine, 'cli');
    const authority = await submissionAuthority(makeCtx(seedEngine), 'put_page', 'default', String(src!.incarnation), 'rollups/locked-write');
    const admission = {
      requestId: reqId,
      operation: 'put_page' as const,
      sourceId: 'default',
      sourceIncarnation: String(src!.incarnation),
      slug: 'rollups/locked-write',
      principal: authority.principal,
      authority,
      intent: { content },
      callerIntent: { content },
    };

    const admitted = await admitWrite(seedEngine, admission);
    const holder = postgres(databaseUrl, { max: 2, prepare: false, onnotice: () => {} });
    const dropped = Promise.withResolvers<void>();
    const acquired = Promise.withResolvers<void>();
    let tx: Promise<unknown> | null = null;
    const acquireLock = () => {
      if (!tx) {
        tx = holder.begin(async sql => {
          await sql.unsafe('LOCK TABLE pages IN ACCESS EXCLUSIVE MODE');
          acquired.resolve();
          await dropped.promise;
        }).catch(err => { acquired.reject(err); });
      }
      return acquired.promise;
    };

    const consumer = new PersistenceConsumer(seedEngine, { engine: 'postgres' }, async (e, row, cfg, sig, clock) => {
      await acquireLock();
      return preparePersistedMutation(e, row, cfg, sig, clock);
    }, {
      concurrency: 1,
      pollMs: 50,
      renewalIntervalMs: 100,
      phaseMs: 2_000,
      preparationMs: 600,
      preparationBudgets: { maxAttempts: 1, ceilingMs: 60_000 },
      requestsOnly: true,
      onError: () => {},
    });

    try {
      consumer.start();
      await waitFor(
        async () => (await getWriteRequestById(seedEngine, admitted.id))?.state === 'failed',
        { timeoutMs: 15_000, label: 'locked write reaches terminal failed state' },
      );
      const terminal = await getWriteRequestById(seedEngine, admitted.id);
      expect(terminal?.error_code).toBe('preparation_stalled');
      expect(terminal?.preparation_attempts).toBe(1);
    } finally {
      dropped.resolve();
      await tx;
      await consumer.stop();
      await holder.end();
    }

    // After the lock releases: no late publication, and same-request_id replay returns cached terminal preparation_stalled with 0 reads.
    expect(await seedEngine.getPage('rollups/locked-write', { sourceId: 'default' })).toBeNull();
    const getPageSpy = spyOn(seedEngine, 'getPage');
    const reflexSpy = spyOn(seedEngine, 'readReflexPages');
    try {
      let replayed = false;
      const replay = await admitWrite(seedEngine, admission, undefined, undefined, { onReplay: () => { replayed = true; } });
      expect(replayed).toBe(true);
      expect(replay.state).toBe('failed');
      expect(replay.error_code).toBe('preparation_stalled');
      expect(getPageSpy.mock.calls.length).toBe(0);
      expect(reflexSpy.mock.calls.length).toBe(0);
    } finally {
      getPageSpy.mockRestore();
      reflexSpy.mockRestore();
    }
  }, 30_000);

  test('default 30s foreground budget commits unique markdown-only links (zero bucket collisions) under remote RTT without getPage storm', async () => {
    const uniqueCount = 440;
    const pad4 = (n: number) => String(n).padStart(4, '0');
    const nestedSlugs = Array.from({ length: uniqueCount }, (_, i) => `digest/entries/unique-nested-${pad4(i + 1)}`);
    const rootSlugs = Array.from({ length: uniqueCount }, (_, i) => `catalog/unique-root-${pad4(i + 1)}`);
    await seedEngine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    try {
      await seedEngine.executeRaw('DELETE FROM fact_purges');
      for (const slugs of [nestedSlugs, rootSlugs]) {
        await seedEngine.executeRaw(
          `INSERT INTO pages(source_id, slug, type, title, compiled_truth, frontmatter)
           SELECT 'default', s, 'note', s, 'Synthetic target body for ' || s, '{}'::jsonb
           FROM unnest($1::text[]) AS s
           ON CONFLICT (source_id, slug) DO NOTHING`,
          [slugs],
        );
      }
    } finally {
      await seedEngine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    }

    const filler = 'Synthetic digest line summarizing operational milestones, review follow-ups, and team handoffs. ';
    const externalRefs = Array.from({ length: 6 }, (_, i) => `[Ext ${i + 1}](https://example.invalid/ref/${i + 1})`).join(', ');
    const buildBody = (title: string, linkFor: (i: number) => string) => [
      '---',
      'type: note',
      `title: ${title}`,
      '---',
      '',
      `External references: ${externalRefs}`,
      '',
      ...Array.from({ length: uniqueCount }, (_, i) => `- ${linkFor(i + 1)} — ${filler}Record #${pad4(i + 1)}.`),
      '',
    ].join('\n');

    const cases = [
      {
        slug: 'digest/rollup-unique-nested',
        content: buildBody('Unique Nested Markdown Digest', i => `[Nested ${i}](entries/unique-nested-${pad4(i)}.md)`),
        expectedPrefix: 'digest/entries/unique-nested-',
        maxReflexCalls: 12,
      },
      {
        slug: 'digest/rollup-unique-root',
        content: buildBody('Unique Root Markdown Digest', i => `[Catalog ${i}](catalog/unique-root-${pad4(i)}.md)`),
        expectedPrefix: 'catalog/unique-root-',
        maxReflexCalls: 2,
      },
    ];

    const parsed = new URL(databaseUrl);
    const proxy = new LatencyProxy({ host: parsed.hostname, port: Number(parsed.port || 5432) }, 35); // 70ms remote RTT
    await proxy.listen();
    const proxyUrl = `postgres://${parsed.username}:${parsed.password}@127.0.0.1:${proxy.port}${parsed.pathname}${parsed.search}`;
    const proxyEngine = new PostgresEngine();
    await proxyEngine.connect({ database_url: proxyUrl, poolSize: 10 });
    try {
      for (const c of cases) {
        const getPageSpy = spyOn(proxyEngine, 'getPage');
        const reflexSpy = spyOn(proxyEngine, 'readReflexPages');
        let getPageCalls = 0;
        let reflexCalls = 0;
        let receipt: Awaited<ReturnType<typeof submitPageMutation>>;
        try {
          receipt = await withEnv(
            {
              GBRAIN_LINK_RESOLUTION_GLOBAL_BASENAME: undefined,
              GBRAIN_LINK_RESOLUTION_CROSS_SOURCE: undefined,
              GBRAIN_WRITER_LINT_ON_PUT_PAGE: undefined,
            },
            () => submitPageMutation(makeCtx(proxyEngine), {
              operation: 'put_page',
              waitMs: 90_000,
              params: { slug: c.slug, content: c.content, request_id: randomUUID() },
            }),
          );
          getPageCalls = getPageSpy.mock.calls.length;
          reflexCalls = reflexSpy.mock.calls.length;
        } finally {
          getPageSpy.mockRestore();
          reflexSpy.mockRestore();
        }
        expect(receipt.status).toBe('created_or_updated');
        expect(getPageCalls).toBeLessThanOrEqual(5);
        expect(reflexCalls).toBeLessThanOrEqual(c.maxReflexCalls);
        const rows = await seedEngine.executeRaw<{ to_slug: string }>(
          `SELECT t.slug AS to_slug
             FROM links l
             JOIN pages f ON f.id = l.from_page_id
             JOIN pages t ON t.id = l.to_page_id
            WHERE f.source_id = 'default' AND f.slug = $1`,
          [c.slug],
        );
        expect(rows.length).toBe(uniqueCount);
        expect(rows.every(r => r.to_slug.startsWith(c.expectedPrefix))).toBe(true);
      }
    } finally {
      await disposePersistenceConsumer(proxyEngine).catch(() => {});
      await proxyEngine.disconnect();
      await proxy.close();
    }
  }, 120_000);
});
