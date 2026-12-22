import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runEmbedCore, type EmbedOpts } from '../src/commands/embed.ts';
import { embedBudgetStopVerdict } from '../src/core/embed-budget-stop.ts';
import { embedBackfillLockId } from '../src/core/embed-backfill-lock.ts';
import { tryAcquireDbLock } from '../src/core/db-lock.ts';
import { currentExitCode, _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';
import { run as embedCommand } from '../src/cli/commands/embed.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

/** #13443: `gbrain embed --stale` started at the first waiting page on every run, so failing pages at the front could keep the pages behind them waiting forever. */
const FAILING = 6;
const GOOD = 4;

const engines: Array<{ kind: string; engine: BrainEngine }> = [];
let closePostgres: (() => Promise<void>) | undefined;
let tried: string[] = [];
let onText: ((page: string) => void | Promise<void>) | undefined;
const savedConcurrency = process.env.GBRAIN_EMBED_CONCURRENCY;

beforeAll(async () => {
  process.env.GBRAIN_EMBED_CONCURRENCY = '1';
  configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'sk-test-fake' } });
  __setEmbedTransportForTests(async ({ values, abortSignal }: { values: string[]; abortSignal?: AbortSignal }) => {
    for (const text of values) {
      const page = /body of (\S+)/.exec(text)![1]!;
      tried.push(page);
      await onText?.(page);
      abortSignal?.throwIfAborted();
      if (page.startsWith('bad')) throw Object.assign(new Error('this text cannot be processed'), { statusCode: 400 });
    }
    return { embeddings: values.map(() => Array.from({ length: 1536 }, () => 0.1)), usage: { tokens: 0 } } as never;
  });
  const lite = new PGLiteEngine();
  await lite.connect({});
  await lite.initSchema();
  engines.push({ kind: 'pglite', engine: lite });
  if (process.env.DATABASE_URL) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL);
    engines.push({ kind: 'postgres', engine: pg.engine });
    closePostgres = pg.close;
  }
}, 120_000);

afterAll(async () => {
  if (savedConcurrency === undefined) delete process.env.GBRAIN_EMBED_CONCURRENCY; else process.env.GBRAIN_EMBED_CONCURRENCY = savedConcurrency;
  __setEmbedTransportForTests(null);
  resetGateway();
  await engines[0]?.engine.disconnect();
  await closePostgres?.();
});

let salt = 0;
const write = (engine: BrainEngine, name: string, sourceId?: string) =>
  importFromContent(engine, `notes/${name}`, `---\ntype: note\ntitle: ${name}\n---\n\nbody of ${name}\n`, { noEmbed: true, ...(sourceId && { sourceId }) });
const embedStale = (engine: BrainEngine, opts: Partial<EmbedOpts> = {}) => runEmbedCore(engine, { stale: true, quiet: true, ...opts });
/** A run stopped while the provider answers its `after`-th page. */
async function stopped(engine: BrainEngine, after: number, opts: Partial<EmbedOpts> = {}) {
  const stop = new AbortController();
  tried = [];
  onText = () => { if (new Set(tried).size >= after) stop.abort(); };
  await embedStale(engine, { signal: stop.signal, ...opts });
  onText = undefined;
  return [...new Set(tried)];
}
const finished = async (engine: BrainEngine, opts: Partial<EmbedOpts> = {}) => { tried = []; const result = await embedStale(engine, opts); return { result, pages: [...new Set(tried)] }; };
const places = async (engine: BrainEngine) => Number((await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM op_checkpoints WHERE op = 'embed-stale'"))[0]!.n);

for (const kind of ['pglite', 'postgres']) {
  describe.skipIf(kind === 'postgres' && !process.env.DATABASE_URL)(`embed --stale goes on where the last run stopped (${kind})`, () => {
    let engine: BrainEngine;
    let bad: string[];
    let good: string[];
    beforeEach(async () => {
      engine = engines.find(e => e.kind === kind)!.engine;
      onText = undefined;
      salt++; // failed pages are set aside per process by name, so every test uses new ones
      bad = Array.from({ length: FAILING }, (_, n) => `bad-${salt}-${n}`);
      good = Array.from({ length: GOOD }, (_, n) => `good-${salt}-${n}`);
      await engine.executeRaw('DELETE FROM pages');
      await engine.executeRaw("DELETE FROM op_checkpoints WHERE op = 'embed-stale'");
      for (const name of [...bad, ...good]) await write(engine, name);
    });
    afterEach(() => { delete process.env.GBRAIN_EMBED_TIME_BUDGET_MS; });

    test('pages behind failing ones get their turn when every run is stopped early', async () => {
      expect(await stopped(engine, 3)).toEqual(bad.slice(0, 3));
      expect(await stopped(engine, 3)).toEqual(bad.slice(3));
      expect(await stopped(engine, 3)).toEqual(good.slice(0, 3));
      // The page that was open at the stop comes back on the way round, after the front.
      expect((await finished(engine)).pages).toEqual([good[3]!, ...bad, good[2]!]);
      expect(await places(engine)).toBe(0);
    });

    test('the time limit saves the place too', async () => {
      process.env.GBRAIN_EMBED_TIME_BUDGET_MS = '1500';
      tried = [];
      onText = async page => { if (page === bad[2]) await Bun.sleep(2500); };
      const first = await embedStale(engine);
      expect(first.reason).toBe('time_budget');
      expect([...new Set(tried)]).toEqual(bad.slice(0, 3));
      delete process.env.GBRAIN_EMBED_TIME_BUDGET_MS;
      onText = undefined;
      expect((await finished(engine)).pages).toEqual([...bad.slice(3), ...good, ...bad.slice(0, 3)]);
    });

    test('small batches go all the way round once', async () => {
      await stopped(engine, 4, { batchSize: 2 });
      const { result, pages } = await finished(engine, { batchSize: 2 });
      expect(pages).toEqual([...bad.slice(4), ...good, ...bad.slice(0, 4)]);
      expect(result.embedded).toBe(GOOD);
      expect(result.failures).toBe(FAILING);
      expect(await places(engine)).toBe(0);
    });

    test('a page written after the stop is reached, and a deleted place does no harm', async () => {
      await stopped(engine, 3);
      await engine.executeRaw('DELETE FROM pages WHERE slug = $1', [`notes/${bad[2]}`]);
      await write(engine, `good-${salt}-new`);
      expect((await finished(engine)).pages).toEqual([...bad.slice(3), ...good, `good-${salt}-new`, ...bad.slice(0, 2)]);
    });

    test('each source keeps its own place', async () => {
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('second', 'second') ON CONFLICT (id) DO NOTHING");
      await write(engine, `good-${salt}-second`, 'second');
      await stopped(engine, 3, { sourceId: 'default' });
      expect((await finished(engine, { sourceId: 'second' })).pages).toEqual([`good-${salt}-second`]);
      expect((await finished(engine, { sourceId: 'default' })).pages[0]).toBe(bad[3]!);
    });

    test('--priority recent starts with the newest pages every time and leaves the place alone', async () => {
      await stopped(engine, 3);
      const newest = await stopped(engine, 1, { priority: 'recent' });
      expect(await stopped(engine, 1, { priority: 'recent' })).toEqual(newest);
      expect((await finished(engine)).pages[0]).toBe(bad[3]!);
    });

    test('a run that finds another one active exits with an error and sends nothing', async () => {
      const lock = await tryAcquireDbLock(engine, embedBackfillLockId('default'), 5);
      expect(lock).not.toBeNull();
      const run = async () => {
        _resetCliExitVerdictForTests();
        tried = [];
        try {
          await embedCommand(engine, ['--stale', '--yes'], { SELECTED_CONFIG_BY_ENGINE: new Map() } as never);
          return { code: currentExitCode() ?? 0, sent: tried.length };
        } finally { _resetCliExitVerdictForTests(); process.exitCode = 0; }
      };
      try { expect(await run()).toEqual({ code: 1, sent: 0 }); } finally { await lock!.release(); }
      await engine.executeRaw("DELETE FROM pages WHERE slug LIKE 'notes/bad-%'");
      expect(await run()).toEqual({ code: 0, sent: GOOD });
    });
  });
}

test('the stop message says what the next run does', () => {
  const stop = { embedded: 2, remaining_stale: 7, resume_command: 'gbrain embed --stale --catch-up' };
  expect(embedBudgetStopVerdict(stop)).toContain('starts after the last page this run tried, then comes back to the pages it left');
  expect(embedBudgetStopVerdict(stop, { newestFirst: true })).toContain('every run starts with the newest pages');
});
