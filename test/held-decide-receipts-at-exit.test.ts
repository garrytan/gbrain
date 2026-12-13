/**
 * A search's decide receipt still reaches the database when the CLI exits right after the search answers, on each
 * engine. A Rust search holds its writes, so its receipt is built only once it answers (search/rust-search-op.ts);
 * the CLI exit drain must wait for that build, as master's receipts were already built by then.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a search that writes a decide receipt (decide on; search/decide-retrieval.ts calls writeReceipts
 *    fire-and-forget from inside the search) and then answers saves that receipt through the CLI exit drain
 *    (drainAllBackgroundWorkForCliExit), also when the brain's receipt salt is still being read when the drain
 *    starts, as on the first search of a CLI process. The disconnect drain waits for a receipt still being built and
 *    starts no insert of its own. A refused Rust search builds no receipt. A paid call's spend row still flushes at
 *    exit when its receipt build outlasts the drain's bound.
 *  - Regression: the Rust search held the receipt build until it answered, and nothing tracked a build in progress,
 *    so the exit drain found no buffered row and no insert and finished first: the receipt was lost (0 rows) where
 *    master saved it (1 row). PGLite and Postgres hold nothing, so their arms equal master and are the control.
 *  - Why here: test/hold-writes-until-settled.test.ts pins the hold with no engine; this file runs the real insert
 *    members and the real CLI exit and disconnect drains on all three engines.
 *  - Seam: real engines behind a recording proxy that slows ensureDecideState (the salt read); runSearchOp, the
 *    handler wrapper the `search` and `query` operations run under; writeReceipts and recordSpend.
 *  - Arms: PGLite always; Postgres when DATABASE_URL is set; Rust when the addon is built (a required addon with
 *    GBRAIN_TEST_RUST_ADDON_REQUIRED=1). .github/workflows/rust-addon-required.yml runs every arm.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { drainAllBackgroundWorkForCliExit, drainBackgroundWorkBeforeDisconnect } from '../src/core/background-work.ts';
import { writeReceipts } from '../src/core/ai/decide/receipts.ts';
import { __resetDecideStoreForTests, flushDecideWrites, recordSpend } from '../src/core/ai/decide/store.ts';
import { runSearchOp } from '../src/core/search/rust-search-op.ts';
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

/** How long the salt read takes, and how long the search runs: longer, so a build started during the search ends in it. */
const SALT_MS = 100;
const SEARCH_MS = 200;

interface Seen { calls: string[]; receipts: number; spend: number; saltReads: number; saltReady: boolean }

/** The engine, recording each decide insert as it starts and the rows it wrote once it succeeded; the salt read takes `saltMs`. */
function recording(engine: BrainEngine, seen: Seen, saltMs: number): BrainEngine {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return async (...args: unknown[]) => {
        if (prop === 'insertDecideReceipts' || prop === 'insertDecideSpend') seen.calls.push(prop);
        if (prop === 'ensureDecideState') { seen.saltReads++; await new Promise(resolve => setTimeout(resolve, saltMs)); }
        const result = await (value as (...a: unknown[]) => unknown).apply(target, args);
        if (prop === 'insertDecideReceipts') seen.receipts += (args[0] as unknown[]).length;
        if (prop === 'insertDecideSpend') seen.spend += (args[0] as unknown[]).length;
        if (prop === 'ensureDecideState') seen.saltReady = true;
        return result;
      };
    },
  });
}

const receiptInput = { slot: 'retrieval', mode: 'on', callSite: 'search', lane: 'fast', provider: 'none', state: {}, outcomes: {},
  questions: [{ id: 'intent:0', kind: 'k', instructions: 'i' }] } as never;
const spendRow = { request_id: 'paid', slot: 'retrieval', provider: 'p', lane: 'fast', remote: false, input_tokens: 1, cost_usd: 0.01, outcome: 'ok' } as never;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** One search as the operation runs it: it writes a decide receipt (and, when `paid`, a spend row), runs, and answers or refuses. */
function search(engine: BrainEngine, opts: { refuse?: boolean; paid?: boolean } = {}): { done: Promise<string>; receipt: () => Promise<void> } {
  let receipt: Promise<void> = Promise.resolve();
  const done = runSearchOp(engine, async () => {
    receipt = writeReceipts(engine, receiptInput);
    if (opts.paid) recordSpend(engine, spendRow);
    await sleep(SEARCH_MS);
    if (opts.refuse) throw new Error('refused');
    return 'answer';
  });
  return { done, receipt: () => receipt };
}

/** Opens a new brain on `arm`, runs `fn` on its recording engine, and returns what it saw. */
async function onBrain(arm: Arm, saltMs: number, fn: (engine: BrainEngine, seen: Seen) => Promise<void>): Promise<Seen> {
  __resetDecideStoreForTests();
  const { engine, close } = await arm.open();
  try {
    await engine.initSchema();
    // A first decide read and write on a cold engine can take longer than the exit flush's bound; warm both first.
    await engine.ensureDecideState('test_warm', 'x');
    await engine.insertDecideSpend([{ ...(spendRow as object), request_id: 'warm' }] as never);
    const seen: Seen = { calls: [], receipts: 0, spend: 0, saltReads: 0, saltReady: false };
    await fn(recording(engine, seen, saltMs), seen);
    return seen;
  } finally {
    await flushDecideWrites();
    __resetDecideStoreForTests();
    await close();
  }
}

afterEach(() => __resetDecideStoreForTests());

for (const arm of ARMS) {
  describe.skipIf(arm.skip)(`a search's decide receipt at CLI exit on ${arm.kind}`, () => {
    test('a search that answers and exits at once still saves its decide receipt, its salt still being read', async () => {
      await onBrain(arm, SALT_MS, async (engine, s) => {
        expect(await search(engine).done).toBe('answer');
        await drainAllBackgroundWorkForCliExit();
        expect([s.saltReads, s.receipts]).toEqual([1, 1]);
      });
    }, 60_000);

    test('the disconnect drain waits for a receipt still being built and starts no insert of its own', async () => {
      await onBrain(arm, SALT_MS, async (engine, s) => {
        expect(await search(engine).done).toBe('answer');
        await drainBackgroundWorkBeforeDisconnect();
        expect(s.saltReady).toBe(true);
        expect(s.calls).toEqual([]);
      });
    }, 60_000);

    test('a refused search saves no receipt on Rust, and what master saved on PGLite and Postgres', async () => {
      await onBrain(arm, SALT_MS, async (engine, s) => {
        const call = search(engine, { refuse: true });
        await expect(call.done).rejects.toThrow('refused');
        await call.receipt();
        await drainAllBackgroundWorkForCliExit();
        expect([s.saltReads, s.receipts]).toEqual(arm.kind === 'rust' ? [0, 0] : [1, 1]);
      });
    }, 60_000);

    test('a paid call\'s spend row flushes at exit when its receipt build outlasts the drain\'s bound', async () => {
      await onBrain(arm, 1_500, async (engine, s) => {
        const call = search(engine, { paid: true });
        expect(await call.done).toBe('answer');
        await drainAllBackgroundWorkForCliExit();
        expect(s.calls).toEqual(['insertDecideSpend']);
        expect([s.spend, s.receipts]).toEqual([1, 0]);
        await call.receipt();
      });
    }, 60_000);
  });
}
