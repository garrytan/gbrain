/**
 * PGlite runs statements on the main thread and settles them in microtasks, so
 * a long run of awaited statements never returns to the event loop. `gbrain
 * serve` opts its PGLite engine into giving the loop a turn between statements.
 *
 * Authoring gate (docs/TESTING.md):
 * 1. Protects: under serve (stdio and --http), a short read that arrives while
 *    a long run of statements is going answers before that run ends; the turn
 *    never reorders statements already issued and never admits another
 *    caller's statement into an open transaction; engines outside serve are
 *    unchanged.
 * 2. Fails when serve stops opting in, when the turn is taken before the mutex
 *    (a later statement overtakes a queued one), when it is taken with a
 *    transaction open (the other caller's write is rolled back with it), or
 *    when it is switched on for every engine.
 * 3. Existing coverage runs PGLite statements from one caller at a time, or
 *    from callers that are already queued; none arrives from a timer or socket.
 * 4. No production seam and no wall-clock assertion: the long run is made of
 *    pg_sleep statements and every assertion is about what finished first.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runServe, type ServeOptions } from '../src/commands/serve.ts';
import { _resetStdoutRedirectForTests } from '../src/core/console-prefix.ts';

// One engine per scenario: opting in is permanent for an engine, so none is reused across them.
const SCENARIOS = ['stdio', 'http', 'idle', 'order', 'begin'] as const;
const engines = {} as Record<(typeof SCENARIOS)[number], PGLiteEngine>;

beforeAll(async () => {
  for (const name of SCENARIOS) {
    const engine = new PGLiteEngine();
    engines[name] = engine;
    await engine.connect({});
    await engine.initSchema();
    await engine.executeRaw('CREATE TABLE turn_probe (n serial, v text)');
  }
}, 180_000);

afterAll(async () => {
  for (const engine of Object.values(engines)) await engine.disconnect().catch(() => {});
});

afterEach(() => { _resetStdoutRedirectForTests(); });

const loopTurn = () => new Promise<void>(resolve => setTimeout(resolve, 5));
const slow = (engine: BrainEngine) => engine.executeRaw('SELECT pg_sleep(0.04)');

/** Whether a read that arrives from a timer, as a request from a socket would, answers before a long run of statements ends. */
async function shortReadBeatsLongRun(engine: BrainEngine): Promise<boolean> {
  await loopTurn();
  let longDone = false;
  let read: Promise<boolean> | undefined;
  setTimeout(() => { read = engine.executeRaw('SELECT 1').then(() => !longDone); }, 0);
  for (let i = 0; i < 15; i++) await slow(engine);
  longDone = true;
  await loopTurn();
  return await read!;
}

/** Runs `check` on `engine` inside a real `runServe`, with the transport replaced by a stub. */
async function underServe<T>(engine: PGLiteEngine, transport: 'stdio' | 'http', check: (engine: PGLiteEngine) => Promise<T>): Promise<T> {
  const stdin = new EventEmitter();
  let exited!: () => void;
  const exit = new Promise<void>(resolve => { exited = resolve; });
  let result: { value: T } | undefined;
  const opts = {
    stdin: stdin as never, signals: new EventEmitter() as never, exit: () => exited(), log: () => {},
    startMcpServer: async () => {}, getParentPid: () => 1, probeWatchdog: () => true, mcpStdio: false, bootTimeoutMs: 0,
    setInterval: () => ({ unref() {} }), clearInterval: () => {}, sweepEnabled: false, eofDrainMs: 0, factsDrain: false,
    runServeHttp: async () => { result = { value: await check(engine) }; },
    armCorpusDrain: () => null,
  } as unknown as ServeOptions;
  if (transport === 'http') {
    await runServe(engine, ['--http'], opts);
  } else {
    await runServe(engine, [], opts);
    _resetStdoutRedirectForTests();
    try { result = { value: await check(engine) }; }
    finally { stdin.emit('end'); await exit; }
  }
  return result!.value;
}

describe('PGLite under gbrain serve', () => {
  test('stdio: a short read answers before a long run of statements ends', async () => {
    expect(await underServe(engines.stdio, 'stdio', shortReadBeatsLongRun)).toBe(true);
  }, 60_000);

  test('--http: a short read answers before a long run of statements ends', async () => {
    expect(await underServe(engines.http, 'http', shortReadBeatsLongRun)).toBe(true);
  }, 60_000);

  test('an engine that is not serving gives no turn', async () => {
    expect(await shortReadBeatsLongRun(engines.idle)).toBe(false);
  }, 60_000);
});

describe('what a turn must not change', () => {
  test('statements run in the order they were issued', async () => {
    const ran = await underServe(engines.order, 'stdio', async engine => {
      const ran: string[] = [];
      const note = (v: string) => engine.executeRaw('SELECT $1::text AS v', [v]).then(() => { ran.push(v); });
      await loopTurn();
      await slow(engine);
      // A and B are issued together, with a turn due. C is issued only once A has answered, so after B.
      const a = note('A');
      const b = note('B');
      await a;
      const c = note('C');
      await Promise.all([b, c]);
      return ran;
    });
    expect(ran).toEqual(['A', 'B', 'C']);
  }, 60_000);

  test("another caller's write does not run inside a transaction opened with BEGIN", async () => {
    const rows = await underServe(engines.begin, 'stdio', async engine => {
      await loopTurn();
      await engine.executeRaw('BEGIN');
      let write: Promise<unknown> | undefined;
      setTimeout(() => { write = engine.executeRaw("INSERT INTO turn_probe (v) VALUES ('other caller')"); }, 0);
      for (let i = 0; i < 4; i++) await slow(engine);
      await engine.executeRaw('ROLLBACK');
      await loopTurn();
      await write;
      return engine.executeRaw('SELECT v FROM turn_probe');
    });
    expect(rows).toEqual([{ v: 'other caller' }]);
  }, 60_000);
});
