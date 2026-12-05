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
import { installOwnerClient } from '../src/core/rust-engine/owner-ipc/client.ts';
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

/** `promise`, or a rejection with `why` when it has not settled within `ms`. */
async function within<T>(promise: Promise<T>, ms: number, why: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(why)), ms); })]);
  } finally {
    clearTimeout(timer);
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

/** The trust tier a page was stored under: PGLite's and Postgres's trust scan, and the store's own page head on Rust. */
async function storedPageTier(engine: BrainEngine, slug: string, title: string): Promise<string | undefined> {
  if ('openStore' in engine) {
    const head = await (engine as unknown as RustEngine).openStore('putPage').brain.readStoredPageHead('default', slug);
    return (head as { trust_tier?: string } | null)?.trust_tier;
  }
  const rows = await engine.listTrustScanRows({ table: 'pages', afterId: 0, limit: 1000, tiers: ['operator_curated', 'agent_written', 'unknown'] } as never);
  return (rows as Array<{ title?: string; trust_tier?: string }>).find((row) => row.title === title)?.trust_tier;
}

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
      const rollback = new Error('roll the savepoint back');
      const seen = await arm.run((engine) => engine.transaction(async (tx) => {
        const applied = tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.order_probe'], ['agent_written', 'outer']);
        let inside: Array<string | null> | undefined;
        // The savepoint must open and run its callback, and end by the error the callback throws to roll it back.
        const ended = await tx.transaction(async (inner) => {
          inside = await inner.readTransactionSettings(['gbrain.write_trust_tier', 'gbrain.order_probe']);
          await inner.applyTransactionSettings(['gbrain.order_probe'], ['inner']);
          throw rollback;
        }).then(() => 'resolved', (error: unknown) => (error === rollback ? 'rolled back' : `failed: ${String(error)}`));
        await applied;
        return { ended, inside, after: await tx.readTransactionSettings(['gbrain.write_trust_tier', 'gbrain.order_probe']) };
      }));
      expect(seen).toEqual({ ended: 'rolled back', inside: ['agent_written', 'outer'], after: ['agent_written', 'outer'] });
    }, 60_000);
  }

  for (const arm of ARMS) {
    test.skipIf(arm.skip)(`${arm.name}: a row written right after a principal change is stored under the new principal`, async () => {
      await arm.run(async (engine) => {
        await engine.putPage('notes/principal-probe', { type: 'note', title: 'Principal probe', compiled_truth: 'Body.' } as never);
        // Each round writes its own row (its own summary): a repeated row would be deduplicated and never inserted.
        for (const awaited of [false, true]) {
          const summary = `principal probe, change awaited: ${awaited}`;
          const inserted = await engine.transaction(async (tx) => {
            await tx.applyTransactionSettings(['gbrain.write_request', 'gbrain.write_principal_kind', 'gbrain.write_principal_id'], [randomUUID(), 'oauth_client', 'p-old']);
            const changed = tx.applyTransactionSettings(['gbrain.write_principal_kind', 'gbrain.write_principal_id'], ['oauth_client', 'p-new']);
            if (awaited) await changed;
            const written = tx.addTimelineEntry('notes/principal-probe', { date: '2026-01-01', summary });
            const [, wasInserted] = await Promise.all([changed, written]);
            return wasInserted;
          });
          expect(inserted).toBe(true);
          const rows = (await engine.getTimeline('notes/principal-probe')) as unknown as Array<{ summary: string; write_principal_id?: string; last_write_principal_id?: string }>;
          expect(rows.filter((row) => row.summary === summary).map((row) => [row.write_principal_id, row.last_write_principal_id])).toEqual([['p-new', 'p-new']]);
        }
      });
    }, 60_000);
  }

  for (const arm of ARMS) {
    test.skipIf(arm.skip)(`${arm.name}: a public settings call keeps the names and values it was given when the caller reuses its arrays`, async () => {
      const seen = await arm.run((engine) => engine.transaction(async (tx) => {
        const names = ['gbrain.snapshot_probe'];
        const values = ['first'];
        const applied = tx.applyTransactionSettings(names, values);
        names[0] = 'gbrain.snapshot_other';
        values[0] = 'second';
        await applied;
        const requested = ['gbrain.snapshot_probe'];
        const read = tx.readTransactionSettings(requested);
        requested[0] = 'gbrain.snapshot_other';
        return { read: await read, both: await tx.readTransactionSettings(['gbrain.snapshot_probe', 'gbrain.snapshot_other']) };
      }));
      expect(seen).toEqual({ read: ['first'], both: ['first', null] });
    }, 60_000);
  }

  /**
   * A parent's settings call made while a nested transaction opens or rolls back leaves the principal and a custom
   * setting from one call, never one of each: the savepoint saves and restores both on the settings chain. The call
   * starts after each of a run of turns, so some of them land in the savepoint's gaps. Either the call is kept or the
   * rollback undid it; it is never half there.
   */
  for (const arm of ARMS) {
    test.skipIf(arm.skip)(`${arm.name}: a parent settings call during a nested transaction's opening or rollback is never half applied`, async () => {
      const principal = 'gbrain.write_principal_id';
      const custom = 'gbrain.pair_probe';
      const seen = await arm.run(async (engine) => {
        const pairs = new Set<string>();
        for (const phase of ['opening', 'rollback'] as const) {
          for (let turns = 0; turns < 24; turns++) {
            const pair = await engine.transaction(async (tx) => {
              await tx.applyTransactionSettings([principal, custom], ['p-old', 'old']);
              let begun!: () => void;
              const inside = new Promise<void>((resolve) => { begun = resolve; });
              const nested = tx.transaction(async () => {
                begun();
                throw new Error('roll the savepoint back');
              }).catch(() => undefined);
              if (phase === 'rollback') await inside;
              for (let turn = 0; turn < turns; turn++) await Promise.resolve();
              const applied = tx.applyTransactionSettings([principal, custom], ['p-new', 'new']);
              await Promise.all([nested, applied]);
              return (await tx.readTransactionSettings([principal, custom])).join(',');
            });
            pairs.add(pair);
          }
        }
        return [...pairs].sort();
      });
      expect(seen.every((pair) => pair === 'p-old,old' || pair === 'p-new,new')).toBe(true);
    }, 120_000);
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

  /**
   * A write that waits on work of its own before it sends its statement (`putPage` with a `source_path` reads the
   * source first on Rust, and locks and reads the page first on PGLite and Postgres) is stored under the trust tier
   * that was current when it was called, even when a trust change is called while it waits: PGLite and Postgres queue
   * the change behind it on one connection, and the Rust engine holds the change back until the write has settled
   * (rust-engine/clone-calls.ts). The control is a write with no await of its own, which keeps its order everywhere.
   */
  for (const arm of ARMS) {
    test.skipIf(arm.skip)(`${arm.name}: a page write that waits on its own work is stored under the tier current when it was called`, async () => {
      const seen = await arm.run(async (engine) => {
        await engine.transaction(async (tx) => {
          await tx.applyTransactionSettings(['gbrain.write_trust_tier'], ['operator_curated']);
          const written = tx.putPage('notes/late-trust', { type: 'note', title: 'Late trust', compiled_truth: 'Late trust body.', source_path: 'late-trust.md' } as never);
          const changed = tx.applyTransactionSettings(['gbrain.write_trust_tier'], ['agent_written']);
          await Promise.all([written, changed]);
        });
        return await storedPageTier(engine, 'notes/late-trust', 'Late trust');
      });
      expect(seen).toBe('operator_curated');
    }, 60_000);

    test.skipIf(arm.skip)(`${arm.name}: a timeline write with no await of its own is stored under the tier current when it was called`, async () => {
      const seen = await arm.run(async (engine) => {
        await engine.putPage('notes/control', { type: 'note', title: 'Control', compiled_truth: 'Control body.' } as never);
        await engine.transaction(async (tx) => {
          await tx.applyTransactionSettings(['gbrain.write_trust_tier'], ['operator_curated']);
          const written = tx.addTimelineEntry('notes/control', { date: '2026-01-02', summary: 'control entry' });
          const changed = tx.applyTransactionSettings(['gbrain.write_trust_tier'], ['agent_written']);
          await Promise.all([written, changed]);
        });
        return ((await engine.getTimeline('notes/control')) as unknown as Array<{ summary: string; trust_tier?: string }>).find((row) => row.summary === 'control entry')?.trust_tier;
      });
      expect(seen).toBe('operator_curated');
    }, 60_000);

    test.skipIf(arm.skip)(`${arm.name}: a nested transaction opened while a write waits on its own work neither hangs nor reorders the write`, async () => {
      const seen = await arm.run(async (engine) => {
        const inside = await engine.transaction(async (tx) => {
          await tx.applyTransactionSettings(['gbrain.write_trust_tier'], ['operator_curated']);
          const written = tx.putPage('notes/nested-trust', { type: 'note', title: 'Nested trust', compiled_truth: 'Body.', source_path: 'nested-trust.md' } as never);
          const changed = tx.applyTransactionSettings(['gbrain.write_trust_tier'], ['agent_written']);
          const nested = tx.transaction(async (inner) => {
            await inner.applyTransactionSettings(['gbrain.order_probe'], ['inner']);
            return inner.readTransactionSettings(['gbrain.write_trust_tier', 'gbrain.order_probe']);
          });
          await Promise.all([written, changed]);
          return { nested: await nested, parent: await tx.readTransactionSettings(['gbrain.write_trust_tier', 'gbrain.order_probe']) };
        });
        return { ...inside, tier: await storedPageTier(engine, 'notes/nested-trust', 'Nested trust') };
      });
      expect(seen.parent[0]).toBe('agent_written');
      expect(seen.tier).toBe('operator_curated');
      expect(seen.nested[1]).toBe('inner');
    }, 60_000);

    test.skipIf(arm.skip)(`${arm.name}: a settings call awaited inside a nested transaction does not wait for a write that nested transaction holds back`, async () => {
      const seen = await arm.run((engine) => engine.transaction(async (tx) => {
        let applied: Promise<void> | undefined;
        let written: Promise<unknown> | undefined;
        const nested = tx.transaction(async () => {
          written = tx.putPage('notes/held-back', { type: 'note', title: 'Held back', compiled_truth: 'Body.' } as never).catch(() => undefined);
          applied = tx.applyTransactionSettings(['gbrain.order_probe'], ['parent']);
          // The call must end before the callback does: a stall rejects, and is not hidden by a timer that resolves.
          await within(applied, 5_000, 'the settings call stalled behind the held-back write');
          return 'callback done';
        }).catch((error: unknown) => `failed: ${String(error)}`);
        const ended = await within(nested, 20_000, 'the nested transaction hung');
        await Promise.all([applied, written]);
        return ended;
      }));
      expect(seen).toBe('callback done');
    }, 60_000);

    /**
     * A write called after a settings call that was held back must not overtake it: it is stored under the settings
     * that call set, as on PGLite and Postgres, where the statements of one connection run in the order they were made.
     */
    test.skipIf(arm.skip)(`${arm.name}: a write called after a held settings call runs under the settings it set`, async () => {
      const seen = await arm.run(async (engine) => {
        await engine.putPage('notes/later-target', { type: 'note', title: 'Later target', compiled_truth: 'Body.' } as never);
        await engine.transaction(async (tx) => {
          await tx.applyTransactionSettings(['gbrain.write_trust_tier'], ['operator_curated']);
          const first = tx.putPage('notes/later-first', { type: 'note', title: 'Later first', compiled_truth: 'Body.', source_path: 'later-first.md' } as never);
          const changed = tx.applyTransactionSettings(['gbrain.write_trust_tier'], ['agent_written']);
          const second = tx.addTimelineEntry('notes/later-target', { date: '2026-02-03', summary: 'later entry' });
          const third = tx.putPage('notes/later-third', { type: 'note', title: 'Later third', compiled_truth: 'Body.', source_path: 'later-third.md' } as never);
          await Promise.all([first, changed, second, third]);
        });
        return {
          entry: ((await engine.getTimeline('notes/later-target')) as unknown as Array<{ summary: string; trust_tier?: string }>).find((row) => row.summary === 'later entry')?.trust_tier,
          first: await storedPageTier(engine, 'notes/later-first', 'Later first'),
          third: await storedPageTier(engine, 'notes/later-third', 'Later third'),
        };
      });
      expect(seen).toEqual({ entry: 'agent_written', first: 'operator_curated', third: 'agent_written' });
    }, 60_000);

    /**
     * Settings calls keep the order they were made in across a parent and its nested transaction: an inner call held
     * back behind an inner write, then a parent call made after it, end with the parent's values.
     */
    test.skipIf(arm.skip)(`${arm.name}: settings calls made on a parent and its nested transaction keep the order they were made in`, async () => {
      const seen = await arm.run((engine) => engine.transaction(async (tx) => {
        await tx.applyTransactionSettings(['gbrain.write_trust_tier'], ['operator_curated']);
        await tx.transaction(async (inner) => {
          const written = inner.putPage('notes/shared-order', { type: 'note', title: 'Shared order', compiled_truth: 'Body.', source_path: 'shared-order.md' } as never);
          const innerApplied = inner.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.order_probe'], ['unknown', 'inner']);
          const parentApplied = tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.order_probe'], ['agent_written', 'parent']);
          await Promise.all([written, innerApplied, parentApplied]);
        });
        return tx.readTransactionSettings(['gbrain.write_trust_tier', 'gbrain.order_probe']);
      }));
      expect(seen).toEqual(['agent_written', 'parent']);
    }, 60_000);

    /**
     * A savepoint saves the settings once the calls held back before it have run: a nested transaction opened after a
     * held downgrade and rolled back leaves the downgrade in place, not the tier from before it.
     */
    test.skipIf(arm.skip)(`${arm.name}: a nested transaction opened after a held settings call rolls back to the settings it set`, async () => {
      const seen = await arm.run((engine) => engine.transaction(async (tx) => {
        await tx.applyTransactionSettings(['gbrain.write_trust_tier'], ['operator_curated']);
        const written = tx.putPage('notes/before-savepoint', { type: 'note', title: 'Before savepoint', compiled_truth: 'Body.', source_path: 'before-savepoint.md' } as never);
        const changed = tx.applyTransactionSettings(['gbrain.write_trust_tier'], ['agent_written']);
        const nested = tx.transaction(async () => { throw new Error('roll the savepoint back'); }).catch(() => undefined);
        await Promise.all([written, changed, nested]);
        return tx.readTransactionSettings(['gbrain.write_trust_tier']);
      }));
      expect(seen).toEqual(['agent_written']);
    }, 60_000);
  }

  /**
   * A trust apply the store refuses (a tier that is no tier) changes nothing, so a savepoint rollback must not write ''
   * over a name that apply never set: the parent still reads null. Rust-only: PGLite and Postgres keep any tier text.
   */
  test.skipIf(!HAVE_ADDON)('rust: a refused trust apply inside a rolled back nested transaction leaves an unset name unset', async () => {
    const seen = await ARMS[2]!.run((engine) => engine.transaction(async (tx) => {
      const refusal = await tx.transaction(async (inner) => {
        const why = await outcome(() => inner.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_origin'], ['not_a_tier', '{}']));
        throw Object.assign(new Error('roll the savepoint back'), { why });
      }).catch((error: { why?: string }) => error.why);
      return { refusal, origin: await tx.readTransactionSettings(['gbrain.write_origin']) };
    }));
    expect(seen.refusal).toBe('invalid_argument');
    expect(seen.origin).toEqual([null]);
  }, 60_000);

  /**
   * The owner client reruns the election when the owner has gone, and a settings call made then waits for it: it keeps
   * the arrays it was given, not the ones the caller reuses meanwhile. The owner connection is a stand-in that is
   * already closed; the rerun hands the call to the member the election installs.
   */
  test('a settings call made while the owner client reruns the election keeps the names and values it was given', async () => {
    const engine: Record<string, unknown> = {};
    const received: Array<{ member: string; args: unknown[] }> = [];
    const connection = {
      hello: { t: 'hello', version: 1, pid: 0, kind: 'rust', capabilities: [], serve: false },
      closed: true, request: async () => undefined, pending: () => 0, close: () => undefined,
    };
    let finish!: () => void;
    const election = new Promise<void>((resolve) => { finish = resolve; });
    installOwnerClient(engine, connection as never, {
      rejoin: async () => {
        await election;
        for (const member of ['readTransactionSettings', 'applyTransactionSettings']) {
          Object.defineProperty(engine, member, { configurable: true, writable: true, value: async (...args: unknown[]) => { received.push({ member, args }); } });
        }
      },
    });
    const names = ['gbrain.order_probe'];
    const values = ['first'];
    const read = (engine.readTransactionSettings as (...a: unknown[]) => Promise<unknown>)(names);
    const apply = (engine.applyTransactionSettings as (...a: unknown[]) => Promise<unknown>)(names, values);
    names[0] = 'gbrain.other_probe';
    values[0] = 'second';
    finish();
    await Promise.all([read, apply]);
    expect(received).toEqual([
      { member: 'readTransactionSettings', args: [['gbrain.order_probe']] },
      { member: 'applyTransactionSettings', args: [['gbrain.order_probe'], ['first']] },
    ]);
  });

  /**
   * The hold on a settings call ends when the write ends, however it ends: a write refused before its store call (an
   * option the engine refuses), and a write the store refuses because the transaction is aborted, both leave the
   * settings call to go on. Rust-only: PGLite and Postgres have no hold.
   */
  test.skipIf(!HAVE_ADDON)('rust: a write refused before its store call releases the settings call held behind it', async () => {
    const seen = await (await ARMS[2]!.run(async (engine) => engine.transaction(async (tx) => {
      await tx.applyTransactionSettings(['gbrain.write_trust_tier'], ['operator_curated']);
      const refused = outcome(() => tx.putPage('notes/refused', { type: 'note', title: 'Refused', compiled_truth: 'Body.' }, { notAnOption: true } as never));
      const applied = tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.order_probe'], ['agent_written', 'after']);
      const settled = await Promise.race([Promise.all([refused, applied]).then(([why]) => why), new Promise((resolve) => setTimeout(() => resolve('hung'), 10_000))]);
      return { settled, settings: await tx.readTransactionSettings(['gbrain.write_trust_tier', 'gbrain.order_probe']) };
    })));
    expect(seen.settled).not.toBe('hung');
    expect(seen.settled).not.toBe('ok');
    expect(seen.settings).toEqual(['agent_written', 'after']);
  }, 60_000);

  test.skipIf(!HAVE_ADDON)('rust: a write the store refuses on an aborted transaction releases the settings call held behind it', async () => {
    const addon = await loadRustArmAddon();
    const Real = (addon as unknown as { Brain: new (pool: unknown) => Record<string, (...args: unknown[]) => Promise<unknown>> }).Brain;
    class AbortedBrain extends Real {}
    Object.defineProperty(AbortedBrain.prototype, 'putPage', {
      value() { return new Promise((_, reject) => setTimeout(() => reject(aborted()), 20)); },
    });
    const engine = openRustEngine({ addon: Object.create(addon, { Brain: { value: AbortedBrain } }), databasePath: mkdtempSync(join(tmpdir(), 'gbrain-held-abort-')) });
    await engine.connect({ engine: 'pglite', database_path: engine.databasePath } as never);
    try {
      const seen = await (engine as unknown as BrainEngine).transaction(async (tx) => {
        const written = outcome(() => tx.putPage('notes/aborted-write', { type: 'note', title: 'Aborted', compiled_truth: 'Body.' } as never));
        const applied = outcome(() => tx.applyTransactionSettings(['gbrain.order_probe'], ['after']));
        return await Promise.race([Promise.all([written, applied]), new Promise((resolve) => setTimeout(() => resolve('hung'), 10_000))]);
      });
      expect(seen).toEqual(['invalid_state', 'ok']);
    } finally {
      await engine.disconnect();
      removeBrainDir(engine.databasePath);
    }
  }, 60_000);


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
