/**
 * What a `search` that fails after it ran still writes, on each engine: on Rust nothing, on PGLite and Postgres what
 * master wrote.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: an MCP `search` whose answer is refused as too large (a frame over the connection's cap), and a CLI
 *    `search` that hits its time limit (withHeldTimeout, as src/cli/main.ts runs every read), leave no write on a
 *    Rust brain: no last_retrieved_at bump and no eval candidate. On PGLite and Postgres the same calls write what
 *    master wrote: the bump and the eval candidate, also when the MCP answer is refused and after the CLI time limit. Only a Rust search holds its writes (search/rust-search-op.ts), so the
 *    request scope (background-work.ts startsWritesOnSuccess, runAbandonable) has nothing to drop on a SQL engine.
 *  - Regression: on master a Rust search answered, logged an eval candidate, and then refused its too-large answer;
 *    a timed-out CLI read kept running and wrote after its time limit (master src/cli/main.ts used withTimeout). A
 *    change that held SQL writes too would change when every SQL search writes; this file fails on it.
 *  - Why here: test/rust-empty-keyless-read.test.ts pins Rust against master's recording and its cap case is Rust
 *    only; test/hold-writes-until-settled.test.ts pins the request scope with no engine. This file is the one place
 *    that runs the same failing calls on all three engines and pins the difference in their side effects (answers
 *    are compared elsewhere). It adds nothing to the parity harness and does not touch its caught-refusal check.
 *  - Seam: real engines, the MCP dispatcher with the stdio server's options, and the `search` operation run under
 *    withHeldTimeout as the CLI runs it; the frame cap is forced with a spy on egress-budget's frameOverCap, and the
 *    time limit by slowing the engine's search members.
 *  - Arms: PGLite always; Postgres when DATABASE_URL is set; Rust when the addon is built (a required addon with
 *    GBRAIN_TEST_RUST_ADDON_REQUIRED=1). .github/workflows/rust-addon-required.yml runs every arm.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildOperationContext, dispatchToolCall } from '../src/mcp/dispatch.ts';
import { operations } from '../src/core/operations.ts';
import { OperationTimeoutError, withHeldTimeout } from '../src/core/timeout.ts';
import { awaitPendingLastRetrievedWrites } from '../src/core/last-retrieved.ts';
import { awaitPendingEvalCaptures } from '../src/core/eval-capture.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import * as egress from '../src/core/egress-budget.ts';
import { chunk, seedPage } from './engine-parity/chunk-fixtures.ts';
import { openRustBrain, removeBrainDir, rustArmAddonPath, rustArmRequested } from './engine-parity/rust-arm.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const ADDON_REQUIRED = process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1';
const HAVE_ADDON = detectAddonTarget() !== null && existsSync(rustArmAddonPath());
if ((ADDON_REQUIRED || rustArmRequested()) && !HAVE_ADDON) {
  throw new Error(`Rust addon requested or required but ${rustArmAddonPath()} does not exist; run bun run rust:build`);
}

type Kind = 'pglite' | 'postgres' | 'rust';
type Arm = { kind: Kind; skip: boolean; open: () => Promise<{ engine: BrainEngine; close: () => Promise<void> }> };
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

/**
 * The query each engine answers. A Rust search with a hit refuses on page trust rows, as on master, so the Rust arm
 * searches a word no page holds: master answered it and logged an eval candidate. The SQL arms search a word the
 * page holds, so a write shows as a bump too.
 */
const QUERY: Record<Kind, string> = { pglite: 'capxqword', postgres: 'capxqword', rust: 'zzyzxqat' };
const BUMP_AND_EVAL = ['bumpPageRetrievals', 'logEvalCandidate'];

/**
 * The writes each failing call leaves, and what an answered MCP call writes (the control). PGLite and Postgres equal
 * master in every case; Rust writes nothing after a failure. The `search` handler itself bumps and captures, so the
 * timed-out CLI call writes both on a SQL engine once it answers, as on master.
 */
const EXPECTED: Record<Kind, { answered: string[]; overCap: string[]; timedOut: string[] }> = {
  pglite: { answered: BUMP_AND_EVAL, overCap: BUMP_AND_EVAL, timedOut: BUMP_AND_EVAL },
  postgres: { answered: BUMP_AND_EVAL, overCap: BUMP_AND_EVAL, timedOut: BUMP_AND_EVAL },
  rust: { answered: ['logEvalCandidate'], overCap: [], timedOut: [] },
};

const WATCHED = new Set(['bumpPageRetrievals', 'logEvalCandidate', 'logEvalCaptureFailure']);

/** The engine, recording each watched write, with every search member slowed by `delayMs`. */
function watched(engine: BrainEngine, writes: string[], delayMs = 0): BrainEngine {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        if (WATCHED.has(prop)) writes.push(prop);
        if (delayMs > 0 && prop.startsWith('search')) {
          return new Promise(resolve => setTimeout(resolve, delayMs)).then(() => (value as (...a: unknown[]) => unknown).apply(target, args));
        }
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

/** Opens a new brain on `arm` with one page, runs `fn` on it with eval capture on, and returns the writes it left. */
async function writesLeft(arm: Arm, delayMs: number, fn: (engine: BrainEngine, config: object) => Promise<void>): Promise<string[]> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-failed-search-writes-'));
  const { engine, close } = await arm.open();
  try {
    await engine.initSchema();
    await seedPage(engine, { slug: 'notes/capx', input: { type: 'note', title: 'Capx', compiled_truth: 'capxqword sprockets gears.', timeline: '' },
      chunks: [chunk(0, 'capxqword sprockets gears.')] } as never);
    await engine.setConfig('embedding_disabled', 'true');
    return await withEnv({ GBRAIN_BACKUP_CHECK: 'off', GBRAIN_NO_ONBOARD_NUDGE: '1', GBRAIN_HOME: home }, async () => {
      const writes: string[] = [];
      await fn(watched(engine, writes, delayMs), { engine: arm.kind, eval: { capture: true } });
      await awaitPendingLastRetrievedWrites();
      expect(await awaitPendingEvalCaptures()).toEqual({ unfinished: 0 });
      await new Promise(resolve => setTimeout(resolve, 50));
      return writes.sort();
    });
  } finally {
    await close();
    rmSync(home, { recursive: true, force: true });
  }
}

const mcpSearch = (engine: BrainEngine, config: object, caller: 'local' | 'stdio', query: string) => dispatchToolCall(engine, 'search',
  { query, match: 'keyword' } as never,
  { remote: caller === 'stdio', admissionOrigin: 'interactive', transport: 'stdio', takesHoldersAllowList: ['world'], sourceId: 'default', config } as never);

for (const arm of ARMS) {
  describe.skipIf(arm.skip)(`a failing search on ${arm.kind}`, () => {
    for (const caller of ['local', 'stdio'] as const) {
      test(`${caller} MCP search that answers writes ${JSON.stringify(EXPECTED[arm.kind].answered)}`, async () => {
        const writes = await writesLeft(arm, 0, async (engine, config) => {
          const result = await mcpSearch(engine, config, caller, QUERY[arm.kind]);
          expect((result as { isError?: boolean }).isError ?? false).toBe(false);
        });
        expect(writes).toEqual(EXPECTED[arm.kind].answered);
      }, 60_000);

      test(`${caller} MCP search whose answer is over the frame cap writes ${JSON.stringify(EXPECTED[arm.kind].overCap)}`, async () => {
        let measured = 0;
        const cap = spyOn(egress, 'frameOverCap').mockImplementation(async () => { measured++; return { bytes: 300_000, cap: 262_144, transport: 'stdio' as const }; });
        try {
          const writes = await writesLeft(arm, 0, async (engine, config) => {
            const result = await mcpSearch(engine, config, caller, QUERY[arm.kind]);
            expect((result as { isError?: boolean }).isError).toBe(true);
            expect(JSON.stringify(result)).toContain('result_too_large');
          });
          expect(measured).toBeGreaterThan(0);
          expect(writes).toEqual(EXPECTED[arm.kind].overCap);
        } finally {
          cap.mockRestore();
        }
      }, 60_000);
    }

    test(`CLI search that hits its time limit and answers later writes ${JSON.stringify(EXPECTED[arm.kind].timedOut)}`, async () => {
      const search = operations.find(o => o.name === 'search')!;
      const writes = await writesLeft(arm, 150, async (engine, config) => {
        const params = { query: QUERY[arm.kind], match: 'keyword' };
        const ctx = buildOperationContext(engine, params, { remote: false, sourceId: 'default', config } as never);
        let late: Promise<unknown> | undefined;
        await expect(withHeldTimeout(() => (late = search.handler(ctx, params as never)), 30, 'gbrain search'))
          .rejects.toBeInstanceOf(OperationTimeoutError);
        expect(await late).toBeDefined(); // the handler answers after the time limit
      });
      expect(writes).toEqual(EXPECTED[arm.kind].timedOut);
    }, 60_000);
  });
}
