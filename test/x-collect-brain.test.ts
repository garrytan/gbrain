/**
 * X's own posts and mentions in a real brain, with and without the write journal: `src/core/x/` through `gbrain sync`.
 * PGLite here; Postgres through test/e2e/x-collect-postgres.test.ts.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { printSyncResult } from '../src/commands/sync/report.ts';
import { runCollectorAdd } from '../src/commands/sources-add-collector.ts';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { runCollectorSync } from '../src/core/connectors/collector-sync.ts';
import { BrainCollectorStore } from '../src/core/connectors/saving-brain.ts';
import type { Collector, CollectorSource } from '../src/core/connectors/saving.ts';
import { discoverExtractablePages } from '../src/core/cycle/extract-atoms.ts';
import { runPhaseProposeTakes } from '../src/core/cycle/propose-takes.ts';
import { readFactsEmbeddingDim } from '../src/core/embedding-dim-check.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { getFactsQueue } from '../src/core/facts/queue.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import { activatePersistence } from '../src/core/persistence/activation.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { connectorStatusLines, readConnectorSourceStatuses } from '../src/core/persistence/connector-status.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { xCollector } from '../src/core/x/index.ts';
import { XUsage } from '../src/core/x/usage.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { options, settleConnectorWrites } from './helpers/connector-fixture.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { waitFor } from './helpers/wait-for.ts';
import { xFetch, xPost, type FakePost, type FakeX } from './helpers/x-fixture.ts';

const HOUR = 3_600_000;
const MODEL = 'anthropic:claude-haiku-4-5';
const DAY = 24 * HOUR;
const T = (iso: string) => Date.parse(iso);
const ALICE = '200';
const many = (n: number, from: number, step: number, author: string, text: string): FakePost[] => Array.from({ length: n }, (_, i) => xPost(from - i * step, author, `${text} ${i}`));

for (const backend of testBackends()) for (const managed of [false, true]) {
  let engine: BrainEngine;
  let home: string;
  let close = async () => {};
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-x-'));
    if (backend === 'pglite') engine = await connectTemplateBrain(join(home, 'database'));
    else ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    if (managed) { await registerLocalWriter(engine, 'cli'); await activatePersistence(engine, { confirmQuiesced: true }); }
  }, 120_000);
  afterAll(async () => {
    await disposePersistenceConsumer(engine);
    await engine.disconnect();
    await close();
    rmSync(home, { recursive: true, force: true });
  });

  describe(`X in a brain: ${backend}, ${managed ? 'with' : 'without'} the write journal`, () => {
    let accounts = 100;
    const world = async (more: Partial<FakeX> = {}) => {
      const owner = String(++accounts);
      const fake: FakeX = { users: { [owner]: { name: 'Olive Example', username: 'olive_example' }, [ALICE]: { name: 'Alice Example', username: 'alice_example' } }, posts: [], calls: [], ...more };
      const clock = { now: T('2026-06-15T12:00:00Z') };
      const store = new BrainCollectorStore(engine, options);
      const usage = () => new XUsage({ path: join(home, owner, 'x-usage.json'), now: () => clock.now });
      const deps = () => ({ token: ['synthetic', 'app', 'key'].join('-'), usage: usage(), fetchImpl: xFetch(fake), minDelayMs: 0, sleep: async () => {}, now: () => clock.now });
      const collectors = { x: { everyMinutes: 30, load: async (): Promise<Collector> => ({ service: 'x', collect: run => xCollector.collect(run, deps()), setup: { flags: xCollector.setup.flags, spec: flags => xCollector.setup.spec(flags, deps()), added: (flags, source) => xCollector.setup.added(flags, source, deps()) } }) } };
      const addAs = async (id: string, ...args: string[]) => {
        let said = '';
        await runCollectorAdd('x', ['add', id, '--kind', 'x', '--account', 'olive_example', ...args], { engine: 'postgres', database_url: 'postgresql://unused' }, async () => engine, collectors, async text => { said += text; });
        return said;
      };
      const add = (...args: string[]) => addAs(`x-${owner}`, ...args);
      await add('--timezone', 'UTC');
      const source: CollectorSource = (await store.sources('x')).find(({ account }) => account.id === owner)!;
      const at = (kind: string, day: string) => `x/${owner}/${kind}/${day}`;
      return {
        owner, fake, clock, usage, at, add, addAs, source,
        status: () => store.status(source),
        /** As `gbrain sources status` shows it. */
        shown: async () => connectorStatusLines(source.id, (await readConnectorSourceStatuses(engine, [source.id])).get(source.id)!).join('\n'),
        sync: async (more: Record<string, unknown> = {}) => {
          const [{ config }] = await engine.executeRaw<{ config: Record<string, unknown> }>('SELECT config FROM sources WHERE id=$1', [source.id]) as [{ config: Record<string, unknown> }];
          return runCollectorSync(engine, source.id, config, { ...options, sourceId: source.id, ...more }, collectors);
        },
        pages: async () => Object.fromEntries((await engine.executeRaw<{ slug: string; text: string; visibility: string }>("SELECT slug, compiled_truth || coalesce(timeline, '') AS text, frontmatter->>'visibility' AS visibility FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY slug", [source.id])).map(page => [page.slug, page])),
        read: async (slug: string, remote: boolean) => (await dispatchToolCall(engine, 'get_page', { slug, source_id: source.id }, { remote, sourceId: source.id })).content.map(part => part.text).join(''),
        write: (slug: string, content: string, more: Record<string, unknown> = {}) => submitPageMutation({ engine, sourceId: source.id, config: { engine: engine.kind }, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as never, { operation: 'put_page', params: { slug, content, ...more } } as never),
      };
    };

    test('posts and mentions come in for the owner alone, and what goes at X goes here', async () => {
      const w = await world();
      const gone = xPost(T('2026-06-14T12:00:00Z'), ALICE, 'Meet at the harbour, @olive_example');
      w.fake.posts.push(xPost(T('2026-06-14T10:00:00Z'), w.owner, 'The ledger is open'), gone);
      expect(await w.sync()).toMatchObject({ status: 'synced', added: 2, deleted: 0 });
      const [mentions, posts] = [w.at('mentions', '2026-06-14'), w.at('posts', '2026-06-14')];
      const first = await w.pages();
      expect(Object.keys(first)).toEqual([mentions, posts]);
      expect(Object.values(first).map(page => page.visibility)).toEqual(['private', 'private']);
      for (const [slug, text] of [[mentions, 'harbour'], [posts, 'ledger is open']] as const) {
        expect(await w.read(slug, false)).toContain(text);
        expect(await w.read(slug, true)).not.toContain(text);
      }

      w.clock.now += HOUR / 2;
      expect(await w.sync()).toMatchObject({ status: 'up_to_date', added: 0, modified: 0, deleted: 0 });
      expect(await w.sync({ full: true })).toMatchObject({ status: 'up_to_date' });
      expect(await w.pages()).toEqual(first);

      w.fake.posts.splice(w.fake.posts.indexOf(gone), 1);
      w.clock.now += DAY;
      expect(await w.sync()).toMatchObject({ status: 'synced', added: 0, modified: 0, deleted: 1 });
      expect(Object.keys(await w.pages())).toEqual([posts]);
      expect(await w.read(mentions, false)).not.toContain('harbour');
    });

    test('what its author deleted goes when it stood beside another post, and when everything was read again before', async () => {
      const w = await world();
      const quoted = xPost(T('2026-06-14T09:00:00Z'), ALICE, 'Down at the harbour');
      const mention = xPost(T('2026-06-13T12:00:00Z'), ALICE, 'The lighthouse, @olive_example');
      const old = xPost(T('2026-03-01T12:00:00Z'), ALICE, 'The pier, @olive_example');
      const own = xPost(T('2026-06-14T10:00:00Z'), w.owner, 'Look at this', { refs: [{ type: 'quoted', id: quoted.id }] });
      w.fake.posts.push(own, quoted, mention, old);
      expect(await w.sync()).toMatchObject({ status: 'synced', added: 3 });
      const posts = w.at('posts', '2026-06-14');
      expect(await w.read(posts, false)).toContain('harbour');
      w.fake.posts = [own, quoted];
      w.clock.now += HOUR;
      expect(await w.sync({ full: true })).toMatchObject({ deleted: 2 });
      expect(Object.keys(await w.pages())).toEqual([posts]);
      w.fake.posts = [own];
      w.clock.now += DAY;
      expect(await w.sync()).toMatchObject({ status: 'synced', modified: 1 });
      for (const remote of [false, true]) expect(await w.read(posts, remote)).not.toContain('harbour');
      expect(await w.read(posts, false)).toContain('Look at this');
    });

    test('the owner adds an account and later changes one setting and the limit', async () => {
      const w = await world();
      expect(w.source).toMatchObject({ id: `x-${w.owner}`, account: { service: 'x', id: w.owner, label: '@olive_example' }, ownerOnly: true, settings: { timezone: 'UTC' } });
      expect(w.usage().report().limit).toBeNull();
      expect(await w.add('--start', '2026-01-01', '--limit-usd', '50')).toContain('has the new settings');
      const config = (await engine.executeRaw<{ config: Record<string, unknown> }>('SELECT config FROM sources WHERE id=$1', [w.source.id]))[0]!.config;
      expect(config).toMatchObject({ kind: 'collector', service: 'x', owner_only: true, settings: { timezone: 'UTC', start: '2026-01-01' } });
      expect(w.usage().report().limit).toBe(50);
      // A dry run and a refused command leave the limit as it is.
      expect(await w.add('--limit-usd', 'none', '--dry-run')).toContain('Nothing was made');
      await expect(w.addAs('x-second', '--limit-usd', '7')).rejects.toThrow();
      expect(w.usage().report().limit).toBe(50);
      const said = await w.add('--limit-usd', '60');
      expect(said).toContain('$60 a month');
      expect(said).not.toContain('with these settings');
      expect(w.usage().report().limit).toBe(60);
      w.fake.posts.push(xPost(T('2026-02-01T10:00:00Z'), w.owner, 'In winter'));
      expect(await w.sync()).toMatchObject({ status: 'synced', added: 1 });
    });

    test('a page somebody wrote where a day belongs is left alone, and the other days come in', async () => {
      const w = await world();
      const taken = w.at('posts', '2026-06-14');
      await w.write(taken, '---\ntype: note\ntitle: Mine\n---\n\nMy own notes of that day.\n');
      w.fake.posts.push(xPost(T('2026-06-14T10:00:00Z'), w.owner, 'Sunday'), xPost(T('2026-06-15T10:00:00Z'), w.owner, 'Monday'));
      expect(await w.sync()).toMatchObject({ status: 'partial', added: 1, failedFiles: 1 });
      const pages = await w.pages();
      expect(pages[taken]!.text).toContain('My own notes of that day.');
      expect(pages[taken]!.text).not.toContain('Sunday');
      expect(pages[w.at('posts', '2026-06-15')]!.text).toContain('Monday');
      expect((await w.status()).lastRun).toMatchObject({ refused: 1, aside: 1, stopped: null });
      expect(await w.shown()).toMatch(/1 page\(s\) saved[^]*1 item\(s\) missing, asked for again later:\n +posts\/2026-06-14: \S/);
      w.clock.now += HOUR / 2;
      await w.sync();
      expect((await w.pages())[taken]!.text).toContain('My own notes of that day.');
    });

    test('the first run says beforehand what it reads, and later runs do not', async () => {
      const w = await world();
      w.fake.posts.push(xPost(T('2026-06-15T10:00:00Z'), w.owner, 'Monday'));
      const readBefore: number[] = [];
      const said = spyOn(process.stderr, 'write').mockImplementation(text => { if (String(text).includes('this run reads the newest 3,200 posts')) readBefore.push(w.usage().report().collect.posts); return true; });
      try {
        await w.sync();
        expect(readBefore).toEqual([0]);
        w.clock.now += HOUR;
        await w.sync();
        expect(readBefore).toEqual([0]);
        await w.sync({ full: true });
        expect(readBefore).toHaveLength(2);
      } finally { said.mockRestore(); }
    });

    test('a run the limit ends goes on next month and reads nothing twice', async () => {
      const w = await world();
      w.fake.posts.push(...many(450, T('2026-06-15T11:00:00Z'), 6 * HOUR, w.owner, 'Post'));
      w.usage().setLimit(1.2);
      const said = spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        const result = await w.sync();
        expect(result).toMatchObject({ status: 'partial', stopped_on: 'usage_limit' });
        expect(result.reason).toBeUndefined();
        const lines: string[] = [];
        printSyncResult(result, { write: (line: string) => { lines.push(line); } } as never);
        expect(lines.join('\n')).toContain('a limit ended the run');
        expect(lines.join('\n')).not.toContain('timeout');
        expect(said.mock.calls.join('\n')).toMatch(/the run ended early: .*limit/);
      } finally { said.mockRestore(); }
      expect((await w.status()).lastRun?.stopped).toMatchObject({ reason: 'run_limit', message: expect.stringContaining('limit') });
      expect(await w.shown()).toMatch(/it ended early: .*limit/);
      const before = Object.keys(await w.pages()).length;
      expect(before).toBeGreaterThan(20);
      expect(before).toBeLessThan(113);
      w.clock.now = T('2026-07-01T12:00:00Z');
      w.usage().setLimit(null);
      await w.sync();
      const text = Object.values(await w.pages()).map(page => page.text).join('\n');
      expect(new Set(text.match(/Post \d+$/gm)).size).toBe(450);
      expect(text.match(/Post \d+$/gm)).toHaveLength(450);
      expect((await w.status()).lastRun).toMatchObject({ aside: 0, stopped: null });
      expect(await w.shown()).not.toMatch(/missing|ended early|upgrade/);
    }, 120_000);

    test('what somebody wrote on a page stays when the last post of the day goes', async () => {
      const w = await world();
      const regret = xPost(T('2026-06-13T10:00:00Z'), w.owner, 'Regret');
      const day = many(620, T('2026-06-14T23:00:00Z'), 60_000, w.owner, 'Post');
      w.fake.posts.push(regret, xPost(T('2026-06-12T10:00:00Z'), w.owner, 'Forgotten'), xPost(T('2026-06-11T10:00:00Z'), w.owner, 'Dated'), ...day);
      await w.sync();
      const [dated, alone, second, plain] = [w.at('posts', '2026-06-11'), w.at('posts', '2026-06-13'), w.at('posts', '2026-06-14-part-2'), w.at('posts', '2026-06-12')];
      const note = async (slug: string, text: string) => {
        const { page, revision } = (await engine.readPageSnapshot(slug, { sourceId: w.source.id }))!;
        await w.write(slug, serializePageToMarkdown({ ...page, compiled_truth: `${page.compiled_truth}\n\n${text}` }, await engine.getTags(slug, { sourceId: w.source.id })), { expected_revision: revision });
      };
      await note(alone, 'I took this back after the call.');
      await note(second, 'The long evening begins here.');
      await note(dated, '<!-- timeline -->\n\n- **2026-06-11** | Called Alice about it');
      w.fake.posts = day.slice(200);
      w.clock.now += DAY;
      expect(await w.sync()).toMatchObject({ deleted: 1 });
      for (let i = 0; i < 2; i++) {
        const pages = await w.pages();
        expect(Object.keys(pages).sort()).toEqual([dated, alone, w.at('posts', '2026-06-14'), second].sort());
        expect(pages[dated]!.text).toContain('Called Alice about it');
        expect(pages[dated]!.text).not.toContain('Dated');
        expect(pages[plain]).toBeUndefined();
        expect(pages[alone]!.text).toContain('I took this back after the call.');
        expect(pages[alone]!.text).not.toContain('Regret');
        expect(pages[second]!.text).toContain('The long evening begins here.');
        expect(pages[second]!.text).not.toMatch(/Post \d+/);
        expect(pages[alone]!.visibility).toBe('private');
        // Nothing new, and the same after everything is read again.
        w.clock.now += DAY;
        expect(await w.sync({ full: i === 1 })).toMatchObject({ deleted: 0 });
      }
      // The day grows again, and the part takes its posts beside the note.
      w.fake.posts.push(...many(200, T('2026-06-14T23:30:00Z'), 1_000, w.owner, 'Again'));
      w.clock.now += HOUR;
      await w.sync({ full: true });
      const grown = (await w.pages())[second]!.text;
      expect(grown).toContain('The long evening begins here.');
      expect(grown).toMatch(/(?:Post|Again) \d+/);
    }, 120_000);

    test('a day of several pages becomes one again, and --full keeps what the timeline no longer gives whole', async () => {
      const w = await world({ reach: { tweets: 2100, mentions: 800 } });
      w.fake.posts.push(...many(620, T('2026-06-14T23:00:00Z'), 60_000, w.owner, 'Post'));
      await w.sync();
      expect(Object.keys(await w.pages())).toEqual([w.at('posts', '2026-06-14'), w.at('posts', '2026-06-14-part-2')]);
      w.fake.posts.splice(0, 200);
      w.clock.now += DAY;
      expect(await w.sync()).toMatchObject({ modified: 1, deleted: 1 });
      const whole = await w.pages();
      expect(Object.keys(whole)).toEqual([w.at('posts', '2026-06-14')]);
      w.fake.posts.push(...many(1900, w.clock.now - HOUR, 30_000, w.owner, 'New'));
      await w.sync();
      await w.sync({ full: true });
      expect((await w.pages())[w.at('posts', '2026-06-14')]).toEqual(whole[w.at('posts', '2026-06-14')]!);
    }, 120_000);

    test('new likes and views withdraw no facts and bring no model to the page again, a new post does', async () => {
      const w = await world();
      const claim = (n: number) => `Acme Example approved purchase order ${n} for the harbour office.`;
      const post = (n: number) => xPost(T('2026-06-15T08:00:00Z') + n * HOUR / 2, w.owner, `${claim(n)}${' It was read out at the meeting.'.repeat(12)}`, { numbers: { reply_count: 1, like_count: 1, impression_count: 900 } });
      w.fake.posts.push(post(1), post(2));
      const asked: string[] = [];
      await engine.setConfig('facts.extraction_model', MODEL);
      configureGateway({ embedding_disabled: true, embedding_dimensions: (await readFactsEmbeddingDim(engine)).dims, env: { ANTHROPIC_API_KEY: 'synthetic' } } as never);
      __setChatTransportForTests((async (request: { messages: unknown }) => {
        const seen = JSON.stringify(request.messages);
        asked.push(seen);
        const facts = [1, 2, 3].map(claim).filter(text => seen.includes(text)).map(fact => ({ fact, kind: 'fact', entity: null, confidence: 0.9, notability: 'high' }));
        return { text: JSON.stringify({ facts }), blocks: [], stopReason: 'end', model: MODEL, providerId: 'anthropic', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } };
      }) as never);
      const live = () => engine.executeRaw<{ id: number; fact: string }>('SELECT id::int AS id, fact FROM facts WHERE source_id=$1 AND expired_at IS NULL ORDER BY fact', [w.source.id]);
      const read = async () => {
        if (managed) await settleConnectorWrites(engine, w.source.id); else await getFactsQueue().drainPending({ timeout: 60_000 });
        await waitFor(async () => (await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE source_id=$1 AND kind='facts-backstop' AND state IN ('queued','running')", [w.source.id])).length === 0, { timeoutMs: 30_000 });
        for (const job of await engine.executeRaw<{ id: number; data: Record<string, unknown> }>("SELECT id, data FROM minion_jobs WHERE name='facts-absorb' AND data->>'sourceId'=$1 AND status='waiting' ORDER BY id", [w.source.id])) {
          await makeFactsAbsorbHandler(engine)({ id: job.id, name: 'facts-absorb', data: job.data, signal: new AbortController().signal } as never);
          await engine.executeRaw("UPDATE minion_jobs SET status='completed' WHERE id=$1", [job.id]);
        }
      };
      const nextDay = async (day: number) => {
        w.clock.now += DAY;
        for (const p of w.fake.posts) p.numbers = { reply_count: 1 + day, like_count: 1000 * day, impression_count: 90_000 * day };
        expect(await w.sync({ noExtract: false })).toMatchObject({ status: 'synced', modified: 1 });
        expect((await w.pages())[w.at('posts', '2026-06-15')]!.text).toContain(`${(90_000 * day).toLocaleString('en-US')} views`);
      };
      try {
        await w.sync({ noExtract: false });
        await read();
        const first = await live();
        expect(first.map(f => f.fact)).toEqual([claim(1), claim(2)]);
        const calls = asked.length;
        for (const day of [1, 2]) {
          await nextDay(day);
          expect(await live()).toEqual(first);
          await read();
          expect(await live()).toEqual(first);
          expect(asked).toHaveLength(calls);
        }
        w.fake.posts.push(post(3));
        await nextDay(3);
        await read();
        expect((await live()).map(f => f.fact)).toEqual([claim(1), claim(2), claim(3)]);
        expect(asked.length).toBeGreaterThan(calls);
        expect(asked.join('\n')).not.toMatch(/\d views/);
        expect(await discoverExtractablePages(engine, w.source.id)).toEqual([]);
      } finally { __setChatTransportForTests(null); resetGateway(); }
    }, 120_000);

    test('new likes and views bring no second look for opinions and keep the waiting one, a new post does', async () => {
      const w = await world();
      const post = (n: number) => xPost(T('2026-06-15T08:00:00Z') + n * HOUR, w.owner, `I bet Acme Example opens harbour office ${n} this year.`, { numbers: { reply_count: 1, like_count: 1, impression_count: 900 } });
      w.fake.posts.push(post(1), post(2));
      let asked = 0;
      const night = async () => {
        await runPhaseProposeTakes({ engine, config: {}, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false, sourceId: w.source.id } as never,
          { extractor: async () => { asked++; return [{ claim_text: `Acme Example opens an office, reading ${asked}`, kind: 'bet', holder: 'world', weight: 0.7 }]; } });
        return engine.executeRaw<{ claim_text: string; status: string }>('SELECT claim_text, status FROM take_proposals WHERE source_id=$1 ORDER BY id', [w.source.id]);
      };
      await w.sync();
      const first = await night();
      expect(first).toEqual([{ claim_text: 'Acme Example opens an office, reading 1', status: 'pending' }]);
      for (const day of [1, 2]) {
        w.clock.now += DAY;
        for (const p of w.fake.posts) p.numbers = { reply_count: 1 + day, like_count: 1000 * day, impression_count: 90_000 * day };
        expect(await w.sync()).toMatchObject({ status: 'synced', modified: 1 });
        expect(await night()).toEqual(first);
        expect(asked).toBe(1);
      }
      w.fake.posts.push(post(3));
      w.clock.now += DAY;
      expect(await w.sync()).toMatchObject({ status: 'synced', modified: 1 });
      expect((await night()).map(p => p.status)).toEqual(['superseded', 'pending']);
      expect(asked).toBe(2);
    }, 120_000);
  });
}
