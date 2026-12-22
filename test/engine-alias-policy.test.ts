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
import { withRequestConfigSnapshot } from '../src/core/config-snapshot.ts';
import { openEngine, withEngineScope, withLocalScope, type EngineSettings } from '../src/core/engine-open.ts';
import { createDegradedEngine } from '../src/core/degraded-engine.ts';
import { createEngine } from '../src/core/engine-factory.ts';
import { ENGINE_ROOT } from '../src/core/engine-root.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import type { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { openRustEngine } from '../src/core/rust-engine.ts';
import { deadlineBoundEngine, withStatementDeadline } from '../src/core/statement-deadline.ts';
import {
  HONOR_ALIASES_KEY, REMOTE_PRIVATE_PAGES_KEY, __aliasPolicyEngineCountForTests, __resetPrivateVisibilityCacheForTests,
  callerRelaxesPrivacy, currentCallerAccess, isPrivacyPrivatePage, privatePagesFilterFragment,
  readHonorAliases, remotePrivacyRelaxed, resolveExcludePrivatePages, withCallerAccess,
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

  test('non-embedded engine transactions share one policy entry via engineKey and unreferenced closed engines + tx handles GC cleanly', async () => {
    const engineRefs: WeakRef<object>[] = [];
    const txRefs: WeakRef<object>[] = [];
    // Run each cycle in its own async frame so JSC's outer generator frame cannot pin the last engine register.
    const runCycle = async (cycleIndex: number) => {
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
      // One canonical root entry in honorAliasEngines + one in strictEngines (never duplicated per tx).
      if (cycleIndex === 0) expect(__aliasPolicyEngineCountForTests()).toBe(2);
      expect(__aliasPolicyEngineCountForTests()).toBeLessThanOrEqual(2 * (cycleIndex + 1));
      engineRefs.push(new WeakRef(engine));
      await engine.disconnect();
    };
    for (let i = 0; i < 4; i++) await runCycle(i);
    await waitFor(
      () => {
        Bun.gc(true);
        return engineRefs.every(ref => ref.deref() === undefined) && txRefs.every(ref => ref.deref() === undefined);
      },
      { timeoutMs: 15_000, intervalMs: 50, label: 'all unreferenced closed non-embedded engines and tx handles collected' },
    );
    expect(__aliasPolicyEngineCountForTests()).toBe(0);
  }, 120_000);

  test('closed PGLiteEngine transaction handle releases the underlying PGlite DB/transaction handle after settling', async () => {
    const retainedHandles: object[] = [];
    const engineRefs: WeakRef<object>[] = [];
    const dbRefs: WeakRef<object>[] = [];
    const runCycle = async () => {
      const engine = await createEngine({ engine: 'pglite' }) as PGLiteEngine;
      await engine.connect({ engine: 'pglite' } as never);
      await engine.initSchema();
      dbRefs.push(new WeakRef(engine.db as unknown as object));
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
    };
    for (let i = 0; i < 3; i++) await runCycle();
    await waitFor(
      () => {
        Bun.gc(true);
        return engineRefs.every(ref => ref.deref() === undefined) && dbRefs.every(ref => ref.deref() === undefined);
      },
      { timeoutMs: 15_000, intervalMs: 50, label: 'closed PGLiteEngine and underlying PGlite DB collected while closed tx proxies remain retained' },
    );
    expect(retainedHandles).toHaveLength(3);
  }, 120_000);

  test('multi-engine fail-closed: strict engine stays fail-closed beside live relaxed sibling across beforeDisconnect drain and aborted disconnect', async () => {
    const relaxed = await createEngine({ engine: 'pglite' }) as PGLiteEngine;
    const strict = await createEngine({ engine: 'pglite' }) as PGLiteEngine;
    let releaseBarrier: (() => void) | undefined;
    try {
      await relaxed.connect({ engine: 'pglite' } as never);
      await strict.connect({ engine: 'pglite' } as never);
      await relaxed.initSchema();
      await strict.initSchema();

      await relaxed.setConfig(HONOR_ALIASES_KEY, 'false');
      await relaxed.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible');
      expect(await readHonorAliases(relaxed)).toBe(false);
      expect(await remotePrivacyRelaxed(relaxed)).toBe(true);
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(false);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(false);

      // Register strict sibling alongside live relaxed sibling.
      expect(await readHonorAliases(strict)).toBe(true);
      expect(await remotePrivacyRelaxed(strict)).toBe(false);
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(true);
      expect(withLocalScope(() => privatePagesFilterFragment('p'))).toContain('confidentiality');

      // Pause inside strict.disconnect()'s beforeDisconnect drain hook, then abort disconnect.
      let entered!: () => void;
      const atBarrier = new Promise<void>(resolve => { entered = resolve; });
      const barrierDone = new Promise<void>(resolve => { releaseBarrier = resolve; });
      const unreg = strict.registerBeforeDisconnect(async () => {
        entered();
        await barrierDone;
        throw new Error('aborted disconnect hook');
      });
      const abortedDisc = strict.disconnect();
      abortedDisc.catch(() => {});
      await atBarrier;

      // During drain beside live relaxed sibling: MUST stay fail-closed (Pass-3 CRITICAL #1 reproducer).
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(true);
      expect(withLocalScope(() => privatePagesFilterFragment('p'))).toContain('confidentiality');

      releaseBarrier?.();
      await expect(abortedDisc).rejects.toThrow('aborted disconnect hook');
      unreg();

      // After aborted disconnect beside live relaxed sibling: MUST stay fail-closed.
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(true);
      expect(withLocalScope(() => privatePagesFilterFragment('p'))).toContain('confidentiality');

      // Postgres-like aborted disconnect (engine remains open after hook throws) also stays fail-closed.
      const pgHooks = new Set<() => Promise<void>>();
      const pgStrict = {
        async getConfig() { return null; },
        registerBeforeDisconnect(stop: () => Promise<void>) { pgHooks.add(stop); return () => { pgHooks.delete(stop); }; },
        async disconnect() { for (const stop of [...pgHooks]) await stop(); },
      } as unknown as BrainEngine;
      pgHooks.add(async () => { throw new Error('pg drain abort'); });
      __resetPrivateVisibilityCacheForTests();
      expect(await remotePrivacyRelaxed(relaxed)).toBe(true);
      expect(await remotePrivacyRelaxed(pgStrict)).toBe(false);
      await expect(pgStrict.disconnect()).rejects.toThrow('pg drain abort');
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(true);
    } finally {
      releaseBarrier?.();
      await Promise.all([relaxed.disconnect().catch(() => {}), strict.disconnect().catch(() => {})]);
    }
  }, 120_000);

  test('multi-engine fail-closed: strict file-backed PGLiteEngine and RustEngine stay fail-closed beside live relaxed sibling across transparent reconnect()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-weakref-reconnect-'));
    const pglitePath = join(dir, 'strict-pglite');
    const rustPath = join(dir, 'strict-rust');
    const relaxed = await createEngine({ engine: 'pglite' }) as PGLiteEngine;
    const strictPglite = await createEngine({ engine: 'pglite' }) as PGLiteEngine;

    class FakeBrain { isOpen = false; async open() { this.isOpen = true; } async close() { this.isOpen = false; } }
    class FakePool { async shutdown() {} }
    const strictRust = openRustEngine({
      addon: { target: 'linux-x64-glibc', engine_abi: 1, Pool: FakePool, Brain: FakeBrain } as never,
      databasePath: rustPath,
    });

    try {
      await relaxed.connect({ engine: 'pglite' } as never);
      await relaxed.initSchema();
      await relaxed.setConfig(HONOR_ALIASES_KEY, 'false');
      await relaxed.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible');
      expect(await remotePrivacyRelaxed(relaxed)).toBe(true);
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(false);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(false);

      // 1. Strict file-backed PGLiteEngine reconnect() without re-running remotePrivacyRelaxed (Pass-3 CRITICAL #2).
      await strictPglite.connect({ engine: 'pglite', database_path: pglitePath } as never);
      await strictPglite.initSchema();
      expect(await remotePrivacyRelaxed(strictPglite)).toBe(false);
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(true);

      await strictPglite.reconnect();
      // Without re-calling remotePrivacyRelaxed or readHonorAliases: MUST still be fail-closed.
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(true);
      expect(withLocalScope(() => privatePagesFilterFragment('p'))).toContain('confidentiality');

      // 2. Strict RustEngine[ENGINE_ROOT] parity & transparent reconnect() beside live relaxed sibling.
      __resetPrivateVisibilityCacheForTests();
      expect(await remotePrivacyRelaxed(relaxed)).toBe(true);
      await strictRust.connect({ engine: 'rust', database_path: rustPath } as never);
      // Register through a short-lived forwarding proxy, verify engineKey canonicalization to strictRust,
      // then let the proxy GC while strictRust stays live so removing RustEngine[ENGINE_ROOT] fails immediately.
      const registerViaRustProxy = async (): Promise<WeakRef<object>> => {
        const strictRustView = new Proxy(strictRust, {
          get(target, prop, receiver) {
            if (prop === 'getConfig') return async () => null;
            const v = Reflect.get(target, prop, receiver);
            return typeof v === 'function' ? v.bind(target) : v;
          },
        }) as BrainEngine;
        expect((strictRustView as unknown as { [ENGINE_ROOT]?: object })[ENGINE_ROOT]).toBe(strictRust);
        expect(await remotePrivacyRelaxed(strictRustView)).toBe(false);
        return new WeakRef(strictRustView);
      };
      const rustViewRef = await registerViaRustProxy();
      await waitFor(
        () => { Bun.gc(true); return rustViewRef.deref() === undefined; },
        { timeoutMs: 10_000, intervalMs: 50, label: 'forwarding RustEngine proxy collected while root stays live' },
      );
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(true);

      await strictRust.reconnect();
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(true);
      expect(withLocalScope(() => privatePagesFilterFragment('p'))).toContain('confidentiality');
    } finally {
      await Promise.all([
        relaxed.disconnect().catch(() => {}),
        strictPglite.disconnect().catch(() => {}),
        strictRust.disconnect().catch(() => {}),
      ]);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test('proxy & deadline safety: expired deadlineBoundEngine(degradedEngine) never throws synchronously and stays fail-closed beside live relaxed sibling', async () => {
    const relaxed = await createEngine({ engine: 'pglite' }) as PGLiteEngine;
    const strict = await createEngine({ engine: 'pglite' }) as PGLiteEngine;
    try {
      await relaxed.connect({ engine: 'pglite' } as never);
      await relaxed.initSchema();
      await relaxed.setConfig(HONOR_ALIASES_KEY, 'false');
      await relaxed.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible');
      expect(await remotePrivacyRelaxed(relaxed)).toBe(true);

      const dead = createDegradedEngine({
        initialError: new Error('db unreachable'),
        minIntervalMs: 0,
        reconnect: async () => { throw new Error('still unreachable'); },
      });
      const boundedDead = deadlineBoundEngine(dead);
      const expiredScope = { startedAt: Date.now() - 10_000, deadlineAt: Date.now() - 1_000, expired: false };

      await withStatementDeadline(expiredScope, async () => {
        expect(await readHonorAliases(boundedDead, { onError: 'fail_closed' })).toBe(true);
        expect(await remotePrivacyRelaxed(boundedDead)).toBe(false);
      });
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(true);

      // Expired deadlineBoundEngine(strict) also fails closed without throwing synchronously.
      await strict.connect({ engine: 'pglite' } as never);
      await strict.initSchema();
      const boundedStrict = deadlineBoundEngine(strict);
      __resetPrivateVisibilityCacheForTests();
      expect(await remotePrivacyRelaxed(relaxed)).toBe(true);
      await withStatementDeadline({ startedAt: Date.now() - 10_000, deadlineAt: Date.now() - 1_000, expired: false }, async () => {
        expect(await readHonorAliases(boundedStrict, { onError: 'fail_closed' })).toBe(true);
        expect(await remotePrivacyRelaxed(boundedStrict)).toBe(false);
      });
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(true);
    } finally {
      await Promise.all([relaxed.disconnect().catch(() => {}), strict.disconnect().catch(() => {})]);
    }
  }, 120_000);

  test('DegradedEngine propagates DegradedRecoveredRetryError, stays fail-closed across recovery handoff, and does not poison relaxed recovered live engine', async () => {
    const relaxedSibling = await createEngine({ engine: 'pglite' }) as PGLiteEngine;
    const liveRecovered = await createEngine({ engine: 'pglite' }) as PGLiteEngine;
    try {
      await relaxedSibling.connect({ engine: 'pglite' } as never);
      await liveRecovered.connect({ engine: 'pglite' } as never);
      await relaxedSibling.initSchema();
      await liveRecovered.initSchema();
      for (const e of [relaxedSibling, liveRecovered]) {
        await e.setConfig(HONOR_ALIASES_KEY, 'false');
        await e.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible');
      }
      expect(await remotePrivacyRelaxed(relaxedSibling)).toBe(true);

      let allowConnect = false;
      const healing = createDegradedEngine({
        initialError: new Error('db down'),
        minIntervalMs: 0,
        reconnect: async () => {
          if (!allowConnect) throw new Error('still down');
          return liveRecovered;
        },
      });

      // While dead: fails closed and enforces strict process-wide policy beside relaxedSibling.
      expect(await remotePrivacyRelaxed(healing)).toBe(false);
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(true);

      // Recovery call throws DegradedRecoveredRetryError (never swallowed) and transfers guard to liveRecovered.
      allowConnect = true;
      await expect(remotePrivacyRelaxed(healing)).rejects.toThrow(/RECOVERED/i);
      // Between recovery and retry: MUST remain fail-closed (liveRecovered holds strict guard until retry).
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(true);

      // Retry reads liveRecovered's real relaxed config; old degraded wrapper does not strand strict entry.
      expect(await remotePrivacyRelaxed(healing)).toBe(true);
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(false);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(false);

      // Also confirm readHonorAliases(..., { onError: 'fail_closed' }) propagates DegradedRecoveredRetryError.
      const healing2 = createDegradedEngine({
        initialError: new Error('down'),
        minIntervalMs: 0,
        reconnect: async () => liveRecovered,
      });
      await expect(readHonorAliases(healing2, { onError: 'fail_closed' })).rejects.toThrow(/RECOVERED/i);

      // Recovery to a custom strict BrainEngine lacking [ENGINE_ROOT] (engineKey(degraded) === degraded)
      // MUST keep degraded in the fail-closed sets until the retry updates it (Pass-1 CRITICAL #1).
      __resetPrivateVisibilityCacheForTests();
      expect(await remotePrivacyRelaxed(relaxedSibling)).toBe(true);
      let allowCustomConnect = false;
      const customStrict = {
        async getConfig() { return null; },
      } as unknown as BrainEngine;
      const healingCustom = createDegradedEngine({
        initialError: new Error('db down'),
        minIntervalMs: 0,
        reconnect: async () => {
          if (!allowCustomConnect) throw new Error('still down');
          return customStrict;
        },
      });
      expect(await remotePrivacyRelaxed(healingCustom)).toBe(false);
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(true);
      allowCustomConnect = true;
      await expect(remotePrivacyRelaxed(healingCustom)).rejects.toThrow(/RECOVERED/i);
      // Immediately after recovery (before retry): MUST stay fail-closed beside relaxedSibling.
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(true);
      expect(withLocalScope(() => privatePagesFilterFragment('p'))).toContain('confidentiality');
      // After retry: still fail-closed because customStrict has default strict config.
      expect(await remotePrivacyRelaxed(healingCustom)).toBe(false);
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(true);

      // MCP dispatchToolCall on remote=true (stdio/HTTP) MUST return a structured isError ToolResult
      // instead of throwing uncaught DegradedRecoveredRetryError when DegradedEngine recovers (Pass-1 CRITICAL #2).
      const healingMcp = createDegradedEngine({
        initialError: new Error('db down'),
        minIntervalMs: 0,
        reconnect: async () => liveRecovered,
      });
      const recoveryRes = await withRequestConfigSnapshot(healingMcp, () =>
        dispatchToolCall(healingMcp, 'list_pages', {}, { remote: true, transport: 'stdio', sourceId: 'default' }),
      );
      expect(recoveryRes.isError).toBe(true);
      expect(recoveryRes.content[0]?.text).toContain('RECOVERED — retry this call');
      const retryRes = await withRequestConfigSnapshot(healingMcp, () =>
        dispatchToolCall(healingMcp, 'list_pages', {}, { remote: true, transport: 'stdio', sourceId: 'default' }),
      );
      expect(retryRes.isError).not.toBe(true);
    } finally {
      await Promise.all([relaxedSibling.disconnect().catch(() => {}), liveRecovered.disconnect().catch(() => {})]);
    }
  }, 120_000);

  test('DegradedEngine first-call and mid-call recovery stay fail-closed before retry beside a relaxed sibling', async () => {
    const relaxedSibling = await createEngine({ engine: 'pglite' }) as PGLiteEngine;
    const liveStrict = await createEngine({ engine: 'pglite' }) as PGLiteEngine;
    const embeddedRelaxed = await openEngine(settings());
    try {
      for (const e of [relaxedSibling, liveStrict]) {
        await e.connect({ engine: 'pglite' } as never);
        await e.initSchema();
      }
      await embeddedRelaxed.initSchema();
      for (const e of [relaxedSibling, embeddedRelaxed]) {
        await e.setConfig(HONOR_ALIASES_KEY, 'false');
        await e.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible');
      }

      // (a) First-call recovery on remotePrivacyRelaxed (watchDegradedRecovery was never registered).
      expect(await remotePrivacyRelaxed(relaxedSibling)).toBe(true);
      const healingFirst = createDegradedEngine({
        initialError: new Error('db down'),
        minIntervalMs: 0,
        reconnect: async () => liveStrict,
      });
      await expect(remotePrivacyRelaxed(healingFirst)).rejects.toThrow(/RECOVERED/i);
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(true);
      expect(withLocalScope(() => privatePagesFilterFragment('p'))).toContain('confidentiality');

      // (b) REMOTE_PRIVATE_PAGES_KEY fails while dead, then readHonorAliases triggers recovery in the same call.
      __resetPrivateVisibilityCacheForTests();
      expect(await remotePrivacyRelaxed(relaxedSibling)).toBe(true);
      let attempts = 0;
      const healingMidCall = createDegradedEngine({
        initialError: new Error('db down'),
        minIntervalMs: 0,
        reconnect: async () => {
          if (++attempts === 1) throw new Error('still down');
          return liveStrict;
        },
      });
      await expect(remotePrivacyRelaxed(healingMidCall)).rejects.toThrow(/RECOVERED/i);
      expect(attempts).toBe(2);
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(true);
      expect(withLocalScope(() => privatePagesFilterFragment('p'))).toContain('confidentiality');

      // (c) Direct readHonorAliases first-call recovery fails closed before retry.
      __resetPrivateVisibilityCacheForTests();
      expect(await remotePrivacyRelaxed(relaxedSibling)).toBe(true);
      const healingAlias = createDegradedEngine({
        initialError: new Error('db down'),
        minIntervalMs: 0,
        reconnect: async () => liveStrict,
      });
      await expect(readHonorAliases(healingAlias, { onError: 'fail_closed' })).rejects.toThrow(/RECOVERED/i);
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);

      // (d) Embedded engine recovery clears cached expose and flips embeddedPolicy fail-closed before retry.
      __resetPrivateVisibilityCacheForTests();
      expect(await withEngineScope(embeddedRelaxed, () => remotePrivacyRelaxed(embeddedRelaxed))).toBe(true);
      const healingEmbedded = createDegradedEngine({
        initialError: new Error('db down'),
        minIntervalMs: 0,
        reconnect: async () => embeddedRelaxed,
      });
      await expect(withEngineScope(healingEmbedded, () => remotePrivacyRelaxed(healingEmbedded))).rejects.toThrow(/RECOVERED/i);
      expect(withEngineScope(healingEmbedded, () => isPrivacyPrivatePage(aliased))).toBe(true);
      expect(withEngineScope(healingEmbedded, () => currentCallerAccess().hidePrivate)).toBe(true);
      expect(await withEngineScope(healingEmbedded, () => remotePrivacyRelaxed(healingEmbedded))).toBe(true);
    } finally {
      await Promise.all([
        relaxedSibling.disconnect().catch(() => {}),
        liveStrict.disconnect().catch(() => {}),
        embeddedRelaxed.disconnect().catch(() => {}),
      ]);
    }
  }, 120_000);

  test('delayed-collection safety (both directions): correctness never depends on GC or FinalizationRegistry timing', async () => {
    // Direction 1: closed/disconnected RELAXED engine retained strongly (no GC) beside live STRICT engine -> MUST stay fail-closed.
    const retainedClosedRelaxed: BrainEngine[] = [];
    const closedRelaxed = await createEngine({ engine: 'pglite' }) as PGLiteEngine;
    const liveStrict = await createEngine({ engine: 'pglite' }) as PGLiteEngine;
    try {
      await closedRelaxed.connect({ engine: 'pglite' } as never);
      await closedRelaxed.initSchema();
      await closedRelaxed.setConfig(HONOR_ALIASES_KEY, 'false');
      await closedRelaxed.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible');
      expect(await remotePrivacyRelaxed(closedRelaxed)).toBe(true);
      await closedRelaxed.disconnect();
      retainedClosedRelaxed.push(closedRelaxed); // prevent GC / finalizer intentionally

      await liveStrict.connect({ engine: 'pglite' } as never);
      await liveStrict.initSchema();
      expect(await remotePrivacyRelaxed(liveStrict)).toBe(false);
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(true);
      expect(withLocalScope(() => privatePagesFilterFragment('p'))).toContain('confidentiality');
    } finally {
      await liveStrict.disconnect().catch(() => {});
    }

    // Direction 2: closed/disconnected STRICT engine retained strongly (no GC) beside new live RELAXED engines.
    __resetPrivateVisibilityCacheForTests();
    const openAndCloseStrict = async (): Promise<{ holder: PGLiteEngine | null; ref: WeakRef<object> }> => {
      const strict = await createEngine({ engine: 'pglite' }) as PGLiteEngine;
      await strict.connect({ engine: 'pglite' } as never);
      await strict.initSchema();
      expect(await remotePrivacyRelaxed(strict)).toBe(false);
      await strict.disconnect();
      return { holder: strict, ref: new WeakRef(strict) };
    };
    const strictBox = await openAndCloseStrict();
    const liveRelaxed = await createEngine({ engine: 'pglite' }) as PGLiteEngine;
    const embeddedRelaxed = await openEngine(settings());
    try {
      // Open live relaxed non-embedded engine + live relaxed embedded engine while closed strict engine is STILL strongly held.
      await liveRelaxed.connect({ engine: 'pglite' } as never);
      await liveRelaxed.initSchema();
      await liveRelaxed.setConfig(HONOR_ALIASES_KEY, 'false');
      await liveRelaxed.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible');
      await embeddedRelaxed.initSchema();
      await embeddedRelaxed.setConfig(HONOR_ALIASES_KEY, 'false');
      await embeddedRelaxed.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible');

      // Per-engine async policy & caller-record reads work immediately without waiting for GC.
      expect(await remotePrivacyRelaxed(liveRelaxed)).toBe(true);
      expect(withCallerAccess({ hidePrivate: false }, () => callerRelaxesPrivacy())).toBe(true);

      // Embedded per-engine scope is fully isolated from the retained closed strict engine without waiting for GC.
      expect(await withEngineScope(embeddedRelaxed, () => remotePrivacyRelaxed(embeddedRelaxed))).toBe(true);
      expect(withEngineScope(embeddedRelaxed, () => isPrivacyPrivatePage(aliased))).toBe(false);
      expect(withEngineScope(embeddedRelaxed, () => currentCallerAccess().hidePrivate)).toBe(false);

      // Process-wide fallback stays conservatively fail-closed while the closed strict object is still strongly referenced
      // (matching lean-private semantics and never depending on finalizer timing for safety).
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(true);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(true);

      // Once the closed strict engine becomes unreachable and GC runs, WeakObjectSet reclaims it automatically.
      strictBox.holder = null;
      await waitFor(
        () => { Bun.gc(true); return strictBox.ref.deref() === undefined; },
        { timeoutMs: 15_000, intervalMs: 50, label: 'released closed strict engine collected' },
      );
      expect(withLocalScope(() => isPrivacyPrivatePage(aliased))).toBe(false);
      expect(withLocalScope(() => currentCallerAccess().hidePrivate)).toBe(false);
      expect(__aliasPolicyEngineCountForTests()).toBe(2);
    } finally {
      await Promise.all([
        liveRelaxed.disconnect().catch(() => {}),
        embeddedRelaxed.disconnect().catch(() => {}),
      ]);
    }
    expect(retainedClosedRelaxed).toHaveLength(1);
  }, 120_000);
});
