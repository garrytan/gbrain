/**
 * When decide receipts reach the database at CLI exit and at disconnect, on each engine. The change is the same on
 * PGLite, Postgres and Rust: no held call is involved here.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the exit drain (drainDecideWrites 'exit') writes a receipt whose rows were still being built when it
 *    began, and every row of receipts built while a batch-threshold insert ran; the disconnect drain waits for a
 *    receipt still being built and starts no insert of its own (a lossy buffer stays lossy there); ready receipt
 *    rows flush before spend rows, as on master.
 *  - Regression: on master the drains did not wait for a receipt build (src/core/ai/decide/receipts.ts), so a CLI
 *    search that exited right after a decide call lost its receipts, and a flush during a batch insert left the rows
 *    buffered after it in memory. These cases fail on master (2c6ee896102a); the order case is the control.
 *  - Why here: test/hold-writes-until-settled.test.ts pins the drain with a fake engine; this file runs the real
 *    insert members of every engine, so a change in what each engine writes at exit or disconnect shows here.
 *  - Seam: real engines behind a recording proxy; drainDecideWrites, flushDecideWrites, writeReceipts, recordSpend.
 *  - Arms: PGLite always; Postgres when DATABASE_URL is set; Rust when the addon is built (a required addon with
 *    GBRAIN_TEST_RUST_ADDON_REQUIRED=1). .github/workflows/rust-addon-required.yml runs every arm.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { writeReceipts } from '../src/core/ai/decide/receipts.ts';
import { __resetDecideStoreForTests, drainDecideWrites, flushDecideWrites, recordSpend } from '../src/core/ai/decide/store.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustBrain, removeBrainDir, rustArmAddonPath, rustArmRequested } from './engine-parity/rust-arm.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const ADDON_REQUIRED = process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1';
const HAVE_ADDON = detectAddonTarget() !== null && existsSync(rustArmAddonPath());
if ((ADDON_REQUIRED || rustArmRequested()) && !HAVE_ADDON) {
  throw new Error(`Rust addon requested or required but ${rustArmAddonPath()} does not exist; run bun run rust:build`);
}

type Arm = { kind: 'pglite' | 'postgres' | 'rust'; skip: boolean; open: () => Promise<{ engine: BrainEngine; close: () => Promise<void> }> };
const ARMS: Arm[] = [
  { kind: 'pglite', skip: false, open: async () => {
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' } as never);
    return { engine: engine as unknown as BrainEngine, close: () => engine.disconnect() };
  } },
  { kind: 'postgres', skip: !process.env.DATABASE_URL, open: () => isolatedPersistencePostgres(process.env.DATABASE_URL!) as never },
  { kind: 'rust', skip: !HAVE_ADDON, open: async () => {
    const brain = await openRustBrain();
    return { engine: brain.engine as unknown as BrainEngine, close: async () => { await brain.engine.disconnect(); removeBrainDir(brain.dir); } };
  } },
];

interface Seen { calls: string[]; receipts: number; spend: number; saltReady: boolean }

/** The engine, recording each decide insert as it starts and the rows it wrote once it succeeds; `slow` delays a member. */
function recording(engine: BrainEngine, seen: Seen, slow: Partial<Record<'ensureDecideState' | 'insertDecideReceipts', number>> = {}): BrainEngine {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return async (...args: unknown[]) => {
        if (prop === 'insertDecideReceipts' || prop === 'insertDecideSpend') seen.calls.push(prop);
        const ms = slow[prop as keyof typeof slow];
        if (ms) await new Promise(resolve => setTimeout(resolve, ms));
        const result = await (value as (...a: unknown[]) => unknown).apply(target, args);
        if (prop === 'insertDecideReceipts') seen.receipts += (args[0] as unknown[]).length;
        if (prop === 'insertDecideSpend') seen.spend += (args[0] as unknown[]).length;
        if (prop === 'ensureDecideState') seen.saltReady = true;
        return result;
      };
    },
  });
}

const receiptInput = (n: number) => ({ slot: 'retrieval', mode: 'shadow', callSite: 'test', lane: 'fast', provider: 'none', state: {}, outcomes: {},
  questions: Array.from({ length: n }, (_, i) => ({ id: `q${i}`, kind: 'k', instructions: `i${i}` })) }) as never;
const spendRow = { request_id: 'paid', slot: 'retrieval', provider: 'p', lane: 'fast', remote: false, input_tokens: 1, cost_usd: 0.01, outcome: 'ok' } as never;

/** Opens a new brain on `arm`, runs `fn` on its recording engine, and returns what it saw. */
async function onBrain(arm: Arm, slow: Parameters<typeof recording>[2], fn: (engine: BrainEngine, seen: Seen) => Promise<void>): Promise<Seen> {
  __resetDecideStoreForTests();
  const { engine, close } = await arm.open();
  try {
    await engine.initSchema();
    const seen: Seen = { calls: [], receipts: 0, spend: 0, saltReady: false };
    await fn(recording(engine, seen, slow), seen);
    return seen;
  } finally {
    await flushDecideWrites();
    __resetDecideStoreForTests();
    await close();
  }
}

afterEach(() => __resetDecideStoreForTests());

for (const arm of ARMS) {
  describe.skipIf(arm.skip)(`decide receipt flush on ${arm.kind}`, () => {
    test('the exit drain writes a receipt whose rows were still being built when it began', async () => {
      const seen = await onBrain(arm, { ensureDecideState: 30 }, async (engine, s) => {
        void writeReceipts(engine, receiptInput(1));
        expect(await drainDecideWrites(2_000, 'exit')).toEqual({ unfinished: 0 });
        expect(s.receipts).toBe(1);
      });
      expect(seen.receipts).toBe(1);
    }, 60_000);

    test('the exit drain writes every row of receipts built while a batch-threshold insert ran', async () => {
      await onBrain(arm, { insertDecideReceipts: 30 }, async (engine, s) => {
        for (const n of [50, 50, 50, 50, 1]) void writeReceipts(engine, receiptInput(n));
        expect(await drainDecideWrites(2_000, 'exit')).toEqual({ unfinished: 0 });
        expect(s.receipts).toBe(201);
      });
    }, 60_000);

    test('the disconnect drain waits for a receipt still being built and starts no insert of its own', async () => {
      await onBrain(arm, { ensureDecideState: 30 }, async (engine, s) => {
        void writeReceipts(engine, receiptInput(1));
        expect(await drainDecideWrites(2_000, 'disconnect')).toEqual({ unfinished: 0 });
        expect(s.saltReady).toBe(true);
        expect(s.calls).toEqual([]);
      });
    }, 60_000);

    test('ready receipt rows flush before spend rows, as on master', async () => {
      await onBrain(arm, {}, async (engine, s) => {
        await writeReceipts(engine, receiptInput(1));
        recordSpend(engine, spendRow);
        await flushDecideWrites();
        expect(s.calls).toEqual(['insertDecideReceipts', 'insertDecideSpend']);
        expect([s.receipts, s.spend]).toEqual([1, 1]);
      });
    }, 60_000);
  });
}
