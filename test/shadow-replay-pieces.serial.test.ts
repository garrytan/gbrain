/**
 * The nightly replay seed holds no long transaction on the brain: it copies in short read-only pieces, and the
 * import into both copies runs outside every primary transaction.
 *
 * Protects: no seed import call runs while a primary transaction is open, so a slow import (300 ms here) never
 * lengthens a transaction on the brain. The longest primary transaction is printed as evidence, not asserted.
 * Serial because it sets GBRAIN_HOME. The Rust arm needs `bun run rust:build`; without it the file skips
 * (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes that an error).
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withEnv } from './helpers/with-env.ts';
import { runEngineShadow } from '../src/commands/engine-shadow.ts';
import { nightlyDeps } from '../src/commands/engine-shadow-replay.ts';
import { createEngine } from '../src/core/engine-factory.ts';
import { constructEngine } from '../src/core/engine-construct.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { EngineConfig } from '../src/core/types.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { runNightlyReplay } from '../src/shadow/replay-run.ts';
import { shadowBrainKey, shadowDirFor } from '../src/shadow/state.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);

const STALL_MS = 300;
const PAGES = 24;

/** The primary with every `transaction` callback timed into `spans`, and `open.n` counting the ones in progress. */
function timedPrimary(e: BrainEngine, spans: number[], open: { n: number }): BrainEngine {
  const run = e.transaction.bind(e);
  (e as { transaction: unknown }).transaction = async (fn: (tx: BrainEngine) => Promise<unknown>, opts?: unknown) => {
    const t0 = performance.now();
    open.n++;
    try { return await (run as (f: typeof fn, o?: unknown) => Promise<unknown>)(fn, opts); }
    finally { open.n--; spans.push(performance.now() - t0); }
  };
  return e;
}

/** A store whose seed import calls each wait `STALL_MS` before they run, as a slow disk would. */
function stalledStore<T extends object>(store: T, calls: { n: number; underTx: number }, open: { n: number }): T {
  return new Proxy(store, {
    get(t, p) {
      const v = (t as Record<PropertyKey, unknown>)[p];
      if (p === 'importRelation' && typeof v === 'function') {
        return async (...a: unknown[]) => { calls.n++; if (open.n > 0) calls.underTx++; await Bun.sleep(STALL_MS); return (v as (...x: unknown[]) => unknown).apply(t, a); };
      }
      return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(t) : v;
    },
  });
}

describe('shadow replay seed: no long primary transaction', () => {
  test.skipIf(!HAVE_ADDON)('no seed import call runs inside a primary transaction', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-replay-pieces-'));
    try {
      await withEnv({ GBRAIN_HOME: home, GBRAIN_RUST_ENGINE_ADDON: BUILT, GBRAIN_SHADOW_CHILD: undefined, GBRAIN_SHADOW_CAPTURE: undefined, GBRAIN_SHADOW_REPLAY_POSTGRES_URL: undefined }, async () => {
        const config = { engine: 'pglite', database_path: join(home, 'brain.pglite') } as EngineConfig;
        const { saveConfig } = await import('../src/core/config.ts');
        saveConfig(config as never);
        const bare = await createEngine(config);
        await bare.connect(config);
        await bare.initSchema();
        for (let i = 0; i < PAGES; i++) {
          await bare.putPage(`companies/widget-co-${i}`, { type: 'company', title: `Widget Co ${i}`, compiled_truth: `Widget Co ${i} makes widgets.`, timeline: '' });
          await bare.addTag(`companies/widget-co-${i}`, `tag-${i % 3}`);
        }
        await bare.disconnect();
        const key = shadowBrainKey(config)!;
        const shadowDir = shadowDirFor(key);
        const io = { out: () => undefined, err: () => undefined, config: () => config };
        expect(await runEngineShadow(['capture', 'on', '--yes'], io as never)).toBe(0);

        const spans: number[] = [];
        const calls = { n: 0, underTx: 0 };
        const open = { n: 0 };
        const base = nightlyDeps({ ...io, now: () => new Date(), brain: { key, dir: shadowDir, engine: 'pglite' }, openPrimary: async () => {
          const e = await constructEngine(config); await e.connect(config); return timedPrimary(e, spans, open);
        } } as never);
        const deps = { ...base, openStore: async (addon: unknown, path: string) => stalledStore(await (base.openStore as (a: unknown, p: string) => Promise<object>)(addon, path), calls, open) } as typeof base;
        const first = await runNightlyReplay(deps);
        expect(first.status).toBe('seeded_only');
        // Enough slow calls that one transaction around them all would be far over the bound.
        expect(calls.n).toBeGreaterThanOrEqual(3);
        const longest = Math.max(0, ...spans);
        console.error(`replay seed: longest primary transaction ${Math.round(longest)} ms over ${spans.length} transactions, ${calls.n} import calls of ${STALL_MS} ms, ${calls.underTx} inside a primary transaction`);
        expect(calls.underTx).toBe(0);
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 180_000);
});
