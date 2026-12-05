/**
 * The transaction settings on a transaction left rollback-only, and the order settings calls keep, on PGLite, Postgres
 * and Rust.
 *
 *  - Contract: on an aborted transaction `readTransactionSettings` and `applyTransactionSettings` refuse every name,
 *    custom and planner names included, and keep nothing. PGLite and Postgres reject with SQLSTATE 25P02; Rust rejects
 *    with the store's aborted error (`invalid_state`, "the transaction is aborted: ..."), as every other Rust member
 *    does. A planner value the engine refuses still gets the aborted error first.
 *  - Contract: settings calls on one transaction take effect in the order they were called, as statements on one
 *    connection do. A read made right after an update sees all of it; two overlapping updates of one name end with the
 *    later one; a savepoint opened right after an update starts from it; a write started right after a trust change
 *    runs under it.
 *  - Contract: a nested transaction that failed on a Rust transaction a panic left rollback-only ends its parent with
 *    the aborted error, not `internal_error`, when the parent caught the failure and returned.
 *  - Regression: Rust answered custom names from the transaction's own map with no aborted check; an update with trust
 *    and custom names wrote its custom names only after its store call resolved, so a custom-only update made after it
 *    was overwritten and a custom-only read made after it saw the old value; and the parent of a caught nested panic
 *    reported `internal_error` ("wait for every nested transaction").
 *  - Why existing coverage misses it: the parity suite never aborts a transaction, and runs each settings call to the
 *    end before the next one starts.
 *  - Seam: a production addon cannot reach an aborted state from JavaScript (the store's probes are a cargo test
 *    feature), so the aborted Rust cases stub the store calls: a stub store that runs its calls one at a time in the
 *    order they were made, as the transaction's one pool thread does, or the real addon with a few calls refused. The
 *    store side is pinned by the cargo tests in rust/crates/gbrain-napi/src/statement_panic_tests.rs. The ordering
 *    cases run on the real addon.
 *  - Arms: PGLite always; Postgres when DATABASE_URL is set; the real-addon Rust cases when the addon is built
 *    (GBRAIN_TEST_REQUIRE_RUST_ADDON=1 makes a missing addon an error). The rust-engine-aborted-transaction lane in
 *    .github/workflows/rust-addon-required.yml runs every arm.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import type { StoreBrain } from '../src/core/rust-engine/store.ts';
import { updateSlug } from '../src/core/rust-engine/store-members/aliases.ts';
import { applyTransactionSettings, readTransactionSettings } from '../src/core/rust-engine/store-members/transactions.ts';
import { createVersion } from '../src/core/rust-engine/store-members/versions.ts';
import { loadRustArmAddon, openRustBrain, removeBrainDir, rustArmAddonPath } from './engine-parity/rust-arm.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const HAVE_ADDON = detectAddonTarget() !== null && existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1') {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${rustArmAddonPath()} does not exist; run bun run rust:build`);
}
const HAVE_POSTGRES = Boolean(process.env.DATABASE_URL);

// One PGLite engine for the file: no case leaves a row another reads.
let pglite: PGLiteEngine;
beforeAll(async () => {
  pglite = new PGLiteEngine();
  await pglite.connect({ engine: 'pglite' } as never);
  await pglite.initSchema();
}, 60_000);
afterAll(() => pglite.disconnect());

const ABORTED = 'the transaction is aborted: a statement panicked or could not be undone; only a rollback can end it';
const aborted = () => Object.assign(new Error(ABORTED), { code: 'invalid_state' });

/** How a call ends: `ok`, or the error's code (its message when it has none). */
async function outcome(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return 'ok';
  } catch (error) {
    return String((error as { code?: unknown }).code ?? (error as Error).message);
  }
}

/** Runs `fn` on a PGLite, Postgres or Rust engine; the Rust one is a new brain removed afterwards. */
type Arm = { name: 'pglite' | 'postgres' | 'rust'; skip: boolean; run: <T>(fn: (engine: BrainEngine) => Promise<T>) => Promise<T> };
const ARMS: Arm[] = [
  { name: 'pglite', skip: false, run: (fn) => fn(pglite) },
  {
    name: 'postgres', skip: !HAVE_POSTGRES, run: async (fn) => {
      const { engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      try { return await fn(engine); } finally { await close(); }
    },
  },
  {
    name: 'rust', skip: !HAVE_ADDON, run: async (fn) => {
      const brain = await openRustBrain();
      try { return await fn(brain.engine as unknown as BrainEngine); } finally { await brain.engine.disconnect(); removeBrainDir(brain.dir); }
    },
  },
];

/** The six refusals an aborted transaction gives: a custom read and apply, a planner read, an invalid planner value, and a name an engine may not keep (a read and an apply). */
async function abortedSettings(tx: BrainEngine): Promise<Record<string, string>> {
  return {
    readCustom: await outcome(() => tx.readTransactionSettings(['gbrain.aborted_probe'])),
    applyCustom: await outcome(() => tx.applyTransactionSettings(['gbrain.aborted_probe'], ['1'])),
    readPlanner: await outcome(() => tx.readTransactionSettings(['plan_cache_mode'])),
    applyBadPlanner: await outcome(() => tx.applyTransactionSettings(['plan_cache_mode'], ['not_a_mode'])),
    readUnsupported: await outcome(() => tx.readTransactionSettings(['work_mem'])),
    applyUnsupported: await outcome(() => tx.applyTransactionSettings(['gbrain.guest_note'], ['x'])),
  };
}

/**
 * A stand-in for a transaction's store handle: each call runs on a later turn, one at a time, in the order the calls
 * were made (the transaction's one pool thread). `poisoned` makes every call refuse with the aborted error, as the
 * store's `check_transaction` does once a panic left the transaction rollback-only.
 */
function fifoBrain(state: { poisoned: boolean }) {
  const trust = new Map<string, string>();
  const calls: string[] = [];
  let tail: Promise<unknown> = Promise.resolve();
  const run = <T>(name: string, work: () => T): Promise<T> => {
    calls.push(name);
    const next = tail.then(() => new Promise((resolve) => setTimeout(resolve, 1))).then(() => {
      if (state.poisoned) throw aborted();
      return work();
    });
    tail = next.catch(() => undefined);
    return next;
  };
  const brain = {
    checkTransaction: () => run('checkTransaction', () => undefined),
    readWriteTrust: (names: string[]) => run('readWriteTrust', () => names.map((name) => trust.get(name) ?? null)),
    applyWriteTrust: (names: string[], values: string[]) => run('applyWriteTrust', () => { names.forEach((name, i) => trust.set(name, values[i]!)); }),
    putPage: () => run('putPage', () => trust.get('gbrain.write_trust_tier') ?? null),
  };
  return { brain: brain as unknown as StoreBrain & { putPage: () => Promise<string | null> }, calls, trust };
}

/** A bound Rust engine around `brain` with the given custom settings, enough for the settings members. */
function stubEngine(brain: StoreBrain, settings: Map<string, string>) {
  const root = { _seenSettings: new Set<string>() };
  const engine = { _txScope: { root, brain, live: true, ended: false, pendingChildren: 0, settings } } as unknown as RustEngine;
  return {
    root,
    read: (names: string[]) => readTransactionSettings.call(engine, brain, names) as Promise<Array<string | null>>,
    apply: (names: string[], values: string[]) => applyTransactionSettings.call(engine, brain, names, values) as Promise<void>,
  };
}

describe('an aborted transaction refuses the transaction settings', () => {
  const sqlAborted = { readCustom: '25P02', applyCustom: '25P02', readPlanner: '25P02', applyBadPlanner: '25P02', readUnsupported: '25P02', applyUnsupported: '25P02' };
  for (const arm of ARMS.filter((a) => a.name !== 'rust')) {
    test.skipIf(arm.skip)(`${arm.name} refuses every settings call with 25P02 after a failed statement`, async () => {
      const seen = await arm.run(async (engine) => {
        let result: Record<string, string> = {};
        await engine.transaction(async (tx) => {
          await tx.executeRaw('SELECT 1/0').catch(() => undefined);
          result = await abortedSettings(tx);
        }).catch(() => undefined);
        return result;
      });
      expect(seen).toEqual(sqlAborted);
    }, 60_000);
  }

  test('rust refuses every settings call with the store aborted error and keeps nothing', async () => {
    const state = { poisoned: true };
    const { brain, calls } = fifoBrain(state);
    const settings = new Map([['gbrain.aborted_probe', 'before']]);
    const engine = stubEngine(brain, settings);
    const seen = {
      readCustom: await outcome(() => engine.read(['gbrain.aborted_probe'])),
      applyCustom: await outcome(() => engine.apply(['gbrain.aborted_probe'], ['1'])),
      readPlanner: await outcome(() => engine.read(['plan_cache_mode'])),
      applyBadPlanner: await outcome(() => engine.apply(['plan_cache_mode'], ['not_a_mode'])),
      applyMixed: await outcome(() => engine.apply(['gbrain.aborted_probe', 'gbrain.write_trust_tier'], ['after', 'agent_written'])),
      // A name the engine does not keep still gets the aborted error first, as PGLite's 25P02 does.
      readUnsupported: await outcome(() => engine.read(['work_mem'])),
      applyUnsupported: await outcome(() => engine.apply(['gbrain.guest_note', 'gbrain.write_trust_tier'], ['x', 'agent_written'])),
    };
    expect(seen).toEqual({ readCustom: 'invalid_state', applyCustom: 'invalid_state', readPlanner: 'invalid_state', applyBadPlanner: 'invalid_state', applyMixed: 'invalid_state', readUnsupported: 'invalid_state', applyUnsupported: 'invalid_state' });
    // Each call asks the store once; a refused planner value or unsupported name never reaches the trust context.
    expect(calls).toEqual(['checkTransaction', 'checkTransaction', 'checkTransaction', 'checkTransaction', 'applyWriteTrust', 'checkTransaction', 'checkTransaction']);
    expect([...settings]).toEqual([['gbrain.aborted_probe', 'before']]);
    expect([...engine.root._seenSettings]).toEqual([]);
    // A healthy transaction still refuses the planner value itself, after the check.
    state.poisoned = false;
    expect(await outcome(() => engine.apply(['plan_cache_mode'], ['not_a_mode']))).toBe('invalid value for parameter "plan_cache_mode": "not_a_mode"');
    // ...and an unsupported name its own refusal, with no trust value from the same call kept.
    expect(await outcome(() => engine.read(['work_mem']))).toBe('engine_capability_missing');
    expect(await outcome(() => engine.apply(['gbrain.guest_note', 'gbrain.write_trust_tier'], ['x', 'agent_written']))).toBe('engine_capability_missing');
    expect(await engine.read(['gbrain.write_trust_tier'])).toEqual([null]);
  });

  test.skipIf(!HAVE_ADDON)('rust: the addon checkTransaction resolves on a healthy transaction', async () => {
    await ARMS[2]!.run(async (engine) => {
      await engine.transaction(async (tx) => {
        await tx.applyTransactionSettings(['gbrain.aborted_probe'], ['1']);
        expect(await tx.readTransactionSettings(['gbrain.aborted_probe', 'plan_cache_mode'])).toEqual(['1', 'auto']);
      });
    });
  }, 60_000);
});

describe('settings calls on one transaction take effect in the order they were called', () => {
  for (const arm of ARMS) {
    test.skipIf(arm.skip)(`${arm.name}: a read right after an update with trust and custom names sees all of it`, async () => {
      const seen = await arm.run((engine) => engine.transaction(async (tx) => {
        const applied = tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.order_probe'], ['agent_written', 'new']);
        const custom = tx.readTransactionSettings(['gbrain.order_probe']);
        const both = tx.readTransactionSettings(['gbrain.write_trust_tier', 'gbrain.order_probe']);
        await applied;
        return { custom: await custom, both: await both };
      }));
      expect(seen).toEqual({ custom: ['new'], both: ['agent_written', 'new'] });
    }, 60_000);

    test.skipIf(arm.skip)(`${arm.name}: of two overlapping updates of one name, the later one is kept`, async () => {
      const seen = await arm.run((engine) => engine.transaction(async (tx) => {
        await Promise.all([
          tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_sources'], ['agent_written', 'first']),
          tx.applyTransactionSettings(['gbrain.write_sources'], ['second']),
        ]);
        return tx.readTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_sources']);
      }));
      expect(seen).toEqual(['agent_written', 'second']);
    }, 60_000);

    test.skipIf(arm.skip)(`${arm.name}: a savepoint opened right after an update starts from it`, async () => {
      const seen = await arm.run((engine) => engine.transaction(async (tx) => {
        const applied = tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.order_probe'], ['agent_written', 'outer']);
        await tx.transaction(async (inner) => {
          await inner.applyTransactionSettings(['gbrain.order_probe'], ['inner']);
          throw new Error('roll the savepoint back');
        }).catch(() => undefined);
        await applied;
        return tx.readTransactionSettings(['gbrain.write_trust_tier', 'gbrain.order_probe']);
      }));
      expect(seen).toEqual(['agent_written', 'outer']);
    }, 60_000);
  }

  for (const arm of ARMS) {
    test.skipIf(arm.skip)(`${arm.name}: a row written right after a principal change is stored under the new principal`, async () => {
      for (const awaited of [false, true]) {
        const seen = await arm.run(async (engine) => {
          await engine.putPage('notes/principal-probe', { type: 'note', title: 'Principal probe', compiled_truth: 'Body.' } as never);
          await engine.transaction(async (tx) => {
            await tx.applyTransactionSettings(['gbrain.write_request', 'gbrain.write_principal_kind', 'gbrain.write_principal_id'], [randomUUID(), 'oauth_client', 'p-old']);
            const changed = tx.applyTransactionSettings(['gbrain.write_principal_kind', 'gbrain.write_principal_id'], ['oauth_client', 'p-new']);
            if (awaited) await changed;
            const written = tx.addTimelineEntry('notes/principal-probe', { date: '2026-01-01', summary: 'principal probe' });
            await Promise.all([changed, written]);
          });
          return (await engine.getTimeline('notes/principal-probe')) as unknown as Array<{ write_principal_id?: string; last_write_principal_id?: string }>;
        });
        expect(seen.map((row) => [row.write_principal_id, row.last_write_principal_id])).toEqual([['p-new', 'p-new']]);
      }
    }, 60_000);
  }

  test('rust: a settings call keeps the names and values it was given when the caller reuses its arrays', async () => {
    const { brain } = fifoBrain({ poisoned: false });
    const engine = stubEngine(brain, new Map());
    const names = ['gbrain.order_probe'];
    const values = ['first'];
    const applied = engine.apply(names, values);
    names[0] = 'gbrain.other_probe';
    values[0] = 'second';
    const read = engine.read(names);
    names[0] = 'gbrain.order_probe';
    await applied;
    expect(await read).toEqual([null]);
    expect(await engine.read(['gbrain.order_probe', 'gbrain.other_probe'])).toEqual(['first', null]);
  });

  /**
   * The stub store runs its calls in the order they were made, so the tier a write started right after a tier change
   * runs under is the tier that order gives it. No served Rust member reads a page's stored tier back; the PGLite case
   * reads the real stored tier.
   */
  test('rust: a write started right after a trust change runs under it', async () => {
    const { brain } = fifoBrain({ poisoned: false });
    const engine = stubEngine(brain, new Map());
    await engine.apply(['gbrain.write_trust_tier'], ['operator_curated']);
    const [, stored] = await Promise.all([engine.apply(['gbrain.write_trust_tier', 'gbrain.write_principal_id'], ['agent_written', 'p-new']), brain.putPage()]);
    expect(stored).toBe('agent_written');
  });

  test('pglite: a page written right after a trust change is stored under it', async () => {
    await pglite.transaction(async (tx) => {
      await tx.applyTransactionSettings(['gbrain.write_trust_tier'], ['operator_curated']);
      await Promise.all([
        tx.applyTransactionSettings(['gbrain.write_trust_tier'], ['agent_written']),
        tx.putPage('notes/order-probe', { type: 'note', title: 'Order probe', compiled_truth: 'Order probe body.' } as never),
      ]);
    });
    const tiers = ['operator_curated', 'agent_written', 'unknown'];
    const rows = await pglite.listTrustScanRows({ table: 'pages', afterId: 0, limit: 100, tiers } as never);
    expect((rows as Array<{ title?: string; trust_tier?: string }>).find((row) => row.title === 'Order probe')?.trust_tier).toBe('agent_written');
  }, 60_000);
});

/**
 * A panic inside a nested transaction leaves the whole Rust transaction rollback-only: the savepoint rollback and every
 * later call refuse with the aborted error. The real addon cannot reach that state from JavaScript, so its `Brain`
 * refuses those calls once the nested callback marks it poisoned. PGLite and Postgres roll the savepoint back and keep
 * the transaction; Rust cannot, and its parent then ends with the aborted error.
 */
describe('a caught nested panic', () => {
  test.skipIf(!HAVE_ADDON)('rust: the parent ends with the aborted error, not internal_error', async () => {
    const addon = await loadRustArmAddon();
    const state = { poisoned: false };
    const Real = (addon as unknown as { Brain: new (pool: unknown) => Record<string, (...args: unknown[]) => Promise<unknown>> }).Brain;
    const refused = ['checkTransaction', 'rollbackSavepoint', 'releaseSavepoint', 'readWriteTrust', 'applyWriteTrust', 'commitTransaction'];
    class PoisonedBrain extends Real {}
    for (const name of refused) {
      Object.defineProperty(PoisonedBrain.prototype, name, {
        value(this: Record<string, (...args: unknown[]) => Promise<unknown>>, ...args: unknown[]) {
          return state.poisoned ? Promise.reject(aborted()) : (Real.prototype as Record<string, (...a: unknown[]) => Promise<unknown>>)[name]!.apply(this, args);
        },
      });
    }
    const poisoned = Object.create(addon, { Brain: { value: PoisonedBrain } });
    const engine = openRustEngine({ addon: poisoned, databasePath: mkdtempSync(join(tmpdir(), 'gbrain-aborted-nested-')) });
    await engine.connect({ engine: 'pglite', database_path: engine.databasePath } as never);
    try {
      const result = await outcome(() => (engine as unknown as BrainEngine).transaction(async (tx) => {
        await tx.applyTransactionSettings(['gbrain.write_trust_tier'], ['agent_written']);
        await tx.transaction(async () => {
          state.poisoned = true;
          throw Object.assign(new Error('a statement panicked'), { code: 'internal_error' });
        }).catch(() => undefined);
        return 'returned';
      }));
      expect(result).toBe('invalid_state');
    } finally {
      state.poisoned = false;
      await engine.disconnect();
      removeBrainDir(engine.databasePath);
    }
  }, 60_000);
});

describe('createVersion and updateSlug pass the aborted error through', () => {
  const brain = {
    createVersion: async () => { throw aborted(); },
    updateSlug: async () => { throw aborted(); },
  } as unknown as StoreBrain;

  test('createVersion', async () => {
    await expect(createVersion(brain, 'notes/a')).rejects.toMatchObject({ code: 'invalid_state', message: ABORTED });
  });

  test('updateSlug', async () => {
    await expect(updateSlug(brain, 'notes/a', 'notes/b')).rejects.toMatchObject({ code: 'invalid_state', message: ABORTED });
  });
});
