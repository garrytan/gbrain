/**
 * #11043 / #8810: persistence_requests compaction listing & capacity principal-days scan.
 *
 * - Compaction listing (`listCompactableReceipts`, `compactWriteReceiptsDetailed`, `housekeepReceipts`)
 *   orders by `(completed_at, sequence)` so Postgres uses `persistence_requests_compactable` and
 *   `persistence_effects_unfinished` instead of scanning `persistence_requests_sequence_key` + full `persistence_effects`.
 * - `readCapacityForecastInputs` scans the 7-day `persistence_requests_created` index once across all
 *   principals in a single wave instead of per-principal recursive walks, and `cachedCapacitySnapshot`
 *   reuses its 60s light snapshot across processes under `GBRAIN_HOME` with zero DB writes.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import {
  CAPACITY_PRINCIPAL_DAYS_SQL,
  COMPACTABLE_RECEIPTS_SQL,
  listCompactableReceipts,
  readCapacityForecastInputs,
} from '../src/core/engine-sql/persistence-housekeeping.ts';
import { housekeepReceipts } from '../src/core/persistence/compaction-pass.ts';
import { readCapacityForecast } from '../src/core/persistence/capacity-forecast.ts';
import {
  __resetCapacityNoticesForTests,
  cachedCapacitySnapshot,
  CAPACITY_SNAPSHOT_CACHE_DIR,
  CAPACITY_SNAPSHOT_TTL_MS,
  snapshotDiskCacheKey,
} from '../src/core/persistence/capacity-snapshot.ts';
import { MAX_NOTICE_CACHE_BYTES, writeNoticeCacheFileAsync } from '../src/core/notice-ledger.ts';
import { compactWriteReceiptsDetailed } from '../src/core/persistence/journal.ts';
import { HOUSEKEEPING_FLOOR_DAYS, oneYearCapacity, RECEIPT_TARGET_KEY } from '../src/core/persistence/limits.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { gbrainPath } from '../src/core/config.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { editRequest, freshBrainFactory, requestFixture } from './helpers/persistence-request-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const databaseUrl = process.env.DATABASE_URL;

interface PlanNode {
  'Node Type'?: string;
  'Relation Name'?: string;
  Alias?: string;
  'Index Name'?: string;
  'Temp Written Blocks'?: number;
  Plans?: PlanNode[];
}

function walkPlan(node: PlanNode | undefined, out: PlanNode[] = []): PlanNode[] {
  if (!node) return out;
  out.push(node);
  for (const child of node.Plans ?? []) walkPlan(child, out);
  return out;
}

describe('#8810 disk cache key isolation, byte caps, and temp-file cleanup', () => {
  const fakePg = (url: string) => ({ kind: 'postgres', _savedConfig: { database_url: url } });
  const buildPgUrl = (opts: { host?: string; port?: string; db: string; user?: string; pass?: string; query?: Record<string, string> }) => {
    const u = new URL(`postgresql://${opts.host ?? ''}${opts.port ? `:${opts.port}` : ''}/${opts.db}`);
    if (opts.user) u.username = opts.user;
    if (opts.pass) u.password = opts.pass;
    for (const [k, v] of Object.entries(opts.query ?? {})) u.searchParams.set(k, v);
    return u.toString();
  };

  test('distinct routing identities (pooler username, Unix socket ?host=, ?hostaddr=, role, ?options=) get distinct keys', () => {
    const poolHost = 'pooler.db.invalid';
    const supaA = snapshotDiskCacheKey(fakePg(buildPgUrl({ host: poolHost, port: '6543', db: 'postgres', user: 'postgres.proj_a', pass: 'pw-a' })));
    const supaB = snapshotDiskCacheKey(fakePg(buildPgUrl({ host: poolHost, port: '6543', db: 'postgres', user: 'postgres.proj_b', pass: 'pw-b' })));
    expect(supaA).not.toBeNull();
    expect(supaB).not.toBeNull();
    expect(supaA).not.toBe(supaB);

    // Same routing identity with different password produces the exact same key (passwords never hashed).
    const supaARotated = snapshotDiskCacheKey(fakePg(buildPgUrl({ host: poolHost, port: '6543', db: 'postgres', user: 'postgres.proj_a', pass: 'pw-rotated' })));
    expect(supaARotated).toBe(supaA);

    const sockA = snapshotDiskCacheKey(fakePg(buildPgUrl({ db: 'gbrain', query: { host: '/tmp/pg-a' } })));
    const sockB = snapshotDiskCacheKey(fakePg(buildPgUrl({ db: 'gbrain', query: { host: '/tmp/pg-b' } })));
    expect(sockA).not.toBeNull();
    expect(sockB).not.toBeNull();
    expect(sockA).not.toBe(sockB);

    const addrA = snapshotDiskCacheKey(fakePg(buildPgUrl({ db: 'gbrain', query: { hostaddr: '127.0.0.1' } })));
    const addrB = snapshotDiskCacheKey(fakePg(buildPgUrl({ db: 'gbrain', query: { hostaddr: '127.0.0.2' } })));
    expect(addrA).not.toBeNull();
    expect(addrA).not.toBe(addrB);

    const roleA = snapshotDiskCacheKey(fakePg(buildPgUrl({ host: 'db.invalid', port: '5432', db: 'gbrain', user: 'tenant_a' })));
    const roleB = snapshotDiskCacheKey(fakePg(buildPgUrl({ host: 'db.invalid', port: '5432', db: 'gbrain', user: 'tenant_b' })));
    expect(roleA).not.toBe(roleB);

    // Hostless URL with no ?host= or ?hostaddr= skips disk caching cleanly.
    expect(snapshotDiskCacheKey(fakePg(buildPgUrl({ db: 'gbrain' })))).toBeNull();
  });

  test('oversized payloads are skipped and failed renames (EISDIR) leave no temporary files behind', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-cap-cache-bounds-'));
    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        const oversized = { pad: 'x'.repeat(MAX_NOTICE_CACHE_BYTES + 1024) };
        expect(await writeNoticeCacheFileAsync(CAPACITY_SNAPSHOT_CACHE_DIR, 'oversized.json', oversized)).toBe(false);

        const dirPath = gbrainPath('notices', CAPACITY_SNAPSHOT_CACHE_DIR);
        const blocker = join(dirPath, 'is-a-dir.json');
        mkdirSync(blocker, { recursive: true });
        expect(await writeNoticeCacheFileAsync(CAPACITY_SNAPSHOT_CACHE_DIR, 'is-a-dir.json', { v: 1 })).toBe(false);
        const leftovers = readdirSync(dirPath).filter(name => name.includes('.tmp-'));
        expect(leftovers).toEqual([]);
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

for (const kind of testBackends()) {
  describe(`#11043 & #8810 compaction and capacity scan (${kind})`, () => {
    let factory: Awaited<ReturnType<typeof freshBrainFactory>>;
    let scratch: string;
    const extraDiskEngines: PGLiteEngine[] = [];
    let openDiskPglite: (dbPath: string, init: boolean) => Promise<PGLiteEngine>;

    beforeAll(async () => {
      scratch = mkdtempSync(join(tmpdir(), 'gbrain-11043-8810-'));
      factory = await freshBrainFactory(kind, databaseUrl);
      openDiskPglite = async (dbPath: string, init: boolean) => {
        const instance = new PGLiteEngine();
        await instance.connect({ database_path: dbPath });
        if (init) await instance.initSchema();
        extraDiskEngines.push(instance);
        return instance;
      };
    }, 120_000);

    afterAll(async () => {
      for (const instance of extraDiskEngines) await instance.disconnect().catch(() => {});
      await factory?.dispose();
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    });

    beforeEach(() => __resetCapacityNoticesForTests());

    const check = (name: string, fn: (engine: BrainEngine) => Promise<void>) => test(name, async () => {
      const engine = await factory.fresh();
      await withEnv({ GBRAIN_HOME: scratch, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => fn(engine));
    }, 120_000);

    check('#11043 listCompactableReceipts orders by (completed_at, sequence) and skips unfinished effects', async engine => {
      const fixture = await requestFixture(engine);
      const r1 = await fixture.admit('notes/one');
      await fixture.publish(r1);
      const r2 = await fixture.admit('notes/two');
      await fixture.publish(r2);
      const r3 = await fixture.admit('notes/three');
      await fixture.publish(r3);
      const r4 = await fixture.admit('notes/four');
      await fixture.publish(r4);

      // Mark auto-created publication effects committed on r1..r4, then attach an explicit unfinished effect on r4.
      await engine.executeRaw("UPDATE persistence_effects SET state='committed' WHERE request_id=ANY($1::uuid[])", [[r1.id, r2.id, r3.id, r4.id]]);
      // Complete out of sequence order: r3 oldest (60d), r1 and r2 tied at 45d, r4 oldest (90d) with an unfinished effect.
      const tie = new Date(Date.now() - 45 * 86_400_000).toISOString();
      await editRequest(engine, r1.id, 'completed_at=$2::timestamptz', [tie]);
      await editRequest(engine, r2.id, 'completed_at=$2::timestamptz', [tie]);
      await editRequest(engine, r3.id, "completed_at=now()-interval '60 days'");
      await editRequest(engine, r4.id, "completed_at=now()-interval '90 days'");
      await engine.executeRaw(
        "INSERT INTO persistence_effects(request_id,kind,state,revision,data) VALUES($1::uuid,'git','queued',$2::uuid,'{}'::jsonb) ON CONFLICT(request_id,kind) DO UPDATE SET state='queued'",
        [r4.id, randomUUID()],
      );
      await engine.executeRaw(
        "INSERT INTO persistence_effects(request_id,kind,state,revision,data) VALUES($1::uuid,'git','committed',$2::uuid,'{}'::jsonb) ON CONFLICT(request_id,kind) DO UPDATE SET state='committed'",
        [r3.id, randomUUID()],
      );

      const listed = await listCompactableReceipts<{ id: string }>(engine as never, 30);
      expect(listed.map(r => r.id)).toEqual([r3.id, r1.id, r2.id]);
    });

    check('#11043 compactWriteReceiptsDetailed 100-row batch takes oldest completed_at before lower sequence', async engine => {
      await engine.setConfig('persistence.limits.principal_outstanding', '500');
      await engine.setConfig('persistence.limits.brain_outstanding', '500');
      const fixture = await requestFixture(engine);
      const ids: string[] = [];
      for (let i = 0; i < 105; i++) {
        const row = await fixture.admit(`batch/item-${i}`);
        ids.push(row.id);
      }
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(
          "UPDATE persistence_requests SET state='committed',completed_at=now()-interval '40 days',published_at=now()-interval '40 days' WHERE id=ANY($1::uuid[])",
          [ids.slice(0, 100)],
        );
        await tx.executeRaw(
          "UPDATE persistence_requests SET state='committed',completed_at=now()-interval '90 days',published_at=now()-interval '90 days' WHERE id=ANY($1::uuid[])",
          [ids.slice(100)],
        );
      });

      const res = await compactWriteReceiptsDetailed(engine, 30);
      expect(res.compacted).toBe(100);

      const remaining = await engine.executeRaw<{ id: string }>(
        'SELECT id::text AS id FROM persistence_requests WHERE NOT compacted ORDER BY sequence',
      );
      expect(remaining.length).toBe(5);
      // All 5 highest-sequence rows (completed 90 days ago) must be compacted first; 5 of the 40-day rows stay.
      const oldestFive = new Set(ids.slice(100));
      for (const row of remaining) expect(oldestFive.has(row.id)).toBe(false);
    });

    check('#11043 housekeepReceipts orders early compaction by (completed_at, sequence)', async engine => {
      await engine.setConfig('persistence.limits.principal_outstanding', '500');
      await engine.setConfig('persistence.limits.brain_outstanding', '500');
      const fixture = await requestFixture(engine);
      const ids: string[] = [];
      for (let i = 0; i < 105; i++) {
        const row = await fixture.admit(`early/item-${i}`);
        ids.push(row.id);
      }
      const olderThanFloor = HOUSEKEEPING_FLOOR_DAYS + 5;
      const oldestAge = HOUSEKEEPING_FLOOR_DAYS + 20;
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(
          `UPDATE persistence_requests
             SET state='committed',
                 intent=jsonb_build_object('kind','managed_file_import','path','notes/a.md'),
                 completed_at=now()-($2::double precision*interval '1 day'),
                 published_at=now()-($2::double precision*interval '1 day')
           WHERE id=ANY($1::uuid[])`,
          [ids.slice(0, 100), olderThanFloor],
        );
        await tx.executeRaw(
          `UPDATE persistence_requests
             SET state='committed',
                 intent=jsonb_build_object('kind','managed_file_import','path','notes/a.md'),
                 completed_at=now()-($2::double precision*interval '1 day'),
                 published_at=now()-($2::double precision*interval '1 day')
           WHERE id=ANY($1::uuid[])`,
          [ids.slice(100), oldestAge],
        );
      });
      await engine.setConfig(RECEIPT_TARGET_KEY, '1');

      const res = await housekeepReceipts(engine);
      expect(res.compacted).toBe(100);

      const remaining = await engine.executeRaw<{ id: string }>(
        'SELECT id::text AS id FROM persistence_requests WHERE NOT compacted ORDER BY sequence',
      );
      expect(remaining.length).toBe(5);
      const oldestFive = new Set(ids.slice(100));
      for (const row of remaining) expect(oldestFive.has(row.id)).toBe(false);
    });

    check('#8810 readCapacityForecastInputs aggregates all principals in one wave with exact 7d/24h totals and effects', async engine => {
      const fixture = await requestFixture(engine);
      const oldReq = await fixture.admit('cap/old');
      const midReq = await fixture.admit('cap/mid');
      const recentReq = await fixture.admit('cap/recent');

      await editRequest(engine, oldReq.id, "created_at=now()-interval '10 days'");
      await editRequest(engine, midReq.id, "created_at=now()-interval '3 days'");
      await editRequest(engine, recentReq.id, "created_at=now()-interval '1 hour'");
      await engine.executeRaw(
        `INSERT INTO persistence_effects(request_id,kind,state,revision,data) VALUES($1::uuid,'git','committed',$2::uuid,'{"slug":"cap/recent"}'::jsonb)`,
        [recentReq.id, randomUUID()],
      );

      // Add a second principal (oauth_client) with counter + request inside 7d, plus an orphan principal without a counter.
      const secondPrincipalId = 'alice-example-client';
      const orphanPrincipalId = 'orphan-no-counter';
      await engine.transaction(async tx => {
        await declarePersistenceProtocol(tx);
        await tx.executeRaw(
          "INSERT INTO persistence_counters(key,lifetime_ids,terminal_bytes) VALUES($1,1,4096) ON CONFLICT(key) DO NOTHING",
          [`principal:oauth_client:${secondPrincipalId}`],
        );
        await tx.executeRaw(
          `INSERT INTO persistence_requests(
             principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,digest,
             intent,authority,intent_bytes,terminal_reservation,state,created_at,completed_at
           ) VALUES
             ('oauth_client',$1,$2::uuid,'put_page',$3,$4::uuid,'cap/oauth','d','{}'::jsonb,'{}'::jsonb,10,4096,'committed',now()-interval '2 hours',now()-interval '2 hours'),
             ('oauth_client',$5,$6::uuid,'put_page',$3,$4::uuid,'cap/orphan','d','{}'::jsonb,'{}'::jsonb,10,4096,'committed',now()-interval '2 hours',now()-interval '2 hours')`,
          [secondPrincipalId, randomUUID(), fixture.sourceId, fixture.incarnation, orphanPrincipalId, randomUUID()],
        );
        await tx.executeRaw(
          `INSERT INTO persistence_topology_changes(principal_id,request_id,digest,operation,source_id,state,terminal_bytes,created_at)
           VALUES
             ($1::uuid,$2::uuid,'d','source_add','source-a','committed',2048,now()-interval '2 hours'),
             ($1::uuid,$3::uuid,'d','source_add','source-a','committed',2048,now()-interval '10 days')`,
          [randomUUID(), randomUUID(), randomUUID()],
        );
      });

      const issued: string[] = [];
      const origExecute = engine.executeRaw.bind(engine);
      const tracked = Object.assign(Object.create(engine), {
        executeRaw: (sql: string, params?: unknown[]) => {
          issued.push(sql);
          return origExecute(sql, params);
        },
      }) as never;

      const inputs = await readCapacityForecastInputs(tracked, { light: true });
      // Exactly ONE query against persistence_requests for principal days (not one per principal).
      const principalDayQueries = issued.filter(s => s.includes('FROM persistence_requests') && s.includes('GROUP BY'));
      expect(principalDayQueries.length).toBe(1);

      // Must include both countered principals and exclude the orphan principal with no counter row.
      const scopes = new Set(inputs.days.map(d => d.scope));
      expect(scopes.has(`principal:oauth_client:${secondPrincipalId}`)).toBe(true);
      expect(scopes.has(`principal:oauth_client:${orphanPrincipalId}`)).toBe(false);

      const cliScope = inputs.counters.find(c => c.key.startsWith('principal:local_cli:'))!.key;
      const cliDays = inputs.days.filter(d => d.scope === cliScope);
      const totalCliIds = cliDays.reduce((s, d) => s + Number(d.ids), 0);
      const recentCliIds = cliDays.reduce((s, d) => s + Number(d.recent_ids), 0);
      expect(totalCliIds).toBe(2); // midReq + recentReq (oldReq excluded)
      expect(recentCliIds).toBe(1); // recentReq only

      const oauthDays = inputs.days.filter(d => d.scope === `principal:oauth_client:${secondPrincipalId}`);
      expect(oauthDays.length).toBe(1);
      expect(oauthDays[0]!.ids).toBe('1');
      expect(oauthDays[0]!.recent_ids).toBe('1');
      expect(oauthDays[0]!.gross).toBe('4096');

      // Topology change inside 7d counted; 10d-old one excluded.
      const topoDays = inputs.days.filter(d => d.scope.startsWith('principal:local_cli:') && d.scope !== cliScope);
      expect(topoDays.length).toBe(1);
      expect(topoDays[0]!.ids).toBe('1');
      expect(topoDays[0]!.gross).toBe('2048');

      // Principal rows appear before topology rows and in C-collation scope order.
      const principalOnly = inputs.days.slice(0, inputs.days.length - topoDays.length);
      const sortedCopy = [...principalOnly].sort((a, b) => (a.scope < b.scope ? -1 : a.scope > b.scope ? 1 : a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
      expect(principalOnly).toEqual(sortedCopy);
    });

    check('#8810 cachedCapacitySnapshot shares light snapshot across processes/engines under GBRAIN_HOME without DB writes', async engine => {
      const isolatedHome = mkdtempSync(join(tmpdir(), 'gbrain-cap-disk-cache-'));
      let engineA: BrainEngine;
      let engineB: BrainEngine;
      let engineC: BrainEngine;
      let closeExtra: Array<() => Promise<void>> = [];

      try {
        await withEnv({ GBRAIN_HOME: isolatedHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
          if (kind === 'pglite') {
            const dbPath = join(isolatedHome, 'brain.pglite');
            const p1 = await openDiskPglite(dbPath, true);
            engineA = p1;
            closeExtra.push(() => p1.disconnect());
            await requestFixture(engineA).then(r => r.admit('disk-cache-pglite'));
            await engineA.setConfig('persistence.limits.principal_lifetime_ids', '1000');

            // Close and reopen on the same on-disk path to simulate a second CLI process.
            const t0 = 5_000_000_000_000;
            const first = await cachedCapacitySnapshot(engineA, t0);
            expect(first.status).toBe('ok');
            await p1.disconnect();
            closeExtra = [];

            const p2 = await openDiskPglite(dbPath, false);
            engineB = p2;
            closeExtra.push(() => p2.disconnect());

            const diskKey = snapshotDiskCacheKey(engineA)!;
            expect(diskKey).toMatch(/^[0-9a-f]{64}$/);
            const cachePath = gbrainPath('notices', CAPACITY_SNAPSHOT_CACHE_DIR, `${diskKey}.json`);
            const raw = readFileSync(cachePath, 'utf8');
            expect(statSync(cachePath).mode & 0o777).toBe(0o600);
            expect(raw).not.toContain(dbPath);

            let forecastCallsB = 0;
            const spyB = new Proxy(engineB, {
              get(target, prop) {
                if (prop === 'readCapacityForecastInputs') {
                  return (...args: unknown[]) => { forecastCallsB++; return target.readCapacityForecastInputs(...(args as [any])); };
                }
                const v = Reflect.get(target, prop, target);
                return typeof v === 'function' ? v.bind(target) : v;
              },
            }) as BrainEngine;

            const second = await cachedCapacitySnapshot(spyB, t0 + 10_000);
            expect(second).toEqual(first);
            expect(forecastCallsB).toBe(0);

            // In-process cache preserves the original computation timestamp (t0), so it expires at t0 + TTL (not t0 + 10s + TTL).
            const expired = await cachedCapacitySnapshot(spyB, t0 + CAPACITY_SNAPSHOT_TTL_MS);
            expect(expired.status).toBe('ok');
            expect(forecastCallsB).toBe(1);

            // Disconnect p2 before opening fresh on-disk PGLite handles (exclusive data-dir lock).
            const liveNow = Date.now();
            const liveFirst = await cachedCapacitySnapshot(engineB, liveNow);
            expect(liveFirst.status).toBe('ok');
            await p2.disconnect();
            closeExtra = [];

            // Forecast rates are warmed on disk hit with the original computation timestamp (liveNow), so oneYearCapacity
            // calls readAdmissionRate with sample=false (no 1000-row sample scan).
            const p2b = await openDiskPglite(dbPath, false);
            closeExtra.push(() => p2b.disconnect());
            const rateSampleCalls: Array<boolean | undefined> = [];
            const spiedRates = new Proxy(p2b, {
              get(target, prop) {
                if (prop === 'readAdmissionRate') {
                  return (principal: any, opts?: { sample?: boolean }) => {
                    rateSampleCalls.push(opts?.sample);
                    return target.readAdmissionRate(principal, opts);
                  };
                }
                const v = Reflect.get(target, prop, target);
                return typeof v === 'function' ? v.bind(target) : v;
              },
            }) as BrainEngine;
            const liveHit = await cachedCapacitySnapshot(spiedRates, liveNow + 5_000);
            expect(liveHit).toEqual(liveFirst);
            const row = liveHit.rows.find(r => r.scope.startsWith('principal:') && r.resource === 'lifetime_ids')!;
            await oneYearCapacity(spiedRates, row.scope, 'LifetimeIds', row.used, row.limit);
            expect(rateSampleCalls).toEqual([false]);
            await p2b.disconnect();
            closeExtra = [];

            // Confirm recordForecastRates uses entry.at (not Date.now()): loading an entry stamped >60s before wall clock
            // does NOT extend rate freshness for another 60s, so oneYearCapacity falls back to sample=true.
            const expiredAt = Date.now() - CAPACITY_SNAPSHOT_TTL_MS - 1_000;
            const parsedLive = JSON.parse(readFileSync(cachePath, 'utf8'));
            parsedLive.at = expiredAt;
            writeFileSync(cachePath, JSON.stringify(parsedLive), { mode: 0o600 });
            const p2c = await openDiskPglite(dbPath, false);
            closeExtra.push(() => p2c.disconnect());
            const expiredSampleCalls: Array<boolean | undefined> = [];
            const spiedExpired = new Proxy(p2c, {
              get(target, prop) {
                if (prop === 'readAdmissionRate') {
                  return (principal: any, opts?: { sample?: boolean }) => {
                    expiredSampleCalls.push(opts?.sample);
                    return target.readAdmissionRate(principal, opts);
                  };
                }
                const v = Reflect.get(target, prop, target);
                return typeof v === 'function' ? v.bind(target) : v;
              },
            }) as BrainEngine;
            await cachedCapacitySnapshot(spiedExpired, expiredAt + 5_000);
            await oneYearCapacity(spiedExpired, row.scope, 'LifetimeIds', row.used, row.limit);
            // Default readAdmissionRate omits opts (sample defaults to true), proving expired entry.at was not refreshed to Date.now().
            expect(expiredSampleCalls.length).toBe(1);
            expect(expiredSampleCalls[0]).not.toBe(false);

            // Changing a limit invalidates the disk cache immediately for the next process.
            await p2c.setConfig('persistence.limits.principal_lifetime_ids', '500');
            await p2c.disconnect();
            closeExtra = [];

            const p3 = await openDiskPglite(dbPath, false);
            engineC = p3;
            closeExtra.push(() => p3.disconnect());
            let forecastCallsC = 0;
            const spyC = new Proxy(engineC, {
              get(target, prop) {
                if (prop === 'readCapacityForecastInputs') {
                  return (...args: unknown[]) => { forecastCallsC++; return target.readCapacityForecastInputs(...(args as [any])); };
                }
                const v = Reflect.get(target, prop, target);
                return typeof v === 'function' ? v.bind(target) : v;
              },
            }) as BrainEngine;
            const invalidated = await cachedCapacitySnapshot(spyC, t0 + CAPACITY_SNAPSHOT_TTL_MS + 5_000);
            expect(forecastCallsC).toBe(1);
            expect(invalidated.rows.find(r => r.scope.startsWith('principal:') && r.resource === 'lifetime_ids')!.limit).toBe(500);

            // Corrupt cache file fails open cleanly.
            writeFileSync(cachePath, '{not-valid-json', { mode: 0o600 });
            const afterCorrupt = await cachedCapacitySnapshot(spyC, t0 + 2 * CAPACITY_SNAPSHOT_TTL_MS);
            expect(afterCorrupt.status).toBe('ok');
          } else {
            // Postgres: open two separate PostgresEngine connections to the same scratch database.
            engineA = engine;
            const pgUrl = (engineA as unknown as { _savedConfig: { database_url: string } })._savedConfig.database_url;
            await requestFixture(engineA).then(r => r.admit('disk-cache-pg'));
            await engineA.setConfig('persistence.limits.principal_lifetime_ids', '1000');

            const t0 = 5_100_000_000_000;
            const first = await cachedCapacitySnapshot(engineA, t0);
            expect(first.status).toBe('ok');

            const diskKey = snapshotDiskCacheKey(engineA)!;
            expect(diskKey).toMatch(/^[0-9a-f]{64}$/);
            const cachePath = gbrainPath('notices', CAPACITY_SNAPSHOT_CACHE_DIR, `${diskKey}.json`);
            const raw = readFileSync(cachePath, 'utf8');
            expect(statSync(cachePath).mode & 0o777).toBe(0o600);
            expect(raw).not.toContain(pgUrl);
            expect(raw).not.toContain('postgres://');

            // Verify brain_id mismatch rejects a cached snapshot even on the exact same URL and config fingerprint.
            const forged = JSON.parse(raw);
            forged.fingerprint = forged.fingerprint.replace(/^[^|]+/, randomUUID());
            writeFileSync(cachePath, JSON.stringify(forged), { mode: 0o600 });
            const pgMismatch = new PostgresEngine();
            assertSafeE2eDatabaseUrl(pgUrl);
            await pgMismatch.connect({ database_url: pgUrl, poolSize: 2 });
            closeExtra.push(() => pgMismatch.disconnect());
            let mismatchForecastCalls = 0;
            const spyMismatch = new Proxy(pgMismatch, {
              get(target, prop) {
                if (prop === 'readCapacityForecastInputs') {
                  return (...args: unknown[]) => { mismatchForecastCalls++; return target.readCapacityForecastInputs(...(args as [any])); };
                }
                const v = Reflect.get(target, prop, target);
                return typeof v === 'function' ? v.bind(target) : v;
              },
            }) as BrainEngine;
            const afterMismatch = await cachedCapacitySnapshot(spyMismatch, t0 + 1_000);
            expect(afterMismatch.status).toBe('ok');
            expect(mismatchForecastCalls).toBe(1);
            await pgMismatch.disconnect();
            // Restore original t0 cache file for the subsequent hit & expiry assertions.
            writeFileSync(cachePath, raw, { mode: 0o600 });

            assertSafeE2eDatabaseUrl(pgUrl);
            const pg2 = new PostgresEngine();
            await pg2.connect({ database_url: pgUrl, poolSize: 2 });
            engineB = pg2;
            closeExtra.push(() => pg2.disconnect());

            let forecastCallsB = 0;
            const spyB = new Proxy(engineB, {
              get(target, prop) {
                if (prop === 'readCapacityForecastInputs') {
                  return (...args: unknown[]) => { forecastCallsB++; return target.readCapacityForecastInputs(...(args as [any])); };
                }
                const v = Reflect.get(target, prop, target);
                return typeof v === 'function' ? v.bind(target) : v;
              },
            }) as BrainEngine;

            const second = await cachedCapacitySnapshot(spyB, t0 + 10_000);
            expect(second).toEqual(first);
            expect(forecastCallsB).toBe(0);

            // Expiry at t0 + TTL triggers a fresh read.
            const expired = await cachedCapacitySnapshot(spyB, t0 + CAPACITY_SNAPSHOT_TTL_MS);
            expect(expired.status).toBe('ok');
            expect(forecastCallsB).toBe(1);

            // Config change invalidates the disk cache for a third engine instance.
            await engineA.setConfig('persistence.limits.principal_lifetime_ids', '500');
            const pg3 = new PostgresEngine();
            await pg3.connect({ database_url: pgUrl, poolSize: 2 });
            engineC = pg3;
            closeExtra.push(() => pg3.disconnect());

            let forecastCallsC = 0;
            const spyC = new Proxy(engineC, {
              get(target, prop) {
                if (prop === 'readCapacityForecastInputs') {
                  return (...args: unknown[]) => { forecastCallsC++; return target.readCapacityForecastInputs(...(args as [any])); };
                }
                const v = Reflect.get(target, prop, target);
                return typeof v === 'function' ? v.bind(target) : v;
              },
            }) as BrainEngine;

            const invalidated = await cachedCapacitySnapshot(spyC, t0 + CAPACITY_SNAPSHOT_TTL_MS + 5_000);
            expect(forecastCallsC).toBe(1);
            expect(invalidated.rows.find(r => r.scope.startsWith('principal:') && r.resource === 'lifetime_ids')!.limit).toBe(500);

            // Corrupt cache file fails open cleanly.
            writeFileSync(cachePath, '{corrupt', { mode: 0o600 });
            const afterCorrupt = await cachedCapacitySnapshot(spyC, t0 + 2 * CAPACITY_SNAPSHOT_TTL_MS);
            expect(afterCorrupt.status).toBe('ok');
          }
        });
      } finally {
        for (const close of closeExtra) await close().catch(() => {});
        rmSync(isolatedHome, { recursive: true, force: true });
      }
    });

    if (kind === 'postgres') {
      check('#11043 & #8810 Postgres EXPLAIN proves indexed plans on large scrambled tables (no full-table scan or recursive walk)', async engine => {
        const fixture = await requestFixture(engine);
        const seedRow = await fixture.admit('plan-seed');
        await fixture.publish(seedRow);

        // Seed 20,000 old compacted rows + 10 old uncompacted eligible rows + 10 recent rows + 10,000 committed effects.
        await engine.transaction(async tx => {
          await declarePersistenceProtocol(tx);
          await tx.executeRaw(
            `INSERT INTO persistence_requests(
               principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,digest,
               intent,authority,intent_bytes,terminal_reservation,state,compacted,created_at,completed_at
             )
             SELECT 'local_cli',$1,gen_random_uuid(),'put_page',$2,$3::uuid,'notes/'||g,'d',
                    '{}'::jsonb,'{}'::jsonb,64,4096,'committed',
                    CASE WHEN g <= 20000 THEN true ELSE false END,
                    CASE WHEN g <= 20010 THEN now()-interval '60 days'+(g*interval '1 second') ELSE now()-interval '1 hour'+(g*interval '1 second') END,
                    CASE WHEN g <= 20010 THEN now()-interval '60 days'+(g*interval '1 second') ELSE now()-interval '1 hour'+(g*interval '1 second') END
             FROM generate_series(1, 20020) g`,
            [seedRow.principal_id, fixture.sourceId, fixture.incarnation],
          );
          await tx.executeRaw(
            `INSERT INTO persistence_effects(request_id,kind,state,revision,data)
             SELECT id,'git','committed',gen_random_uuid(),'{"ok":true}'::jsonb
             FROM persistence_requests ORDER BY sequence LIMIT 10000`,
          );
        });
        await engine.executeRaw('ANALYZE persistence_requests');
        await engine.executeRaw('ANALYZE persistence_effects');

        // 1. Prove COMPACTABLE_RECEIPTS_SQL uses persistence_requests_compactable + persistence_effects_unfinished (no Seq Scan / sequence index).
        const compactPlanRows = await engine.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode; 'Execution Time': number }> }>(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${COMPACTABLE_RECEIPTS_SQL}`,
          [30],
        );
        const compactRoot = compactPlanRows[0]!['QUERY PLAN'][0]!;
        const compactNodes = walkPlan(compactRoot.Plan);
        const outerReqScans = compactNodes.filter(n => n['Relation Name'] === 'persistence_requests' && n.Alias === 'r');
        expect(outerReqScans.length).toBeGreaterThan(0);
        expect(outerReqScans.every(n => n['Index Name'] === 'persistence_requests_compactable')).toBe(true);
        expect(outerReqScans.some(n => n['Index Name'] === 'persistence_requests_sequence_key')).toBe(false);
        expect(compactNodes.some(n => n['Index Name'] === 'persistence_effects_unfinished')).toBe(true);
        expect(compactNodes.some(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'persistence_effects')).toBe(false);
        expect(compactNodes.some(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'persistence_requests')).toBe(false);

        // 2. Prove CAPACITY_PRINCIPAL_DAYS_SQL uses persistence_requests_created with no Recursive Union, no Seq Scan, and zero temp spill.
        const capParams = CAPACITY_PRINCIPAL_DAYS_SQL.includes('$1')
          ? ['local_cli', seedRow.principal_id, 7, 1000]
          : [];
        const capPlanRows = await engine.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode; 'Execution Time': number }> }>(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${CAPACITY_PRINCIPAL_DAYS_SQL}`,
          capParams,
        );
        const capRoot = capPlanRows[0]!['QUERY PLAN'][0]!;
        const capNodes = walkPlan(capRoot.Plan);
        expect(capNodes.some(n => n['Index Name'] === 'persistence_requests_created')).toBe(true);
        expect(capNodes.some(n => n['Node Type'] === 'Recursive Union')).toBe(false);
        expect(capNodes.some(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'persistence_requests')).toBe(false);
        expect(capNodes.every(n => (n['Temp Written Blocks'] ?? 0) === 0)).toBe(true);
        expect(capRoot['Execution Time']).toBeLessThan(50);

        // Sanity-check end-to-end readCapacityForecast completes cleanly on the 20k-row table.
        const forecast = await readCapacityForecast(engine, { light: true });
        expect(forecast.window_days).toBeGreaterThan(0);
      });
    }
  });
}
