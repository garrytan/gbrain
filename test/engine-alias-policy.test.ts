/**
 * GBRA-283 B3a (N2): visibility.honor_aliases and search.remote_private_pages are per engine for engines opened from
 * settings. Inside such an engine's scope its own setting decides (one brain's setting never decides another's), and
 * the process-wide sets that the CLI's lean-private rule reads never hold an embedded engine, so a per-call engine is
 * not retained after it closes. The CLI keeps its process-wide behaviour.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEngine, withEngineScope, withLocalScope, type EngineSettings } from '../src/core/engine-open.ts';
import { createDegradedEngine } from '../src/core/degraded-engine.ts';
import { createEngine } from '../src/core/engine-factory.ts';
import { engineKey } from '../src/core/engine-key.ts';
import { attachEngineOpenProbe, isEngineOpen } from '../src/core/engine-root.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { openRustEngine } from '../src/core/rust-engine.ts';
import {
  HONOR_ALIASES_KEY, REMOTE_PRIVATE_PAGES_KEY, __aliasPolicyEngineCountForTests, __resetPrivateVisibilityCacheForTests,
  currentCallerAccess, isPrivacyPrivatePage, privatePagesFilterFragment, readHonorAliases, remotePrivacyRelaxed, resolveExcludePrivatePages,
} from '../src/core/search/private-visibility.ts';
import { waitFor } from './helpers/wait-for.ts';

const settings = (): EngineSettings => ({ embedded_core: true, engine: 'pglite', database: {}, host: { id: randomUUID() } });
const aliased = { type: 'note', frontmatter: { access: 'private' } };

afterEach(() => __resetPrivateVisibilityCacheForTests());

describe('per-engine alias and privacy policy', () => {
  test('two embedded engines with opposite visibility.honor_aliases each follow their own', async () => {
    const off = await openEngine(settings());
    const on = await openEngine(settings());
    try {
      await off.initSchema();
      await on.initSchema();
      await off.setConfig(HONOR_ALIASES_KEY, 'false');
      for (const order of [[off, on], [on, off]]) {
        __resetPrivateVisibilityCacheForTests();
        for (const engine of order) await readHonorAliases(engine);
        expect(withEngineScope(off, () => isPrivacyPrivatePage(aliased))).toBe(false);
        expect(withEngineScope(on, () => isPrivacyPrivatePage(aliased))).toBe(true);
      }
    } finally {
      await Promise.all([off.disconnect(), on.disconnect()]);
    }
  }, 120_000);

  test('the CLI keeps the process-wide lean-private rule', async () => {
    const off = await createEngine({ engine: 'pglite' });
    const on = await createEngine({ engine: 'pglite' });
    try {
      await off.connect({ engine: 'pglite' } as never);
      await on.connect({ engine: 'pglite' } as never);
      await off.initSchema();
      await on.initSchema();
      await off.setConfig(HONOR_ALIASES_KEY, 'false');
      await readHonorAliases(off);
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(false);
      await readHonorAliases(on);
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);
    } finally {
      await Promise.all([off.disconnect(), on.disconnect()]);
    }
  }, 120_000);

  test('an unscoped read stays strict while the process holds an embedded engine, whatever a local engine set', async () => {
    const embedded = await openEngine(settings());
    const local = await createEngine({ engine: 'pglite' });
    try {
      await local.connect({ engine: 'pglite' } as never);
      await local.initSchema();
      await local.setConfig(HONOR_ALIASES_KEY, 'false');
      await local.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible');
      await readHonorAliases(local);
      await remotePrivacyRelaxed(local);
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(false);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(false);
      expect(isPrivacyPrivatePage(aliased)).toBe(true);
      expect(currentCallerAccess().hidePrivate).toBe(true);
    } finally {
      await Promise.all([embedded.disconnect(), local.disconnect()]);
    }
  }, 120_000);

  test('open, read and close cycles retain no embedded engine in the policy sets', async () => {
    const refs: WeakRef<object>[] = [];
    for (let i = 0; i < 5; i++) {
      const engine = await openEngine(settings());
      await engine.initSchema();
      await engine.setConfig(REMOTE_PRIVATE_PAGES_KEY, i % 2 ? 'visible' : 'hidden');
      await withEngineScope(engine, () => remotePrivacyRelaxed(engine));
      await readHonorAliases(engine);
      refs.push(new WeakRef(engine));
      await engine.disconnect();
    }
    expect(__aliasPolicyEngineCountForTests()).toBe(0);
    await waitFor(() => { Bun.gc(true); return refs.some(ref => ref.deref() === undefined); }, { timeoutMs: 10_000, intervalMs: 50, label: 'a closed engine collected' });
    expect(refs.filter(ref => ref.deref() !== undefined).length).toBeLessThan(refs.length);
  }, 120_000);

  test('non-embedded engine transactions share one policy entry and disconnect evicts and releases engine + tx handles', async () => {
    const engineRefs: WeakRef<object>[] = [];
    const txRefs: WeakRef<object>[] = [];
    for (let i = 0; i < 4; i++) {
      const engine = await createEngine({ engine: 'pglite' });
      await engine.connect({ engine: 'pglite' } as never);
      await engine.initSchema();
      for (let t = 0; t < 3; t++) {
        await engine.transaction(async tx => {
          txRefs.push(new WeakRef(tx));
          await readHonorAliases(tx);
        });
      }
      expect(await resolveExcludePrivatePages(engine, true)).toBe(true);
      expect(__aliasPolicyEngineCountForTests()).toBe(2);
      engineRefs.push(new WeakRef(engine));
      await engine.disconnect();
      expect(__aliasPolicyEngineCountForTests()).toBe(0);
    }
    await waitFor(() => { Bun.gc(true); return engineRefs.some(ref => ref.deref() === undefined) && txRefs.some(ref => ref.deref() === undefined); }, { timeoutMs: 10_000, intervalMs: 50, label: 'closed non-embedded engines and tx handles collected' });
    expect(engineRefs.filter(ref => ref.deref() !== undefined).length).toBeLessThan(engineRefs.length);
    expect(txRefs.filter(ref => ref.deref() !== undefined).length).toBeLessThan(txRefs.length);
  }, 120_000);

  test('closed PGLiteEngine transaction handle releases the underlying PGlite transaction handle after settling', async () => {
    const retainedHandles: object[] = [];
    const engineRefs: WeakRef<object>[] = [];
    for (let i = 0; i < 3; i++) {
      const engine = await createEngine({ engine: 'pglite' }) as PGLiteEngine;
      await engine.connect({ engine: 'pglite' } as never);
      await engine.initSchema();
      let capturedTxDb: PGLiteEngine['db'] | null = null;
      await engine.transaction(async tx => {
        capturedTxDb = (tx as PGLiteEngine).db;
        expect(capturedTxDb).toBeDefined();
      });
      retainedHandles.push(capturedTxDb!);
      await expect(capturedTxDb!.query('SELECT 1')).rejects.toThrow(/transaction ended/i);
      expect((capturedTxDb as unknown as { closed?: boolean }).closed).toBe(true);
      engineRefs.push(new WeakRef(engine));
      await engine.disconnect();
    }
    await waitFor(() => { Bun.gc(true); return engineRefs.some(ref => ref.deref() === undefined); }, { timeoutMs: 10_000, intervalMs: 50, label: 'closed engine collected even when closed tx handle is retained' });
    expect(retainedHandles).toHaveLength(3);
  }, 120_000);

  test('disconnect during an in-flight policy read does not re-add the closed engine', async () => {
    let releaseConfig!: () => void;
    const configPending = new Promise<void>(resolve => { releaseConfig = resolve; });
    const hooks = new Set<() => Promise<void>>();
    const stub = {
      async getConfig() {
        await configPending;
        return null;
      },
      registerBeforeDisconnect(stop: () => Promise<void>) {
        hooks.add(stop);
        return () => { hooks.delete(stop); };
      },
      async disconnect() {
        for (const stop of [...hooks]) await stop();
      },
    } as unknown as BrainEngine;

    const aliasRead = readHonorAliases(stub);
    const privacyRead = remotePrivacyRelaxed(stub);
    await stub.disconnect();
    releaseConfig();
    expect(await aliasRead).toBe(true);
    expect(await privacyRead).toBe(false);
    expect(__aliasPolicyEngineCountForTests()).toBe(0);
  });

  test('dead and recovering DegradedEngine never registers a broken disconnect hook or strands policy entries', async () => {
    let reconnectCalls = 0;
    const dead = createDegradedEngine({
      initialError: new Error('db down'),
      minIntervalMs: 0,
      reconnect: async () => {
        reconnectCalls++;
        throw new Error('still down');
      },
    });
    expect(await readHonorAliases(dead, { onError: 'fail_closed' })).toBe(true);
    expect(await remotePrivacyRelaxed(dead)).toBe(false);
    expect(__aliasPolicyEngineCountForTests()).toBe(0);
    expect(() => __resetPrivateVisibilityCacheForTests()).not.toThrow();
    expect(reconnectCalls).toBeLessThanOrEqual(2);

    const live = await createEngine({ engine: 'pglite' });
    await live.connect({ engine: 'pglite' } as never);
    await live.initSchema();
    await live.setConfig(HONOR_ALIASES_KEY, 'false');
    await live.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible');
    try {
      const healing = createDegradedEngine({
        initialError: new Error('transient outage'),
        minIntervalMs: 0,
        reconnect: async () => live,
      });
      // First call triggers recovery and throws DegradedRecoveredRetryError without retaining the wrapper.
      await expect(readHonorAliases(healing)).rejects.toThrow(/RECOVERED/i);
      expect(__aliasPolicyEngineCountForTests()).toBe(0);
      // Retry runs on the recovered live engine; policy entries track only live and evict cleanly on disconnect.
      expect(await readHonorAliases(healing)).toBe(false);
      expect(await remotePrivacyRelaxed(healing)).toBe(true);
      expect(__aliasPolicyEngineCountForTests()).toBe(2);
      await live.disconnect();
      expect(__aliasPolicyEngineCountForTests()).toBe(0);
    } finally {
      await live.disconnect();
    }
  }, 120_000);

  test('mid-disconnect and post-disconnect reads never fail open, leak closed engines, or poison reconnect cache', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-policy-lifecycle-'));
    const dbPath = join(dir, 'db');
    const engine = await createEngine({ engine: 'pglite' }) as PGLiteEngine;
    let releaseBarrier: (() => void) | undefined;
    try {
      await engine.connect({ engine: 'pglite', database_path: dbPath } as never);
      await engine.initSchema();
      await engine.setConfig(HONOR_ALIASES_KEY, 'false');
      await engine.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible');
      expect(await readHonorAliases(engine)).toBe(false);
      expect(await remotePrivacyRelaxed(engine)).toBe(true);
      expect(__aliasPolicyEngineCountForTests()).toBe(2);

      // Register a teardown barrier AFTER watchPolicyEngine's hook so disconnect()
      // has already evicted the engine while _db is still open (mirrors PostgresEngine/RustEngine).
      let enteredBarrier!: () => void;
      const atBarrier = new Promise<void>(resolve => { enteredBarrier = resolve; });
      const barrierDone = new Promise<void>(resolve => { releaseBarrier = resolve; });
      const unregBarrier = engine.registerBeforeDisconnect(async () => {
        enteredBarrier();
        await barrierDone;
      });
      const disc = engine.disconnect();
      await atBarrier;

      // Reads landing mid-disconnect must neither re-add the closing engine nor fail open.
      expect(await readHonorAliases(engine, { onError: 'fail_closed' })).toBe(false);
      expect(await remotePrivacyRelaxed(engine)).toBe(true);
      expect(__aliasPolicyEngineCountForTests()).toBe(0);
      releaseBarrier?.();
      await disc;
      unregBarrier();
      expect(__aliasPolicyEngineCountForTests()).toBe(0);

      // Post-disconnect fail-closed reads must not leak the closed engine or cache expose=false for 30s.
      expect(await readHonorAliases(engine, { onError: 'fail_closed' })).toBe(true);
      expect(await remotePrivacyRelaxed(engine)).toBe(false);
      expect(__aliasPolicyEngineCountForTests()).toBe(0);

      // Reconnecting the same engine instance immediately observes the live 'visible' config.
      await engine.connect({ engine: 'pglite', database_path: dbPath } as never);
      expect(await remotePrivacyRelaxed(engine)).toBe(true);
      expect(__aliasPolicyEngineCountForTests()).toBe(2);
      await engine.disconnect();
      expect(__aliasPolicyEngineCountForTests()).toBe(0);
    } finally {
      releaseBarrier?.();
      await engine.disconnect().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test('disconnect between remotePrivacyRelaxed config reads or on rejecting getConfig leaves no stale entries', async () => {
    const hooks = new Set<() => Promise<void>>();
    let rejectAlias!: (err: Error) => void;
    const aliasPending = new Promise<string | null>((_, reject) => { rejectAlias = reject; });
    const stub = {
      async getConfig(key: string) {
        if (key === REMOTE_PRIVATE_PAGES_KEY) return 'visible';
        return aliasPending;
      },
      registerBeforeDisconnect(stop: () => Promise<void>) {
        hooks.add(stop);
        return () => { hooks.delete(stop); };
      },
      async disconnect() {
        for (const stop of [...hooks]) await stop();
      },
    } as unknown as BrainEngine;

    const p = remotePrivacyRelaxed(stub);
    await Promise.resolve();
    await stub.disconnect();
    rejectAlias(new Error('disconnected'));
    expect(await p).toBe(true);
    expect(__aliasPolicyEngineCountForTests()).toBe(0);
  });

  test('RustEngine exposes ENGINE_ROOT and ENGINE_OPEN across connect, mid-disconnect, and post-disconnect', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-rust-lifecycle-'));
    class FakeBrain { isOpen = false; async open() { this.isOpen = true; } async close() { this.isOpen = false; } }
    class FakePool { async shutdown() {} }
    const rust = openRustEngine({
      addon: { target: 'linux-x64-glibc', engine_abi: 1, Pool: FakePool, Brain: FakeBrain } as never,
      databasePath: join(dir, 'brain.rust'),
    });
    let releaseBarrier: (() => void) | undefined;
    try {
      const txClone = Object.create(rust) as BrainEngine;
      expect(engineKey(txClone)).toBe(rust);
      expect(isEngineOpen(rust)).toBe(false);
      expect(isEngineOpen(txClone)).toBe(false);

      await rust.connect({ engine: 'rust', database_path: join(dir, 'brain.rust') } as never);
      expect(isEngineOpen(rust)).toBe(true);
      expect(isEngineOpen(txClone)).toBe(true);

      let entered!: () => void;
      const atBarrier = new Promise<void>(resolve => { entered = resolve; });
      const barrierDone = new Promise<void>(resolve => { releaseBarrier = resolve; });
      rust.registerBeforeDisconnect(async () => { entered(); await barrierDone; });

      const disc = rust.disconnect();
      await atBarrier;
      expect(isEngineOpen(rust)).toBe(false);
      expect(isEngineOpen(txClone)).toBe(false);
      const failingClosed = new Proxy(rust, {
        get(target, prop, receiver) {
          if (prop === 'getConfig') return async () => { throw new Error('store closing'); };
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      }) as BrainEngine;
      expect(await readHonorAliases(failingClosed, { onError: 'fail_closed' })).toBe(true);
      expect(await remotePrivacyRelaxed(failingClosed)).toBe(false);
      expect(__aliasPolicyEngineCountForTests()).toBe(0);

      releaseBarrier?.();
      await disc;
      expect(isEngineOpen(rust)).toBe(false);
      expect(await readHonorAliases(failingClosed, { onError: 'fail_closed' })).toBe(true);
      expect(await remotePrivacyRelaxed(failingClosed)).toBe(false);
      expect(__aliasPolicyEngineCountForTests()).toBe(0);
    } finally {
      releaseBarrier?.();
      await rust.disconnect().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test('earlier beforeDisconnect hook draining keeps sync checks and resolveExcludePrivatePages fail-closed and clears TTL cache on aborted disconnect', async () => {
    const engine = await createEngine({ engine: 'pglite' }) as PGLiteEngine;
    let releaseBarrier: (() => void) | undefined;
    let shouldAbort = false;
    try {
      await engine.connect({ engine: 'pglite' } as never);
      await engine.initSchema();
      // Register resident hook BEFORE watchPolicyEngine (server boot order).
      let entered!: () => void;
      let atBarrier = new Promise<void>(resolve => { entered = resolve; });
      let barrierDone = new Promise<void>(resolve => { releaseBarrier = resolve; });
      const unreg = engine.registerBeforeDisconnect(async () => {
        entered();
        await barrierDone;
        if (shouldAbort) throw new Error('resident hook failed');
      });

      await engine.setConfig(HONOR_ALIASES_KEY, 'false');
      await engine.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible');
      expect(await readHonorAliases(engine)).toBe(false);
      expect(await remotePrivacyRelaxed(engine)).toBe(true);
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(false);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(false);

      // Tighten privacy, then trigger an aborted disconnect while earlier hook drains.
      await engine.setConfig(HONOR_ALIASES_KEY, 'true');
      await engine.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'hidden');
      shouldAbort = true;
      const abortedDisc = engine.disconnect();
      abortedDisc.catch(() => {});
      await atBarrier;

      // Sync checks must already be fail-closed even before watchPolicyEngine's hook runs.
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(true);
      expect(withLocalScope(() => privatePagesFilterFragment('p'))).toContain('confidentiality');
      // Async reads + resolveExcludePrivatePages during drain must also stay fail-closed and clear TTL cache.
      expect(await resolveExcludePrivatePages(engine, true)).toBe(true);
      expect(await readHonorAliases(engine)).toBe(true);
      expect(await remotePrivacyRelaxed(engine)).toBe(false);
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(true);
      expect(__aliasPolicyEngineCountForTests()).toBe(0);

      releaseBarrier?.();
      await expect(abortedDisc).rejects.toThrow('resident hook failed');
      unreg();
      // Poisoned PGLiteEngine stays closed and fails closed with zero retained policy entries.
      expect(await remotePrivacyRelaxed(engine)).toBe(false);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(true);
      expect(__aliasPolicyEngineCountForTests()).toBe(0);

      // Clean disconnect on default hidden + honor_aliases='false' -> tightened mid-drain (separate fresh engine).
      const engine2 = await createEngine({ engine: 'pglite' }) as PGLiteEngine;
      let release2: (() => void) | undefined;
      try {
        await engine2.connect({ engine: 'pglite' } as never);
        await engine2.initSchema();
        let entered2!: () => void;
        const atBarrier2 = new Promise<void>(resolve => { entered2 = resolve; });
        const barrierDone2 = new Promise<void>(resolve => { release2 = resolve; });
        const unreg2 = engine2.registerBeforeDisconnect(async () => { entered2(); await barrierDone2; });
        await engine2.setConfig(HONOR_ALIASES_KEY, 'false');
        await engine2.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'hidden');
        expect(await resolveExcludePrivatePages(engine2, true)).toBe(true);
        expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(false);
        await engine2.setConfig(HONOR_ALIASES_KEY, 'true');
        const disc = engine2.disconnect();
        await atBarrier2;
        expect(await resolveExcludePrivatePages(engine2, true)).toBe(true);
        expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);
        expect(withLocalScope(() => privatePagesFilterFragment('p'))).toContain('confidentiality');
        expect(__aliasPolicyEngineCountForTests()).toBe(0);
        release2?.();
        await disc;
        unreg2();
        expect(__aliasPolicyEngineCountForTests()).toBe(0);
      } finally {
        release2?.();
        await engine2.disconnect().catch(() => {});
      }

      // Aborted disconnect where isEngineOpen flips back to true (PostgresEngine semantics):
      // TTL cache cleared during drain must not serve stale expose=true after abort.
      let open = true;
      let remoteVal = 'visible';
      const hooks = new Set<() => Promise<void>>();
      const pgLike = {
        async getConfig(k: string) { return k === REMOTE_PRIVATE_PAGES_KEY ? remoteVal : 'true'; },
        registerBeforeDisconnect(stop: () => Promise<void>) { hooks.add(stop); return () => { hooks.delete(stop); }; },
        async disconnect() {
          open = false;
          try { for (const stop of [...hooks]) await stop(); } finally { open = true; }
        },
      } as unknown as BrainEngine;
      attachEngineOpenProbe(pgLike, () => open);
      let enteredPg!: () => void;
      const atPgBarrier = new Promise<void>(r => { enteredPg = r; });
      let releasePg: (() => void) | undefined;
      const pgDone = new Promise<void>(r => { releasePg = r; });
      hooks.add(async () => { enteredPg(); await pgDone; throw new Error('pg hook abort'); });
      try {
        expect(await remotePrivacyRelaxed(pgLike)).toBe(true);
        remoteVal = 'hidden';
        const abortPg = pgLike.disconnect();
        abortPg.catch(() => {});
        await atPgBarrier;
        expect(await remotePrivacyRelaxed(pgLike)).toBe(false);
        releasePg?.();
        await expect(abortPg).rejects.toThrow('pg hook abort');
        // Engine flipped back to open=true after abort; must read fresh 'hidden' (false), not stale 30s true.
        expect(await remotePrivacyRelaxed(pgLike)).toBe(false);
      } finally {
        releasePg?.();
      }
    } finally {
      releaseBarrier?.();
      await engine.disconnect().catch(() => {});
    }
  }, 120_000);

  test('remotePrivacyRelaxed and fail-closed readHonorAliases propagate DegradedRecoveredRetryError without mutating policy sets', async () => {
    const live = await createEngine({ engine: 'pglite' });
    await live.connect({ engine: 'pglite' } as never);
    await live.initSchema();
    await live.setConfig(HONOR_ALIASES_KEY, 'false');
    await live.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible');
    try {
      const healing1 = createDegradedEngine({ initialError: new Error('down'), minIntervalMs: 0, reconnect: async () => live });
      await expect(remotePrivacyRelaxed(healing1)).rejects.toThrow(/RECOVERED/i);
      expect(__aliasPolicyEngineCountForTests()).toBe(0);
      // Retry call now runs on live and tracks only live.
      expect(await remotePrivacyRelaxed(healing1)).toBe(true);
      expect(__aliasPolicyEngineCountForTests()).toBe(2);
      __resetPrivateVisibilityCacheForTests();

      const healing2 = createDegradedEngine({ initialError: new Error('down'), minIntervalMs: 0, reconnect: async () => live });
      await expect(readHonorAliases(healing2, { onError: 'fail_closed' })).rejects.toThrow(/RECOVERED/i);
      expect(__aliasPolicyEngineCountForTests()).toBe(0);
    } finally {
      await live.disconnect();
    }
  }, 120_000);

  test('stale Epoch-0 rejection settling after disconnect and reconnect does not clobber live Epoch-1 policy sets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-epoch-split-'));
    const dbPath = join(dir, 'db');
    const engine = await createEngine({ engine: 'pglite' }) as PGLiteEngine;
    try {
      await engine.connect({ engine: 'pglite', database_path: dbPath } as never);
      await engine.initSchema();
      await engine.setConfig(HONOR_ALIASES_KEY, 'false');
      await engine.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible');

      // Start an Epoch-0 policy read whose getConfig rejects AFTER disconnect+reconnect+Epoch-1 reads.
      let rejectSlow!: (err: Error) => void;
      const slowPending = new Promise<string | null>((_, reject) => { rejectSlow = reject; });
      const slowProxy = new Proxy(engine, {
        get(target, prop, receiver) {
          if (prop === 'getConfig') return () => slowPending;
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      }) as BrainEngine;

      const staleAlias = readHonorAliases(slowProxy, { onError: 'fail_closed' });
      const stalePrivacy = remotePrivacyRelaxed(slowProxy);

      // Disconnect and reconnect same instance, then populate live Epoch-1 policy + TTL cache.
      await engine.disconnect();
      await engine.connect({ engine: 'pglite', database_path: dbPath } as never);
      expect(await remotePrivacyRelaxed(engine)).toBe(true);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(false);
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(false);

      // Now settle the stale Epoch-0 rejection; Epoch-1 sets and cache must stay coherent.
      rejectSlow(new Error('stale epoch-0 error'));
      expect(await staleAlias).toBe(true);
      expect(await stalePrivacy).toBe(false);
      expect(await remotePrivacyRelaxed(engine)).toBe(true);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(false);
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(false);
      expect(__aliasPolicyEngineCountForTests()).toBe(2);

      await engine.disconnect();
      expect(__aliasPolicyEngineCountForTests()).toBe(0);
    } finally {
      await engine.disconnect().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test('repeated policy reads across happy, error-path, and aborted-disconnect teardown keep policy sets at zero and allow GC', async () => {
    const engineRefs: WeakRef<object>[] = [];
    for (let i = 0; i < 6; i++) {
      const engine = await createEngine({ engine: 'pglite' }) as PGLiteEngine;
      await engine.connect({ engine: 'pglite' } as never);
      await engine.initSchema();
      // Error-path reads on a live engine before caching expose=true keep sets bounded at 2 (never grow).
      const failing = new Proxy(engine, {
        get(target, prop, receiver) {
          if (prop === 'getConfig') return async () => { throw new Error('transient config error'); };
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      }) as BrainEngine;
      for (let r = 0; r < 5; r++) {
        expect(await readHonorAliases(failing, { onError: 'fail_closed' })).toBe(true);
        expect(await remotePrivacyRelaxed(failing)).toBe(false);
      }
      expect(__aliasPolicyEngineCountForTests()).toBe(2);

      // Happy-path read followed by aborted disconnect (even iterations) or normal disconnect (odd iterations).
      await engine.setConfig(HONOR_ALIASES_KEY, 'false');
      await engine.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible');
      expect(await remotePrivacyRelaxed(engine)).toBe(true);
      if (i % 2 === 0) {
        const unregFail = engine.registerBeforeDisconnect(async () => { throw new Error('abort disconnect'); });
        await expect(engine.disconnect()).rejects.toThrow('abort disconnect');
        unregFail();
      } else {
        await engine.disconnect();
      }
      // Post-teardown reads (both normal and error-path) keep sets at 0.
      for (let r = 0; r < 5; r++) {
        expect(await readHonorAliases(engine, { onError: 'fail_closed' })).toBe(true);
        expect(await remotePrivacyRelaxed(engine)).toBe(false);
      }
      expect(__aliasPolicyEngineCountForTests()).toBe(0);
      engineRefs.push(new WeakRef(engine));
    }
    await waitFor(() => { Bun.gc(true); return engineRefs.some(ref => ref.deref() === undefined); }, { timeoutMs: 10_000, intervalMs: 50, label: 'error-path and aborted-disconnect engines collected' });
    expect(engineRefs.filter(ref => ref.deref() !== undefined).length).toBeLessThan(engineRefs.length);
  }, 120_000);
});
