/**
 * #9820: extract_atoms on the opt-in batch route, end to end on a repo-less
 * PGLite brain. Run 1 captures the page's request, sends one batch and leaves
 * the page unstamped; once the batch ends, run 2 collects it before discovery
 * and applies the stored answer through the phase's own code, producing the
 * same atoms as the normal route. A page still in a batch is not asked again.
 * `batchReplayOnly` (gbrain batch pickup) applies answers and captures nothing.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { runPhaseExtractAtoms } from '../../src/core/cycle/extract-atoms.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway, type ChatOpts, type ChatResult } from '../../src/core/ai/gateway.ts';
import { EXTRACT_ATOMS_ROUTE_KEY, atomBatchRecheck, type AtomBatchRun } from '../../src/core/cycle/extract-atoms-batch-route.ts';
import { pickupPass } from '../../src/commands/batch.ts';
import { ensureCorpusSpoolDir, sessionCorpusFileName } from '../../src/core/context/corpus-segments.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as ledger from '../../src/core/ai/batch/ledger.ts';
import { runExtractAtomsDrain } from '../../src/core/cycle/extract-atoms-drain.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';
import { FakeBatches, anthropicMessage } from '../helpers/fake-anthropic-batches.ts';
import { BatchProviderError } from '../../src/core/ai/batch/anthropic-batches.ts';

const MODEL = 'anthropic:claude-haiku-5-5';
const ATOMS = JSON.stringify({ atoms: [{ title: 'A durable insight', atom_type: 'insight', body: 'The insight body prose.', concepts: ['durable-insight'] }] });
const BODY = 'A long enough note body about a durable insight. '.repeat(20);

let engine: PGLiteEngine;
let fake: FakeBatches;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 60_000);
afterAll(async () => { await engine.disconnect(); resetGateway(); });
beforeEach(async () => {
  await resetPgliteState(engine);
  resetGateway();
  configureGateway({ chat_model: MODEL, env: { ANTHROPIC_API_KEY: 'sk-test' } } as never);
  await engine.setConfig('models.dream.extract_atoms', MODEL);
  fake = new FakeBatches();
});

const noModel = async (): Promise<ChatResult> => { throw new Error('the normal route must not be called'); };
const syncReply = async (o: ChatOpts): Promise<ChatResult> => ({ text: ATOMS, blocks: [{ type: 'text', text: ATOMS }], stopReason: 'end',
  usage: { input_tokens: 50, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: o.model ?? MODEL, providerId: 'anthropic' } as ChatResult);
const run = (extra: Record<string, unknown> = {}) => runPhaseExtractAtoms(engine, { sourceId: 'default', _transcripts: [], _chat: noModel, _batchDeps: { transport: () => fake }, ...extra });
const seed = (slug: string) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: BODY, timeline: '' } as never, { sourceId: 'default' });
const atoms = () => engine.executeRaw<{ title: string; compiled_truth: string }>(`SELECT title, compiled_truth FROM pages WHERE type='atom' AND deleted_at IS NULL ORDER BY slug`);
const stamped = async (slug: string) => (await engine.executeRaw(`SELECT 1 FROM extract_atoms_page_state s JOIN pages p ON p.id=s.page_id WHERE p.slug=$1`, [slug])).length > 0;

const answerAll = (id: string) => fake.end(id, () => ({ type: 'succeeded', message: anthropicMessage(ATOMS) }));

describe('extract_atoms batch route (#9820)', () => {
  test('run 1 queues the page unstamped; run 2 collects the batch and applies the answer like the normal route', async () => {
    await engine.setConfig(EXTRACT_ATOMS_ROUTE_KEY, 'batch');
    await seed('notes/one');
    const first = await run();
    expect(first.details.model_batch_pending).toBe(1);
    expect(first.summary).toContain('(1 waiting on a batch)');
    expect(fake.created.length).toBe(1);
    expect(await stamped('notes/one')).toBe(false);
    expect(await atoms()).toEqual([]);

    // Before the batch ends, a run neither asks for the page again nor sends a second batch.
    const waiting = await run();
    expect(waiting.details.model_batch_pending).toBe(1);
    expect(fake.created.length).toBe(1);

    answerAll('msgbatch_0');
    const second = await run();
    expect(second.details.model_batch).toMatchObject({ applied: 1, pending: 0, pickup: { collected: 1, answers_stored: 1, deleted: 1 } });
    expect(second.details.pages_processed).toBe(1);
    expect(await stamped('notes/one')).toBe(true);
    const viaBatch = await atoms();
    expect(viaBatch.length).toBe(1);
    const [item] = await ledger.itemsInState(engine, 'extract_atoms', 'default', ['applied']);
    expect(item?.result_body).toBeNull();

    // The same page on the normal route yields the same atoms.
    await resetPgliteState(engine);
    await engine.setConfig('models.dream.extract_atoms', MODEL);
    await seed('notes/one');
    const sync = await run({ _chat: syncReply });
    expect(sync.details.pages_processed).toBe(1);
    expect(await atoms()).toEqual(viaBatch);
  });

  test('a refused send leaves nothing waiting on a batch, so the run does not report it as pending', async () => {
    await engine.setConfig(EXTRACT_ATOMS_ROUTE_KEY, 'batch');
    await seed('notes/one');
    fake.createError = new BatchProviderError(400, 'invalid_request_error');
    const first = await run();
    expect((first.details.model_batch as { submit: { refused: string | null } }).submit.refused).toContain('400');
    expect(first.details.model_batch_pending).toBe(0);
    expect(first.summary).not.toContain('waiting on a batch');
  });

  test('a replay-only run (gbrain batch pickup) applies stored answers and captures nothing, with the route off', async () => {
    await engine.setConfig(EXTRACT_ATOMS_ROUTE_KEY, 'batch');
    await seed('notes/one');
    await run();
    answerAll('msgbatch_0');
    await engine.setConfig(EXTRACT_ATOMS_ROUTE_KEY, 'sync');
    await seed('notes/two');
    const replay = await run({ batchReplayOnly: true });
    expect(replay.details.model_batch).toMatchObject({ replay_only: true, applied: 1 });
    expect(fake.created.length).toBe(1);
    expect(await stamped('notes/one')).toBe(true);
    expect(await stamped('notes/two')).toBe(false);
  });

  test('the route off spends nothing on batches and reports no batch block', async () => {
    await seed('notes/one');
    const res = await run({ _chat: syncReply });
    expect(res.details.model_batch).toBeUndefined();
    expect(fake.calls).toEqual([]);
    expect(res.details.pages_processed).toBe(1);
  });

  test('a proxy base URL keeps the normal route and says why', async () => {
    configureGateway({ chat_model: MODEL, env: { ANTHROPIC_API_KEY: 'sk-test', ANTHROPIC_BASE_URL: 'http://proxy.example' } } as never);
    await engine.setConfig(EXTRACT_ATOMS_ROUTE_KEY, 'batch');
    await seed('notes/one');
    const res = await run({ _chat: syncReply });
    expect(res.details.model_batch).toMatchObject({ route: 'batch', unavailable: expect.stringContaining('base URL') });
    expect(res.details.pages_processed).toBe(1);
    expect(fake.calls).toEqual([]);
  });

  test('an engine without raw_sql (the Rust engine) keeps no batch ledger: no pickup, the normal route, and a set batch route says why', async () => {
    const noRawSql = new Proxy(engine, { get(target, key) {
      if (key === 'capabilities') return new Set([...target.capabilities].filter(c => c !== 'raw_sql'));
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    await seed('notes/one');
    const routeOff = await runPhaseExtractAtoms(noRawSql, { sourceId: 'default', _transcripts: [], _chat: syncReply, _batchDeps: { transport: () => fake } });
    expect(routeOff.details.model_batch).toBeUndefined();
    await engine.setConfig(EXTRACT_ATOMS_ROUTE_KEY, 'batch');
    await seed('notes/two');
    const routeOn = await runPhaseExtractAtoms(noRawSql, { sourceId: 'default', _transcripts: [], _chat: syncReply, _batchDeps: { transport: () => fake } });
    expect(routeOn.details.model_batch).toMatchObject({ route: 'batch', unavailable: expect.stringContaining('raw_sql'), pickup: null });
    expect(routeOn.details.pages_processed).toBe(1);
    expect(fake.calls).toEqual([]);
  });

  test('a drain whose remaining pages wait on a batch stops batch_pending instead of reading it as a stall', async () => {
    let batches = 0;
    const result = await runExtractAtomsDrain({
      withLock: work => work(new AbortController().signal),
      countRemaining: async () => 3,
      runBatch: async () => { batches++; return { extracted: 0, skipped: 0, batchPending: 3 }; },
      now: Date.now,
    }, { windowMs: 1_000_000, maxBatches: 10 });
    expect(result).toMatchObject({ stopped: 'batch_pending' });
    expect(batches).toBe(1);
  });
});

describe('second-model review fixes (round 3)', () => {
  const ownerOnly = () => engine.executeRaw(`UPDATE sources SET config = COALESCE(config, '{}'::jsonb) || '{"owner_only": true}'::jsonb WHERE id = 'default'`);
  const pageId = async (slug: string) => String((await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = $1`, [slug]))[0]!.id);
  let normalCalls = 0;
  const countedReply = async (o: ChatOpts) => { normalCalls++; return syncReply(o); };
  beforeEach(() => { normalCalls = 0; });

  test('a page of an owner-only source never batches without the owner\'s grant: it takes the normal route', async () => {
    await engine.setConfig(EXTRACT_ATOMS_ROUTE_KEY, 'batch');
    await ownerOnly();
    await seed('notes/one');
    const res = await run({ _chat: countedReply });
    expect(fake.calls).toEqual([]);
    expect(normalCalls).toBe(1);
    expect((res.details.model_batch as { normal_route: Record<string, number> }).normal_route).toEqual({ private_source_without_grant: 1 });
  });

  test('the recheck drops a page whose source turned owner-only, or that opted out with extract_atoms: false, since it was captured', async () => {
    await seed('notes/one');
    await engine.putPage('notes/two', { type: 'note', title: 'two', compiled_truth: BODY, timeline: '', frontmatter: { extract_atoms: false } } as never, { sourceId: 'default' });
    const one = await pageId('notes/one'), two = await pageId('notes/two');
    const recheck = atomBatchRecheck(engine, 'default', { slugs: new Map([[one, 'notes/one'], [two, 'notes/two']]) } as AtomBatchRun);
    expect(await recheck({ kind: 'page', key: one })).toBe(true);
    expect(await recheck({ kind: 'page', key: two })).toBe(false);
    await ownerOnly();
    expect(await recheck({ kind: 'page', key: one })).toBe(false);
  });

  test('turning the route off keeps a page in a batch waiting and applies its paid answer, instead of asking the normal route again', async () => {
    await engine.setConfig(EXTRACT_ATOMS_ROUTE_KEY, 'batch');
    await seed('notes/one');
    await run();
    await engine.setConfig(EXTRACT_ATOMS_ROUTE_KEY, 'sync');
    const waiting = await run({ _chat: countedReply });
    expect(normalCalls).toBe(0);
    expect(waiting.details.model_batch_pending).toBe(1);
    answerAll('msgbatch_0');
    const applied = await run({ _chat: countedReply });
    expect(normalCalls).toBe(0);
    expect(applied.details.model_batch).toMatchObject({ applied: 1 });
    expect(await stamped('notes/one')).toBe(true);
    expect(fake.created.length).toBe(1);
  });

  test('gbrain batch pickup applies a stored transcript answer', async () => {
    const corpus = mkdtempSync(join(tmpdir(), 'batch-corpus-'));
    await engine.setConfig('dream.synthesize.session_corpus_dir', corpus);
    writeFileSync(join(ensureCorpusSpoolDir(corpus), sessionCorpusFileName('sess-a', 'default')), 'A careful session transcript about measured progress. '.repeat(40));
    await ledger.setSourceGrant(engine, 'default', (await ledger.sourceIncarnation(engine, 'default'))!, 1);
    await engine.setConfig(EXTRACT_ATOMS_ROUTE_KEY, 'batch');
    await run({ _transcripts: undefined, _pages: [], brainDir: corpus });
    expect(fake.created.length).toBe(1);
    answerAll('msgbatch_0');
    const picked = await pickupPass(engine, 'default', { transport: () => fake });
    expect(picked.applied).toEqual({ default: 1 });
    expect((await ledger.itemsInState(engine, 'extract_atoms', 'default', ['applied'])).length).toBe(1);
  });

  test('gbrain batch pickup publishes atoms without embedding them (it spends nothing new; the embedding backfill embeds them)', async () => {
    let embedCalls = 0;
    configureGateway({ chat_model: MODEL, embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: 1536, env: { ANTHROPIC_API_KEY: 'sk-test', OPENAI_API_KEY: 'sk-test' } } as never);
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => { embedCalls++; return { embeddings: values.map(() => new Array<number>(1536).fill(0.01)) }; }) as never);
    try {
      await engine.setConfig(EXTRACT_ATOMS_ROUTE_KEY, 'batch');
      await seed('notes/one');
      await run();
      answerAll('msgbatch_0');
      embedCalls = 0;
      const replay = await run({ batchReplayOnly: true });
      expect(replay.details.model_batch).toMatchObject({ applied: 1 });
      expect(embedCalls).toBe(0);
    } finally { __setEmbedTransportForTests(null); }
  });
});

describe('read-only review fixes (round 4)', () => {
  let normalCalls = 0;
  const countedReply = async (o: ChatOpts) => { normalCalls++; return syncReply(o); };
  beforeEach(() => { normalCalls = 0; });

  test('an explicit managed retry reruns the model now instead of queueing a batch', async () => {
    await engine.setConfig(EXTRACT_ATOMS_ROUTE_KEY, 'batch');
    await seed('notes/one');
    await run({ _managedRetry: { requestId: 'request-a', retryId: 'retry-a' }, _chat: countedReply });
    expect(normalCalls).toBe(1);
    expect(fake.created.length).toBe(0);
  });

  test('the recheck drops a captured page id whose slug now holds another page', async () => {
    await seed('notes/one');
    const recheck = atomBatchRecheck(engine, 'default', { slugs: new Map([['999999', 'notes/one']]) } as AtomBatchRun);
    expect(await recheck({ kind: 'page', key: '999999' })).toBe(false);
  });
});
