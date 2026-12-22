import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runEmbedCore, type EmbedOpts } from '../src/commands/embed.ts';
import { makeEmbedHandler } from '../src/core/minions/handlers/embed.ts';
import { requireEmbedBackfillConsent } from '../src/core/embed-consent.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

/** #13396: `gbrain embed --all` read one list of the newest 100,000 pages, reported success and paid for the same list again. */
const LIST_LIMIT = 10;
const PAGES = 25;
const SMALL = 'openai:text-embedding-3-small';
const LARGE = 'openai:text-embedding-3-large';

const engines: Array<{ kind: string; engine: BrainEngine }> = [];
let closePostgres: (() => Promise<void>) | undefined;
let sent: string[] = [];
let onText: ((text: string) => void | Promise<void>) | undefined;

const useModel = (model: string) => configureGateway({ embedding_model: model, embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'sk-test-fake' } });

beforeAll(async () => {
  useModel(SMALL);
  __setEmbedTransportForTests(async ({ values }: { values: string[] }) => {
    for (const text of values) await onText?.(text);
    sent.push(...values);
    const vector = Array.from({ length: 1536 }, () => 0.1);
    return { embeddings: values.map(() => vector), usage: { tokens: 0 } } as never;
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
  __setEmbedTransportForTests(null);
  resetGateway();
  await engines[0]?.engine.disconnect();
  await closePostgres?.();
});

/** The engine with one listing capped at `LIST_LIMIT` pages, as 100,000 capped it on a large brain. */
const capped = (engine: BrainEngine): BrainEngine => new Proxy(engine, {
  get(target, key) {
    if (key === 'listPages') return (filters?: Parameters<BrainEngine['listPages']>[0]) => target.listPages({ ...filters, limit: Math.min(filters?.limit ?? LIST_LIMIT, LIST_LIMIT) });
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  },
});

const note = (n: number) => `n-${String(n).padStart(3, '0')}`;
const write = (engine: BrainEngine, n: number, body: string, sourceId?: string) =>
  importFromContent(engine, `notes/${note(n)}`, `---\ntype: note\ntitle: ${note(n)}\n---\n\n${body}\n`, { noEmbed: true, ...(sourceId && { sourceId }) });
const embedAll = (engine: BrainEngine, opts: Partial<EmbedOpts> = {}) => runEmbedCore(capped(engine), { all: true, quiet: true, ...opts });
const pagesSent = () => new Set(sent.map(text => /body of (\S+)/.exec(text)?.[1])).size;
const reset = () => { sent = []; };
const missing = async (engine: BrainEngine) => Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM content_chunks WHERE embedding IS NULL'))[0]!.n);

/** Stop a run once the provider has answered for `after` pages. */
async function stoppedRun(engine: BrainEngine, after: number, opts: Partial<EmbedOpts> = {}) {
  const stop = new AbortController();
  onText = () => { if (sent.length >= after) stop.abort(); };
  const result = await embedAll(engine, { signal: stop.signal, ...opts });
  onText = undefined;
  return result;
}

for (const kind of ['pglite', 'postgres']) {
  describe.skipIf(kind === 'postgres' && !process.env.DATABASE_URL)(`embed --all goes through every page (${kind})`, () => {
    let engine: BrainEngine;
    beforeEach(async () => {
      engine = engines.find(e => e.kind === kind)!.engine;
      useModel(SMALL);
      onText = undefined;
      await engine.executeRaw('DELETE FROM pages');
      await engine.executeRaw("DELETE FROM op_checkpoints WHERE op = 'embed-all'");
      for (let n = 0; n < PAGES; n++) await write(engine, n, `body of ${note(n)}`);
      reset();
    });

    test('one run embeds every page once, however many one listing returns', async () => {
      const result = await embedAll(engine);
      expect({ embedded: result.embedded, failures: result.failures, sent: sent.length, pages: pagesSent() })
        .toEqual({ embedded: PAGES, failures: 0, sent: PAGES, pages: PAGES });
      expect(result.all_run).toEqual({ pages_done: PAGES, pages_left: 0, pages_left_out: {} });
      expect(await missing(engine)).toBe(0);
    });

    test('a finished run is not continued: the next one embeds every page again', async () => {
      await embedAll(engine);
      reset();
      expect((await embedAll(engine)).embedded).toBe(PAGES);
      expect(sent.length).toBe(PAGES);
    });

    test('a stopped run goes on with the pages it had not finished', async () => {
      await stoppedRun(engine, 8);
      const left = await missing(engine);
      expect(left).toBeGreaterThan(0);
      expect(left).toBeLessThan(PAGES);
      reset();
      const result = await embedAll(engine);
      expect({ sent: sent.length, failures: result.failures, left: await missing(engine) }).toEqual({ sent: left, failures: 0, left: 0 });
    });

    test('the price question says that the run continues, since when, what is left and how to start over', async () => {
      await stoppedRun(engine, 8);
      const left = await missing(engine);
      const [saved] = await engine.executeRaw<{ at: string }>("SELECT completed_keys->0->>'started_at' AS at FROM op_checkpoints WHERE op = 'embed-all'");
      const began = saved!.at.replace(/\.\d+/, '');
      const ask = (scope: { startOver?: boolean }) => requireEmbedBackfillConsent(engine, { command: 'embed', argv: ['gbrain', 'embed', '--all'], args: ['--all', '--non-interactive'], scope: { all: true, noImages: true, ...scope } })
        .then(() => 'approved without asking', (e: unknown) => JSON.stringify(e, Object.getOwnPropertyNames(e as object)));
      const asked = await ask({});
      expect(asked).toContain(`This command continues the embed --all run that began ${began}: ${PAGES - left} page(s) done, ${left} left (--start-over embeds every page again). Index ${left} text chunks`);
      const fresh = await ask({ startOver: true });
      expect(fresh).not.toContain('continues');
      expect(fresh).toContain(`${PAGES} text chunks`);
    });

    test('--start-over embeds every page again, and a retried job does not start over twice', async () => {
      await stoppedRun(engine, 8);
      const startOver = new Date(Date.now() + 1).toISOString();
      await Bun.sleep(5);
      reset();
      await stoppedRun(engine, 8, { startOver });
      const first = sent.length;
      reset();
      await embedAll(engine, { startOver });
      expect(first).toBeLessThan(PAGES);
      expect(sent.length).toBe(PAGES - first);
    });

    test('a page edited behind the walk is embedded with its new text, and only that page is sent twice', async () => {
      let edited = false;
      onText = async text => {
        if (edited || !text.includes('body of n-020')) return;
        edited = true;
        await write(engine, 1, 'body of n-001 after the edit');
      };
      const result = await embedAll(engine);
      expect({ failures: result.failures, sent: sent.length, left: await missing(engine) }).toEqual({ failures: 0, sent: PAGES + 1, left: 0 });
      expect(sent.at(-1)).toContain('after the edit');
    });

    test('a brain the old version cut off has no saved start, so --all takes every page and --stale only the rest', async () => {
      await engine.executeRaw(`UPDATE pages SET updated_at = now() - interval '1 day' * (100 - substring(slug from '[0-9]+$')::int)`);
      const newest = (await engine.listPages({ limit: LIST_LIMIT })).map(page => page.slug);
      await runEmbedCore(engine, { slugs: newest, quiet: true });
      expect(await missing(engine)).toBe(PAGES - LIST_LIMIT);
      reset();
      await runEmbedCore(engine, { stale: true, quiet: true });
      expect(sent.length).toBe(PAGES - LIST_LIMIT);
      reset();
      await embedAll(engine);
      expect(sent.length).toBe(PAGES);
    });

    test('another model starts a new run even when a stopped one is saved', async () => {
      await stoppedRun(engine, 8);
      useModel(LARGE);
      reset();
      const result = await embedAll(engine);
      expect({ sent: sent.length, failures: result.failures, done: result.all_run?.pages_done }).toEqual({ sent: PAGES, failures: 0, done: PAGES });
    });

    test('each --source keeps its own start', async () => {
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('team-a', 'team-a') ON CONFLICT DO NOTHING");
      for (let n = 0; n < 12; n++) await write(engine, 100 + n, `body of ${note(100 + n)}`, 'team-a');
      await stoppedRun(engine, 8, { sourceId: 'default' });
      reset();
      await embedAll(engine, { sourceId: 'team-a' });
      expect(sent.length).toBe(12);
      const left = await missing(engine);
      expect(left).toBeGreaterThan(0);
      reset();
      await embedAll(engine, { sourceId: 'default' });
      expect(sent.length).toBe(left);
      reset();
      await embedAll(engine);
      expect(sent.length).toBe(PAGES + 12);
    });

    test('of two runs at once, one embeds every page and the other says that it did nothing', async () => {
      const results = await Promise.all([embedAll(engine), embedAll(engine)]);
      const refused = results.filter(r => r.lock_skipped);
      expect(refused.length).toBe(1);
      expect(refused[0]!.failures).toBe(1);
      expect(refused[0]!.failure_samples.join()).toContain('another embedding run is active');
      expect({ sent: sent.length, left: await missing(engine) }).toEqual({ sent: PAGES, left: 0 });
    });

    test('pages an --stale run embeds in the meantime are not paid for again', async () => {
      let started = false;
      let stale: Promise<unknown> | undefined;
      onText = () => {
        if (started) return;
        started = true;
        stale = runEmbedCore(engine, { stale: true, quiet: true });
      };
      const result = await embedAll(engine);
      await stale;
      expect({ sent: sent.length, pages: pagesSent(), left: await missing(engine), failures: result.failures }).toEqual({ sent: PAGES, pages: PAGES, left: 0, failures: 0 });
    });

    test('a page that fails keeps the run from ending well, and the next run takes only that page', async () => {
      onText = text => { if (text.includes('body of n-007')) throw Object.assign(new Error('this text cannot be processed'), { status: 400 }); };
      const result = await embedAll(engine);
      expect(result.failures).toBeGreaterThan(0);
      expect(result.all_run).toMatchObject({ pages_done: PAGES - 1, pages_left: 1 });
      onText = undefined;
      reset();
      const next = await embedAll(engine);
      expect({ sent: sent.length, failures: next.failures, left: next.all_run?.pages_left }).toEqual({ sent: 1, failures: 0, left: 0 });
    });

    test('pages left out on purpose are counted by reason and do not fail the run', async () => {
      await engine.executeRaw(`UPDATE pages SET frontmatter = '{"embed_skip":{"reason":"oversized"}}' WHERE slug = 'notes/n-003'`);
      const result = await embedAll(engine);
      expect(result.failures).toBe(0);
      expect(result.all_run).toEqual({ pages_done: PAGES - 1, pages_left: 0, pages_left_out: { embed_skip: 1 } });
    });

    test('a background job that leaves pages behind fails, and its retry takes only those', async () => {
      const job = { id: 1, data: { all: true }, updateProgress: async () => {} } as never;
      onText = text => { if (text.includes('body of n-007')) throw Object.assign(new Error('this text cannot be processed'), { status: 400 }); };
      await expect(makeEmbedHandler(capped(engine))(job)).rejects.toThrow();
      onText = undefined;
      reset();
      await makeEmbedHandler(capped(engine))(job);
      expect(sent.length).toBe(1);
    });

    test('a dry run writes no saved start and calls no provider', async () => {
      const result = await embedAll(engine, { dryRun: true });
      expect({ would: result.would_embed, sent: sent.length }).toEqual({ would: PAGES, sent: 0 });
      expect(await engine.executeRaw("SELECT 1 FROM op_checkpoints WHERE op = 'embed-all'")).toEqual([]);
    });
  });
}
