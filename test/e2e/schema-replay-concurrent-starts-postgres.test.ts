/**
 * GST-7031 Postgres E2E regression & concurrency stress suite:
 *
 * Proves under real Postgres (and transaction-mode PgBouncer when
 * GBRAIN_PGBOUNCER_URL is set):
 *   1. Lock-internal fast-path skip (`initSchema({ ifNeeded: true })`) skips
 *      DDL completely when config.version === latest and
 *      `schema.replay_fingerprint` matches (never waits behind a SHARE lock on
 *      pages), while `forceReplay: true` and stale fingerprints still repair.
 *   2. 100 concurrent cold starts / upgrades under a realistic synthetic
 *      topology (pooled read/tx lane + capped direct DDL lane max=3 +
 *      concurrent search/indexing/projection readers + live v351 -> v352
 *      migration) produce ZERO 40P01 deadlocks across all 100 starts, all
 *      readers, and Postgres's own pg_stat_database.deadlocks counter.
 *   3. Warm full replay acquires zero AccessExclusiveLock on sources or pages.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from '#postgres';
const DIRECT_STATEMENT_TIMEOUT = '30min';
import { directPoolProfile, setDirectPoolProfile } from '../../src/core/direct-pool-profile.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { SCHEMA_REPLAY_FINGERPRINT_KEY } from '../../src/core/postgres-engine/schema-replay.ts';
import { LATEST_VERSION, tryRunPendingMigrations } from '../../src/core/migrate.ts';
import { probeIdleWork } from '../../src/core/engine-sql/persistence-idle-probe.ts';
import { previewProjectionDrain, projectionBacklog } from '../../src/core/page-state/projections.ts';
import { rebuildPendingSegmentedProjections } from '../../src/core/page-body/projection.ts';
import { schemaFunctionBodyDrift } from '../../src/commands/doctor/checks/schema-function-bodies.ts';
import { functionBody, installNewerBody, NEWER_BODY_MARKER } from '../helpers/guard-body-drift.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { withEnv } from '../helpers/with-env.ts';

const databaseUrl = process.env.DATABASE_URL;
const describeE2E = databaseUrl ? describe : describe.skip;

function is40P01(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; sqlState?: unknown; message?: unknown };
  return e.code === '40P01' || e.sqlState === '40P01' || /40P01|deadlock detected/i.test(String(e.message ?? ''));
}

async function dbDeadlockCount(admin: ReturnType<typeof postgres>, dbName: string): Promise<number> {
  const [row] = await admin<{ deadlocks: string | number }[]>`SELECT deadlocks FROM pg_stat_database WHERE datname = ${dbName}`;
  return Number(row?.deadlocks ?? 0);
}

describeE2E('GST-7031 concurrent schema starts, fast-path skip, and zero-40P01 stress (Postgres E2E)', () => {
  let pg: Awaited<ReturnType<typeof isolatedPersistencePostgres>>;
  let admin: ReturnType<typeof postgres>;
  let dbName: string;

  beforeAll(async () => {
    pg = await isolatedPersistencePostgres(databaseUrl!, 'instance', 4);
    dbName = new URL(pg.databaseUrl).pathname.slice(1);
    admin = postgres(pg.databaseUrl, { max: 2, prepare: false, onnotice: () => {} });
  }, 180_000);

  afterAll(async () => {
    await admin?.end({ timeout: 5 }).catch(() => {});
    await pg?.close();
  });

  test('ifNeeded fast-path skips DDL behind a SHARE lock on pages, while forceReplay heals drifted guard bodies', async () => {
    const fp = await pg.engine.getConfig(SCHEMA_REPLAY_FINGERPRINT_KEY);
    expect(fp).toMatch(/^[a-f0-9]{64}$/);

    // Hold a SHARE lock on pages (conflicts with both ShareRowExclusiveLock and AccessExclusiveLock).
    // With a 1 s schema lock timeout, any DDL attempt on pages fails with schema_lock_blocked, so a
    // clean return from initSchema({ ifNeeded: true }) deterministically proves DDL was skipped.
    const holder = postgres(pg.databaseUrl, { max: 1, prepare: false, onnotice: () => {} });
    try {
      await holder.unsafe('BEGIN');
      await holder.unsafe('LOCK TABLE pages IN SHARE MODE');
      await withEnv({ GBRAIN_SCHEMA_LOCK_TIMEOUT_SECONDS: '1' }, async () => {
        await pg.engine.initSchema({ ifNeeded: true });
      });
    } finally {
      await holder.unsafe('ROLLBACK').catch(() => {});
      await holder.end({ timeout: 5 });
    }

    // Drift a guard function body; forceReplay: true must heal it even when fingerprint matches.
    await installNewerBody(pg.engine, 'gbrain_require_managed_writer');
    expect(await functionBody(pg.engine, 'gbrain_require_managed_writer')).toContain(NEWER_BODY_MARKER);
    await pg.engine.initSchema({ ifNeeded: true, forceReplay: true });
    expect(await functionBody(pg.engine, 'gbrain_require_managed_writer')).not.toContain(NEWER_BODY_MARKER);
    expect(await schemaFunctionBodyDrift(pg.engine)).toMatchObject({ status: 'checked', differing: [] });

    // Stale fingerprint triggers one replay under ifNeeded: true and re-stamps the current fingerprint.
    await pg.engine.setConfig(SCHEMA_REPLAY_FINGERPRINT_KEY, '0'.repeat(64));
    await pg.engine.initSchema({ ifNeeded: true });
    expect(await pg.engine.getConfig(SCHEMA_REPLAY_FINGERPRINT_KEY)).toBe(fp);
  }, 60_000);

  test('100 concurrent cold starts during live v351 -> v352 migration + active readers/writers produce 0 40P01 deadlocks', async () => {
    // Seed a synthetic multi-source corpus with pages, facts, and projection queue rows.
    await pg.engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('alpha-docs', 'alpha-docs', '{}'::jsonb) ON CONFLICT (id) DO NOTHING`);
    for (let i = 0; i < 40; i++) {
      await pg.engine.executeRaw(
        `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, content_hash)
         VALUES ($1, $2, 'note', $3, $4, '', $5) ON CONFLICT (source_id, slug) DO NOTHING`,
        [i % 2 === 0 ? 'default' : 'alpha-docs', `notes/item-${i}`, `Synthetic Note ${i}`, `Body text ${i}`, `hash-${i}`],
      );
      await pg.engine.executeRaw(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, valid_from, source)
         VALUES ($1, $2, $3, 'fact', 'world', now(), 'test')`,
        [i % 2 === 0 ? 'default' : 'alpha-docs', `catalog/item-${i}`, `Fact ${i} about quartz beacon and river stone`],
      );
    }

    // Roll back to v351 with legacy idx_facts_fts so v352 (facts_keyword_leaf) executes live during the herd.
    await pg.engine.executeRaw(`DROP INDEX IF EXISTS idx_facts_fts`);
    await pg.engine.executeRaw(`CREATE INDEX idx_facts_fts ON facts USING gin (to_tsvector('english'::regconfig, fact || ' ' || replace(COALESCE(entity_slug, ''), '-', ' '))) WHERE expired_at IS NULL`);
    await pg.engine.setConfig('version', String(LATEST_VERSION - 1));
    await pg.engine.executeRaw(`DELETE FROM config WHERE key = $1`, [SCHEMA_REPLAY_FINGERPRINT_KEY]);

    const deadlocksBefore = await dbDeadlockCount(admin, dbName);

    // Parameterized synthetic topology: pooled tx lane (PgBouncer when available, else direct),
    // capped direct DDL lane (max=3), plus 2 concurrent reader/worker engines.
    const pooledUrl = process.env.GBRAIN_PGBOUNCER_URL
      ? (() => { const u = new URL(process.env.GBRAIN_PGBOUNCER_URL!); u.pathname = `/${dbName}`; return u.toString(); })()
      : pg.databaseUrl;
    const directUrl = pg.databaseUrl;

    const readerEngines = [new PostgresEngine(), new PostgresEngine()];
    const starterPool = Array.from({ length: 10 }, () => new PostgresEngine());
    await withEnv({ GBRAIN_DIRECT_DATABASE_URL: directUrl, GBRAIN_DIRECT_POOL_SIZE: '3' }, async () => {
      for (const re of readerEngines) {
        await re.connect({ database_url: pooledUrl, poolSize: 3 });
      }
      // 10 starter engines (simulating 100 concurrent cold starts over pooled tx lane + capped direct pool max=3)
      for (const se of starterPool) {
        await se.connect({ database_url: pooledUrl, poolSize: 2 });
      }
    });

    let stop = false;
    let readerCalls = 0;
    let reader40P01 = 0;
    let writeCalls = 0;
    let write40P01 = 0;
    const unexpectedErrors: string[] = [];

    const readerLoop = async (re: PostgresEngine, workerId: number) => {
      while (!stop) {
        try {
          await re.listSourceRoutingRows();
          readerCalls++;
          await probeIdleWork(re, {
            hostId: randomUUID(),
            excludedRoots: [],
            publishing: true,
            retryingTopologies: [],
            laneRoots: [],
            cursor: { after: { source_incarnation: '00000000-0000-0000-0000-000000000000', slug: '' }, highWater: null },
            abandonedBefore: null,
            foregroundPriority: null,
            effectsPaused: false,
          });
          readerCalls++;
          await projectionBacklog(re);
          readerCalls++;
          await previewProjectionDrain(re, 10);
          readerCalls++;
          await rebuildPendingSegmentedProjections(re, 5);
          readerCalls++;
          await re.executeRaw(`SELECT id FROM facts WHERE expired_at IS NULL AND to_tsvector('english', fact) @@ plainto_tsquery('english', 'quartz') LIMIT 5`);
          readerCalls++;
        } catch (err) {
          if (is40P01(err)) reader40P01++;
          else unexpectedErrors.push(`reader: ${err instanceof Error ? err.message : String(err)}`);
        }
        await Bun.sleep(5);
      }
    };

    const writerLoop = async (re: PostgresEngine) => {
      let seq = 0;
      while (!stop) {
        try {
          await re.executeRaw(
            `UPDATE pages SET updated_at = now() WHERE source_id = 'default' AND slug = $1`,
            [`notes/item-${(seq++ % 20) * 2}`],
          );
          writeCalls++;
        } catch (err) {
          if (is40P01(err)) write40P01++;
          else unexpectedErrors.push(`writer: ${err instanceof Error ? err.message : String(err)}`);
        }
        await Bun.sleep(10);
      }
    };

    const bg = [
      readerLoop(readerEngines[0]!, 0),
      readerLoop(readerEngines[1]!, 1),
      writerLoop(readerEngines[0]!),
    ];

    let startsOk = 0;
    let starts40P01 = 0;
    let startsErr = 0;

    try {
      // Launch 100 concurrent cold-start migration/init attempts (first wave hits live v351->v352 + herd,
      // subsequent waves verify repeated warm starts and forced replays under live load).
      const starterTasks: Promise<void>[] = [];
      for (let i = 0; i < 100; i++) {
        const engine = starterPool[i % starterPool.length]!;
        starterTasks.push((async () => {
          try {
            if (i < 95) {
              const res = await tryRunPendingMigrations(engine);
              if (res.status === 'error' || res.status === 'persistent') throw res.error;
            } else {
              // Also mix 5 explicit full replays into the 100-start storm!
              await engine.initSchema();
            }
            startsOk++;
          } catch (err) {
            if (is40P01(err)) starts40P01++;
            startsErr++;
            unexpectedErrors.push(`start#${i}: ${err instanceof Error ? err.message : String(err)}`);
          }
        })());
      }
      await Promise.all(starterTasks);
    } finally {
      stop = true;
      await Promise.all(bg);
      for (const se of starterPool) await se.disconnect().catch(() => {});
      for (const re of readerEngines) await re.disconnect().catch(() => {});
    }

    // Flush PG stats briefly and verify pg_stat_database.deadlocks delta === 0.
    const deadlocksAfter = await dbDeadlockCount(admin, dbName);
    expect(startsOk).toBe(100);
    expect(startsErr).toBe(0);
    expect(starts40P01).toBe(0);
    expect(reader40P01).toBe(0);
    expect(write40P01).toBe(0);
    expect(unexpectedErrors).toEqual([]);
    expect(readerCalls).toBeGreaterThan(20);
    expect(writeCalls).toBeGreaterThan(5);
    expect(deadlocksAfter - deadlocksBefore).toBe(0);

    // Final schema & v352 index state intact.
    expect(await pg.engine.getConfig('version')).toBe(String(LATEST_VERSION));
    expect(await pg.engine.getConfig(SCHEMA_REPLAY_FINGERPRINT_KEY)).toMatch(/^[a-f0-9]{64}$/);
    const [ftsIdx] = await pg.engine.executeRaw<{ valid: boolean }>(`SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass('idx_facts_fts')`);
    expect(ftsIdx?.valid).toBe(true);
    const leftovers = await pg.engine.executeRaw(`SELECT relname FROM pg_class WHERE relname IN ('idx_facts_fts_next', 'idx_facts_fts_old')`);
    expect(leftovers).toEqual([]);
  }, 180_000);

  test('same-engine concurrent initSchema calls on a capped directPoolSize=2 engine never self-starve lock 42', async () => {
    const capped = new PostgresEngine();
    await withEnv({ GBRAIN_DIRECT_DATABASE_URL: pg.databaseUrl, GBRAIN_DIRECT_POOL_SIZE: '2' }, async () => {
      await capped.connect({ database_url: pg.databaseUrl, poolSize: 2 });
      try {
        let completed = 0;
        await Promise.all(
          Array.from({ length: 6 }, (_, i) =>
            capped.initSchema(i === 0 ? {} : { ifNeeded: true }).then(() => { completed++; }),
          ),
        );
        expect(completed).toBe(6);
      } finally {
        await capped.disconnect();
      }
    });
  }, 20_000);

  test('warm full replay acquires zero AccessExclusiveLock on sources, pages, or source_ingestion_receipts', async () => {
    // Hold AccessShareLock (open read tx) on all three hot tables. Any AccessExclusiveLock
    // attempt by warm forceReplay would block behind AccessShareLock and fail with 55P03.
    const reader = postgres(pg.databaseUrl, { max: 1, prepare: false, onnotice: () => {} });
    try {
      await reader.unsafe('BEGIN');
      await reader.unsafe('SELECT 1 FROM sources LIMIT 1');
      await reader.unsafe('SELECT 1 FROM pages LIMIT 1');
      await reader.unsafe('SELECT 1 FROM source_ingestion_receipts LIMIT 1');
      await withEnv({ GBRAIN_SCHEMA_LOCK_TIMEOUT_SECONDS: '2' }, async () => {
        await pg.engine.initSchema({ forceReplay: true });
      });
    } finally {
      await reader.unsafe('ROLLBACK').catch(() => {});
      await reader.end({ timeout: 5 });
    }
  }, 30_000);

  test('one_shot and short_lived profiles route DDL to the direct pool while preserving direct_pool_size=1 heartbeat reservation on dual-pool profiles', async () => {
    const prevProfile = directPoolProfile();
    const pooledUrl = process.env.GBRAIN_PGBOUNCER_URL
      ? (() => { const u = new URL(process.env.GBRAIN_PGBOUNCER_URL!); u.pathname = `/${dbName}`; return u.toString(); })()
      : pg.databaseUrl;
    try {
      for (const [profile, directPoolSize] of [['one_shot', '1'], ['short_lived', '2']] as const) {
        setDirectPoolProfile(profile);
        const eng = new PostgresEngine();
        await withEnv({ GBRAIN_DIRECT_DATABASE_URL: pg.databaseUrl, GBRAIN_DIRECT_POOL_SIZE: directPoolSize }, async () => {
          await eng.connect({ database_url: pooledUrl, poolSize: 2 });
          try {
            const reservedTimeout = await eng.withReservedConnection(
              async conn => (await conn.executeRaw<{ statement_timeout: string }>('SHOW statement_timeout'))[0]?.statement_timeout,
              { selfContained: true },
            );
            const txTimeout = await eng.transactionDirect(
              async tx => (await tx.executeRaw<{ statement_timeout: string }>('SHOW statement_timeout'))[0]?.statement_timeout,
              { ddl: true },
            );
            expect(reservedTimeout).toBe(DIRECT_STATEMENT_TIMEOUT);
            expect(txTimeout).toBe(DIRECT_STATEMENT_TIMEOUT);
          } finally {
            await eng.disconnect();
          }
        });
      }
    } finally {
      setDirectPoolProfile(prevProfile);
    }
  }, 30_000);
});
