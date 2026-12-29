/**
 * #13482: a date that can't be read must not turn a dated extraction into a paid run over every conversation.
 *
 * Protects: `extract-conversation-facts --since` refuses a blank or missing date, and an `extract-conversation-facts` job
 * refuses an unreadable `sinceIso` when it is queued and again when it runs, before any model call. Readable dates,
 * `March 1, 2026` included, keep working.
 * Fails when: any of these runs reaches the model, or a job row with an unreadable date is stored.
 * Seams: the gateway's test chat transport stands in for the provider. Postgres covers the job path workers really use.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { __setChatTransportForTests, __setEmbedTransportForTests, configureGateway, resetGateway, type ChatResult } from '../src/core/ai/gateway.ts';
import { runExtractConversationFacts } from '../src/commands/extract-conversation-facts.ts';
import { UnrecoverableError } from '../src/core/minions/errors.ts';
import { makeExtractConversationFactsHandler } from '../src/core/minions/handlers/extract-conversation-facts.ts';
import { buildJobContext } from '../src/core/minions/job-context.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { operationsByName } from '../src/core/operations.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const JOB = 'extract-conversation-facts';

for (const backend of testBackends()) describe(`#13482 unreadable dates and paid extraction (${backend})`, () => {
  let engine: BrainEngine;
  let queue: MinionQueue;
  let close: () => Promise<void>;
  let calls = 0;

  beforeAll(async () => {
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
    queue = new MinionQueue(engine);
    configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, chat_model: 'openai:gpt-4o-mini', env: { OPENAI_API_KEY: 'sk-test-fake' } });
    __setEmbedTransportForTests((async (input: { values: string[] }) => ({ embeddings: input.values.map(() => new Array(1536).fill(0.01)), usage: { tokens: 1 } })) as never);
    __setChatTransportForTests(async (): Promise<ChatResult> => {
      calls++;
      return { text: '{"facts":[]}', blocks: [], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'openai:gpt-4o-mini', providerId: 'openai' };
    });
  }, 120_000);
  afterAll(async () => { __setChatTransportForTests(null); __setEmbedTransportForTests(null); resetGateway(); await close(); });
  beforeEach(async () => {
    calls = 0;
    await engine.executeRaw('DELETE FROM minion_jobs');
    for (const n of [1, 2]) await engine.putPage(`conversations/chat-${n}`, {
      type: 'conversation', title: `Chat ${n}`, frontmatter: { date: '2026-05-01' },
      compiled_truth: ['## 2026-05-01T10:00:00Z', 'user: Alice Example joined Acme Example as VP of Engineering.', 'assistant: Noted.',
        'user: Bob Example also moved to Lisbon last month.', 'assistant: Recorded.'].join('\n'),
    });
  });

  const cli = async (...args: string[]) => {
    const spies = [spyOn(console, 'log').mockImplementation(() => {}), spyOn(console, 'error').mockImplementation(() => {})];
    try { await runExtractConversationFacts(engine, ['--source-id', 'default', '--force', ...args]); } finally { for (const s of spies) s.mockRestore(); }
  };
  const runJob = async (sinceIso?: unknown) => {
    const { id } = await queue.add(JOB, { sourceId: 'default', force: true });
    if (sinceIso !== undefined) await engine.executeRaw(`UPDATE minion_jobs SET data = jsonb_set(data, '{sinceIso}', to_jsonb($2::text)) WHERE id = $1`, [id, sinceIso]);
    const claimed = await queue.claim('tok-13482', 30_000, 'default', [JOB]);
    return makeExtractConversationFactsHandler(engine)(buildJobContext(engine, queue, claimed!, 'tok-13482', new AbortController().signal, new AbortController().signal));
  };

  test('extract-conversation-facts --since refuses a blank, missing or unreadable date before any model call', async () => {
    for (const value of [[''], ['  '], [], ['last week'], ['2026-13-45'], ['week 3']]) {
      const outcome = await cli('--since', ...value).then(() => 'ran', e => ({ code: e.code, message: e.message, suggestion: e.suggestion }));
      expect({ value, calls, outcome }).toEqual({ value, calls: 0, outcome: {
        code: 'invalid_params', message: expect.stringMatching(/^--since .*Nothing was started\.$/), suggestion: 'Pass a date like --since 2026-03-01.' } });
    }
  }, 60_000);

  test('extract-conversation-facts --since still takes the dates it took before', async () => {
    await cli('--since', 'June 1, 2026');
    expect(calls).toBe(0);
    await cli('--since', 'March 1, 2026');
    expect(calls).toBeGreaterThan(0);
  }, 60_000);

  test('a job with an unreadable sinceIso is refused when it is queued', async () => {
    const ctx = { engine, remote: false, sourceId: 'default', config: {} } as unknown as OperationContext;
    for (const sinceIso of ['last week', '2026-13-45', '', 1772323200000]) {
      const refusal = { code: 'invalid_params', message: expect.stringMatching(/^sinceIso .*Nothing was started\.$/) };
      await expect(queue.add(JOB, { sourceId: 'default', sinceIso })).rejects.toMatchObject(refusal);
      await expect(operationsByName.submit_job.handler(ctx, { name: JOB, data: { sourceId: 'default', sinceIso } })).rejects.toMatchObject(refusal);
    }
    expect(await engine.executeRaw('SELECT id FROM minion_jobs')).toEqual([]);
    expect((await queue.add(JOB, { sourceId: 'default', sinceIso: 'March 1, 2026' })).data.sinceIso).toBe('2026-03-01');
    expect(Date.parse((await queue.add(JOB, { sourceId: 'default', sinceIso: '7d' })).data.sinceIso as string)).toBeLessThan(Date.now() - 6 * 86_400_000);
    expect((await queue.add(JOB, { sourceId: 'default' })).data.sinceIso).toBeUndefined();
  }, 60_000);

  test('a job already stored with an unreadable sinceIso stops for good before any model call', async () => {
    for (const sinceIso of ['last week', '']) {
      const outcome = await runJob(sinceIso).then(() => 'ran', e => e);
      expect({ sinceIso, calls }).toEqual({ sinceIso, calls: 0 });
      expect(outcome).toBeInstanceOf(UnrecoverableError);
      expect((outcome as Error).message).toContain('sinceIso');
    }
    await runJob();
    expect(calls).toBeGreaterThan(0);
  }, 60_000);
});
