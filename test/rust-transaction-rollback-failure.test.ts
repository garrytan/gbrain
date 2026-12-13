/**
 * A rollback the store cannot finish ends the transaction call with that failure, on both Rust transaction paths.
 *
 *  - Contract: when a transaction's callback fails (or its signal aborts) and the rollback that follows fails too (the
 *    store could not write its ids forward), the call rejects with the store's mapped rollback failure
 *    (`rust_store_unreadable`) and keeps the callback's own error as its `cause`. An abort stays an `AbortError` and
 *    carries the rollback failure as its `cause`. The failure is never swallowed: a caller told only "the callback
 *    failed" would read the store as rolled back. Neither path runs the callback again for it.
 *  - Regression: the optimistic path (multi-user brains) and the single-writer path both dropped a failed rollback when the
 *    callback had failed (`.catch(() => undefined)`), and the optimistic path dropped it on an abort too.
 *  - Why existing coverage misses it: rust-rollback-only.test.ts and rust-session-last-check.test.ts never make a rollback fail.
 *  - Seam: SQL arms cannot make a rollback fail, so this is Rust only. The optimistic path runs on stub store handles;
 *    the single-writer path on the real addon with a `Brain` whose rollback runs and then fails.
 *  - Arms: the single-writer cases need the Rust addon (GBRAIN_TEST_RUST_ENGINE_ADDON, or the built one).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { openRustEngine, type RustEngine, type RustTransactionScope } from '../src/core/rust-engine.ts';
import { endOptimisticTransactions, runOptimisticTransaction } from '../src/core/rust-engine/optimistic-transaction.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { serveOwnerEngine } from '../src/core/rust-engine/owner-ipc/server.ts';
import { listenServed } from '../src/core/rust-engine/served/listener.ts';
import { connectServedEngine } from '../src/core/rust-engine/served/engine.ts';
import { OWNER_TOKEN_IDS_CONFIG_KEY } from '../src/core/rust-engine/served/auth.ts';
import { loadRustArmAddon, removeBrainDir, rustArmAddonPath } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = detectAddonTarget() !== null && existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const rollbackFailure = () => Object.assign(new Error('the ids could not be written forward'), { code: 'store_io' });

async function failure(run: () => Promise<unknown>): Promise<{ error: unknown }> {
  try { await run(); } catch (error) { return { error }; }
  throw new Error('the call resolved');
}

describe('optimistic transactions: a failed rollback', () => {
  function stubEngine(calls: string[]): RustEngine {
    class Pool { async shutdown() { calls.push('shutdown'); } }
    class Brain {
      async clearWriteTrust() {}
      async close() {}
      async beginTransaction() { calls.push('begin'); }
      async transactionAge() { return 1; }
      async commitTransaction() { calls.push('commit'); }
      async transactionConflicted() { return true; }
      async rollbackTransaction() { calls.push('rollback'); throw rollbackFailure(); }
    }
    return { storeFor: async () => ({ brain: {} }), addon: { Pool, Brain } } as unknown as RustEngine;
  }
  const run = <T>(engine: RustEngine, opts: Parameters<typeof runOptimisticTransaction>[3], callback: () => Promise<T>) =>
    runOptimisticTransaction(engine, { open: new Map() }, new AsyncLocalStorage<RustTransactionScope[]>(), opts, async () => callback());

  test('a callback that failed ends the call with the rollback failure, once, with the callback error as cause', async () => {
    const calls: string[] = [];
    const boom = new Error('the callback failed');
    const { error } = await failure(() => run(stubEngine(calls), undefined, async () => { throw boom; }));
    expect(calls.filter((call) => call === 'begin')).toHaveLength(1);
    expect(calls).not.toContain('commit');
    expect((error as { code?: string }).code).toBe('rust_store_unreadable');
    expect((error as Error).cause).toBe(boom);
  });

  test('a lost race whose rollback failed ends the call with the rollback failure, not a run again', async () => {
    const calls: string[] = [];
    const lost = Object.assign(new Error('write conflict'), { code: 'write_conflict' });
    const { error } = await failure(() => run(stubEngine(calls), undefined, async () => { throw lost; }));
    expect(calls.filter((call) => call === 'begin')).toHaveLength(1);
    expect((error as { code?: string }).code).toBe('rust_store_unreadable');
    expect((error as Error).cause).toBe(lost);
  });

  test('an abort during the callback stays an AbortError and carries the rollback failure', async () => {
    const calls: string[] = [];
    const controller = new AbortController();
    const { error } = await failure(() => run(stubEngine(calls), { signal: controller.signal }, async () => { controller.abort(new Error('stop')); return 1; }));
    expect(calls).not.toContain('commit');
    expect((error as Error).name).toBe('AbortError');
    expect(((error as Error).cause as { code?: string } | undefined)?.code).toBe('rust_store_unreadable');
  });
});

// M13: the rollback after a refused commit and the rollback a forced disconnect sends dropped their failure too.
describe('optimistic transactions: a failed rollback after a refused commit or a forced disconnect', () => {
  /** `commits`: what each commit throws, in order (undefined commits). `rollbackFails`: how many rollbacks fail first. */
  type Plan = { commits: unknown[]; rollbackFails: number };
  function stubEngine(calls: string[], plan: Plan): RustEngine {
    class Pool { async shutdown() {} }
    class Brain {
      closed = false;
      async clearWriteTrust() {}
      async close() { this.closed = true; }
      async beginTransaction() { calls.push('begin'); }
      async transactionAge() { return 1; }
      async commitTransaction() {
        calls.push('commit');
        const refused = plan.commits.shift();
        if (refused !== undefined) throw refused;
        return { sequence: 1, index: 0 };
      }
      async transactionConflicted() { return false; }
      async rollbackTransaction() {
        calls.push('rollback');
        if (this.closed) throw Object.assign(new Error('the store is closed'), { code: 'store_closed' });
        if (plan.rollbackFails > 0) { plan.rollbackFails--; throw rollbackFailure(); }
      }
    }
    return { storeFor: async () => ({ brain: {} }), addon: { Pool, Brain } } as unknown as RustEngine;
  }
  const lost = () => Object.assign(new Error('write conflict on key 6d2a'), { code: 'write_conflict' });

  test('a commit the store refused whose rollback failed ends the call with the rollback failure, the commit error as cause', async () => {
    const calls: string[] = [];
    const refused = Object.assign(new Error('the commit was refused'), { code: 'invalid_argument' });
    const engine = stubEngine(calls, { commits: [refused], rollbackFails: 1 });
    const { error } = await failure(() => runOptimisticTransaction(engine, { open: new Map() }, new AsyncLocalStorage<RustTransactionScope[]>(), undefined, async () => 'value'));
    expect(calls).toEqual(['begin', 'commit', 'rollback']);
    expect((error as { code?: string }).code).toBe('rust_store_unreadable');
    expect((error as Error).cause).toBe(refused);
  });

  test('a lost commit whose rollback failed ends the call with the rollback failure, not a run again', async () => {
    const calls: string[] = [];
    const conflict = lost();
    const engine = stubEngine(calls, { commits: [conflict, lost()], rollbackFails: 1 });
    let runs = 0;
    const { error } = await failure(() => runOptimisticTransaction(engine, { open: new Map() }, new AsyncLocalStorage<RustTransactionScope[]>(), undefined, async () => ++runs));
    expect(runs).toBe(1);
    expect((error as { code?: string }).code).toBe('rust_store_unreadable');
    expect((error as Error).cause).toBe(conflict);
  });

  test('a lost commit whose rollback succeeded still runs the callback again', async () => {
    const calls: string[] = [];
    const engine = stubEngine(calls, { commits: [lost()], rollbackFails: 0 });
    let runs = 0;
    const value = await runOptimisticTransaction(engine, { open: new Map() }, new AsyncLocalStorage<RustTransactionScope[]>(), undefined, async () => ++runs);
    expect({ runs, value, begins: calls.filter((call) => call === 'begin').length }).toEqual({ runs: 2, value: 2, begins: 2 });
  });

  for (const late of ['resolves', 'rejects'] as const) {
    test(`a forced disconnect whose rollback failed ends the call with that failure when the callback ${late} later`, async () => {
      const calls: string[] = [];
      const engine = stubEngine(calls, { commits: [], rollbackFails: 1 });
      const state = { open: new Map() };
      let started = false;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const lateError = new Error('the callback failed after the disconnect');
      const call = runOptimisticTransaction(engine, state, new AsyncLocalStorage<RustTransactionScope[]>(), undefined, async () => {
        started = true;
        await gate;
        if (late === 'rejects') throw lateError;
        return 'late';
      });
      while (!started) await new Promise((resolve) => setTimeout(resolve, 1));
      await endOptimisticTransactions(state, 10);
      release();
      const { error } = await failure(() => call);
      expect(calls).not.toContain('commit');
      expect((error as { code?: string }).code).toBe('rust_store_unreadable');
      if (late === 'rejects') expect((error as Error).cause).toBe(lateError);
      else expect(((error as Error).cause as { code?: string } | undefined)?.code).toBe('engine_closed');
    });
  }
});

describe('the single-writer transaction: a failed rollback', () => {
  test.skipIf(!HAVE_ADDON)('a callback that failed ends the call with the rollback failure; the next transaction opens', async () => {
    const addon = await loadRustArmAddon();
    const state = { fail: true, rollbacks: 0 };
    const Real = (addon as unknown as { Brain: new (pool: unknown) => Record<string, (...args: unknown[]) => Promise<unknown>> }).Brain;
    class FailingBrain extends Real {}
    Object.defineProperty(FailingBrain.prototype, 'rollbackTransaction', {
      async value(this: Record<string, (...args: unknown[]) => Promise<unknown>>, ...args: unknown[]) {
        state.rollbacks++;
        await (Real.prototype as Record<string, (...a: unknown[]) => Promise<unknown>>).rollbackTransaction!.apply(this, args);
        if (state.fail) throw rollbackFailure();
      },
    });
    const engine = openRustEngine({ addon: Object.create(addon, { Brain: { value: FailingBrain } }), databasePath: mkdtempSync(join(tmpdir(), 'gbrain-rollback-failure-')) });
    await engine.connect({ engine: 'pglite', database_path: engine.databasePath } as never);
    const brain = engine as unknown as BrainEngine;
    try {
      const boom = new Error('the callback failed');
      const { error } = await failure(() => brain.transaction(async () => { throw boom; }));
      expect(state.rollbacks).toBe(1);
      expect((error as { code?: string }).code).toBe('rust_store_unreadable');
      expect((error as Error).cause).toBe(boom);
      state.fail = false;
      expect(await brain.transaction(async () => 'next')).toBe('next');
    } finally {
      state.fail = false;
      await engine.disconnect();
      removeBrainDir(engine.databasePath);
    }
  }, 60_000);
});

// Round 23, mu-172: a savepoint the store could not roll back left the nested call ending with the callback's own error, which
// reads as a clean rollback, and over the wire the client's rollback was answered ok.
describe('a nested transaction whose savepoint rollback failed', () => {
  async function open() {
    const addon = await loadRustArmAddon();
    const state = { fail: false };
    const Real = (addon as unknown as { Brain: new (pool: unknown) => Record<string, (...args: unknown[]) => Promise<unknown>> }).Brain;
    class FailingBrain extends Real {}
    Object.defineProperty(FailingBrain.prototype, 'rollbackSavepoint', {
      async value(this: Record<string, (...args: unknown[]) => Promise<unknown>>, ...args: unknown[]) {
        await (Real.prototype as Record<string, (...a: unknown[]) => Promise<unknown>>).rollbackSavepoint!.apply(this, args);
        if (state.fail) throw rollbackFailure();
      },
    });
    const engine = openRustEngine({ addon: Object.create(addon, { Brain: { value: FailingBrain } }), databasePath: mkdtempSync(join(tmpdir(), 'gbrain-savepoint-failure-')) });
    await engine.connect({ engine: 'pglite', database_path: engine.databasePath } as never);
    return { engine, brain: engine as unknown as BrainEngine, state };
  }

  /** Runs one nested transaction that throws `boom` inside an outer one, and reports how the nested call and the outer one ended. */
  async function nestedFailure(brain: BrainEngine, state: { fail: boolean }, boom: Error) {
    let nested: unknown;
    const outer = await failure(() => brain.transaction(async (tx) => {
      state.fail = true;
      nested = (await failure(() => tx.transaction(async () => { throw boom; }))).error;
      state.fail = false;
    }));
    return { nested: nested as { code?: string; cause?: unknown; message?: string }, outer: outer.error as { code?: string } };
  }

  test.skipIf(!HAVE_ADDON)('in process: the nested call ends with the rollback failure, the callback error as its cause, and nothing commits', async () => {
    const { engine, brain, state } = await open();
    try {
      const boom = new Error('the nested callback failed');
      const { nested, outer } = await nestedFailure(brain, state, boom);
      expect({ code: nested.code, cause: nested.cause === boom, outer: outer.code }).toEqual({ code: 'rust_store_unreadable', cause: true, outer: 'internal_error' });
    } finally {
      state.fail = false;
      await engine.disconnect();
      removeBrainDir(engine.databasePath);
    }
  }, 60_000);

  test.skipIf(!HAVE_ADDON)('over the wire: the client\'s nested call ends with the rollback failure, not a clean rollback', async () => {
    const { engine, brain, state } = await open();
    const TOKEN = 'gbrain_savepoint_failure_owner_token';
    await brain.setConfig(OWNER_TOKEN_IDS_CONFIG_KEY, JSON.stringify(['tok-1']));
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-savepoint-failure-sock-'));
    const owner = { principal: { kind: 'legacy_token', id: 'tok-1' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null, attest: null };
    const server = (await serveOwnerEngine(brain, join(dir, 'owner.sock'), { served: { verify: { verify: async (_e: unknown, token: string) => { if (token === TOKEN) return { ...owner }; throw new Error('Invalid token'); } }, transactions: () => true, log: () => {} } as never }))!;
    const listener = await listenServed(server, { host: '127.0.0.1', port: 0 });
    const client = { kind: 'rust', capabilities: new Set<string>() };
    const undo = await connectServedEngine(client, { url: `gbrain+tcp://127.0.0.1:${listener.port}`, token: TOKEN });
    try {
      const boom = new Error('the nested callback failed');
      const { nested } = await nestedFailure(client as unknown as BrainEngine, state, boom);
      expect({ code: nested.code, cause: nested.cause === boom }).toEqual({ code: 'rust_store_unreadable', cause: true });
    } finally {
      state.fail = false;
      undo();
      await listener.close();
      await server.close();
      await engine.disconnect();
      removeBrainDir(engine.databasePath);
    }
  }, 60_000);
});

// M13 (round 23): the single-writer transaction dropped the failure of the rollback after a refused commit, and of the rollback
// a forced disconnect sends, so their callers read the store as rolled back.
describe('the single-writer transaction: a failed rollback after a refused commit or a forced disconnect', () => {
  async function open(plan: { commitRefused?: Error }) {
    const addon = await loadRustArmAddon();
    const state = { failRollback: true, rollbacks: 0 };
    const Real = (addon as unknown as { Brain: new (pool: unknown) => Record<string, (...args: unknown[]) => Promise<unknown>> }).Brain;
    class FailingBrain extends Real {}
    const proto = Real.prototype as Record<string, (...a: unknown[]) => Promise<unknown>>;
    Object.defineProperty(FailingBrain.prototype, 'rollbackTransaction', {
      async value(this: Record<string, (...args: unknown[]) => Promise<unknown>>, ...args: unknown[]) {
        state.rollbacks++;
        await proto.rollbackTransaction!.apply(this, args);
        if (state.failRollback) throw rollbackFailure();
      },
    });
    if (plan.commitRefused) Object.defineProperty(FailingBrain.prototype, 'commitTransaction', { async value() { throw plan.commitRefused; } });
    const engine = openRustEngine({ addon: Object.create(addon, { Brain: { value: FailingBrain } }), databasePath: mkdtempSync(join(tmpdir(), 'gbrain-rollback-failure-')) });
    await engine.connect({ engine: 'pglite', database_path: engine.databasePath } as never);
    return { engine, brain: engine as unknown as BrainEngine, state };
  }

  test.skipIf(!HAVE_ADDON)('a commit the store refused whose rollback failed ends the call with the rollback failure, the commit error as cause', async () => {
    const refused = Object.assign(new Error('the commit was refused'), { code: 'invalid_argument' });
    const { engine, brain, state } = await open({ commitRefused: refused });
    try {
      const { error } = await failure(() => brain.transaction(async () => 'value'));
      expect({ rollbacks: state.rollbacks, code: (error as { code?: string }).code, cause: (error as Error).cause === refused }).toEqual({ rollbacks: 1, code: 'rust_store_unreadable', cause: true });
    } finally {
      state.failRollback = false;
      await engine.disconnect();
      removeBrainDir(engine.databasePath);
    }
  }, 60_000);

  test.skipIf(!HAVE_ADDON)('a forced disconnect whose rollback failed ends the call with that failure, engine_closed as cause', async () => {
    const { engine, brain, state } = await open({});
    try {
      const call = failure(() => brain.transaction(async () => new Promise<never>(() => undefined)));
      await new Promise((resolve) => setTimeout(resolve, 100));
      await engine.disconnect();
      const { error } = await call;
      expect({ code: (error as { code?: string }).code, cause: ((error as Error).cause as { code?: string } | undefined)?.code }).toEqual({ code: 'rust_store_unreadable', cause: 'engine_closed' });
    } finally {
      state.failRollback = false;
      removeBrainDir(engine.databasePath);
    }
  }, 60_000);
});
