/**
 * #11380 / GST-6174: cross-process shared capacity snapshot cache and muted `write_capacity_low` walk skip.
 *
 * - One-shot CLI processes share `capacity-snapshot.json` (mode 0600, under GBRAIN_HOME, repo-less safe) keyed by
 *   database identity hash, honoring `GBRAIN_CAPACITY_SHARED_TTL_MS`.
 * - Muting `write_capacity_low` skips the DB capacity walk completely on receipts, `sync status`, and cycle output,
 *   while explicit diagnostics (`readCapacityForecast` / `doctor`) continue reading fresh live values.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  __resetCapacityNoticesForTests,
  __resetCapacitySnapshotCacheForTests,
  cachedCapacitySnapshot,
  capacityNotices,
  peekCachedCapacitySnapshot,
  setDefaultSharedCapacityCache,
  writeReceiptCapacityNotices,
  type CapacitySnapshot,
} from '../src/core/persistence/capacity-snapshot.ts';
import { runConfig } from '../src/commands/config.ts';
import { readCapacityForecast } from '../src/core/persistence/capacity-forecast.ts';
import {
  CAPACITY_SHARED_TTL_ENV,
  DEFAULT_CAPACITY_SHARED_TTL_MS,
  capacitySharedBrainKey,
  capacitySharedCachePath,
  capacitySharedTtlMs,
  createFileSharedCapacityCache,
  fileSharedCapacityCache,
  invalidateSharedCapacityCache,
  isCapacityConfigKey,
} from '../src/cli/capacity-shared-cache.ts';
import { __resetCliOpNoticesForTests, captureCapacityNotices, applyCliOpNotices } from '../src/cli/op-notices.ts';
import { mutedNoticeCodes, setNoticeMuted } from '../src/core/notice-ledger.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { checkPersistenceCapacity } from '../src/commands/doctor/checks/persistence-capacity.ts';
import { runSyncStatus } from '../src/commands/sync/operator.ts';
import { requestFixture } from './helpers/persistence-request-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const CLI = join(import.meta.dir, '../src/cli.ts');

const setIds = (engine: BrainEngine, used: number) => engine.transaction(async tx => {
  await declarePersistenceProtocol(tx);
  await tx.executeRaw("UPDATE persistence_counters SET lifetime_ids=$1 WHERE key LIKE 'principal:%'", [used]);
});

function countForecastReads(engine: BrainEngine) {
  let reads = 0;
  const proxy = new Proxy(engine, {
    get(target, key) {
      if (key === 'readCapacityForecastInputs') {
        return (...args: unknown[]) => {
          reads++;
          return (target.readCapacityForecastInputs as (...a: unknown[]) => unknown)(...args);
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as BrainEngine;
  return { engine: proxy, reads: () => reads };
}

describe('#11380 cross-process shared capacity cache & mute skip', () => {
  let scratch: string;
  let fileEngine1: PGLiteEngine;
  let fileEngine2: PGLiteEngine;
  let muteEngine: PGLiteEngine;

  beforeAll(async () => {
    fileEngine1 = new PGLiteEngine();
    fileEngine2 = new PGLiteEngine();
    muteEngine = new PGLiteEngine();
    await muteEngine.connect({});
    await muteEngine.initSchema();
  });

  afterAll(async () => {
    await muteEngine?.disconnect();
    await fileEngine1?.disconnect();
    await fileEngine2?.disconnect();
  });

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'gbrain-cap-shared-11380-'));
    __resetCapacityNoticesForTests();
    __resetCliOpNoticesForTests();
    __resetCapacitySnapshotCacheForTests();
    setDefaultSharedCapacityCache(null);
  });

  afterEach(() => {
    setDefaultSharedCapacityCache(null);
    __resetCapacityNoticesForTests();
    __resetCliOpNoticesForTests();
    __resetCapacitySnapshotCacheForTests();
    rmSync(scratch, { recursive: true, force: true });
  });

  test('capacitySharedTtlMs parses GBRAIN_CAPACITY_SHARED_TTL_MS and falls back safely', () => {
    expect(capacitySharedTtlMs({})).toBe(DEFAULT_CAPACITY_SHARED_TTL_MS);
    expect(capacitySharedTtlMs({ [CAPACITY_SHARED_TTL_ENV]: '' })).toBe(DEFAULT_CAPACITY_SHARED_TTL_MS);
    expect(capacitySharedTtlMs({ [CAPACITY_SHARED_TTL_ENV]: '0' })).toBe(0);
    expect(capacitySharedTtlMs({ [CAPACITY_SHARED_TTL_ENV]: '120000' })).toBe(120_000);
    expect(capacitySharedTtlMs({ [CAPACITY_SHARED_TTL_ENV]: '-5' })).toBe(DEFAULT_CAPACITY_SHARED_TTL_MS);
    expect(capacitySharedTtlMs({ [CAPACITY_SHARED_TTL_ENV]: 'not-a-number' })).toBe(DEFAULT_CAPACITY_SHARED_TTL_MS);
    expect(isCapacityConfigKey('persistence.limits.principal_lifetime_ids')).toBe(true);
    expect(isCapacityConfigKey('persistence.capacity.warn_days')).toBe(true);
    expect(isCapacityConfigKey('persistence.receipt_retention_days')).toBe(true);
    expect(isCapacityConfigKey('search.mode')).toBe(false);
  });

  test('shared disk cache reuses snapshots across independent file-backed repo-less PGLite opens with mode 0600 and honors TTL/invalidation', async () => {
    const dbPath = join(scratch, 'repoless-brain.pglite');
    const home = join(scratch, 'home');
    mkdirSync(home, { recursive: true });

    await withEnv({ GBRAIN_HOME: home, [CAPACITY_SHARED_TTL_ENV]: '180000' }, async () => {
      const t0 = Date.now() - 200_000;
      // Open #1 (no git repo anywhere under scratch): seed cap warning and warm shared cache.
      await fileEngine1.connect({ database_path: dbPath });
      await fileEngine1.initSchema();
      try {
        await requestFixture(fileEngine1).then(f => f.admit('repoless-page'));
        await fileEngine1.setConfig('persistence.limits.principal_lifetime_ids', '1000');
        await setIds(fileEngine1, 850);

        const c1 = countForecastReads(fileEngine1);
        const snap1 = await cachedCapacitySnapshot(c1.engine, t0, { sharedCache: fileSharedCapacityCache });
        expect(snap1.status).toBe('ok');
        expect(snap1.low.map(r => r.resource)).toEqual(['lifetime_ids']);
        expect(c1.reads()).toBe(1);

        const cacheFile = capacitySharedCachePath();
        expect(existsSync(cacheFile)).toBe(true);
        const mode = statSync(cacheFile).mode & 0o777;
        expect(mode).toBe(0o600);
        const rawText = readFileSync(cacheFile, 'utf8');
        expect(rawText).not.toContain(dbPath);
      } finally {
        await fileEngine1.disconnect();
      }

      // Open #2: brand-new process/WeakMap state; must reuse the shared disk snapshot with 0 DB reads inside TTL.
      __resetCapacitySnapshotCacheForTests();
      await fileEngine2.connect({ database_path: dbPath });
      try {
        const c2 = countForecastReads(fileEngine2);
        const snapHit = await cachedCapacitySnapshot(c2.engine, t0 + 120_000, { sharedCache: fileSharedCapacityCache });
        expect(snapHit.status).toBe('ok');
        expect(snapHit.low.map(r => r.resource)).toEqual(['lifetime_ids']);
        expect(c2.reads()).toBe(0);

        // Past shared TTL: recomputes from DB.
        const snapExpired = await cachedCapacitySnapshot(c2.engine, t0 + 180_000, { sharedCache: fileSharedCapacityCache });
        expect(snapExpired.status).toBe('ok');
        expect(c2.reads()).toBe(1);

        // Invalidation drops both in-process and disk entries so the next read fetches again.
        invalidateSharedCapacityCache(fileEngine2, t0 + 180_000);
        const snapAfterInvalidate = await cachedCapacitySnapshot(c2.engine, t0 + 180_001, { sharedCache: fileSharedCapacityCache });
        expect(snapAfterInvalidate.status).toBe('ok');
        expect(c2.reads()).toBe(2);

        // config unset (single-key and --pattern) invalidates the shared disk cache immediately.
        const origLog = console.log;
        console.log = () => {};
        try {
          await runConfig(fileEngine2, ['unset', 'persistence.limits.principal_lifetime_ids']);
        } finally {
          console.log = origLog;
        }
        expect(fileSharedCapacityCache.read(fileEngine2, Date.now())).toBeNull();
        await fileEngine2.setConfig('persistence.limits.principal_lifetime_ids', '1000');
        await cachedCapacitySnapshot(c2.engine, Date.now() + 10, { sharedCache: fileSharedCapacityCache });
        expect(fileSharedCapacityCache.read(fileEngine2, Date.now() + 20)).not.toBeNull();
        console.log = () => {};
        try {
          await runConfig(fileEngine2, ['unset', '--pattern', 'persistence.limits.']);
        } finally {
          console.log = origLog;
        }
        expect(fileSharedCapacityCache.read(fileEngine2, Date.now() + 30)).toBeNull();

        // GBRAIN_CAPACITY_SHARED_TTL_MS=0 disables disk cache reads and writes.
        __resetCapacitySnapshotCacheForTests();
        await withEnv({ [CAPACITY_SHARED_TTL_ENV]: '0' }, async () => {
          const beforeReads = c2.reads();
          const snapDisabled = await cachedCapacitySnapshot(c2.engine, Date.now() + 50, { sharedCache: fileSharedCapacityCache });
          expect(snapDisabled.status).toBe('ok');
          expect(c2.reads()).toBe(beforeReads + 1);
          expect(fileSharedCapacityCache.read(fileEngine2, Date.now() + 60)).toBeNull();
        });
      } finally {
        await fileEngine2.disconnect();
      }
    });
  }, 120_000);

  test('shared cache isolates brains, hides database URLs/passwords, ignores unknown/corrupt files, and preserves newer writes', () => {
    const cacheFile = join(scratch, 'nested', 'capacity-snapshot.json');
    const cache = createFileSharedCapacityCache({ path: cacheFile, ttlMs: 60_000 });
    const pgDsn = (scheme: string, host: string, token: string, db: string, query = '') =>
      `${scheme}://alice-example:${token}@${host}:5432/${db}${query}`;
    const brainA = { kind: 'postgres', connectedDatabaseUrl: pgDsn('postgresql', 'db.acme-example.test', 'pw-alpha', 'brain_a') };
    const brainB = { kind: 'postgres', connectedDatabaseUrl: pgDsn('postgresql', 'db.acme-example.test', 'pw-beta', 'brain_b') };
    const inMemory = { kind: 'pglite' };

    expect(capacitySharedBrainKey(inMemory)).toBeNull();
    expect(capacitySharedBrainKey(brainA)).not.toBeNull();
    expect(capacitySharedBrainKey(brainA)).not.toBe(capacitySharedBrainKey(brainB));
    // URL normalization: postgres:// vs postgresql://, password, host case, and driver-only params collapse to one key; options stays distinct.
    const brainAAlt = { kind: 'postgres', connectedDatabaseUrl: pgDsn('postgres', 'DB.ACME-EXAMPLE.TEST', 'pw-gamma', 'brain_a', '?prepare=false&connect_timeout=5') };
    const brainASchema = { kind: 'postgres', connectedDatabaseUrl: pgDsn('postgresql', 'db.acme-example.test', 'pw-alpha', 'brain_a', '?options=-c%20search_path%3Dtenant_b') };
    expect(capacitySharedBrainKey(brainAAlt)).toBe(capacitySharedBrainKey(brainA));
    expect(capacitySharedBrainKey(brainASchema)).not.toBe(capacitySharedBrainKey(brainA));

    const snapA: CapacitySnapshot = { rows: [], low: [], paused: [], pause_pct: 80, status: 'ok' };
    const snapB: CapacitySnapshot = { rows: [], low: [], paused: [], pause_pct: 90, status: 'ok' };
    const unknown: CapacitySnapshot = { rows: [], low: [], paused: [], pause_pct: 0, status: 'unknown' };

    cache.write(brainA, 1_000_000, snapA);
    cache.write(brainB, 1_000_000, snapB);
    // Never cache unknown snapshots and never overwrite a newer timestamp with an older write.
    cache.write(brainA, 1_005_000, unknown);
    cache.write(brainA, 999_000, { ...snapA, pause_pct: 55 });

    const text = readFileSync(cacheFile, 'utf8');
    expect(text).not.toContain('pw-alpha');
    expect(text).not.toContain('acme-example.test');
    expect(statSync(cacheFile).mode & 0o777).toBe(0o600);

    expect(cache.read(brainA, 1_010_000)?.snapshot.pause_pct).toBe(80);
    expect(cache.read(brainB, 1_010_000)?.snapshot.pause_pct).toBe(90);
    expect(cache.read(brainA, 1_060_000)).toBeNull();

    // Invalidating brainA writes a tombstone that leaves brainB intact AND blocks an older in-flight write from resurrecting stale limits.
    cache.invalidate?.(brainA, 1_015_000);
    expect(cache.read(brainA, 1_016_000)).toBeNull();
    expect(cache.read(brainB, 1_016_000)?.snapshot.pause_pct).toBe(90);
    cache.write(brainA, 1_010_000, { ...snapA, pause_pct: 77 });
    expect(cache.read(brainA, 1_016_000)).toBeNull();
    cache.write(brainA, 1_020_000, { ...snapA, pause_pct: 85 });
    expect(cache.read(brainA, 1_025_000)?.snapshot.pause_pct).toBe(85);

    // Corrupt JSON fails open without throwing.
    writeFileSync(cacheFile, '{not-valid-json', { mode: 0o600 });
    expect(cache.read(brainB, 1_010_000)).toBeNull();
    expect(() => cache.write(brainB, 1_020_000, snapB)).not.toThrow();
    expect(cache.read(brainB, 1_025_000)?.snapshot.pause_pct).toBe(90);

    // Clock-skewed future entry does not permanently block a normal repair write.
    writeFileSync(cacheFile, JSON.stringify({ version: 1, brains: { [capacitySharedBrainKey(brainA)!]: { at: 9_999_999_999_999, snapshot: snapA } } }), { mode: 0o600 });
    expect(cache.read(brainA, 2_000_000)).toBeNull();
    cache.write(brainA, 2_000_000, { ...snapA, pause_pct: 82 });
    expect(cache.read(brainA, 2_001_000)?.snapshot.pause_pct).toBe(82);

    // Oversized cache file (>256 KiB) fails open without parsing.
    writeFileSync(cacheFile, 'x'.repeat(300 * 1024), { mode: 0o600 });
    expect(cache.read(brainA, 2_001_000)).toBeNull();

    // Unwritable path (file where directory is expected) fails open without throwing.
    const blocker = join(scratch, 'file-not-dir');
    writeFileSync(blocker, 'x');
    const unwritable = createFileSharedCapacityCache({ path: join(blocker, 'sub', 'cache.json'), ttlMs: 60_000 });
    expect(() => unwritable.write(brainA, 1_000_000, snapA)).not.toThrow();
    expect(unwritable.read(brainA, 1_000_000)).toBeNull();
  });

  test('muting write_capacity_low skips the DB capacity walk on receipts and sync status while doctor still reads live', async () => {
    const home = join(scratch, 'mute-home');
    mkdirSync(home, { recursive: true });
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const fixture = await requestFixture(muteEngine, 'mute-src');
      await fixture.admit('mute-page');
      await muteEngine.setConfig('persistence.limits.principal_lifetime_ids', '1000');
      await muteEngine.setConfig('persistence.capacity.background_pause_pct', '90');
      await setIds(muteEngine, 860);

      setNoticeMuted('write_capacity_low', true);
      expect(mutedNoticeCodes().has('write_capacity_low')).toBe(true);

      const counted = countForecastReads(muteEngine);

      // 1. captureCapacityNotices (CLI mutating op receipts): 0 DB forecast walks when low (86%) and below pause (90%).
      await captureCapacityNotices(counted.engine);
      expect(applyCliOpNotices({ ok: true }, true).result).toEqual({ ok: true });
      expect(counted.reads()).toBe(0);

      // 2. capacityNotices with muted set: 0 DB forecast walks.
      expect(await capacityNotices(counted.engine, { throttle: false, muted: mutedNoticeCodes() })).toEqual([]);
      expect(counted.reads()).toBe(0);

      // 3. writeReceiptCapacityNotices (MCP mutating op receipts) with muted set: 0 DB forecast walks.
      expect(await writeReceiptCapacityNotices(counted.engine, { remote: false }, { muted: mutedNoticeCodes() })).toEqual([]);
      expect(counted.reads()).toBe(0);

      // 4. runSyncStatus when muted & not paused: 0 DB forecast walks (capacity stays unknown with no cache).
      const readStatus = async () => {
        const lines: string[] = [];
        const origLog = console.log;
        console.log = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
        try {
          await runSyncStatus(counted.engine, ['--source', 'mute-src', '--json']);
        } finally {
          console.log = origLog;
        }
        return JSON.parse(lines.join('\n')) as { capacity?: { status: string; paused?: unknown[] }; notices?: Array<{ code: string }> };
      };
      const statusOut = await readStatus();
      expect(statusOut.capacity?.status).toBe('unknown');
      expect(statusOut.notices ?? []).toEqual([]);
      expect(counted.reads()).toBe(0);

      // 5. Cold cache + cap past background_pause_pct (92% >= 90%): write_capacity_backpressure (degraded, never muted)
      //    STILL fires via the lightweight counter check with 0 calls to readCapacityForecastInputs!
      __resetCapacityNoticesForTests();
      __resetCapacitySnapshotCacheForTests();
      await setIds(muteEngine, 920);
      const backpressureNotices = await capacityNotices(counted.engine, { throttle: true, muted: mutedNoticeCodes(), sharedCache: null });
      expect(backpressureNotices.map(n => n.code)).toEqual(['write_capacity_backpressure']);
      expect(counted.reads()).toBe(0);

      // And runSyncStatus surfaces the paused scope with status='unknown' (forecast skipped) and 0 forecast walks.
      __resetCapacityNoticesForTests();
      const pausedStatus = await readStatus();
      expect(pausedStatus.capacity?.status).toBe('unknown');
      expect(pausedStatus.capacity?.paused?.length ?? 0).toBeGreaterThan(0);
      expect(pausedStatus.notices?.map(n => n.code)).toEqual(['write_capacity_backpressure']);
      expect(counted.reads()).toBe(0);

      // 6. Non-blocking peek: an in-flight slow forecast NEVER blocks peekCachedCapacitySnapshot.
      __resetCapacitySnapshotCacheForTests();
      let releaseSlow!: () => void;
      const slowGate = new Promise<void>(r => { releaseSlow = r; });
      const slowProxy = new Proxy(muteEngine, {
        get(target, prop) {
          if (prop === 'readCapacityForecastInputs') {
            return async (...args: unknown[]) => {
              await slowGate;
              return (target.readCapacityForecastInputs as (...a: unknown[]) => unknown)(...args);
            };
          }
          const v = Reflect.get(target, prop, target);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      }) as BrainEngine;
      const pending = cachedCapacitySnapshot(slowProxy, Date.now(), { sharedCache: null });
      // peekCachedCapacitySnapshot is synchronous: returning null while slowGate is still unresolved proves zero blocking.
      expect(peekCachedCapacitySnapshot(slowProxy, Date.now(), { sharedCache: null })).toBeNull();
      releaseSlow();
      expect((await pending).status).toBe('ok');

      // 6b. sharedCache: null (live callers like doctor /metrics / maintenance) bypasses a disk-adopted snapshot in slot.full,
      //     and a disk-adopted snapshot expires strictly at disk.at + ttlMs (no extra +60s overhang).
      __resetCapacitySnapshotCacheForTests();
      const tDisk = Date.now() - 295_000;
      const diskStub = {
        read: (_e: object, now: number) => now < tDisk + 300_000
          ? { at: tDisk, expiresAt: tDisk + 300_000, snapshot: { rows: [], low: [], paused: [], pause_pct: 75, status: 'ok' as const } }
          : null,
        write: () => {},
      };
      const adopted = await cachedCapacitySnapshot(counted.engine, tDisk + 295_000, { sharedCache: diskStub });
      expect(adopted.pause_pct).toBe(75);
      const readsBeforeLive = counted.reads();
      // Live caller (sharedCache: null) must NOT receive the 5-min-old disk-adopted entry.
      const liveSnap = await cachedCapacitySnapshot(counted.engine, tDisk + 296_000, { sharedCache: null });
      expect(liveSnap.pause_pct).toBe(90);
      expect(counted.reads()).toBe(readsBeforeLive + 1);
      // Hard TTL ceiling: after disk.expiresAt (tDisk + 300_000), disk-adopted slot is no longer reused even within 60s of adoption.
      __resetCapacitySnapshotCacheForTests();
      await cachedCapacitySnapshot(counted.engine, tDisk + 295_000, { sharedCache: diskStub });
      const readsBeforeExpire = counted.reads();
      const postExpiry = await cachedCapacitySnapshot(counted.engine, tDisk + 301_000, { sharedCache: diskStub });
      expect(postExpiry.pause_pct).toBe(90);
      expect(counted.reads()).toBe(readsBeforeExpire + 1);

      // 6c. Malformed muted.json (non-array client value) never throws from mutedNoticeCodes() after a committed write.
      const muteFile = join(home, '.gbrain', 'notices', 'muted.json');
      mkdirSync(join(home, '.gbrain', 'notices'), { recursive: true });
      writeFileSync(muteFile, JSON.stringify({ global: ['write_capacity_low'], clients: { stdio: { broken: true } } }));
      expect(() => mutedNoticeCodes('stdio')).not.toThrow();
      expect(mutedNoticeCodes('stdio').has('write_capacity_low')).toBe(true);
      expect(() => mutedNoticeCodes('__proto__')).not.toThrow();

      // 7. Explicit diagnostics (readCapacityForecast + doctor persistence_capacity) still read fresh live numbers.
      const readsBeforeDiag = counted.reads();
      const forecast = await readCapacityForecast(counted.engine);
      expect(forecast.rows.some(r => r.resource === 'lifetime_ids' && r.used === 920)).toBe(true);
      expect(counted.reads()).toBe(readsBeforeDiag + 1);
      const doctor = await checkPersistenceCapacity(counted.engine);
      expect(doctor.status).toBe('warn');
      expect(counted.reads()).toBe(readsBeforeDiag + 2);
    });
  }, 120_000);

  test('one-shot CLI subprocesses populate 0600 capacity-snapshot.json on a repo-less brain and skip the walk when muted', async () => {
    const home = join(scratch, 'cli-home');
    mkdirSync(home, { recursive: true });
    const runCli = async (args: string[], stdin?: string, extraEnv: Record<string, string> = {}) => {
      const child = Bun.spawn([process.execPath, '--no-env-file', CLI, ...args], {
        cwd: home,
        stdout: 'pipe',
        stderr: 'pipe',
        stdin: stdin === undefined ? 'ignore' : new Blob([stdin]),
        env: {
          PATH: process.env.PATH,
          HOME: home,
          GBRAIN_HOME: home,
          GBRAIN_DISABLE_UPDATE_CHECK: '1',
          GBRAIN_NO_BANNER: '1',
          GBRAIN_BACKUP_CHECK: '0',
          ...extraEnv,
        },
      });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { stdout, stderr, code };
    };

    const init = await runCli(['init', '--pglite', '--no-embedding']);
    expect(init.code, init.stderr).toBe(0);

    // First one-shot CLI write warms the shared disk cache (repo-less PGLite brain).
    const put1 = await runCli(['put', 'notes/cache-one', '--content-origin', 'user_said'], '# Cache One\n\nhello\n');
    expect(put1.code, put1.stderr).toBe(0);
    const cacheFile = join(home, '.gbrain', 'capacity-snapshot.json');
    expect(existsSync(cacheFile)).toBe(true);
    expect(statSync(cacheFile).mode & 0o777).toBe(0o600);
    // Backdate mtime deterministically so we can prove the second CLI write hits cache without rewriting the file.
    const backdated = new Date(Date.now() - 10_000);
    utimesSync(cacheFile, backdated, backdated);
    const firstMtime = statSync(cacheFile).mtimeMs;

    // Second one-shot CLI write within TTL hits the shared disk cache (does not rewrite the file).
    const put2 = await runCli(['put', 'notes/cache-two', '--content-origin', 'user_said'], '# Cache Two\n\nworld\n');
    expect(put2.code, put2.stderr).toBe(0);
    expect(statSync(cacheFile).mtimeMs).toBe(firstMtime);

    // Muting write_capacity_low prevents the capacity walk from running at all on one-shot writes.
    const mute = await runCli(['notices', 'mute', 'write_capacity_low']);
    expect(mute.code, mute.stderr).toBe(0);
    rmSync(cacheFile, { force: true });
    const put3 = await runCli(['put', 'notes/cache-three', '--content-origin', 'user_said'], '# Cache Three\n\nmuted\n');
    expect(put3.code, put3.stderr).toBe(0);
    expect(existsSync(cacheFile)).toBe(false);
  }, 180_000);
});
