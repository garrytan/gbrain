/**
 * Background jobs that said yes and did less: the facts job doctor recommends named no source and always failed; a second
 * `skillopt --background` and a second `connectors sync --background` were handed the first one's job; an embed job for named
 * pages completed when nothing was embedded; the prewarm loaded an index searches are told not to use.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runConnectorSyncCmd } from '../src/commands/connectors/sync.ts';
import { computeConversationFactsBacklogCheck } from '../src/commands/doctor.ts';
import { runExtractConversationFacts } from '../src/commands/extract-conversation-facts.ts';
import { runSkillOptCommand } from '../src/commands/skillopt.ts';
import { __setChatTransportForTests, __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { UnrecoverableError } from '../src/core/minions/errors.ts';
import { makeEmbedHandler } from '../src/core/minions/handlers/embed.ts';
import { makeExtractConversationFactsHandler } from '../src/core/minions/handlers/extract-conversation-facts.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const DIMS = 1536;
const job = (data: Record<string, unknown>) => ({
  id: 1, name: 'job', data, attempts_made: 0, signal: new AbortController().signal, shutdownSignal: new AbortController().signal,
  deadlineAtMs: null, updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {}, isActive: async () => true, readInbox: async () => [],
}) as unknown as MinionJobContext;

for (const backend of testBackends()) {
  describe(`background jobs do what was asked [${backend}]`, () => {
    let engine: BrainEngine, close: () => Promise<void>, queue: MinionQueue, dir: string;
    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), 'gbrain-bg-'));
      ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
      queue = new MinionQueue(engine);
      configureGateway({
        embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: DIMS, chat_model: 'anthropic:claude-sonnet-4-6',
        env: { ...process.env, OPENAI_API_KEY: 'sk-test-fake', ANTHROPIC_API_KEY: 'sk-test-fake' },
      });
    }, 120_000);
    afterAll(async () => {
      __setChatTransportForTests(null); __setEmbedTransportForTests(null); resetGateway();
      await close?.(); rmSync(dir, { recursive: true, force: true });
    });
    beforeEach(async () => {
      __setChatTransportForTests(null); __setEmbedTransportForTests(null);
      await engine.executeRaw('DELETE FROM minion_jobs');
      await engine.executeRaw('DELETE FROM facts');
      await engine.executeRaw('DELETE FROM pages');
    });

    const quiet = async (run: () => Promise<unknown>) => {
      const spies = [spyOn(process.stdout, 'write').mockImplementation((() => true) as never), spyOn(process.stderr, 'write').mockImplementation((() => true) as never),
        spyOn(console, 'log').mockImplementation(() => {}), spyOn(console, 'error').mockImplementation(() => {}),
        spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never)];
      try { await run().catch(e => { if ((e as Error).message !== 'exit') throw e; }); } finally { spies.forEach(s => s.mockRestore()); }
    };
    const jobs = async () => (await engine.executeRaw<{ id: number; status: string; data: Record<string, unknown> }>('SELECT id, status, data FROM minion_jobs ORDER BY id'))
      .map(row => ({ ...row, data: typeof row.data === 'string' ? JSON.parse(row.data) : row.data }));
    const finish = async (name: string) => { const claimed = await queue.claim('tok', 30_000, 'default', [name]); await queue.completeJob(claimed!.id, 'tok'); };

    const conversation = (slug: string, sourceId: string) => engine.putPage(slug, {
      type: 'conversation', title: slug, frontmatter: { date: '2026-05-01' }, compiled_truth: ['# Talk', '', '## 2026-05-01T10:00:00Z',
        'user: Alice Example joined Acme Example as VP of Engineering in May 2026.', 'assistant: Noted that Alice Example joined Acme Example.',
        'user: Bob Example also moved to Lisbon last month.', 'assistant: Recorded Bob Example moving to Lisbon.'].join('\n'),
    }, { sourceId });

    test('the facts job doctor recommends covers every source, and its cap covers them together', async () => {
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('second', 'second') ON CONFLICT DO NOTHING");
      await engine.setConfig('cycle.conversation_facts_backfill.enabled', 'true');
      for (let i = 0; i < 6; i++) { await conversation(`talks/a-${i}`, 'default'); await conversation(`talks/b-${i}`, 'second'); }
      const hint = String((await computeConversationFactsBacklogCheck(engine)).details!.fix_hint);
      expect(hint).toStartWith('gbrain extract-conversation-facts --background');
      let calls = 0, outputTokens = 10;
      __setChatTransportForTests((async () => {
        calls++;
        return { text: '{"facts":[]}', blocks: [{ type: 'text', text: '{"facts":[]}' }], stopReason: 'end',
          usage: { input_tokens: 100, output_tokens: outputTokens, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic' };
      }) as never);
      const args = hint.split(' ').slice(2);
      let data: Record<string, unknown>;
      if (backend === 'postgres') { await quiet(() => runExtractConversationFacts(engine, args)); data = (await jobs())[0]!.data; }
      else data = { maxCostUsd: 5 };
      expect(data.maxCostUsd).toBe(5);
      const result = await makeExtractConversationFactsHandler(engine)(job({ ...data, workers: 1 })) as { sources: Array<{ source_id: string; pages_processed: number }>; pages_processed: number; spent_usd: number };
      expect(result.sources.map(s => [s.source_id, s.pages_processed]).sort()).toEqual([['default', 6], ['second', 6]]);
      expect(result.pages_processed).toBe(12);
      expect(calls).toBeGreaterThanOrEqual(12);
      expect(result.spent_usd).toBeGreaterThan(0);

      for (let i = 0; i < 6; i++) { await conversation(`talks/c-${i}`, 'default'); await conversation(`talks/d-${i}`, 'second'); }
      const cap = result.spent_usd / 12 * 1.5;
      const capped = await makeExtractConversationFactsHandler(engine)(job({ maxCostUsd: cap, workers: 1 })) as typeof result & { budget_exhausted: boolean };
      expect(capped.budget_exhausted).toBe(true);
      expect(capped.pages_processed).toBeLessThan(6);
      expect(capped.spent_usd).toBeLessThanOrEqual(cap * 1.5);

      for (let i = 0; i < 6; i++) { await conversation(`talks/e-${i}`, 'default'); await conversation(`talks/f-${i}`, 'second'); }
      outputTokens = 60_000;
      const byDefault = await makeExtractConversationFactsHandler(engine)(job({ workers: 1 })) as typeof capped;
      expect(byDefault.budget_exhausted).toBe(true);
      expect(byDefault.spent_usd).toBeGreaterThan(3);
      expect(byDefault.spent_usd).toBeLessThan(6);
    }, 60_000);

    test('the facts job pays for no source the owner left out, unless the job names it', async () => {
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('second', 'second') ON CONFLICT DO NOTHING");
      await engine.setConfig('cycle.conversation_facts_backfill.enabled', 'true');
      await engine.setConfig('cycle.conversation_facts_backfill.exclude_sources', '["second"]');
      try {
        await conversation('talks/a', 'default'); await conversation('talks/b', 'second');
        let calls = 0;
        __setChatTransportForTests((async () => {
          calls++;
          return { text: '{"facts":[]}', blocks: [{ type: 'text', text: '{"facts":[]}' }], stopReason: 'end',
            usage: { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic' };
        }) as never);
        const facts = makeExtractConversationFactsHandler(engine);
        expect(await facts(job({ workers: 1 }))).toMatchObject({ sources: [{ source_id: 'default', pages_processed: 1 }], sources_excluded: ['second'] });
        const before = calls;
        expect(await facts(job({ workers: 1 }))).toMatchObject({ sources_excluded: ['second'] });
        expect(calls).toBe(before);
        for (let i = 0; i < 12; i++) await conversation(`talks/left-out-${i}`, 'second');
        expect((await computeConversationFactsBacklogCheck(engine)).status).toBe('ok');
        await engine.setConfig('cycle.conversation_facts_backfill.exclude_sources', '[]');
        expect((await computeConversationFactsBacklogCheck(engine)).status).toBe('warn');
        await engine.setConfig('cycle.conversation_facts_backfill.exclude_sources', '["second"]');
        expect(await facts(job({ workers: 1, slug: 'talks/b' }))).toMatchObject({ pages_processed: 1 });
        expect(await facts(job({ workers: 1, slugs: ['talks/left-out-0', 'talks/left-out-1'] }))).toMatchObject({ pages_processed: 2 });
        expect(await facts(job({ workers: 1, sourceId: 'second' }))).toMatchObject({ pages_processed: 10 });
      } finally {
        await engine.unsetConfig('cycle.conversation_facts_backfill.exclude_sources');
      }
    }, 60_000);

    test('an embed job for named pages fails when a page was not embedded', async () => {
      for (const slug of ['notes/one', 'notes/two']) {
        await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug} body text` });
        await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_text: `${slug} body text`, chunk_source: 'compiled_truth', token_count: 4 }]);
      }
      __setEmbedTransportForTests((async () => { throw Object.assign(new Error('provider said no'), { statusCode: 400 }); }) as never);
      for (const data of [{ slug: 'notes/one' }, { slugs: ['notes/one', 'notes/two'] }]) {
        const failure = await makeEmbedHandler(engine)(job(data)).then(() => null, (e: unknown) => e as Error);
        expect(failure).toBeInstanceOf(UnrecoverableError);
        expect(failure!.message).toContain('provider said no');
      }
      __setEmbedTransportForTests((async (input: { values: string[] }) => ({ embeddings: input.values.map(() => new Array(DIMS).fill(0.01)), usage: { tokens: 4 } })) as never);
      expect(await makeEmbedHandler(engine)(job({ slugs: ['notes/one', 'notes/two'] }))).toMatchObject({ embedded: 2, failures: 0 });
    }, 60_000);

    if (backend !== 'postgres') return;

    test('skillopt --background queues a new run for other options and after the last one completed', async () => {
      const run = (...more: string[]) => quiet(() => runSkillOptCommand(engine, ['demo', '--skills-dir', dir, '--background', ...more]));
      await run(); await run();
      expect(await jobs()).toHaveLength(1);
      await run('--epochs', '7');
      expect((await jobs()).map(j => j.data.epochs)).toEqual([expect.any(Number), 7]);
      await finish('skillopt'); await finish('skillopt');
      await run();
      expect((await jobs()).map(j => j.status)).toEqual(['completed', 'completed', 'waiting']);
      // A resumed run would start over as a job, so it is refused.
      await run('--epochs', '9', '--resume', 'run-1');
      expect(await jobs()).toHaveLength(3);
    }, 60_000);

    test('connectors sync --background keeps every option and queues a new sync after the last one completed', async () => {
      const run = (...more: string[]) => quiet(() => runConnectorSyncCmd(engine, ['chatgpt', '--background', ...more]));
      await run(); await run();
      expect(await jobs()).toHaveLength(1);
      await run('--embed', '--window-days', '7');
      expect((await jobs())[1]!.data).toMatchObject({ embed: true, windowDays: 7, explicit: true });
      await run('--full');
      expect((await jobs())[2]!.data).toMatchObject({ explicit: true, requested: true });
      await finish('connector-sync'); await finish('connector-sync'); await finish('connector-sync');
      await run();
      expect((await jobs()).map(j => j.status)).toEqual(['completed', 'completed', 'completed', 'waiting']);
    }, 60_000);
  });
}
