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
 *  - Known gap (Rust only, unchanged from before): a write that waits on its own work before its statement can be
 *    stored under a trust tier set after it was called; the late-trust case pins each arm to what it does today.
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
import { setPurgeProbeTimeout } from '../src/core/rust-engine/store-members/facts-purge-probe.ts';
import { lockFactRows } from '../src/core/rust-engine/store-members/fact-text-repair.ts';
import { lockPageById } from '../src/core/rust-engine/store-members/facts-conversation.ts';
import { deletePurgedStagingParts } from '../src/core/rust-engine/store-members/facts-purge-tx.ts';
import { lockSourceShared } from '../src/core/rust-engine/store-members/facts-write-path.ts';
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
    applyUnsupported: await outcome(() => tx.applyTransactionSettings(['gbrain.refresh_barrier'], ['x'])),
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
      applyUnsupported: await outcome(() => engine.apply(['gbrain.refresh_barrier', 'gbrain.write_trust_tier'], ['x', 'agent_written'])),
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
    expect(await outcome(() => engine.apply(['gbrain.refresh_barrier', 'gbrain.write_trust_tier'], ['x', 'agent_written']))).toBe('engine_capability_missing');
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
   * What a read answers when the caller grows its names array before the read returns. PGLite and Postgres bind the
   * names at the call but size the answer by the array as it is when the read returns (engine-sql/transaction-settings.ts),
   * so the added name gets a null; Rust answers the names it copied at the call. A known difference, pinned per arm.
   */
  const GROWN_READ: Record<Arm['name'], Array<string | null>> = { pglite: ['first', null], postgres: ['first', null], rust: ['first'] };

  for (const arm of ARMS) {
    test.skipIf(arm.skip)(`${arm.name}: a public settings call keeps its arrays when the caller grows or empties them (read length differs on pglite and postgres)`, async () => {
      const seen = await arm.run((engine) => engine.transaction(async (tx) => {
        const names = ['gbrain.length_probe'];
        const values = ['first'];
        const applied = tx.applyTransactionSettings(names, values);
        names.length = 0;
        values.length = 0;
        await applied;
        const requested = ['gbrain.length_probe'];
        const read = tx.readTransactionSettings(requested);
        requested.push('gbrain.length_other');
        return { read: await read, after: await tx.readTransactionSettings(['gbrain.length_probe']) };
      }));
      expect(seen).toEqual({ read: GROWN_READ[arm.name], after: ['first'] });
    }, 60_000);
  }

  /** How a settings call given a revoked array ends: `threw` when the call itself throws, else the rejection's class. */
  async function revokedArrayOutcome(call: (names: string[]) => Promise<unknown>): Promise<string> {
    const { proxy, revoke } = Proxy.revocable([] as string[], {});
    revoke();
    let pending: Promise<unknown>;
    try {
      pending = call(proxy);
    } catch {
      return 'threw';
    }
    return pending.then(() => 'resolved', (error: unknown) => `rejected ${(error as Error).constructor.name}`);
  }

  test.skipIf(!HAVE_ADDON)('rust: a settings call given an array the caller revoked rejects and does not throw', async () => {
    const brain = await openRustBrain();
    try {
      const engine = brain.engine as unknown as BrainEngine;
      const seen = await engine.transaction(async (tx) => ({
        read: await revokedArrayOutcome((names) => tx.readTransactionSettings(names)),
        apply: await revokedArrayOutcome((names) => tx.applyTransactionSettings(names, ['1'])),
      }));
      expect(seen).toEqual({ read: 'rejected TypeError', apply: 'rejected TypeError' });
    } finally {
      await brain.engine.disconnect();
      removeBrainDir(brain.dir);
    }
  }, 60_000);

  test('a settings call given a revoked array while the owner client reruns the election rejects and does not throw', async () => {
    const engine: Record<string, unknown> = {};
    const connection = {
      hello: { t: 'hello', version: 1, pid: 0, kind: 'rust', capabilities: [], serve: false },
      closed: true, request: async () => undefined, pending: () => 0, close: () => undefined,
    };
    installOwnerClient(engine, connection as never, { rejoin: async () => undefined });
    const member = (name: string) => engine[name] as (...a: unknown[]) => Promise<unknown>;
    expect({
      read: await revokedArrayOutcome((names) => member('readTransactionSettings')(names)),
      apply: await revokedArrayOutcome((names) => member('applyTransactionSettings')(names, ['1'])),
    }).toEqual({ read: 'rejected TypeError', apply: 'rejected TypeError' });
  });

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
   * KNOWN GAP (Rust only, unchanged from before this ordering): a write that waits on work of its own before it sends
   * its statement (`putPage` with a `source_path` reads the source first on Rust, and locks and reads the page first
   * on PGLite and Postgres) while a trust change is called. PGLite and Postgres queue the change behind the write on
   * one connection, so the page keeps the tier from when it was called (operator_curated). Rust sends the change to
   * the store first, so the page is stored under the later tier (agent_written). Each arm is pinned to what it does
   * today; the follow-up that gives each Rust transaction one call queue flips the Rust arm to operator_curated. The
   * control is a write with no await of its own, which keeps its order on every arm.
   */
  const LATE_TRUST_TIER: Record<Arm['name'], string> = { pglite: 'operator_curated', postgres: 'operator_curated', rust: 'agent_written' };
  for (const arm of ARMS) {
    test.skipIf(arm.skip)(`${arm.name}: a page write that waits on its own work, with a trust change called meanwhile (known gap on rust)`, async () => {
      const seen = await arm.run(async (engine) => {
        await engine.transaction(async (tx) => {
          await tx.applyTransactionSettings(['gbrain.write_trust_tier'], ['operator_curated']);
          const written = tx.putPage('notes/late-trust', { type: 'note', title: 'Late trust', compiled_truth: 'Late trust body.', source_path: 'late-trust.md' } as never);
          const changed = tx.applyTransactionSettings(['gbrain.write_trust_tier'], ['agent_written']);
          await Promise.all([written, changed]);
        });
        return await storedPageTier(engine, 'notes/late-trust', 'Late trust');
      });
      expect(seen).toBe(LATE_TRUST_TIER[arm.name]);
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

/**
 * The members the Rust engine answers without reading the store (a lock the one writer already holds, a delete of rows
 * no Rust brain keeps, a `SET LOCAL` with nothing to set) still refuse on a rollback-only transaction: PGLite and
 * Postgres run a statement for each of them, and a statement on an aborted transaction fails with 25P02. Each call is
 * the member as a caller makes it, with arguments the SQL engines accept. Two members are left out because the SQL
 * engines do not all refuse them: `rewriteLinks` resolves on PGLite (it runs no statement of its own), and the consumer
 * row writes (`renewConsumerRow`, `deleteConsumerRow`) run on Postgres's own connection, outside the transaction.
 */
const NOOP_MEMBERS: Array<[member: string, call: (tx: BrainEngine) => Promise<unknown>]> = [
  ['setPurgeProbeTimeout', (tx) => tx.setPurgeProbeTimeout(1000)],
  ['lockFactRows', (tx) => tx.lockFactRows('default', [1])],
  ['lockPageById', (tx) => tx.lockPageById(1)],
  ['deletePurgedStagingParts', (tx) => tx.deletePurgedStagingParts(['a1'])],
  ['deletePurgedStagingParts (no ids)', (tx) => tx.deletePurgedStagingParts([])],
  ['deletePageViewDigests', (tx) => tx.deletePageViewDigests([1])],
  ['lockAgentWritebackSetting', (tx) => tx.lockAgentWritebackSetting('agent_writeback')],
  ['lockSourceShared', (tx) => tx.lockSourceShared('default')],
  ['lockGenerationKey', (tx) => tx.lockGenerationKey('generation-key')],
  ['lockApprovedFacts', (tx) => tx.lockApprovedFacts('default', [1])],
  ['lockMentionEntries', (tx) => tx.lockMentionEntries('default')],
  ['lockMentionSources', (tx) => tx.lockMentionSources(['default'], true)],
  ['lockOAuthClient', (tx) => tx.lockOAuthClient('client')],
  ['lockOauthClientName', (tx) => tx.lockOauthClientName('client-name')],
  ['lockAllSourceRows', (tx) => tx.lockAllSourceRows('update')],
  ['lockSourceForUpdate', (tx) => tx.lockSourceForUpdate('default')],
  ['shareLockWriteCredential', (tx) => tx.shareLockWriteCredential('oauth_client', 'client')],
  ['requireSynchronousCommit', (tx) => tx.requireSynchronousCommit()],
  ['applyManagedSyncRetireLimits', (tx) => tx.applyManagedSyncRetireLimits()],
  ['invalidateQueryCacheRows', (tx) => tx.invalidateQueryCacheRows()],
  ['clearQueryCache', (tx) => tx.clearQueryCache()],
  ['blankPurgeCoreEditNotices', (tx) => tx.blankPurgeCoreEditNotices('default', 'a fact')],
  ['expireMemoryProposals', (tx) => tx.expireMemoryProposals('stale')],
  ['purgeMemoryProposals', (tx) => tx.purgeMemoryProposals(30)],
  ['purgeStaleAppliedCaptures', (tx) => tx.purgeStaleAppliedCaptures(30)],
  ['writePageViewDigest', (tx) => tx.writePageViewDigest({ pageId: 1, revision: 1 } as never, {} as never)],
  ['deriveAccessReaders', (tx) => tx.deriveAccessReaders(1)],
];

/** How each member ends when called on `tx`, in order. */
async function noopOutcomes(tx: BrainEngine): Promise<Record<string, string>> {
  const seen: Record<string, string> = {};
  for (const [member, call] of NOOP_MEMBERS) seen[member] = await outcome(() => call(tx));
  return seen;
}

describe('a rollback-only transaction refuses the members that run no store statement', () => {
  const expectAll = (code: string) => Object.fromEntries(NOOP_MEMBERS.map(([member]) => [member, code]));

  for (const arm of ARMS.filter((a) => a.name !== 'rust')) {
    test.skipIf(arm.skip)(`${arm.name}: every member rejects with 25P02 after a failed statement`, async () => {
      const seen = await arm.run(async (engine) => {
        let result: Record<string, string> = {};
        await engine.transaction(async (tx) => {
          await tx.executeRaw('SELECT 1/0').catch(() => undefined);
          result = await noopOutcomes(tx);
        }).catch(() => undefined);
        return result;
      });
      expect(seen).toEqual(expectAll('25P02'));
    }, 60_000);
  }

  test.skipIf(!HAVE_ADDON)('rust: every member rejects with the store aborted error once a panic left the transaction rollback-only', async () => {
    const addon = await loadRustArmAddon();
    const state = { poisoned: false };
    const Real = (addon as unknown as { Brain: new (pool: unknown) => Record<string, (...args: unknown[]) => Promise<unknown>> }).Brain;
    class PoisonedBrain extends Real {}
    Object.defineProperty(PoisonedBrain.prototype, 'checkTransaction', {
      value(this: Record<string, (...args: unknown[]) => Promise<unknown>>, ...args: unknown[]) {
        return state.poisoned ? Promise.reject(aborted()) : (Real.prototype as Record<string, (...a: unknown[]) => Promise<unknown>>).checkTransaction!.apply(this, args);
      },
    });
    const poisoned = Object.create(addon, { Brain: { value: PoisonedBrain } });
    const engine = openRustEngine({ addon: poisoned, databasePath: mkdtempSync(join(tmpdir(), 'gbrain-aborted-noop-')) });
    await engine.connect({ engine: 'pglite', database_path: engine.databasePath } as never);
    try {
      let healthy: Record<string, string> = {};
      let refused: Record<string, string> = {};
      await (engine as unknown as BrainEngine).transaction(async (tx) => {
        // A healthy transaction: each member resolves.
        healthy = await noopOutcomes(tx);
        state.poisoned = true;
        refused = await noopOutcomes(tx);
      }).catch(() => undefined);
      expect(healthy).toEqual(expectAll('ok'));
      expect(refused).toEqual(expectAll('invalid_state'));
    } finally {
      state.poisoned = false;
      await engine.disconnect();
      removeBrainDir(engine.databasePath);
    }
  }, 60_000);

  test('rust: outside a transaction a member asks the store nothing; inside one it asks once', async () => {
    const { brain, calls } = fifoBrain({ poisoned: false });
    const outside = { _txScope: null } as unknown as RustEngine;
    const inside = { _txScope: { root: { _seenSettings: new Set<string>() }, brain, live: true, ended: false, pendingChildren: 0, settings: new Map() } } as unknown as RustEngine;
    await lockSourceShared.call(outside, brain, 'default');
    await deletePurgedStagingParts.call(outside, brain, []);
    expect(calls).toEqual([]);
    await lockSourceShared.call(inside, brain, 'default');
    expect(calls).toEqual(['checkTransaction']);
  });

  test('rust: a refused argument still refuses by name before the store is asked', async () => {
    const { brain, calls } = fifoBrain({ poisoned: true });
    const inside = { _txScope: { root: { _seenSettings: new Set<string>() }, brain, live: true, ended: false, pendingChildren: 0, settings: new Map() } } as unknown as RustEngine;
    expect(await outcome(() => setPurgeProbeTimeout.call(inside, brain, -1))).toBe('engine_capability_missing');
    expect(await outcome(() => lockPageById.call(inside, brain, 1.5))).toBe('engine_capability_missing');
    expect(await outcome(() => lockFactRows.call(inside, brain, 'default', [1.5]))).toBe('engine_capability_missing');
    expect(calls).toEqual([]);
  });
});

/**
 * Fixed-answer reads do not need a store row on Rust, but SQL still executes a statement to produce each answer. A
 * rollback-only SQL transaction refuses those reads with 25P02 rather than returning the fixed value. Rust's public
 * error remains the store's `invalid_state`: store-errors.ts deliberately preserves that code for the store's
 * "the transaction is aborted" refusal, and current master has the same mapping.
 */
const FIXED_ANSWER_READS: Array<[member: string, call: (tx: BrainEngine) => Promise<unknown>]> = [
  ['listStagingPartEdges', (tx) => tx.listStagingPartEdges('default', 1, { id: '', part: 0 })],
  ['readPageViewDigest', (tx) => tx.readPageViewDigest({ pageId: 1, revision: 1 } as never)],
  ['relationExists', (tx) => tx.relationExists('pages')],
  ['readServerEncoding', (tx) => tx.readServerEncoding()],
  ['readTokenLifetimeClampedClients', (tx) => tx.readTokenLifetimeClampedClients()],
  ['readOauthClientColumns', (tx) => tx.readOauthClientColumns('grant')],
  ['listEmbeddingStores', (tx) => tx.listEmbeddingStores()],
  ['hasOAuthBoundSourceColumn', (tx) => tx.hasOAuthBoundSourceColumn()],
  ['factRelinkAttemptsTableExists', (tx) => tx.factRelinkAttemptsTableExists()],
  ['readRowSecurityTables', (tx) => tx.readRowSecurityTables([])],
  ['readRowSecurityBrainTables', (tx) => tx.readRowSecurityBrainTables()],
];

async function fixedAnswerOutcomes(tx: BrainEngine): Promise<Record<string, string>> {
  const seen: Record<string, string> = {};
  for (const [member, call] of FIXED_ANSWER_READS) seen[member] = await outcome(() => call(tx));
  return seen;
}

describe('a rollback-only transaction refuses fixed-answer reads', () => {
  const expectAll = (code: string) => Object.fromEntries(FIXED_ANSWER_READS.map(([member]) => [member, code]));

  for (const arm of ARMS.filter((a) => a.name !== 'rust')) {
    test.skipIf(arm.skip)(`${arm.name}: fixed-answer reads reject with 25P02 after a failed statement`, async () => {
      const seen = await arm.run(async (engine) => {
        let result: Record<string, string> = {};
        await engine.transaction(async (tx) => {
          await tx.executeRaw('SELECT 1/0').catch(() => undefined);
          result = await fixedAnswerOutcomes(tx);
        }).catch(() => undefined);
        return result;
      });
      expect(seen).toEqual(expectAll('25P02'));
    }, 60_000);
  }

  test.skipIf(!HAVE_ADDON)('rust: fixed-answer reads preserve their normal answers but reject with the store aborted error after a panic', async () => {
    const addon = await loadRustArmAddon();
    const state = { poisoned: false };
    const Real = (addon as unknown as { Brain: new (pool: unknown) => Record<string, (...args: unknown[]) => Promise<unknown>> }).Brain;
    class PoisonedBrain extends Real {}
    Object.defineProperty(PoisonedBrain.prototype, 'checkTransaction', {
      value(this: Record<string, (...args: unknown[]) => Promise<unknown>>, ...args: unknown[]) {
        return state.poisoned ? Promise.reject(aborted()) : (Real.prototype as Record<string, (...a: unknown[]) => Promise<unknown>>).checkTransaction!.apply(this, args);
      },
    });
    const poisoned = Object.create(addon, { Brain: { value: PoisonedBrain } });
    const engine = openRustEngine({ addon: poisoned, databasePath: mkdtempSync(join(tmpdir(), 'gbrain-aborted-fixed-read-')) });
    await engine.connect({ engine: 'pglite', database_path: engine.databasePath } as never);
    try {
      let healthy: Record<string, string> = {};
      let refused: Record<string, string> = {};
      await (engine as unknown as BrainEngine).transaction(async (tx) => {
        healthy = await fixedAnswerOutcomes(tx);
        state.poisoned = true;
        refused = await fixedAnswerOutcomes(tx);
      }).catch(() => undefined);
      expect(healthy).toEqual(expectAll('ok'));
      expect(refused).toEqual(expectAll('invalid_state'));
    } finally {
      state.poisoned = false;
      await engine.disconnect();
      removeBrainDir(engine.databasePath);
    }
  }, 60_000);
});
