/**
 * What waits when `spend.hook` says stop, and that it continues later.
 *
 * Protects: a page a guest saves is saved, its embedding and its facts wait an hour without using up an attempt and
 * finish once the hook lets them; search falls back to words and says so without the owner's reason; a job goes back
 * into the queue without an attempt, for a day if this attempt had already paid; a cycle phase is skipped while the
 * next one runs; pages a spending limit had given up are read again on their own when they are few (gbrain#13441).
 * Fails when: a stop counts as a failure of the page or the job, ends other work, or work never comes back.
 * Real seams: tokens, MCP dispatch, the effect and job queues, a real hook program, the gateway with stub transports.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { chat, configureGateway, resetGateway, __setChatTransportForTests, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { invokeAI } from '../src/core/ai/invocation-guard.ts';
import { runSubagentsInline } from '../src/core/cycle/inline-drain.ts';
import { HELD_MARK, HELD_SYNTHESIS_QUEUE } from '../src/core/engine-sql/held-synthesis.ts';
import { reconcileDueFactsPages } from '../src/core/facts/durable-coverage.ts';
import { timeContainedPhase } from '../src/core/cycle/phase-containment.ts';
import { LIMIT_STOPPED_ASK_ABOVE, readLimitStoppedFactsPages, releaseFewLimitStoppedFactsPages, releaseLimitStoppedFactsPages } from '../src/core/facts/limit-stopped.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { waitForCompletion } from '../src/core/minions/wait-for-completion.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { reembedPageWithContextualRetrieval } from '../src/core/contextual-retrieval-service.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { generatePerChunkSynopsis, synopsisRequest } from '../src/core/page-summary.ts';
import { keepingPaidSynopses } from '../src/core/paid-synopses.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { withSpendRun } from '../src/core/spend-hook/setting.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { installSpendHook } from './helpers/spend-hook.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { waitFor } from './helpers/wait-for.ts';
import { withEnv } from './helpers/with-env.ts';

const CHAT = 'anthropic:claude-sonnet-4-6';
const EMBED = 'openai:text-embedding-3-large';
const hook = installSpendHook();
const ENV = { ANTHROPIC_API_KEY: 'sk-ant-test', OPENAI_API_KEY: 'sk-test-fake', GBRAIN_HOME: hook.home };
const BODY = 'Meeting note about the quarterly roadmap with acme-example and its pricing tiers. '.repeat(4);
const page = (title: string, body = BODY) => `---\ntype: meeting\ntitle: ${title}\n---\n${body}`;
const MINUTES = `EXTRACT(EPOCH FROM (next_attempt_at - now())) / 60`;
afterAll(() => hook.dispose());

for (const kind of testBackends()) {
  describe(`work under spend.hook (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let guest: { token: string; id: string };
    let paid = 0;

    async function call(op: string, params: Record<string, unknown>) {
      const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      const auth = await provider.verifyAccessToken(guest.token) as unknown as AuthInfo;
      const out = await withEnv(ENV, () => dispatchToolCall(engine, op, params, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'], sessionId: randomUUID() }));
      return { isError: out.isError === true, meta: JSON.stringify(out._meta ?? {}), text: out.content[0]!.text! };
    }
    const drain = () => withEnv(ENV, () => waitFor(async () => {
      await runPersistenceEffects(engine, { engine: kind }, { hostId: localHostId(), limit: 32 });
      return !(await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE state='running' OR (state='queued' AND next_attempt_at<=now()) LIMIT 1")).length;
    }, { timeoutMs: 20_000, label: 'the write effects to finish' }));
    const effects = (slug: string) => engine.executeRaw<{ kind: string; state: string; attempts: number; error_code: string | null; minutes: number }>(
      `SELECT e.kind, e.state, e.attempts, e.error_code, (${MINUTES.replace('next', 'e.next')})::float8 AS minutes FROM persistence_effects e JOIN persistence_requests r ON r.id = e.request_id WHERE r.slug = $1`, [slug]);
    const vectors = async (slug: string) => (await engine.executeRaw<{ n: number }>('SELECT count(cc.embedded_at)::int AS n FROM content_chunks cc JOIN pages p ON p.id=cc.page_id WHERE p.slug=$1', [slug]))[0]!.n;

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      guest = await mintLegacyToken(engine, { name: 'guest', scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: ['default'] });
      await engine.setConfig('facts.extraction_model', CHAT);
    }, 240_000);
    beforeEach(() => {
      hook.reset(); paid = 0;
      configureGateway({ embedding_model: EMBED, embedding_dimensions: 1536, chat_model: CHAT, expansion_model: CHAT, env: ENV });
      __setEmbedTransportForTests(async ({ values }: { values: string[] }) => { paid++; return { embeddings: values.map((v, i) => Array.from({ length: 1536 }, (_, j) => ((v.length + i + j) % 7) / 7 + 0.01)), usage: { tokens: values.length * 4 } } as never; });
      __setChatTransportForTests(async () => { paid++; return { text: '{"facts":[]}', blocks: [{ type: 'text', text: '{"facts":[]}' }], stopReason: 'end',
        usage: { input_tokens: 40, output_tokens: 4, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: CHAT, providerId: 'anthropic' } as never; });
    });
    afterEach(async () => { await disposePersistenceConsumer(engine); });
    afterAll(async () => { __setChatTransportForTests(null); __setEmbedTransportForTests(null); resetGateway(); await close?.(); }, 60_000);

    test('a guest\'s page is saved; its embedding waits an hour, keeps its attempts and finishes later', async () => {
      hook.stop();
      expect((await call('put_page', { slug: 'meetings/one', content: page('One') })).isError).toBe(false);
      await drain();
      expect(paid).toBe(0);
      const waiting = (await effects('meetings/one')).find(e => e.kind === 'embedding')!;
      expect(waiting).toMatchObject({ state: 'queued', error_code: 'spend_hook_stop' });
      expect(waiting.minutes).toBeGreaterThan(55);
      expect(hook.events().find(e => e.kind === 'embedding')!.caller).toEqual({ remote: true, client: guest.id });
      for (let i = 0; i < 8; i++) {
        await engine.executeRaw("UPDATE persistence_effects SET next_attempt_at = now() WHERE state = 'queued'");
        await drain();
      }
      expect((await effects('meetings/one')).find(e => e.kind === 'embedding')!.state).toBe('queued');
      hook.answer('');
      await engine.executeRaw("UPDATE persistence_effects SET next_attempt_at = now() WHERE state = 'queued'");
      await drain();
      expect(await vectors('meetings/one')).toBeGreaterThan(0);
      expect((await effects('meetings/one')).filter(e => e.state !== 'committed')).toEqual([]);
    }, 90_000);

    test('search falls back to words, says so, and keeps the owner\'s reason to the owner', async () => {
      await call('put_page', { slug: 'meetings/two', content: page('Two', `${BODY} The zebrafish budget.`) });
      await drain();
      hook.reset();
      hook.stop('the private reason');
      paid = 0;
      const found = await call('query', { query: 'zebrafish budget' });
      expect(found.isError).toBe(false);
      expect(found.text).toContain('meetings/two');
      expect(found.meta).toContain('spend_hook');
      expect(found.meta + found.text).not.toContain('private reason');
      expect(paid).toBe(0);
      expect(hook.events().length).toBeGreaterThan(0);
      for (const event of hook.events()) expect(event.caller).toEqual({ remote: true, client: guest.id });
    }, 60_000);

    test('a job goes back without using an attempt: an hour, or a day once this attempt had paid', async () => {
      const queue = new MinionQueue(engine);
      const free = await queue.add('hooktest', { payFirst: false });
      const halfway = await queue.add('hooktest', { payFirst: true });
      const worker = new MinionWorker(engine, { queue: 'default', concurrency: 1, pollInterval: 25, healthCheckInterval: 0, maxRssMb: 0 });
      worker.register('hooktest', async job => {
        const pay = (operation: string) => invokeAI({ operation, kind: 'chat', model: CHAT, estimatedInputTokens: 10, maxOutputTokens: 5 }, async () => 'ok', () => ({ inputTokens: 10, outputTokens: 5 }));
        hook.answer('');
        if (job.data.payFirst) await pay('test.first');
        hook.stop();
        await pay('test.second');
      });
      const rows = () => engine.executeRaw<{ id: number; status: string; attempts_made: number; minutes: number }>(
        `SELECT id, status, attempts_made, (EXTRACT(EPOCH FROM (delay_until - now())) / 60)::float8 AS minutes FROM minion_jobs WHERE name='hooktest' ORDER BY id`);
      await withEnv(ENV, async () => {
        const run = worker.start();
        await waitFor(async () => (await rows()).every(r => r.status === 'delayed'), { timeoutMs: 15_000, label: 'both jobs to be put back' });
        worker.stop();
        await run;
      });
      const [first, second] = await rows();
      expect([first!.id, second!.id]).toEqual([free.id, halfway.id]);
      expect([first!.attempts_made, second!.attempts_made]).toEqual([0, 0]);
      expect(first!.minutes).toBeGreaterThan(55);
      expect(first!.minutes).toBeLessThan(65);
      expect(second!.minutes).toBeGreaterThan(23 * 60);
      expect(hook.events()[0]!.run).toMatchObject({ id: `job:${free.id}`, job: 'hooktest' });
      expect((await waitForCompletion(queue, free.id, { timeoutMs: 1000, pollMs: 50 })).status).toBe('delayed');
    }, 30_000);

    test('a cycle phase\'s own children are cancelled, not failed, and the phase learns why', () => withEnv(ENV, () => withSpendRun({ id: 'cycle:2' }, async () => {
      const queue = new MinionQueue(engine);
      const name = `dream-test-${randomUUID()}`;
      const jobs = [];
      for (let i = 0; i < 2; i++) jobs.push(await queue.add('subagent', { prompt: `p${i}` } as never, { queue: name, max_attempts: 3 }, { allowProtectedSubmit: true }));
      hook.stop();
      const { stopped } = await runSubagentsInline(engine, queue, name, undefined, async () => chat({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 10 }));
      expect(stopped?.message).toContain('the day is full');
      for (const job of jobs) expect(await queue.getJob(job.id)).toMatchObject({ status: 'cancelled' });
      expect(hook.events()).toHaveLength(1);
      expect(paid).toBe(0);
    })), 30_000);

    test('a synthesis child that was already paid for and held is held again, never cancelled', () => withEnv(ENV, () => withSpendRun({ id: 'cycle:3' }, async () => {
      const queue = new MinionQueue(engine);
      const name = `dream-test-${randomUUID()}`;
      const job = await queue.add('subagent', { prompt: 'p' } as never, { queue: name, max_attempts: 3 }, { allowProtectedSubmit: true });
      await engine.executeRaw('UPDATE minion_jobs SET stacktrace = jsonb_build_array($1::text), tokens_input = 5 WHERE id = $2', [HELD_MARK, job.id]);
      hook.stop();
      const { stopped } = await runSubagentsInline(engine, queue, name, undefined, async () => chat({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 10 }));
      expect(stopped?.message).toContain('the day is full');
      expect(await queue.getJob(job.id)).toMatchObject({ status: 'paused', queue: HELD_SYNTHESIS_QUEUE });
      expect(paid).toBe(0);
    })), 30_000);

    test('a stopped page summary is no verdict on the page', () => withEnv(ENV, async () => {
      hook.stop();
      const summary = generatePerChunkSynopsis({ documentText: BODY, chunkText: BODY, pageTitle: 'T', pageSlug: 'meetings/x', sourceId: 'default', chunkIndex: 0, model: CHAT } as never);
      await expect(summary).rejects.toMatchObject({ code: 'spend_hook_stop' });
    }));

    test('chunk summaries paid for before a stop are used by the next run, not paid for again', () => withEnv(ENV, async () => {
      const slug = 'notes/summarized';
      const sections = Array.from({ length: 6 }, (_, i) => `## Topic ${i}\n\n${`Topic ${i} covers the roadmap of acme-example in plain sentences. `.repeat(40)}`).join('\n\n');
      await importFromContent(engine, slug, `---\ntitle: Summarized\ncontextual_retrieval: per_chunk_synopsis\n---\n\n${sections}\n`, { sourceId: 'default', noEmbed: true });
      const chunks = (await engine.getChunks(slug, { sourceId: 'default' })).length;
      expect(chunks).toBeGreaterThan(3);
      let summaries = 0;
      __setChatTransportForTests(async () => { summaries++; return { text: `Summary ${summaries} of the example topic.`, blocks: [{ type: 'text', text: `Summary ${summaries} of the example topic.` }], stopReason: 'end',
        usage: { input_tokens: 40, output_tokens: 4, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: CHAT, providerId: 'anthropic' } as never; });
      const reembed = () => withSpendRun({ id: randomUUID(), job: 'contextual_reindex_per_chunk' }, () =>
        reembedPageWithContextualRetrieval({ engine, pageSlug: slug, sourceId: 'default', globalMode: 'title', synopsisModel: CHAT, chunkConcurrency: 1 } as never));
      const kept = async () => (await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM page_segment_derivations d JOIN pages p ON p.id=d.page_id WHERE p.slug=$1", [slug]))[0]!.n;

      hook.allow(2);
      await expect(reembed()).rejects.toMatchObject({ code: 'spend_hook_stop' });
      expect({ summaries, kept: await kept() }).toEqual({ summaries: 2, kept: 1 });
      hook.allow(chunks - 2); // every summary is paid for, and the embedding after them is stopped
      await expect(reembed()).rejects.toMatchObject({ code: 'spend_hook_stop' });
      expect(summaries).toBe(chunks);
      hook.reset();
      // Once the page is done, a failed clean-up of the kept summaries doesn't make the job do it all again.
      const retire = engine.retireSegmentDerivations.bind(engine);
      engine.retireSegmentDerivations = async () => { engine.retireSegmentDerivations = retire; throw new Error('the connection dropped'); };
      expect(await reembed()).toMatchObject({ kind: 'success', mode_applied: 'per_chunk_synopsis', chunks_embedded: chunks });
      expect({ summaries, kept: await kept() }).toEqual({ summaries: chunks, kept: 1 });
      expect(await reembed()).toMatchObject({ kind: 'success' });
      expect({ summaries, kept: await kept() }).toEqual({ summaries: chunks, kept: 0 });
    }), 60_000);

    test('two spellings of the same model or limit are the same paid request', () => {
      const request = (model: string, max?: number) => synopsisRequest(model, max, 'T', BODY, BODY);
      expect(request('anthropic/claude-haiku-4-5', 200)).toEqual(request('anthropic:claude-haiku-4-5-20251001'));
      expect(request('anthropic:claude-sonnet-5-6', 400)).toEqual(request('anthropic:claude-sonnet-5-6'));
      expect(request('anthropic:claude-haiku-4-5', 400)).not.toEqual(request('anthropic:claude-haiku-4-5'));
    });

    test('a kept summary is found by the request that was paid for, and is kept in a form the database takes', async () => {
      const [{ id }] = await engine.executeRaw<{ id: number }>("INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline) VALUES ('default', 'notes/kept', 'note', 'Kept', 'x', '') RETURNING id") as [{ id: number }];
      let asked = 0;
      const pay = async () => { asked++; return { kind: 'success' as const, synopsis: 'Half an emoji \ud83d' }; };
      const stop = Object.assign(new Error('the day is full'), { code: 'spend_hook_stop' });
      await expect(keepingPaidSynopses(engine, id, 1, async paid => { await paid.get(['prompt A'], pay); throw stop; })).rejects.toBe(stop);
      await keepingPaidSynopses(engine, id, 1, async paid => {
        expect(await paid.get(['prompt A'], pay)).toEqual({ kind: 'success', synopsis: 'Half an emoji \ufffd' });
        await paid.get(['prompt B'], pay);
      });
      expect(asked).toBe(2);
    });

    test('a stopped cycle phase is skipped and the next one still runs', () => withEnv(ENV, () => withSpendRun({ id: 'cycle:1' }, async () => {
      const ask = async () => { await chat({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 10 }); return { phase: 'synthesize', status: 'ok', duration_ms: 0, summary: 'done', details: {} } as never; };
      hook.stop();
      const first = await timeContainedPhase({ engine, sourceId: 'default' }, 'propose_takes', ask);
      hook.answer('');
      const second = await timeContainedPhase({ engine, sourceId: 'default' }, 'synthesize', ask);
      expect(first.result).toMatchObject({ status: 'skipped', details: { reason: 'spend_hook' } });
      expect(second.result.status).toBe('ok');
      expect(paid).toBe(1);
    })));

    test('gbrain#13441: a few pages a limit had given up come back on their own, many wait for the owner', async () => {
      const giveUp = async (from: number, to: number) => {
        for (let i = from; i < to; i++) {
          const saved = await engine.putPage(`meetings/given-up-${i}`, { type: 'meeting', title: `Given up ${i}`, compiled_truth: BODY } as never);
          await engine.executeRaw(`INSERT INTO page_extraction_state (page_id, pipeline, pipeline_version, outcome, last_attempted_revision, consecutive_failures, failure_budget_spent, last_error_code)
            SELECT id, 'facts_backstop', 1, 'budget_exhausted', knowledge_revision::text, 5, 5, $2 FROM pages WHERE id = $1
            ON CONFLICT (page_id, pipeline) DO UPDATE SET outcome='budget_exhausted', last_attempted_revision=EXCLUDED.last_attempted_revision, failure_budget_spent=5, last_error_code=EXCLUDED.last_error_code`,
          [saved.id, i === 0 ? 'provider_error' : 'cost']);
        }
      };
      const left = async () => (await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM page_extraction_state WHERE outcome='budget_exhausted'"))[0]!.n;
      await giveUp(0, 4);
      expect(await readLimitStoppedFactsPages(engine)).toMatchObject({ pages: 3, model: CHAT, estimate_usd: expect.any(Number) });
      await engine.setConfig('facts.extraction_enabled', 'false');
      await reconcileDueFactsPages(engine);
      expect(await left()).toBe(4);
      await engine.setConfig('facts.extraction_enabled', 'true');
      expect(await releaseFewLimitStoppedFactsPages(engine)).toBe(3);
      expect(await left()).toBe(1);
      await giveUp(1, LIMIT_STOPPED_ASK_ABOVE + 2);
      expect(await releaseFewLimitStoppedFactsPages(engine)).toBe(0);
      expect(await releaseLimitStoppedFactsPages(engine)).toBe(LIMIT_STOPPED_ASK_ABOVE + 1);
      expect(await left()).toBe(1);
      expect(await readLimitStoppedFactsPages(engine)).toBeNull();
    }, 60_000);
  });
}
