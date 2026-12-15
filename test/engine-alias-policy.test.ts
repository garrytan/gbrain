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
import type { BrainEngine } from '../src/core/engine.ts';
import type { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { openRustEngine } from '../src/core/rust-engine.ts';
import {
  HONOR_ALIASES_KEY, REMOTE_PRIVATE_PAGES_KEY, __aliasPolicyEngineCountForTests, __resetPrivateVisibilityCacheForTests,
  currentCallerAccess, isPrivacyPrivatePage, readHonorAliases, remotePrivacyRelaxed, resolveExcludePrivatePages,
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
      let releaseBarrier!: () => void;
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
      releaseBarrier();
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

  test('RustEngine exposes ENGINE_ROOT so transaction clones normalize to the root engine', () => {
    const rust = openRustEngine({ addon: {} as never, databasePath: join(tmpdir(), 'rust-engine-root-check') });
    const txClone = Object.create(rust) as BrainEngine;
    expect(engineKey(txClone)).toBe(rust);
  });
});
