import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runEmbedCore, type EmbedOpts } from '../src/commands/embed.ts';
import { run as embedCommand } from '../src/cli/commands/embed.ts';
import { currentExitCode, _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';
import { BudgetExhausted } from '../src/core/budget/budget-tracker.ts';
import { noteEmbedCostStop } from '../src/core/embed-cost-cap.ts';
import { embedAllClock, startEmbedAllMark } from '../src/core/engine-sql/embed-all-run.ts';
import { runJobsSubmit } from '../src/commands/jobs/submit.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { spendRefusal } from '../src/core/minions/spend-authorization.ts';
import { UnrecoverableError } from '../src/core/minions/errors.ts';
import { makeEmbedHandler } from '../src/core/minions/handlers/embed.ts';
import { planEmbedBackfill, requireEmbedBackfillConsent } from '../src/core/embed-consent.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { conversationPage } from './helpers/conversation-page.ts';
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
let width = 1536;

const useModel = (model: string) => configureGateway({ embedding_model: model, embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'sk-test-fake' } });

const provider = async ({ values }: { values: string[] }) => {
  for (const text of values) await onText?.(text);
  sent.push(...values);
  const vector = Array.from({ length: width }, () => 0.1);
  return { embeddings: values.map(() => vector), usage: { tokens: 0 } } as never;
};

beforeAll(async () => {
  useModel(SMALL);
  __setEmbedTransportForTests(provider);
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

const databaseUrl = (db: string): string => { const url = new URL(process.env.DATABASE_URL!); url.pathname = `/${db}`; return url.toString(); };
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

/** Run the real command and read its stdout and exit code. */
async function runCommand(engine: BrainEngine, args: string[]) {
  const out: string[] = [];
  const [write, log] = [process.stdout.write, console.log];
  process.stdout.write = ((chunk: string) => { out.push(String(chunk)); return true; }) as never;
  console.log = (...line: unknown[]) => { out.push(line.join(' ')); };
  _resetCliExitVerdictForTests();
  try { await embedCommand(capped(engine), args, { SELECTED_CONFIG_BY_ENGINE: new Map() } as never); return { code: currentExitCode() ?? 0, out: out.join('\n') }; }
  finally { process.stdout.write = write; console.log = log; _resetCliExitVerdictForTests(); process.exitCode = 0; }
}

for (const kind of ['pglite', 'postgres']) {
  describe.skipIf(kind === 'postgres' && !process.env.DATABASE_URL)(`embed --all goes through every page (${kind})`, () => {
    let engine: BrainEngine;
    beforeEach(async () => {
      engine = engines.find(e => e.kind === kind)!.engine;
      useModel(SMALL);
      onText = undefined;
      width = 1536;
      await engine.executeRaw('DELETE FROM pages');
      await engine.executeRaw("DELETE FROM op_checkpoints WHERE op = 'embed-all'");
      for (let n = 0; n < PAGES; n++) await write(engine, n, `body of ${note(n)}`);
      reset();
    });

    const queued = async (data: Record<string, unknown>) => {
      const { id } = await new MinionQueue(engine).add('embed', data);
      return { id, data, updateProgress: async () => {} } as never;
    };

    test('one run embeds every page once, however many one listing returns', async () => {
      const result = await embedAll(engine);
      expect({ embedded: result.embedded, failures: result.failures, sent: sent.length, pages: pagesSent() })
        .toEqual({ embedded: PAGES, failures: 0, sent: PAGES, pages: PAGES });
      expect(result.all_run).toEqual({ pages_done: PAGES, pages_left: 0, pages_left_out: {} });
      expect(await missing(engine)).toBe(0);
    });

    test('vectors of the wrong width stop the run after one request, and it goes on with every page once the provider is repaired', async () => {
      resetGateway();
      useModel(SMALL);
      __setEmbedTransportForTests(provider);
      width = 768;
      const stopped = await embedAll(engine);
      expect({ sent: sent.length, reason: stopped.reason, left: stopped.all_run?.pages_left, missing: await missing(engine) })
        .toEqual({ sent: 1, reason: 'wrong_width', left: PAGES, missing: PAGES });
      useModel(SMALL);
      await expect((async () => makeEmbedHandler(engine)(await queued({ all: true })))()).rejects.toBeInstanceOf(UnrecoverableError);
      expect(sent.length).toBe(2);
      width = 1536;
      useModel(SMALL);
      reset();
      const continued = await embedAll(engine, { allAsk: { continueRun: stopped.all_run!.continue_command!.split(' ').at(-1)! } });
      expect({ sent: sent.length, all_run: continued.all_run }).toEqual({ sent: PAGES, all_run: { pages_done: PAGES, pages_left: 0, pages_left_out: {} } });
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

    test('an approval for the rest of a run never pays for another run', async () => {
      await stoppedRun(engine, 8);
      const plan = await planEmbedBackfill(engine, { all: true, noImages: true });
      const allAsk = { askedAt: plan.asked_at, continueRun: plan.continue_run! };
      await embedAll(engine);
      reset();
      const finished = await embedAll(engine, { allAsk });
      expect({ failures: finished.failures, done: finished.all_run?.pages_done, sent: sent.length }).toEqual({ failures: 0, done: 0, sent: 0 });
      await stoppedRun(engine, 8);
      reset();
      await expect(embedAll(engine, { allAsk })).rejects.toThrow('was replaced or has expired');
      expect(sent.length).toBe(0);
    });

    test('the approved command names the run it continues', async () => {
      await stoppedRun(engine, 8);
      const left = await missing(engine);
      const refused = await runCommand(engine, ['--all', '--no-images', '--non-interactive', '--json']);
      expect(refused.code).toBe(3);
      const { argv } = (JSON.parse(refused.out) as { fix: { argv: string[] } }).fix;
      expect(argv.slice(0, 3)).toEqual(['gbrain', 'embed', '--continue-run']);
      expect(argv).toContain('--yes');
      reset();
      await runCommand(engine, ['--all', '--no-images', '--yes', '--', '--start-over']);
      expect(sent.length).toBe(left);
      reset();
      expect((await runCommand(engine, argv.slice(2))).code).toBe(0);
      expect(sent.length).toBe(0);
    });

    test('--start-over embeds every page again, once per request', async () => {
      await stoppedRun(engine, 8);
      const allAsk = { askedAt: await embedAllClock(engine), startOver: true };
      reset();
      await stoppedRun(engine, 8, { allAsk });
      const first = sent.length;
      reset();
      await embedAll(engine, { allAsk });
      expect(first).toBeLessThan(PAGES);
      expect(sent.length).toBe(PAGES - first);
      reset();
      await embedAll(engine, { allAsk });
      expect(sent.length).toBe(0);
    });

    test('a stop at the cost cap resumes without starting over', () => {
      const stop: Parameters<typeof noteEmbedCostStop>[0] = { embedded: 3 } as never;
      noteEmbedCostStop(stop, new BudgetExhausted('cap', { reason: 'cost', spent: 1, cap: 1 }), ['--all', '--start-over', '--max-usd', '1']);
      expect(stop.resume_command).toBe('gbrain embed --all');
    });

    test('a job stopped at its cost cap is resumed without starting over', async () => {
      const refusal = await spendRefusal(engine, { id: 1, name: 'embed' }, {
        version: 1, kind: 'authorized', group_id: 'embed-13396', command: 'embed', of: 1, cap_usd: 1, cap_source: 'user', via: 'max_usd',
        consented_effects: ['paid'], authorized_at: new Date().toISOString(), argv: ['gbrain', 'embed', '--all', '--start-over', '--background'],
      }, { kind: 'cost' });
      const text = JSON.stringify([refusal, refusal.message], (_, v) => v instanceof Error ? { ...v, message: v.message } : v);
      expect(text).toContain('--background');
      expect(text).not.toContain('--start-over');
    });

    test('jobs submit does not queue a restart that its price question leaves out', async () => {
      const exit = spyOn(process, 'exit').mockImplementation((code?: unknown) => { throw new Error(`exit ${code}`); });
      try {
        for (const extra of [{ startOver: new Date().toISOString() }, { startOver: true }, { continueRun: 'x' }, { allAskedAt: '2999-01-01T00:00:00Z' }]) {
          const args = ['submit', 'embed', '--params', JSON.stringify({ all: true, ...extra }), '--queue-only', '--yes'];
          await expect(runJobsSubmit({ args, engine, queue: new MinionQueue(engine) } as never)).rejects.toThrow('exit 1');
        }
      } finally { exit.mockRestore(); }
      expect(await engine.executeRaw("SELECT 1 FROM minion_jobs WHERE name = 'embed' AND data->>'startOver' IS NOT NULL AND created_at > now() - interval '1 second'")).toEqual([]);
    });

    test.skipIf(kind === 'pglite')('a queued --start-over from a computer whose clock is ahead restarts once', async () => {
      setSystemTime(new Date(Date.now() + 90_000));
      try { await embedCommand(capped(engine), ['--all', '--start-over', '--background', '--no-images', '--yes'], { SELECTED_CONFIG_BY_ENGINE: new Map() } as never); }
      finally { setSystemTime(); _resetCliExitVerdictForTests(); process.exitCode = 0; }
      const [row] = await engine.executeRaw<{ id: number; data: Record<string, unknown> }>("SELECT id, data FROM minion_jobs WHERE name = 'embed' ORDER BY id DESC LIMIT 1");
      expect(row!.data).toMatchObject({ all: false, stale: false, startOver: true });
      const job = { ...row!, updateProgress: async () => {} } as never;
      onText = text => { if (text.includes('body of n-007')) throw Object.assign(new Error('this text cannot be processed'), { status: 400 }); };
      await expect(makeEmbedHandler(capped(engine))(job)).rejects.toThrow();
      onText = undefined;
      reset();
      await makeEmbedHandler(capped(engine))(job);
      expect(sent.length).toBe(1);
    });

    test('the command a failed run prints goes on with that run and that source only', async () => {
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('team-a', 'team-a') ON CONFLICT DO NOTHING");
      await write(engine, 100, `body of ${note(100)}`, 'team-a');
      onText = text => { if (text.includes('body of n-007')) throw Object.assign(new Error('this text cannot be processed'), { status: 400 }); };
      const { all_run: run } = await embedAll(engine, { sourceId: 'default' });
      onText = undefined;
      reset();
      const args = run!.continue_command!.split(' ').slice(2);
      expect((await runCommand(engine, [...args, '--no-images', '--yes'])).code).toBe(0);
      expect(sent.map(text => /body of (\S+)/.exec(text)?.[1])).toEqual(['n-007']);
      reset();
      await runCommand(engine, [...args, '--no-images', '--yes']);
      expect(sent.length).toBe(0);
    });

    test('the resume command of a run stopped at its cap sends nothing when that run finished in the meantime', async () => {
      const stopped = await runCommand(engine, ['--all', '--start-over', '--no-images', '--max-usd', '0.000006']);
      const resume = /Resume, after the user approves more spend: gbrain embed (.*) --max-usd <usd>/.exec(stopped.out)![1]!;
      await embedAll(engine);
      reset();
      expect((await runCommand(engine, [...resume.split(' '), '--yes'])).code).toBe(0);
      expect(sent.length).toBe(0);
    });

    test('the resume command of a queued job names the run the job began', async () => {
      const producers = [['gbrain', 'embed', '--all', '--start-over', '--no-images', '--background'], ['gbrain', 'jobs', 'submit', 'embed', '--params', '{"all":true}']];
      for (const argv of producers) {
        const job = await queued({ all: true, sourceId: 'default' }) as unknown as { spend?: { record: { argv: string[] } } };
        job.spend = { record: { argv } };
        await makeEmbedHandler(capped(engine))(job as never);
        const [saved] = await engine.executeRaw<{ at: string }>("SELECT completed_keys->0->>'started_at' AS at FROM op_checkpoints WHERE op = 'embed-all' AND fingerprint = 'source:default'");
        const resumed = job.spend.record.argv;
        expect(resumed.slice(0, 5)).toEqual(['gbrain', 'embed', '--all', '--continue-run', saved!.at]);
        expect(resumed).toContain('--background');
        expect(resumed).not.toContain('--start-over');
        reset();
        await runCommand(engine, [...resumed.slice(2).filter(a => a !== '--background'), '--source', 'default', '--no-images', '--yes']);
        expect(sent.length).toBe(0);
      }
    });

    test('a large page is not paid for again when only its signature stamp is still missing', async () => {
      await engine.executeRaw('DELETE FROM pages');
      await importFromContent(engine, 'notes/large', conversationPage(1_200_000, { seed: 11 }), { noEmbed: true });
      await startEmbedAllMark(engine, 'every-source', { signature: `${SMALL}:1536`, column: 'embedding' });
      await runEmbedCore(engine, { stale: true, quiet: true });
      expect(sent.length).toBeGreaterThan(0);
      expect(await missing(engine)).toBe(0);
      await engine.executeRaw("UPDATE pages SET embedding_signature = NULL WHERE slug = 'notes/large'");
      reset();
      const result = await embedAll(engine);
      expect({ sent: sent.length, left: result.all_run?.pages_left }).toEqual({ sent: 0, left: 0 });
    }, 120_000);

    test('--continue-run without the start of a run is refused before anything is sent', async () => {
      for (const args of [['--all', '--no-images', '--yes', '--continue-run'], ['--continue-run', '--all', '--yes'], ['--stale', '--yes', '--continue-run', '2026-01-01T00:00:00.000000Z']]) {
        await expect(runCommand(engine, args)).rejects.toThrow('--continue-run goes with --all');
      }
      expect(sent.length).toBe(0);
    });

    test('a submitted job names the run it continues', async () => {
      const submitted = async (...extra: string[]) => {
        await runJobsSubmit({ args: ['submit', 'embed', '--params', '{"all":true}', '--queue-only', ...extra], engine, queue: new MinionQueue(engine) } as never);
        const [row] = await engine.executeRaw<{ data: Record<string, unknown>; spend_authorization: { cap_usd: number; cap_source: string; argv: string[] } | null }>("SELECT data, spend_authorization FROM minion_jobs WHERE name = 'embed' ORDER BY id DESC LIMIT 1");
        return row!;
      };
      await stoppedRun(engine, 8);
      const { continue_run: start } = await planEmbedBackfill(engine, { all: true, noImages: true });
      const job = await submitted('--max-usd', '1');
      expect(job.spend_authorization!.argv).toEqual(['gbrain', 'embed', '--continue-run', start!, '--all', '--background']);
      expect(job.data).toMatchObject({ all: false, stale: false, continueRun: start! });
    });

    test('a worker from before runs were saved refuses a job for one run instead of embedding every page', async () => {
      await stoppedRun(engine, 8);
      const { continue_run: continueRun } = await planEmbedBackfill(engine, { all: true, noImages: true });
      const data = { all: false, stale: false, continueRun };
      reset();
      // The older handler reads these fields only.
      await expect(runEmbedCore(engine, { all: !!data.all, stale: data.all ? false : data.stale !== false })).rejects.toThrow('No embed target');
      expect(sent.length).toBe(0);
      const left = await missing(engine);
      await makeEmbedHandler(capped(engine))(await queued(data));
      expect(sent.length).toBe(left);
    });

    test.skipIf(kind === 'pglite')('each finished --start-over job is followed by a new one, and a waiting one is reused', async () => {
      const submit = async () => Number(/job_id=(\d+)/.exec((await runCommand(engine, ['--all', '--start-over', '--background', '--no-images', '--yes'])).out)![1]);
      const ids: number[] = [];
      for (let n = 0; n < 3; n++) {
        ids.push(await submit());
        expect(await submit()).toBe(ids[n]!);
        await engine.executeRaw(`UPDATE minion_jobs SET status = 'completed', finished_at = now() WHERE id = ${ids[n]}`);
      }
      expect(new Set(ids).size).toBe(3);
    });

    test.skipIf(kind === 'pglite')('a job asked for before another run began is answered by that run, however late it is queued', async () => {
      const insert = MinionQueue.prototype.add;
      MinionQueue.prototype.add = async function (...args) { await embedAll(engine); return insert.apply(this, args); };
      try { await runCommand(engine, ['--all', '--background', '--no-images', '--batch-size', '77', '--yes']); }
      finally { MinionQueue.prototype.add = insert; }
      const [row] = await engine.executeRaw<{ id: number; data: Record<string, unknown> }>("SELECT id, data FROM minion_jobs WHERE name = 'embed' ORDER BY id DESC LIMIT 1");
      expect(sent.length).toBe(PAGES);
      reset();
      await makeEmbedHandler(capped(engine))({ ...row!, updateProgress: async () => {} } as never);
      expect(sent.length).toBe(0);
    });

    test('a vector column that changes just before a large page is sent stops the run unpaid', async () => {
      await engine.executeRaw('DELETE FROM pages');
      await importFromContent(engine, 'notes/large', conversationPage(1_200_000, { seed: 11 }), { noEmbed: true });
      await engine.executeRaw('ALTER TABLE content_chunks ADD COLUMN IF NOT EXISTS embedding_two vector(1536)');
      await engine.setConfig('embedding_columns', JSON.stringify({ embedding_two: { provider: SMALL, dimensions: 1536, type: 'vector' } }));
      const lateSwitch = new Proxy(engine, {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          if (key === 'executeRaw') return async (sql: string, params?: unknown[]) => {
            const rows = await target.executeRaw(sql, params);
            if (/FROM content_chunks/.test(sql) && /chunk_source/.test(sql) && /ORDER BY/.test(sql)) await target.setConfig('search_embedding_column', 'embedding_two');
            return rows;
          };
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      try {
        const result = await embedAll(lateSwitch);
        expect({ sent: sent.length, moved: result.all_run?.column_moved_to }).toEqual({ sent: 0, moved: 'embedding_two' });
      } finally { await engine.executeRaw("DELETE FROM config WHERE key IN ('embedding_columns', 'search_embedding_column')"); }
    }, 120_000);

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

    test('a background job that leaves pages behind fails for good, and running it again takes only those', async () => {
      const job = await queued({ all: true });
      onText = text => { if (text.includes('body of n-007')) throw Object.assign(new Error('this text cannot be processed'), { status: 400 }); };
      await expect(makeEmbedHandler(capped(engine))(job)).rejects.toBeInstanceOf(UnrecoverableError);
      onText = undefined;
      reset();
      await makeEmbedHandler(capped(engine))(job);
      expect(sent.length).toBe(1);
    });

    test('a job that is repeated after its work was done sends nothing, and a new job embeds every page', async () => {
      const handler = makeEmbedHandler(capped(engine));
      for (const data of [{ all: true }, { all: true, startOver: true }]) {
        const job = await queued(data);
        reset();
        await handler(job);
        expect(sent.length).toBe(PAGES);
        await handler(job);
        expect(sent.length).toBe(PAGES);
      }
    });

    test('a job for the rest of a run sends nothing when that run finished while it waited', async () => {
      await stoppedRun(engine, 8);
      const plan = await planEmbedBackfill(engine, { all: true, noImages: true });
      const job = await queued({ all: false, stale: false, continueRun: plan.continue_run });
      await embedAll(engine);
      reset();
      await makeEmbedHandler(capped(engine))(job);
      expect(sent.length).toBe(0);
    });

    test('finished pages count as finished under every date style and time zone', async () => {
      const db = kind === 'postgres' ? (await engine.executeRaw<{ db: string }>('SELECT current_database() AS db'))[0]!.db : null;
      const settings = ["DateStyle TO 'SQL, MDY'", "TimeZone TO 'Asia/Shanghai'"];
      if (db) for (const s of settings) await engine.executeRaw(`ALTER DATABASE "${db}" SET ${s}`);
      const own = db ? new PostgresEngine() : engine;
      try {
        if (db) await own.connect({ database_url: databaseUrl(db) });
        else for (const s of settings) await engine.executeRaw(`SET ${s}`);
        const result = await embedAll(own);
        expect(result.all_run).toMatchObject({ pages_done: PAGES, pages_left: 0 });
      } finally {
        if (db) { await own.disconnect(); await engine.executeRaw(`ALTER DATABASE "${db}" RESET ALL`); }
        else { await engine.executeRaw('RESET DateStyle'); await engine.executeRaw('RESET TimeZone'); }
      }
    });

    test('a vector column that changes during the run stops it before more is paid', async () => {
      await engine.executeRaw('ALTER TABLE content_chunks ADD COLUMN IF NOT EXISTS embedding_two vector(1536)');
      await engine.setConfig('embedding_columns', JSON.stringify({ embedding_two: { provider: SMALL, dimensions: 1536, type: 'vector' } }));
      try {
        onText = async () => { if (sent.length >= 2) await engine.setConfig('search_embedding_column', 'embedding_two'); };
        const result = await embedAll(engine);
        expect(result.failures).toBeGreaterThan(0);
        expect(result.all_run?.column_moved_to).toBe('embedding_two');
        expect(sent.length).toBeLessThan(PAGES);
        onText = undefined;
      } finally { await engine.executeRaw("DELETE FROM config WHERE key IN ('embedding_columns', 'search_embedding_column')"); }
    });

    test('a vector column the model does not fit is refused before anything is sent', async () => {
      await engine.executeRaw('ALTER TABLE content_chunks ADD COLUMN IF NOT EXISTS embedding_small vector(1024)');
      await engine.setConfig('embedding_columns', JSON.stringify({ embedding_small: { provider: SMALL, dimensions: 1024, type: 'vector' } }));
      await engine.setConfig('search_embedding_column', 'embedding_small');
      try {
        await expect(makeEmbedHandler(capped(engine))(await queued({ all: true }))).rejects.toBeInstanceOf(UnrecoverableError);
        expect(sent.length).toBe(0);
      } finally { await engine.executeRaw("DELETE FROM config WHERE key IN ('embedding_columns', 'search_embedding_column')"); }
    });

    test('an empty --source counts, prices and embeds every source', async () => {
      await stoppedRun(engine, 8, { sourceId: '' });
      const left = await missing(engine);
      const plan = await planEmbedBackfill(engine, { all: true, noImages: true, sourceId: '' });
      expect(plan.work).toContain(`${left} text chunks`);
      reset();
      const result = await embedAll(engine, { sourceId: '' });
      expect({ sent: sent.length, left: result.all_run?.pages_left }).toEqual({ sent: left, left: 0 });
    });

    test('a run that meets an archived source keeps its finished pages', async () => {
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('team-b', 'team-b') ON CONFLICT DO NOTHING");
      await write(engine, 200, 'body of n-200', 'team-b');
      await engine.executeRaw("UPDATE sources SET archived = true WHERE id = 'team-b'");
      try {
        const result = await embedAll(engine);
        expect(result.all_run).toMatchObject({ pages_done: PAGES, pages_left: 0, pages_left_out: { archived: 1 } });
        reset();
        await embedAll(engine);
        expect(sent.length).toBe(0);
      } finally { await engine.executeRaw("UPDATE sources SET archived = false WHERE id = 'team-b'"); }
    });

    test('a dry run works on an engine without raw SQL', async () => {
      const typed = new Proxy(engine, {
        get(target, key) {
          if (key === 'capabilities') return { has: (name: string) => name !== 'raw_sql' && target.capabilities.has(name as never) };
          if (key === 'executeRaw') return async () => { throw new Error('raw SQL is not supported'); };
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      expect((await embedAll(typed, { dryRun: true })).would_embed).toBe(PAGES);
    });

    test('a dry run writes no saved start and calls no provider', async () => {
      const result = await embedAll(engine, { dryRun: true });
      expect({ would: result.would_embed, sent: sent.length }).toEqual({ would: PAGES, sent: 0 });
      expect(await engine.executeRaw("SELECT 1 FROM op_checkpoints WHERE op = 'embed-all'")).toEqual([]);
    });
  });
}
