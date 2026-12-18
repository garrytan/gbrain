/**
 * Long job handlers stay under the queue's run-time control: `embed`, `embed-catch-up`, `enrich`,
 * `extract-conversation-facts` and `extract`.
 *
 * 1. Protects: each handler passes the job's abort signal to its core (`runEmbedCore`, `runEnrichCore`,
 *    `runExtractConversationFactsCore`, `extractStaleFromDB`, `runExtractCore`: all take one) and rethrows its
 *    reason, so a cancelled, paused or timed-out job, or one whose lock is lost, stops before its next provider call
 *    or batch instead of running (and paying for) the rest of the backlog, and an aborted `extract --stale` sweep
 *    queues no continuation. The first four names carry a long-job default in handler-timeouts.ts (60-min timeout
 *    for the embed jobs, 30 min for the LLM ones, 5-min lease; `extract` already had one), so a run longer than the
 *    null-default wall clock (`2 * 30 s * 5` = 5 minutes) is not dead-lettered while it works.
 * 2. Fails when: a handler calls its core without the job's signal (it runs the whole backlog after the abort and
 *    returns as if nothing happened), or a name falls back to the null-default wall clock.
 * 3. No new seam: the real queue, `buildJobContext`, handlers and cores over PGLite, with the provider calls stubbed
 *    through `__setEmbedTransportForTests` and `__setChatTransportForTests`; the queue over Postgres when
 *    DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { buildJobContext } from '../src/core/minions/job-context.ts';
import { makeEmbedHandler } from '../src/core/minions/handlers/embed.ts';
import { makeEmbedCatchUpHandler } from '../src/core/minions/handlers/embed-catch-up.ts';
import { makeEnrichHandler } from '../src/core/minions/handlers/enrich.ts';
import { makeExtractConversationFactsHandler } from '../src/core/minions/handlers/extract-conversation-facts.ts';
import { makeExtractHandler } from '../src/core/minions/handlers/extract.ts';
import { staleExtractionCounts } from '../src/core/extraction-lag.ts';
import { __setChatTransportForTests, __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { MinionHandler } from '../src/core/minions/types.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const DIMS = 1536;
const LEASE_MS = 30_000;
const PAGES = 4;

async function seedStaleChunks(engine: BrainEngine): Promise<void> {
  for (let i = 0; i < PAGES; i++) {
    const slug = `notes/stale-${i}`;
    await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `# ${slug}` });
    await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_text: `${slug} body`, chunk_source: 'compiled_truth', token_count: 4 }]);
  }
}

async function seedThinPeople(engine: BrainEngine): Promise<void> {
  for (let i = 0; i < PAGES; i++) {
    const slug = `people/person-${i}-example`;
    await engine.putPage(slug, { type: 'person', title: `Person ${i}`, compiled_truth: 'Stub page.', timeline: '', frontmatter: {} });
    await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, source, valid_from, visibility)
      VALUES ('default', $1, $2, 'test', now(), 'world')`, [slug, `Person ${i} leads the widget design system work at an example company.`]);
  }
}

async function seedConversations(engine: BrainEngine): Promise<void> {
  await engine.setConfig('facts.extraction_enabled', 'true');
  await engine.setConfig('conversation_parser.llm_fallback_enabled', 'false');
  for (let i = 0; i < PAGES; i++) {
    const body = [`user: I moved to city number ${i} last month for the new job.`, 'assistant: Congratulations! How is the new job going?',
      `user: Great, I lead platform team ${i} now.`, 'assistant: That sounds like a big step.'].join('\n');
    await engine.putPage(`sessions/chat-${i}`, { type: 'conversation', title: `chat ${i}`, compiled_truth: body, timeline: '', frontmatter: { date: '2026-03-01' } });
  }
}

const HANDLERS: ReadonlyArray<{
  name: string; make: (engine: BrainEngine) => MinionHandler; data: Record<string, unknown>;
  seed: (engine: BrainEngine) => Promise<void>; calls: 'embed' | 'chat'; reply?: string;
}> = [
  { name: 'embed', make: makeEmbedHandler, data: { stale: true, batchSize: 1 }, seed: seedStaleChunks, calls: 'embed' },
  { name: 'embed-catch-up', make: makeEmbedCatchUpHandler, data: { batchSize: 1 }, seed: seedStaleChunks, calls: 'embed' },
  { name: 'enrich', make: makeEnrichHandler, seed: seedThinPeople, calls: 'chat', reply: '## Overview\nLeads the widget design system work. [Source: facts]',
    data: { sourceId: 'default', types: ['person'], workers: 1, limit: PAGES, minContextChars: 20, thinThreshold: 400 } },
  { name: 'extract-conversation-facts', make: makeExtractConversationFactsHandler, seed: seedConversations, calls: 'chat', reply: JSON.stringify({ facts: [] }),
    data: { sourceId: 'default', types: ['conversation'], workers: 1, sleepMs: 0 } },
];

describe('long job handlers stop when the job is aborted (PGLite)', () => {
  let engine: PGLiteEngine;
  let schemaVersion: string;
  const calls = { embed: 0, chat: 0 };
  let onCall: (() => void) | null = null;
  let reply = '';
  beforeAll(async () => {
    configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: DIMS, chat_model: 'anthropic:claude-sonnet-4-6',
      env: { ...process.env, OPENAI_API_KEY: 'sk-test-fake', ANTHROPIC_API_KEY: 'sk-test' } } as never);
    __setEmbedTransportForTests((async (input: { values: string[] }) => {
      calls.embed++;
      onCall?.();
      return { embeddings: input.values.map(() => new Array(DIMS).fill(0.001)), usage: { tokens: input.values.length * 4 } };
    }) as never);
    __setChatTransportForTests((async () => {
      calls.chat++;
      onCall?.();
      return { text: reply, blocks: [], stopReason: 'end',
        usage: { input_tokens: 500, output_tokens: 100, cache_read_tokens: 0, cache_creation_tokens: 0 } };
    }) as never);
    engine = new PGLiteEngine();
    await engine.connect({ embedding_dimensions: DIMS } as never);
    await engine.initSchema();
    schemaVersion = (await engine.getConfig('version'))!;
  }, 60_000);
  afterAll(async () => {
    __setEmbedTransportForTests(null);
    __setChatTransportForTests(null);
    resetGateway();
    await engine.disconnect();
  });
  beforeEach(async () => {
    await resetPgliteState(engine);
    await engine.setConfig('version', schemaVersion);
    calls.embed = 0;
    calls.chat = 0;
    onCall = null;
  });

  for (const h of HANDLERS) {
    test(`${h.name}: an abort during its first provider call stops the run there and surfaces the abort`, async () => {
      reply = h.reply ?? '';
      await h.seed(engine);
      const queue = new MinionQueue(engine);
      await queue.add(h.name, { ...h.data });
      const job = (await queue.claim('run-1', LEASE_MS, 'default', [h.name]))!;
      const abort = new AbortController();
      // The job is cancelled while its first provider call is in flight.
      onCall = () => { if (!abort.signal.aborted) abort.abort(new Error('cancelled while calling the provider')); };
      const ctx = buildJobContext(engine, queue, job, 'run-1', abort.signal, new AbortController().signal);
      await expect(h.make(engine)(ctx)).rejects.toThrow(/cancelled while calling the provider|aborted/);
      expect(calls[h.calls]).toBe(1);
    });

    test(`control: ${h.name} without an abort makes one provider call per page`, async () => {
      reply = h.reply ?? '';
      await h.seed(engine);
      const queue = new MinionQueue(engine);
      await queue.add(h.name, { ...h.data });
      const job = (await queue.claim('run-2', LEASE_MS, 'default', [h.name]))!;
      const ctx = buildJobContext(engine, queue, job, 'run-2', new AbortController().signal, new AbortController().signal);
      await h.make(engine)(ctx);
      expect(calls[h.calls]).toBe(PAGES);
    });
  }

  async function runStaleExtract(lockToken: string, abort: AbortController): Promise<unknown> {
    const queue = new MinionQueue(engine);
    await queue.add('extract', { stale: true });
    const job = (await queue.claim(lockToken, LEASE_MS, 'default', ['extract']))!;
    const ctx = buildJobContext(engine, queue, job, lockToken, abort.signal, new AbortController().signal);
    return makeExtractHandler(engine)(ctx);
  }
  async function seedLinkedPeople(): Promise<number | null> {
    for (let i = 0; i < PAGES; i++) {
      await engine.putPage(`people/person-${i}-example`, { type: 'person', title: `Person ${i}`,
        compiled_truth: `Works with [[people/person-${(i + 1) % PAGES}-example]].`, timeline: '', frontmatter: {} });
    }
    const due = (await staleExtractionCounts(engine)).mention_due;
    expect(due).toBeGreaterThan(0);
    return due;
  }
  const extractJobs = async () => (await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM minion_jobs WHERE name = 'extract'`))[0]!.n;

  test('extract (stale): an aborted sweep throws the abort, skips the rest of the sweep and queues no continuation', async () => {
    const due = await seedLinkedPeople();
    const abort = new AbortController();
    abort.abort(new Error('cancelled before the sweep'));
    await expect(runStaleExtract('run-3', abort)).rejects.toThrow('cancelled before the sweep');
    expect((await staleExtractionCounts(engine)).mention_due).toBe(due);
    expect(await extractJobs()).toBe(1);
  });

  test('control: extract (stale) without an abort runs the whole sweep', async () => {
    await seedLinkedPeople();
    await runStaleExtract('run-4', new AbortController());
    expect(await staleExtractionCounts(engine)).toMatchObject({ actionable: 0, mention_due: 0, complete: true });
    expect(await extractJobs()).toBe(1);
  });
});

function budgetScenarios(kind: 'PGLite' | 'Postgres'): void {
  describe(`long job handlers' wall-clock budget (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let queue: MinionQueue;
    beforeAll(async () => {
      if (kind === 'Postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
      queue = new MinionQueue(engine);
    }, 180_000);
    afterAll(async () => { await close(); }, 180_000);
    beforeEach(async () => { await engine.executeRaw('DELETE FROM minion_jobs'); });

    /** Claims a fresh job of `name` and moves its start `ago` back, as the clock does to a long run. */
    async function runningFor(name: string, ago: string): Promise<number> {
      const job = await queue.add(name, { ...HANDLERS.find(h => h.name === name)!.data });
      const claimed = await queue.claim(`run-${name}`, LEASE_MS, 'default', [name]);
      expect(claimed?.id).toBe(job.id);
      await engine.executeRaw(`UPDATE minion_jobs SET started_at = now() - $2::interval WHERE id = $1`, [job.id, ago]);
      return job.id;
    }

    for (const { name, timeoutMin } of [
      { name: 'embed', timeoutMin: 60 }, { name: 'embed-catch-up', timeoutMin: 60 },
      { name: 'enrich', timeoutMin: 30 }, { name: 'extract-conversation-facts', timeoutMin: 30 },
    ]) {
      test(`${name} 20 minutes into its run is left running by the wall-clock sweep`, async () => {
        const id = await runningFor(name, '20 minutes');
        expect((await queue.getJob(id))!).toMatchObject({ timeout_ms: timeoutMin * 60_000, lock_duration_ms: 5 * 60_000 });
        const killed = await queue.handleWallClockTimeouts(LEASE_MS);
        expect(killed.map(j => j.id)).not.toContain(id);
        expect((await queue.getJob(id))!.status).toBe('active');
      });

      test(`control: ${name} three hours into its run is dead-lettered`, async () => {
        const id = await runningFor(name, '3 hours');
        const killed = await queue.handleWallClockTimeouts(LEASE_MS);
        expect(killed.map(j => j.id)).toContain(id);
        expect((await queue.getJob(id))!.error_text).toBe('wall-clock timeout exceeded');
      });
    }
  });
}

budgetScenarios('PGLite');
if (process.env.DATABASE_URL) budgetScenarios('Postgres');
