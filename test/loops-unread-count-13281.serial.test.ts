/**
 * `gbrain waiting` counts the mail threads that were not read for promises instead of saying "You are clean" (#13281).
 *
 * Value: protects=an empty answer is only called clean when the mail behind it was read; fails_when=a thread whose job
 * was never queued, still waits, died or threw its answer away is not counted, or one that was read or never had to be is;
 * why_new=nothing covers what `waiting` says about mail without a held item; seam=runGoogleSync against a fake Gmail and
 * the open_loops operation, managed and unmanaged, on both engines, the model stubbed at the chat transport;
 * no_claim=what the extractor makes of a mail. Serial: the chat transport is global.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { __setChatTransportForTests, configureGateway, resetGateway, type ChatResult } from '../src/core/ai/gateway.ts';
import { renderWaitingSummary, type WaitingResult } from '../src/commands/loops.ts';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { loopsSpendBudgetKey, loopsSpendDay } from '../src/core/google/loops-spend.ts';
import { recordLoopsExtractOutcome } from '../src/core/google/loop-catchup.ts';
import { makeLoopsExtractHandler } from '../src/core/minions/handlers/loops-extract.ts';
import { reserveGroup, settle } from '../src/core/minions/budget-meter.ts';
import { operationsByName } from '../src/core/operations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { createConnectorFixture, googleConfig, json, options, withGoogleAccount } from './helpers/connector-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const fixture = createConnectorFixture();
const { engines, env, source } = fixture;
beforeAll(fixture.setup, 120_000);
afterAll(async () => { __setChatTransportForTests(null); resetGateway(); await fixture.teardown(); });

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const EMPTY = '{"commitments":[],"decisions_pending":[]}';

const withKey = () => configureGateway({ embedding_disabled: true, chat_model: 'anthropic:claude-sonnet-4-6', env: { ANTHROPIC_API_KEY: 'test-only-not-a-credential' } } as never);
const withoutKey = () => { __setChatTransportForTests(null); configureGateway({ embedding_disabled: true, chat_model: 'anthropic:claude-sonnet-4-6', env: {} } as never); };
const model = (stopReason: ChatResult['stopReason'] = 'end') => __setChatTransportForTests(async () => {
  const text = EMPTY;
  return { text, blocks: [{ type: 'text', text }], stopReason, model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic',
    usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 } } as ChatResult;
});

interface Thread { tid: string; ms: number; labels?: string[]; /** An earlier message. */ first?: number }
const thread = (n: number, ms: number, labels?: string[]): Thread => ({ tid: `17cc000000000${String(n).padStart(3, '0')}`, ms, ...(labels ? { labels } : {}) });

/** One source with its fake Gmail: a windowed listing, a change feed and thread reads. */
async function mailbox(engine: BrainEngine, managed: boolean, threads: Thread[]) {
  const config = { ...googleConfig, g_services: 'gmail', g_history_days: 90 };
  await engine.executeRaw('DELETE FROM minion_jobs');
  const f = await source(engine, config);
  if (!managed) {
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  }
  const cfg = parseGoogleSourceConfig(config, f.dir);
  const gmail = { labels: [] as Array<{ id: string; name: string }>, historyId: 1000, changed: [] as string[], reads: [] as string[], onRead: (_tid: string) => {} };
  const fetcher = async (url: string) => {
    const u = new URL(url);
    if (u.hostname.startsWith('people')) return json({ connections: [], nextSyncToken: 's1' });
    if (u.pathname.endsWith('/settings/sendAs')) return json({ sendAs: [] });
    if (u.pathname.endsWith('/users/me/labels')) return json({ labels: gmail.labels });
    if (u.pathname.endsWith('/users/me/profile')) return json({ emailAddress: cfg.account, historyId: String(gmail.historyId) });
    if (u.pathname.endsWith('/users/me/messages')) {
      const q = u.searchParams.get('q') ?? '';
      const after = Number(/after:(\d+)/.exec(q)?.[1] ?? 0), before = Number(/before:(\d+)/.exec(q)?.[1] ?? Infinity);
      return json({ messages: threads.filter(t => t.ms / 1000 >= after && t.ms / 1000 < before).sort((a, b) => b.ms - a.ms).map(t => ({ id: `m${t.tid}`, threadId: t.tid })) });
    }
    if (u.pathname.endsWith('/users/me/history')) {
      const since = Number(u.searchParams.get('startHistoryId'));
      const history = since >= gmail.historyId ? [] : gmail.changed.map((threadId, i) => ({ id: String(since + i + 1), messages: [{ threadId }] }));
      return json({ historyId: String(gmail.historyId), history });
    }
    const tid = /\/users\/me\/threads\/([^/]+)$/.exec(u.pathname)?.[1];
    const t = threads.find(x => x.tid === tid);
    if (!t) return json({ error: { code: 404, message: 'Requested entity was not found.' } }, 404);
    gmail.reads.push(t.tid);
    gmail.onRead(t.tid);
    return json({ id: t.tid, messages: [...(t.first ? [t.first] : []), t.ms].map(ms => ({ id: `m${ms === t.ms ? '' : 'f'}${t.tid}`, threadId: t.tid, labelIds: t.labels ?? ['INBOX', 'SENT'], internalDate: String(ms),
      payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: t.labels?.includes('CATEGORY_PROMOTIONS') ? 'Shop <shop@example.invalid>' : cfg.account }, { name: 'To', value: 'Peer <peer@example.invalid>' }, { name: 'Subject', value: `Topic ${t.tid}` }],
        body: { data: Buffer.from('I will send you the deck by Friday.').toString('base64url') } } })) });
  };
  const sync = async (opts: { full?: boolean; signal?: AbortSignal } = {}) => {
    const write = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try { return await runGoogleSync(engine, f.id, cfg, { ...options, ...opts }, withGoogleAccount(fetcher, cfg.account)); } finally { process.stderr.write = write; }
  };
  const arrives = (t: Thread) => { threads.push(t); changes(t.tid); };
  const changes = (...tids: string[]) => { gmail.changed = tids; gmail.historyId += 1 + tids.length; };
  const jobs = () => engine.executeRaw<{ id: number; status: string; data: Record<string, unknown> }>(
    "SELECT id, status, data FROM minion_jobs WHERE name='loops_extract' AND data->>'sourceId'=$1 ORDER BY id", [f.id]);
  /** What a job worker does with the waiting jobs. */
  const work = async (): Promise<string[]> => {
    const done: string[] = [];
    for (const job of (await jobs()).filter(j => j.status === 'waiting')) {
      const result = await makeLoopsExtractHandler(engine)({ id: job.id, data: job.data } as never) as { status: string; reason?: string };
      await engine.executeRaw("UPDATE minion_jobs SET status='completed', result=$2::text::jsonb, finished_at=$3::timestamptz WHERE id=$1", [job.id, JSON.stringify(result), new Date().toISOString()]);
      done.push(result.reason ?? result.status);
    }
    return done;
  };
  const die = (error = 'the provider did not answer') => engine.executeRaw("UPDATE minion_jobs SET status='dead', error_text=$3, finished_at=$2::timestamptz WHERE name='loops_extract' AND data->>'sourceId'=$1 AND status='waiting'", [f.id, new Date().toISOString(), error]);
  const waiting = async (remote = false): Promise<WaitingResult> => await operationsByName.open_loops!.handler({ engine, config: { engine: engine.kind }, sourceId: f.id, remote, dryRun: false,
    logger: { info() {}, warn() {}, error() {} }, ...(remote ? { auth: { token: 't', clientId: 'c', scopes: ['read'], sourceId: f.id, allowedSources: [f.id] } } : {}) } as never, { group_by: 'counterparty' }) as WaitingResult;
  return { id: f.id, gmail, threads, sync, arrives, changes, jobs, work, die, waiting };
}

/** The same case on both engines, managed and not. */
function onEveryBrain(name: string, run: (engine: BrainEngine, managed: boolean) => Promise<void>): void {
  for (const managed of [true, false]) test(`${name} (${managed ? 'managed' : 'unmanaged'})`, () => withEnv(env, async () => {
    for (const engine of engines) {
      withKey(); model();
      await engine.setConfig('loops.extraction_enabled', 'true');
      await engine.setConfig('loops.extraction_max_usd_per_day', '2');
      for (const table of ['mcp_spend_reservations', 'mcp_spend_log']) await engine.executeRaw(`DELETE FROM ${table}`);
      await run(engine, managed);
      if (!managed) { await disposePersistenceConsumer(engine); await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'); }
    }
  }), 240_000);
}

const counted = (box: { id: string }, threads: number) => ({ completeness: 'partial', unread_mail: [{ source_id: box.id, threads }] });

onEveryBrain('mail that waits in the queue or whose job died counts until it is read', async (engine, managed) => {
  const box = await mailbox(engine, managed, [thread(1, Date.now() - HOUR), thread(2, Date.now() - 2 * HOUR)]);
  await box.sync();
  const answer = await box.waiting();
  expect(answer).toMatchObject(counted(box, 2));
  expect(answer.text).not.toContain('You are clean');
  expect(answer.text).toContain(`2 mail threads of ${box.id} from the last 30 days`);
  expect(renderWaitingSummary(await box.waiting(true))).toContain(`2 mail threads of ${box.id} from the last 30 days`);
  await box.die();
  expect(await box.waiting()).toMatchObject(counted(box, 2));
  await engine.executeRaw("UPDATE minion_jobs SET status='waiting' WHERE name='loops_extract'");
  expect(await box.work()).toEqual(['extracted', 'extracted']);
  const clean = await box.waiting();
  expect(clean.completeness).toBe('complete');
  expect(clean).not.toHaveProperty('unread_mail');
  await box.sync({ full: true });
  expect((await box.waiting()).completeness).toBe('complete');
});

onEveryBrain('mail that never got a job counts: no chat model key, a used-up day, a sync that stopped', async (engine, managed) => {
  const box = await mailbox(engine, managed, []);
  await box.sync();
  expect((await box.waiting()).completeness).toBe('complete');
  withoutKey();
  box.arrives(thread(3, Date.now() - HOUR));
  await box.sync();
  expect(await box.waiting()).toMatchObject(counted(box, 1));
  withKey(); model();
  const hold = await reserveGroup(engine, { budgetKey: loopsSpendBudgetKey(loopsSpendDay(Date.now())), capCents: null, estimatedCents: 200, model: 'anthropic:claude-sonnet-4-6', provider: 'anthropic' });
  await settle(engine, hold.reservationId, 200, 'test');
  box.arrives(thread(4, Date.now() - HOUR));
  await box.sync();
  expect(await box.waiting()).toMatchObject(counted(box, 2));
  const [first, second] = [thread(5, Date.now() - HOUR), thread(6, Date.now() - 2 * HOUR)];
  box.threads.push(first, second);
  box.changes(first.tid, second.tid);
  const stop = new AbortController();
  let reads = 0;
  box.gmail.onRead = () => { if (++reads === 2) stop.abort(new Error('stopped')); };
  await box.sync({ signal: stop.signal }).catch(() => null);
  box.gmail.onRead = () => {};
  await box.sync();
  await box.sync();
  expect(await box.waiting()).toMatchObject(counted(box, 4));
  expect(await box.jobs()).toEqual([]);
});

onEveryBrain('mail synced before the update counts by its jobs', async (engine, managed) => {
  const box = await mailbox(engine, managed, [thread(7, Date.now() - HOUR), thread(8, Date.now() - 2 * HOUR)]);
  await box.sync();
  await engine.executeRaw("DELETE FROM op_checkpoints WHERE op='loops-extract-outcomes'");
  expect(await box.waiting()).toMatchObject(counted(box, 2));
  await engine.executeRaw("UPDATE minion_jobs SET status='completed' WHERE name='loops_extract'");
  expect((await box.waiting()).completeness).toBe('complete');
});

onEveryBrain('newer mail in a thread counts also when the job for the older mail ends after it', async (engine, managed) => {
  const box = await mailbox(engine, managed, [thread(9, Date.now() - 3 * HOUR)]);
  await box.sync();
  const [older] = await box.jobs();
  withoutKey();
  box.threads[0]!.first = box.threads[0]!.ms;
  box.threads[0]!.ms = Date.now() - HOUR;
  box.changes(box.threads[0]!.tid);
  await box.sync();
  await recordLoopsExtractOutcome(engine, box.id, String(older!.data.slug), { rev: Number(older!.data.newestMs), outcome: 'extracted', catchup: false });
  await engine.executeRaw("UPDATE minion_jobs SET status='completed' WHERE id=$1", [older!.id]);
  expect(await box.waiting()).toMatchObject(counted(box, 1));
});

onEveryBrain('bulk mail, trashed mail and mail the user turned reading off for do not count', async (engine, managed) => {
  const box = await mailbox(engine, managed, [thread(10, Date.now() - HOUR, ['INBOX', 'CATEGORY_PROMOTIONS']), thread(11, Date.now() - 2 * HOUR)]);
  await box.sync();
  expect(await box.waiting()).toMatchObject(counted(box, 1));
  for (const [key, off, on] of [['loops.extraction_enabled', 'false', 'true'], ['loops.extraction_max_usd_per_day', '0', '2']] as const) {
    await engine.setConfig(key, off);
    expect((await box.waiting()).completeness).toBe('complete');
    await engine.setConfig(key, on);
  }
  box.threads[1]!.labels = ['TRASH'];
  box.changes(box.threads[1]!.tid);
  await box.sync();
  expect((await box.waiting()).completeness).toBe('complete');
});

onEveryBrain('mail the model refused to read counts until it is trashed', async (engine, managed) => {
  const box = await mailbox(engine, managed, [thread(12, Date.now() - HOUR)]);
  await box.sync();
  model('refusal');
  expect(await box.work()).toEqual(['refused']);
  expect(await box.waiting()).toMatchObject(counted(box, 1));
  await box.sync({ full: true });
  expect(await box.waiting()).toMatchObject(counted(box, 1));
  box.threads[0]!.labels = ['TRASH'];
  box.changes(box.threads[0]!.tid);
  await box.sync();
  expect((await box.waiting()).completeness).toBe('complete');
});

onEveryBrain('mail that a changed label makes readable counts, also when the catch-up had settled it', async (engine, managed) => {
  const box = await mailbox(engine, managed, [thread(13, Date.now() - HOUR, ['INBOX', 'CATEGORY_PROMOTIONS'])]);
  await box.sync();
  const [page] = await engine.executeRaw<{ slug: string; date: string }>("SELECT slug, frontmatter->>'date' AS date FROM pages WHERE source_id=$1 AND type='email'", [box.id]);
  await recordLoopsExtractOutcome(engine, box.id, page!.slug, { rev: Date.parse(page!.date), outcome: 'skipped:ineligible_bulk_category', catchup: true });
  expect((await box.waiting()).completeness).toBe('complete');
  box.threads[0]!.labels = ['INBOX', 'SENT'];
  box.changes(box.threads[0]!.tid);
  await box.sync();
  expect(await box.waiting()).toMatchObject(counted(box, 1));
});

onEveryBrain('muted mail and mail no model may read do not count', async (engine, managed) => {
  const box = await mailbox(engine, managed, [thread(14, Date.now() - HOUR), thread(15, Date.now() - 2 * HOUR), thread(16, Date.now() - 3 * HOUR)]);
  await box.sync();
  expect(await box.waiting()).toMatchObject(counted(box, 3));
  const [page] = await engine.executeRaw<{ slug: string; date: string }>("SELECT slug, frontmatter->>'date' AS date FROM pages WHERE source_id=$1 AND frontmatter->>'thread_id'=$2", [box.id, thread(16, 0).tid]);
  await recordLoopsExtractOutcome(engine, box.id, page!.slug, { rev: Date.parse(page!.date), outcome: 'skipped:suppressed', catchup: false });
  await box.sync({ full: true });
  expect(await box.waiting()).toMatchObject(counted(box, 2));
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  for (const [n, fields] of [[14, { extract_atoms: false }], [15, { ingest_tier: 'record' }]] as const) {
    await engine.executeRaw("UPDATE pages SET frontmatter = frontmatter || $3::text::jsonb WHERE source_id=$1 AND frontmatter->>'thread_id'=$2", [box.id, thread(n, 0).tid, JSON.stringify(fields)]);
  }
  if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  expect((await box.waiting()).completeness).toBe('complete');
});
