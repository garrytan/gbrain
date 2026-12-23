/**
 * Imported mail that no model has read for promises is read later, and `gbrain waiting` says so until then (#13281).
 *
 * Value: protects=a promise in imported mail reaches the open loops even when its one job was never queued, died or threw
 * its answer away, and `waiting` never says "complete" meanwhile; fails_when=a sweep that stops after it saved its cursor,
 * a used-up day, a missing key, an unknown excluded label, a dead job or a label changed during the call leaves the thread unread for good;
 * why_new=google-loops-recovery covers sweeps that finish and the managed catch-up, and nothing covers what `waiting` says;
 * seam=runGoogleSync against a fake Gmail and the open_loops operation, managed and unmanaged, on both engines, the model
 * stubbed at the chat transport; no_claim=what the extractor makes of a mail. Serial: clock and chat transport are global.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { __setChatTransportForTests, configureGateway, resetGateway, type ChatResult } from '../src/core/ai/gateway.ts';
import { renderWaitingSummary, type WaitingResult } from '../src/commands/loops.ts';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { loopsSpendBudgetKey, loopsSpendDay } from '../src/core/google/loops-spend.ts';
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

/** One job, a second after an hour, then one a day. */
const JOBS_PER_REVISION = 5;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const EMPTY = '{"commitments":[],"decisions_pending":[]}';
const PROMISE = JSON.stringify({ commitments: [{ direction: 'owed_by_me', text: 'Send the deck', counterparty_name: 'Peer Example',
  counterparty_email: 'peer@example.invalid', due_iso: null, quote: 'I will send you the deck by Friday.' }], decisions_pending: [] });
let answer: () => Promise<string> | string = () => EMPTY;
let calls = 0;
let refuse = false;

const withKey = () => configureGateway({ embedding_disabled: true, chat_model: 'anthropic:claude-sonnet-4-6', env: { ANTHROPIC_API_KEY: 'test-only-not-a-credential' } } as never);
const withoutKey = () => { __setChatTransportForTests(null); configureGateway({ embedding_disabled: true, chat_model: 'anthropic:claude-sonnet-4-6', env: {} } as never); };
const model = () => __setChatTransportForTests(async () => {
  calls++;
  const text = await answer();
  return { text, blocks: [{ type: 'text', text }], stopReason: refuse ? 'refusal' : 'end', model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic',
    usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 } } as ChatResult;
});
beforeEach(() => { calls = 0; refuse = false; answer = () => EMPTY; withKey(); model(); });
afterEach(() => setSystemTime());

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
  let cfg = parseGoogleSourceConfig(config, f.dir);
  const only = async (services: string) => {
    await engine.executeRaw("UPDATE sources SET config=config || jsonb_build_object('g_services',$2::text) WHERE id=$1", [f.id, services]);
    cfg = parseGoogleSourceConfig({ ...config, g_services: services }, f.dir);
  };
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
  const promises = async () => (await engine.executeRaw("SELECT 1 FROM open_loops WHERE source_id=$1 AND loop_type='commitment_owed_by_me'", [f.id])).length;
  return { id: f.id, gmail, threads, only, sync, arrives, changes, jobs, work, die, waiting, promises };
}

/** The same case on both engines, managed and not. */
function onEveryBrain(name: string, run: (engine: BrainEngine, managed: boolean) => Promise<void>): void {
  for (const managed of [true, false]) test(`${name} (${managed ? 'managed' : 'unmanaged'})`, () => withEnv(env, async () => {
    for (const engine of engines) {
      await engine.setConfig('loops.extraction_enabled', 'true');
      await engine.setConfig('loops.extraction_max_usd_per_day', '2');
      for (const table of ['mcp_spend_reservations', 'mcp_spend_log']) await engine.executeRaw(`DELETE FROM ${table}`);
      calls = 0;
      answer = () => EMPTY;
      await run(engine, managed);
      setSystemTime();
      if (!managed) { await disposePersistenceConsumer(engine); await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'); }
    }
  }), 240_000);
}
const later = (ms: number) => setSystemTime(new Date(Date.now() + ms));

describe('mail whose job was lost is read later', () => {
  onEveryBrain('after a sync that stopped once its cursor had passed the thread', async (engine, managed) => {
    const box = await mailbox(engine, managed, []);
    await box.sync();
    const [first, second] = [thread(1, Date.now() - HOUR), thread(2, Date.now() - 2 * HOUR)];
    box.threads.push(first, second);
    box.changes(first.tid, second.tid);
    const stop = new AbortController();
    let reads = 0;
    box.gmail.onRead = () => { if (++reads === 2) stop.abort(new Error('stopped')); };
    await box.sync({ signal: stop.signal }).catch(() => null);
    box.gmail.onRead = () => {};
    await box.sync();
    await box.sync();
    answer = () => PROMISE;
    await box.work();
    expect(new Set((await box.jobs()).map(j => j.data.threadId))).toEqual(new Set([first.tid, second.tid]));
    expect(await box.promises()).toBe(2);
    expect((await box.waiting()).completeness).toBe('complete');
  });

  onEveryBrain('after a first sync that was stopped, each thread once', async (engine, managed) => {
    const box = await mailbox(engine, managed, [thread(15, Date.now() - HOUR), thread(16, Date.now() - 5 * DAY), thread(17, Date.now() - 20 * DAY), thread(18, Date.now() - 60 * DAY)]);
    const stop = new AbortController();
    box.gmail.onRead = tid => { if (tid === box.threads[2]!.tid) stop.abort(new Error('stopped')); };
    await box.sync({ signal: stop.signal }).catch(() => null);
    box.gmail.onRead = () => {};
    for (let i = 0; i < 3; i++) await box.sync();
    expect((await box.jobs()).map(j => String(j.data.threadId)).sort()).toEqual(box.threads.slice(0, 3).map(t => t.tid).sort());
    answer = () => PROMISE;
    await box.work();
    expect(calls).toBe(3);
    await box.sync({ full: true });
    expect(await box.jobs()).toHaveLength(3);
    expect((await box.waiting()).completeness).toBe('complete');
  });

  onEveryBrain('after a day whose amount was used up', async (engine, managed) => {
    const box = await mailbox(engine, managed, []);
    await box.sync();
    const hold = await reserveGroup(engine, { budgetKey: loopsSpendBudgetKey(loopsSpendDay(Date.now())), capCents: null, estimatedCents: 200, model: 'anthropic:claude-sonnet-4-6', provider: 'anthropic' });
    await settle(engine, hold.reservationId, 200, 'test');
    box.arrives(thread(3, Date.now() - HOUR));
    await box.sync();
    expect(await box.jobs()).toEqual([]);
    expect(await box.waiting()).toMatchObject({ completeness: 'partial', unread_mail: [{ source_id: box.id, threads: 1, older: 0, given_up: 0 }] });
    later(DAY);
    await box.sync();
    const queued = await box.waiting();
    expect(queued).toMatchObject({ completeness: 'partial', unread_mail: [{ threads: 1, queued: 1 }] });
    expect(queued.text).toContain('1 of them wait in the queue');
    expect(queued.text).not.toContain('--full');
    answer = () => PROMISE;
    expect(await box.work()).toEqual(['extracted']);
    expect(await box.promises()).toBe(1);
    expect((await box.waiting()).completeness).toBe('complete');
  });

  onEveryBrain('after its job died: an hour later, then daily, and in the end only when asked', async (engine, managed) => {
    const box = await mailbox(engine, managed, []);
    await box.sync();
    box.arrives(thread(4, Date.now() - HOUR));
    await box.sync();
    await box.die();
    await box.sync();
    expect(await box.jobs()).toHaveLength(1);
    later(HOUR + 60_000);
    for (let n = 2; n <= JOBS_PER_REVISION; n++) {
      await box.sync();
      expect(await box.jobs()).toHaveLength(n);
      await box.die();
      await box.sync();
      expect(await box.jobs()).toHaveLength(n);
      later(DAY + 60_000);
    }
    await box.sync();
    expect(await box.jobs()).toHaveLength(JOBS_PER_REVISION);
    const unread = await box.waiting();
    expect(unread).toMatchObject({ completeness: 'partial', unread_mail: [{ threads: 1, given_up: 1 }] });
    expect(unread.text).toContain(`gbrain sync --source ${box.id} --full`);
    box.threads[0]!.labels = ['INBOX', 'SENT', 'STARRED'];
    box.changes(box.threads[0]!.tid);
    await box.sync();
    expect(await box.jobs()).toHaveLength(JOBS_PER_REVISION);
    await box.sync({ full: true });
    answer = () => PROMISE;
    expect(await box.work()).toEqual(['extracted']);
    expect((await box.waiting()).completeness).toBe('complete');
  });

  onEveryBrain('after a label changed while the model read it', async (engine, managed) => {
    const box = await mailbox(engine, managed, []);
    await box.sync();
    const t = thread(5, Date.now() - HOUR);
    box.arrives(t);
    await box.sync();
    answer = async () => { t.labels = ['INBOX', 'SENT', 'STARRED']; box.changes(t.tid); answer = () => PROMISE; await box.sync(); return EMPTY; };
    expect(await box.work()).toEqual(['stale_revision']);
    expect((await box.waiting()).completeness).toBe('partial');
    later(HOUR + 60_000);
    await box.sync();
    expect(await box.work()).toEqual(['extracted']);
    expect(await box.promises()).toBe(1);
    await box.sync();
    expect(await box.jobs()).toHaveLength(2);
  });

  onEveryBrain('after a sync that could not look up an excluded label', async (engine, managed) => {
    const box = await mailbox(engine, managed, []);
    await box.sync();
    await engine.setConfig('loops.extraction_exclude_labels', 'Private');
    box.threads.push(thread(11, Date.now() - HOUR), thread(12, Date.now() - HOUR, ['SENT', 'Label_7']));
    box.changes(box.threads[0]!.tid, box.threads[1]!.tid);
    await box.sync();
    expect(await box.jobs()).toEqual([]);
    expect(await box.waiting()).toMatchObject({ completeness: 'partial', unread_mail: [{ threads: 2, given_up: 0 }] });
    box.gmail.labels = [{ id: 'Label_7', name: 'Private' }];
    await box.sync();
    answer = () => PROMISE;
    expect(await box.work()).toEqual(['extracted']);
    expect((await box.waiting()).completeness).toBe('complete');
    await engine.unsetConfig('loops.extraction_exclude_labels');
  });

  onEveryBrain('when it was missed before this was recorded', async (engine, managed) => {
    const box = await mailbox(engine, managed, [thread(6, Date.now() - 2 * DAY), thread(7, Date.now() - 3 * DAY, ['CATEGORY_PROMOTIONS'])]);
    await engine.setConfig('loops.extraction_enabled', 'false');
    await box.sync();
    await engine.executeRaw("DELETE FROM op_checkpoints WHERE op='loops-extract-outcomes'");
    await engine.setConfig('loops.extraction_enabled', 'true');
    await box.sync();
    expect(await box.waiting()).toMatchObject({ completeness: 'partial', unread_mail: [{ threads: 1, queued: 1 }] });
    answer = () => PROMISE;
    expect(await box.work()).toEqual(['extracted']);
    expect(await box.promises()).toBe(1);
    for (let i = 0; i < 2; i++) await box.sync();
    box.gmail.reads.length = 0;
    await box.sync();
    expect(box.gmail.reads).toEqual([]);
    expect(await box.jobs()).toHaveLength(1);
  });
});

test('older mail that the catch-up finds on PGLite still waits for the user\'s yes', () => withEnv(env, async () => {
  const engine = engines.find(e => e.kind === 'pglite')!;
  await engine.setConfig('loops.extraction_enabled', 'false');
  const box = await mailbox(engine, false, [thread(13, Date.now() - 2 * DAY), thread(14, Date.now() - HOUR)]);
  await box.sync();
  await engine.setConfig('loops.extraction_enabled', 'true');
  await engine.setConfig('loops.mail_read_since', new Date(Date.now() - DAY).toISOString());
  await box.sync();
  expect(await box.jobs()).toHaveLength(2);
  const { runLoopsDrain } = await import('../src/core/google/loops-drain.ts');
  for (let i = 0; i < 2; i++) {
    await runLoopsDrain(engine, { deadlineAtMs: Date.now() + 30_000, maxJobs: 10, yieldMs: 0, log: () => {} });
    await box.sync({ full: true });
  }
  expect(calls).toBe(1);
  const answered = await box.waiting();
  expect(answered).toMatchObject({ completeness: 'partial', unread_mail: [{ threads: 1, older: 1, queued: 0, given_up: 0 }] });
  expect(answered.text).toContain('gbrain loops read-older');
  expect(answered.text).not.toContain('--full');
}), 120_000);

describe('nothing is paid for twice, or after a stop', () => {
  const star = (box: Awaited<ReturnType<typeof mailbox>>, t: Thread) => { t.labels = ['INBOX', 'SENT', 'STARRED']; box.changes(t.tid); };

  onEveryBrain('a thread read by a retry or by the catch-up is not read again when a label changes', async (engine, managed) => {
    const box = await mailbox(engine, managed, [thread(20, Date.now() - DAY)]);
    withoutKey();
    await box.sync();
    withKey();
    model();
    await box.sync();
    expect(await box.work()).toEqual(['extracted']);
    box.arrives(thread(21, Date.now() - HOUR));
    await box.sync();
    await box.die();
    later(HOUR + 60_000);
    await box.sync();
    expect(await box.work()).toEqual(['extracted']);
    for (const t of box.threads) { star(box, t); await box.sync(); await box.sync({ full: true }); }
    expect(await box.work()).toEqual([]);
    expect(calls).toBe(2);
    expect((await box.waiting()).completeness).toBe('complete');
  });

  onEveryBrain('a thread the model refused stays settled', async (engine, managed) => {
    const box = await mailbox(engine, managed, [thread(22, Date.now() - HOUR)]);
    await box.sync();
    refuse = true;
    expect(await box.work()).toEqual(['refused']);
    refuse = false;
    for (let i = 0; i < 2; i++) await box.sync();
    star(box, box.threads[0]!);
    await box.sync({ full: true });
    expect(await box.work()).toEqual([]);
    expect(calls).toBe(1);
  });

  onEveryBrain('a job the user cancels is queued again only when asked', async (engine, managed) => {
    const box = await mailbox(engine, managed, []);
    await box.sync();
    const { MinionQueue } = await import('../src/core/minions/queue.ts');
    box.arrives(thread(23, Date.now() - HOUR));
    await box.sync();
    await new MinionQueue(engine).cancelJob((await box.jobs())[0]!.id);
    for (let i = 0; i < 2; i++) { later(DAY + 60_000); await box.sync(); }
    star(box, box.threads[0]!);
    await box.sync();
    expect((await box.jobs()).map(j => j.status)).toEqual(['cancelled']);
    expect(await box.waiting()).toMatchObject({ completeness: 'partial', unread_mail: [{ threads: 1, given_up: 1 }] });
    await box.sync({ full: true });
    expect(await box.work()).toEqual(['extracted']);
  });

  onEveryBrain('text that was read is not read again when the reply after it is deleted', async (engine, managed) => {
    const box = await mailbox(engine, managed, []);
    await box.sync();
    const t = thread(24, Date.now() - 2 * HOUR);
    box.arrives(t);
    await box.sync();
    await box.work();
    const first = t.ms;
    t.ms = Date.now() - HOUR;
    box.changes(t.tid);
    await box.sync();
    await box.die();
    t.ms = first;
    box.changes(t.tid);
    await box.sync();
    later(HOUR + 60_000);
    await box.sync();
    expect(await box.work()).toEqual([]);
    expect(calls).toBe(1);
    expect((await box.waiting()).completeness).toBe('complete');
  });

  onEveryBrain('a read whose outcome could not be recorded counts from its job', async (engine, managed) => {
    const box = await mailbox(engine, managed, []);
    await box.sync();
    const t = thread(25, Date.now() - 2 * HOUR);
    box.arrives(t);
    await box.sync();
    const [job] = await box.jobs();
    t.ms = Date.now() - HOUR;
    box.changes(t.tid);
    withoutKey();
    await box.sync();
    withKey();
    model();
    await engine.executeRaw("UPDATE minion_jobs SET status='completed', finished_at=now(), result=$2::text::jsonb WHERE id=$1", [job!.id, JSON.stringify({ status: 'extracted', read_through_ms: t.ms })]);
    await box.sync({ full: true });
    expect(await box.jobs()).toHaveLength(1);
    expect((await box.waiting()).completeness).toBe('complete');
  });

  onEveryBrain('a sync without Gmail queues no mail', async (engine, managed) => {
    const box = await mailbox(engine, managed, [thread(26, Date.now() - HOUR)]);
    withoutKey();
    await box.sync();
    withKey();
    model();
    await box.only('contacts');
    await box.sync();
    expect(await box.jobs()).toEqual([]);
  });

  onEveryBrain('nothing is queued or read while the switch cannot be read, and the answer is partial', async (engine, managed) => {
    const box = await mailbox(engine, managed, [thread(27, Date.now() - HOUR)]);
    await box.sync();
    const read = engine.getConfig.bind(engine);
    engine.getConfig = async key => { if (key === 'loops.extraction_enabled') throw new Error('unreadable'); return await read(key); };
    try {
      await expect(box.work()).rejects.toThrow('unreadable');
      await box.sync();
      expect((await box.waiting()).completeness).toBe('partial');
    } finally { Reflect.deleteProperty(engine, 'getConfig'); }
    expect(calls).toBe(0);
    expect((await box.jobs()).map(j => j.status)).toEqual(['waiting']);
    expect(await box.work()).toEqual(['extracted']);
  });

  onEveryBrain('a job the user paused is not replaced by another one', async (engine, managed) => {
    const box = await mailbox(engine, managed, []);
    await box.sync();
    const { MinionQueue } = await import('../src/core/minions/queue.ts');
    box.arrives(thread(35, Date.now() - HOUR));
    await box.sync();
    const [job] = await box.jobs();
    await new MinionQueue(engine).pauseJob(job!.id);
    later(2 * DAY);
    await box.sync();
    await box.sync({ full: true });
    expect((await box.jobs()).map(j => j.status)).toEqual(['paused']);
    const answered = await box.waiting();
    expect(answered).toMatchObject({ completeness: 'partial', unread_mail: [{ threads: 1, queued: 1, older: 0 }] });
    await new MinionQueue(engine).resumeJob(job!.id);
    expect(await box.work()).toEqual(['extracted']);
  });

  onEveryBrain('a job that paid for a call before the daily amount refused the next one counts as a try', async (engine, managed) => {
    const box = await mailbox(engine, managed, []);
    await box.sync();
    box.arrives(thread(36, Date.now() - HOUR));
    for (let day = 0; day < JOBS_PER_REVISION + 2; day++) {
      await box.sync();
      const waiting = (await box.jobs()).find(j => j.status === 'waiting');
      if (waiting) await engine.executeRaw("INSERT INTO mcp_spend_reservations(reservation_id, client_id, job_id, estimated_cents, model, provider, status, expires_at) VALUES($1,'test',$2,3,'m','p','settled',now())", [crypto.randomUUID(), waiting.id]);
      await box.die('cost_cap_exceeded: the group reached its cap');
      later(DAY + 60_000);
    }
    expect(await box.jobs()).toHaveLength(JOBS_PER_REVISION);
    expect(await box.waiting()).toMatchObject({ unread_mail: [{ given_up: 1 }] });
  });

  test('older mail on PGLite waits for a yes also when the newer reply was deleted', () => withEnv(env, async () => {
    const engine = engines.find(e => e.kind === 'pglite')!;
    const t: Thread = { ...thread(28, Date.now() - HOUR), first: Date.now() - 2 * DAY };
    const box = await mailbox(engine, false, []);
    await box.sync();
    await engine.setConfig('loops.mail_read_since', new Date(Date.now() - DAY).toISOString());
    withoutKey();
    box.arrives(t);
    await box.sync();
    t.ms = t.first!;
    delete t.first;
    box.changes(t.tid);
    await box.sync();
    withKey();
    model();
    await box.sync();
    const { runLoopsDrain } = await import('../src/core/google/loops-drain.ts');
    await runLoopsDrain(engine, { deadlineAtMs: Date.now() + 30_000, maxJobs: 10, yieldMs: 0, log: () => {} });
    expect(calls).toBe(0);
    expect(await box.waiting()).toMatchObject({ completeness: 'partial', unread_mail: [{ older: 1 }] });
    await engine.unsetConfig('loops.mail_read_since');
  }), 120_000);
});

describe('a thread that waits is not given up on', () => {
  onEveryBrain('when the daily amount refused its job again and again', async (engine, managed) => {
    const box = await mailbox(engine, managed, []);
    await box.sync();
    box.arrives(thread(29, Date.now() - HOUR));
    for (let n = 1; n <= JOBS_PER_REVISION + 2; n++) {
      await box.sync();
      expect(await box.jobs()).toHaveLength(n);
      await box.die('cost_cap_exceeded: the group reached its cap');
      await box.sync();
      expect(await box.jobs()).toHaveLength(n);
      later(DAY);
    }
    expect(await box.waiting()).toMatchObject({ unread_mail: [{ threads: 1, given_up: 0 }] });
  });

  onEveryBrain('when it was in the trash while its job ran', async (engine, managed) => {
    const box = await mailbox(engine, managed, []);
    await box.sync();
    const t = thread(30, Date.now() - HOUR);
    box.arrives(t);
    await box.sync();
    t.labels = ['TRASH'];
    box.changes(t.tid);
    await box.sync();
    await box.work();
    expect(calls).toBe(0);
    t.labels = ['INBOX', 'SENT'];
    box.changes(t.tid);
    await box.sync({ full: true });
    answer = () => PROMISE;
    expect(await box.work()).toEqual(['extracted']);
    expect(await box.promises()).toBe(1);
  });

  onEveryBrain('when its earlier jobs were pruned', async (engine, managed) => {
    const box = await mailbox(engine, managed, []);
    await box.sync();
    box.arrives(thread(31, Date.now() - HOUR));
    await box.sync();
    await box.die();
    later(HOUR + 60_000);
    await box.sync();
    await engine.executeRaw("UPDATE minion_jobs SET status='completed', finished_at=$2::timestamptz, result='{\"status\":\"skipped\",\"reason\":\"stale_revision\"}'::jsonb WHERE status='waiting' AND data->>'sourceId'=$1", [box.id, new Date().toISOString()]);
    await engine.executeRaw("DELETE FROM minion_jobs WHERE id=(SELECT min(id) FROM minion_jobs WHERE name='loops_extract' AND data->>'sourceId'=$1)", [box.id]);
    later(DAY + 60_000);
    await box.sync();
    expect((await box.jobs()).map(j => j.status)).toEqual(['completed', 'waiting']);
  });
});

describe('gbrain waiting', () => {
  onEveryBrain('counts mail from before the update that the catch-up has not come to', async (engine, managed) => {
    const box = await mailbox(engine, managed, [thread(32, Date.now() - 2 * DAY), thread(33, Date.now() - 3 * DAY), thread(34, Date.now() - 3 * DAY, ['CATEGORY_PROMOTIONS'])]);
    await engine.setConfig('loops.extraction_enabled', 'false');
    await box.sync();
    await engine.executeRaw("DELETE FROM op_checkpoints WHERE op='loops-extract-outcomes'");
    await engine.setConfig('loops.extraction_enabled', 'true');
    withoutKey();
    await box.sync();
    expect(await box.waiting()).toMatchObject({ completeness: 'partial', no_chat_model: true, unread_mail: [{ threads: 2 }] });
    withKey();
    model();
    await box.sync();
    expect(await box.work()).toEqual(['extracted', 'extracted']);
    await box.sync();
    expect((await box.waiting()).completeness).toBe('complete');
  });

  onEveryBrain('says what is missing without a key, and nothing once the user turned reading mail off', async (engine, managed) => {
    const box = await mailbox(engine, managed, [thread(8, Date.now() - HOUR), thread(9, Date.now() - HOUR, ['CATEGORY_PROMOTIONS'])]);
    withoutKey();
    await box.sync();
    const local = await box.waiting();
    expect(local).toMatchObject({ completeness: 'partial', no_chat_model: true, unread_mail: [{ threads: 1 }] });
    expect(local.text).toContain('1 mail thread(s)');
    expect(local.text).toContain('needs a chat model key');
    expect(local.text).not.toContain('--full');
    const remote = await box.waiting(true);
    expect(remote).toMatchObject({ completeness: 'partial', unread_mail: [{ source_id: box.id, threads: 1 }] });
    expect(JSON.stringify(remote.unread_mail)).not.toContain('Topic');
    expect(renderWaitingSummary(remote, { thinClient: true })).toContain('were imported but not read for promises yet');
    for (const [key, value] of [['loops.extraction_enabled', 'false'], ['loops.extraction_max_usd_per_day', '0']] as const) {
      await engine.setConfig('loops.extraction_enabled', 'true');
      await engine.setConfig(key, value);
      expect((await box.waiting()).completeness).toBe('complete');
    }
    await engine.setConfig('loops.extraction_max_usd_per_day', '2');
    withKey();
    model();
    await box.sync();
    expect(await box.work()).toEqual(['extracted']);
    expect(calls).toBe(1);
    expect((await box.waiting()).completeness).toBe('complete');
  });

  onEveryBrain('counts a thread again when newer mail arrives, also when the older job ends last', async (engine, managed) => {
    const box = await mailbox(engine, managed, []);
    await box.sync();
    const t = thread(10, Date.now() - 2 * HOUR);
    box.arrives(t);
    await box.sync();
    const [old] = await box.jobs();
    await box.work();
    expect((await box.waiting()).completeness).toBe('complete');
    t.ms = Date.now() - HOUR;
    box.changes(t.tid);
    await box.sync();
    const { recordLoopsExtractOutcome } = await import('../src/core/google/loop-catchup.ts');
    await recordLoopsExtractOutcome(engine, box.id, String(old!.data.slug), { rev: Number(old!.data.newestMs), outcome: 'extracted', catchup: false });
    expect((await box.waiting()).completeness).toBe('partial');
    await box.work();
    expect((await box.waiting()).completeness).toBe('complete');
  });
});
