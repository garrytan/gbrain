/**
 * New mail is checked for promises on PGLite, which has no job worker (#13296).
 *
 * Value: protects=a promise in a mail reaches the open loops on the default engine, without a paid run over mail that
 * piled up before the upgrade, without spending where the user turned it off, and without paying twice for one thread;
 * fails_when=nothing runs `loops_extract` on PGLite, an old backlog is read unasked, or a missing key, a switch or a
 * refused key uses up the jobs' attempts;
 * why_new=facts-drain.test.ts covers `facts-absorb` only, and the loops-extract suites call the handler themselves;
 * seam=runFactsDrain and the cycle phase on a real PGLite brain, the model stubbed at the gateway's chat transport;
 * no_claim=what the extractor makes of a mail (test/loops-extract-run.serial.test.ts).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { __setChatTransportForTests, configureGateway, resetGateway, type ChatResult } from '../src/core/ai/gateway.ts';
import { readOlderMail } from '../src/commands/loops-read-older.ts';
import { runPhaseFactsDrain } from '../src/core/cycle/facts-drain.ts';
import { __resetFactsDrainNoticesForTests, runFactsDrain, takeFactsDrainNotice } from '../src/core/facts/drain.ts';
import { __resetLoopsDrainNoticesForTests } from '../src/core/google/loops-drain.ts';
import { pendingLoopsExtractDepth } from '../src/core/google/loop-catchup.ts';
import { MAIL_READ_SINCE_KEY, mailReadSince, previewOlderMail, runOlderMailAdministration } from '../src/core/google/loops-older-mail.ts';
import { loopsExtractSpendAuthorization } from '../src/core/google/loops-spend.ts';
import { jobSpendAuthorization } from '../src/core/minions/spend-authorization.ts';
import { _resetLlmHaltCooldownsForTests } from '../src/core/minions/llm-halt-cooldown.ts';
import { UnrecoverableError } from '../src/core/minions/errors.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { withEnv } from './helpers/with-env.ts';

const SRC = 'mail';
const DAY = 86_400_000;
const MODEL = 'anthropic:claude-sonnet-4-6';
const NO_KEYS = { ANTHROPIC_API_KEY: undefined, OPENAI_API_KEY: undefined, GEMINI_API_KEY: undefined, GOOGLE_API_KEY: undefined, GBRAIN_MODEL: undefined };
const KEYS = { ANTHROPIC_API_KEY: 'test-only-not-a-credential' };
let engine: PGLiteEngine;
let read: string[] = [];
let answer: (subject: string) => Promise<string> | string = () => EMPTY;
const EMPTY = '{"commitments":[],"decisions_pending":[]}';
const promise = (text: string) => JSON.stringify({ commitments: [{ direction: 'owed_by_me', text, counterparty_name: 'Alice Example',
  counterparty_email: 'alice@example.com', due_iso: null, quote: 'I will send you the deck by Friday.' }], decisions_pending: [] });

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);
afterAll(async () => { __setChatTransportForTests(null); resetGateway(); await engine.disconnect(); });
afterEach(() => { __resetFactsDrainNoticesForTests(); __resetLoopsDrainNoticesForTests(); });
beforeEach(async () => {
  for (const sql of ['DELETE FROM minion_jobs', 'DELETE FROM open_loops', 'DELETE FROM mcp_spend_reservations', 'DELETE FROM op_checkpoints', "DELETE FROM pages WHERE source_id = 'mail'",
    "DELETE FROM config WHERE key LIKE 'loops.%' OR key LIKE 'facts.%'"]) await engine.executeRaw(sql);
  await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"kind":"google"}'::jsonb) ON CONFLICT (id) DO NOTHING`, [SRC]);
  read = [];
  answer = () => EMPTY;
  _resetLlmHaltCooldownsForTests();
  __resetFactsDrainNoticesForTests();
  __resetLoopsDrainNoticesForTests();
  configureGateway({ embedding_disabled: true, chat_model: MODEL, env: KEYS } as never);
  __setChatTransportForTests(async (opts) => {
    const subject = /subject="([^"]*)"/.exec(JSON.stringify(opts.messages).replaceAll('\\"', '"'))?.[1] ?? '';
    read.push(subject);
    const text = await answer(subject);
    return { text, blocks: [{ type: 'text', text }], stopReason: 'end', model: MODEL, providerId: 'anthropic',
      usage: { input_tokens: 900, output_tokens: 60, cache_read_tokens: 0, cache_creation_tokens: 0 } } as ChatResult;
  });
});

const slugOf = (subject: string) => `emails/${subject.toLowerCase().replaceAll(' ', '-')}`;
/** The page a sync writes for a thread. */
async function page(subject: string, arrivedMs: number): Promise<string> {
  const slug = slugOf(subject);
  await engine.putPage(slug, { type: 'email', title: subject, compiled_truth: 'Me: I will send you the deck by Friday.', timeline: '',
    frontmatter: { thread_id: `thread-${slug}`, message_id: `m-${arrivedMs}`, date: new Date(arrivedMs).toISOString(), from: 'me@example.com' } } as never, { sourceId: SRC });
  return slug;
}
/** That page and the job the Gmail sweep queues for it, or only the job when the page is already there. */
async function mail(subject: string, arrivedMs: number, written = false): Promise<number> {
  const slug = written ? slugOf(subject) : await page(subject, arrivedMs);
  const job = await new MinionQueue(engine).add('loops_extract', { slug, sourceId: SRC, threadId: `thread-${slug}`, newestMs: arrivedMs },
    { priority: 5, idempotency_key: `loops:${SRC}:${slug}:${arrivedMs}` },
    { spendAuthorization: loopsExtractSpendAuthorization({ capUsd: 2, source: 'default' }, Date.now())! });
  return job.id;
}
/** The job another producer (the managed catch-up) queues for the same revision under its own key. */
const twin = (subject: string, arrivedMs: number) => new MinionQueue(engine).add('loops_extract', { slug: slugOf(subject), sourceId: SRC, newestMs: arrivedMs, catchup: true },
  { priority: 6, idempotency_key: `loops-catchup:${subject}:${arrivedMs}` }, { spendAuthorization: loopsExtractSpendAuthorization({ capUsd: 2, source: 'default' }, Date.now())! });
/** Ten minutes on: what a call reserved and never reported counts as spent, and a deferred job is due. */
const tenMinutesLater = async () => {
  await engine.executeRaw("UPDATE mcp_spend_reservations SET expires_at = now() - interval '1 minute' WHERE status = 'pending'");
  await engine.executeRaw("UPDATE minion_jobs SET delay_until = now() - interval '1 second' WHERE status = 'delayed'");
  _resetLlmHaltCooldownsForTests();
};
/** A process that claimed the waiting job and died a day ago. */
const diesReading = async () => {
  await new MinionQueue(engine).claim('gone', 60_000, 'default', ['loops_extract']);
  await engine.executeRaw("UPDATE minion_jobs SET lock_until = now() - interval '1 day' WHERE status = 'active'");
};
/** Does `change` right after a job was claimed, before anything looks at its page. */
async function whileClaiming<T>(change: () => Promise<unknown>, run: () => Promise<T>): Promise<T> {
  const executeRawDirect = engine.executeRawDirect;
  engine.executeRawDirect = (async function (this: PGLiteEngine, ...args: Parameters<PGLiteEngine['executeRawDirect']>) {
    const rows = await executeRawDirect.apply(this, args);
    if (args[0].includes("status = 'active'") && rows.length > 0) await change();
    return rows;
  }) as typeof engine.executeRawDirect;
  try { return await run(); } finally { engine.executeRawDirect = executeRawDirect; }
}
const jobs = () => engine.executeRaw<{ id: number; status: string; attempts_made: number }>("SELECT id, status, attempts_made FROM minion_jobs WHERE name = 'loops_extract' ORDER BY id");
const statuses = async () => (await jobs()).map(j => `${j.status}:${j.attempts_made}`);
const drain = (extra: { signal?: AbortSignal } = {}) => { const lines: string[] = []; return runFactsDrain(engine, { owner: 'cycle', yieldMs: 0, log: l => lines.push(l), ...extra }).then(r => ({ ...r, lines })); };
const readFromYesterday = () => mailReadSince(engine, Date.now() - DAY);
const loops = async () => (await engine.executeRaw<{ summary: string }>('SELECT summary FROM open_loops ORDER BY id')).map(r => r.summary);

describe('mail that arrives after the brain started reading', () => {
  test('a promise in it becomes an open loop with no job worker', async () => {
    await readFromYesterday();
    await mail('Deck', Date.now());
    answer = () => promise('Send Alice the deck');
    const run = await drain();
    expect(await statuses()).toEqual(['completed:0']);
    expect(await loops()).toEqual(['Send Alice the deck']);
    expect(run.loops).toMatchObject({ outcome: 'drained', completed: 1, waiting: 0, older: 0 });
    expect(takeFactsDrainNotice()).toBeNull();
  }, 60_000);

  test('gbrain dream does it too, and says so', async () => {
    await readFromYesterday();
    await mail('Deck', Date.now());
    const phase = await runPhaseFactsDrain(engine, { dryRun: false });
    expect(phase).toMatchObject({ status: 'ok' });
    expect(phase.summary).toContain('1 mail thread(s) checked for promises');
    expect(read).toEqual(['Deck']);
  }, 60_000);

  test('it does not depend on the facts switch or on the facts budget', async () => {
    await readFromYesterday();
    await engine.setConfig('facts.extraction_enabled', 'false');
    await mail('Deck', Date.now());
    expect((await drain()).outcome).toBe('disabled');
    expect(read).toEqual(['Deck']);
  }, 60_000);

  test('a thread that got newer mail while it waited is read and paid for once', async () => {
    await readFromYesterday();
    await mail('Deck', Date.now() - 2_000);
    await mail('Deck', Date.now() - 1_000);
    await drain();
    expect(read).toEqual(['Deck']);
    expect(await statuses()).toEqual(['cancelled:0', 'completed:0']);
  }, 60_000);

  test('a thread that gets newer mail while another one is read is paid for once', async () => {
    await readFromYesterday();
    await mail('First', Date.now() - 3_000);
    await mail('Deck', Date.now() - 2_000);
    answer = async (subject) => { if (subject === 'First') await mail('Deck', Date.now() - 1_000); return EMPTY; };
    await drain();
    expect(read).toEqual(['First', 'Deck']);
    expect(await statuses()).toEqual(['completed:0', 'cancelled:0', 'completed:0']);
  }, 60_000);

  test('a second job for a revision that was read is not paid for again', async () => {
    await readFromYesterday();
    const arrived = Date.now();
    await mail('Deck', arrived);
    await drain();
    await twin('Deck', arrived);
    await drain();
    expect(read).toEqual(['Deck']);
    expect(await statuses()).toEqual(['completed:0', 'cancelled:0']);
  }, 60_000);

  test('a thread that changed while another one was read, and is queued for that change later, is paid for once', async () => {
    await readFromYesterday();
    const newer = Date.now() - 1_000;
    await mail('First', Date.now() - 2_000);
    await mail('Deck', Date.now() - 3_000);
    answer = async (subject) => { if (subject === 'First') { await page('Deck', newer); await Bun.sleep(5); } return EMPTY; };
    await drain();
    await mail('Deck', newer, true);
    await drain();
    expect(read).toEqual(['First', 'Deck']);
    expect(await statuses()).toEqual(['completed:0', 'completed:0', 'cancelled:0']);
  }, 60_000);

  test('a thread that changes between the claim and the look at its page, and is queued for that change later, is paid for once', async () => {
    await readFromYesterday();
    const newer = Date.now() - 1_000;
    await mail('Deck', Date.now() - 3_000);
    await whileClaiming(() => page('Deck', newer), () => drain());
    await mail('Deck', newer, true);
    await drain();
    expect(read).toEqual(['Deck']);
    expect(await statuses()).toEqual(['completed:0', 'cancelled:0']);
  }, 60_000);

  test('a thread that changed after it was read is read again', async () => {
    await readFromYesterday();
    await mail('Deck', Date.now() - 2_000);
    await drain();
    await mail('Deck', Date.now());
    await drain();
    expect(read).toEqual(['Deck', 'Deck']);
  }, 60_000);

  test('a thread whose process died is read after a restart, also with facts turned off', async () => {
    await readFromYesterday();
    await engine.setConfig('facts.extraction_enabled', 'false');
    await mail('Deck', Date.now());
    await diesReading();
    await drain();
    expect(read).toEqual(['Deck']);
  }, 60_000);
});

describe('nothing is spent and nothing is used up', () => {
  test.each([
    ['loops.extraction_enabled', 'false'],
    ['loops.extraction_max_usd_per_day', '0'],
  ])('with %s %s', async (key, value) => {
    await readFromYesterday();
    await mail('Deck', Date.now());
    await engine.setConfig(key, value);
    expect((await drain()).loops?.outcome).toBe('disabled');
    expect(read).toEqual([]);
    expect(await statuses()).toEqual(['waiting:0']);
  }, 60_000);

  test('without a model key, which is said once in plain words', async () => {
    await readFromYesterday();
    await mail('Deck', Date.now());
    __setChatTransportForTests(null);
    const [first, second] = await withEnv(NO_KEYS, async () => {
      configureGateway({ embedding_disabled: true, chat_model: MODEL, env: {} } as never);
      return [await drain(), await drain()] as const;
    });
    expect(first.loops?.outcome).toBe('no_key');
    expect(first.lines.filter(l => l.includes('without a chat model key'))).toHaveLength(1);
    expect(second.lines).toEqual([]);
    expect(takeFactsDrainNotice()).toMatchObject({ code: 'loops_no_chat_model' });
    expect(takeFactsDrainNotice()).toBeNull();
    expect(await statuses()).toEqual(['waiting:0']);
  }, 60_000);

  test('when the provider refuses the key: one call, and the other threads keep their attempts', async () => {
    await readFromYesterday();
    for (const subject of ['One', 'Two', 'Three']) await mail(subject, Date.now());
    answer = () => { throw Object.assign(new Error('401 invalid x-api-key'), { status: 401 }); };
    expect((await drain()).loops?.outcome).toBe('provider_halted');
    expect(read).toHaveLength(1);
    expect((await jobs()).filter(j => j.attempts_made === 0 && ['waiting', 'delayed'].includes(j.status))).toHaveLength(2);
  }, 60_000);

  test.each([
    ['loops.extraction_enabled', 'false'],
    ['loops.extraction_max_usd_per_day', '0'],
  ])('when the user sets %s %s during a run: the call in flight is the last', async (key, value) => {
    await readFromYesterday();
    for (const subject of ['One', 'Two', 'Three']) await mail(subject, Date.now());
    answer = async () => { await engine.setConfig(key, value); return EMPTY; };
    expect((await drain()).loops?.outcome).toBe('disabled');
    expect(read).toHaveLength(1);
    expect((await statuses()).sort()).toEqual(['completed:0', 'waiting:0', 'waiting:0']);
  }, 60_000);

  test.each([
    ['loops.extraction_enabled', 'false'],
    ['loops.extraction_max_usd_per_day', '0'],
  ])('when the user sets %s %s while a job is being claimed', async (key, value) => {
    await readFromYesterday();
    await mail('Deck', Date.now());
    const run = await whileClaiming(() => engine.setConfig(key, value), () => drain());
    expect(run.loops).toMatchObject({ outcome: 'disabled', completed: 0 });
    expect(read).toEqual([]);
    expect(await statuses()).toEqual(['waiting:0']);
  }, 60_000);

  test('when the switch is off and only a later look at it fails', async () => {
    await readFromYesterday();
    await mail('Deck', Date.now());
    await engine.setConfig('loops.extraction_max_usd_per_day', '0');
    const getConfig = engine.getConfig;
    let looks = 0;
    engine.getConfig = async function (this: PGLiteEngine, key: string) {
      if (key === 'loops.extraction_max_usd_per_day' && ++looks === 2) throw new Error('unreadable');
      return getConfig.call(this, key);
    };
    try { await drain(); await drain(); } finally { engine.getConfig = getConfig; }
    expect(read).toEqual([]);
    expect(await statuses()).toEqual(['waiting:0']);
  }, 60_000);

  test('when a switch cannot be read: nothing is called', async () => {
    await readFromYesterday();
    await mail('Deck', Date.now());
    const getConfig = engine.getConfig;
    engine.getConfig = async function (this: PGLiteEngine, key: string) {
      if (key === 'loops.extraction_enabled') throw new Error('unreadable');
      return getConfig.call(this, key);
    };
    try { expect((await drain()).loops?.outcome).toBe('error'); } finally { engine.getConfig = getConfig; }
    expect(read).toEqual([]);
    expect(await statuses()).toEqual(['waiting:0']);
  }, 60_000);

  test('when a call never reports its usage: the other threads wait and are read the next day', async () => {
    await readFromYesterday();
    for (const subject of ['One', 'Two', 'Three']) await mail(subject, Date.now());
    const stop = new AbortController();
    answer = () => { stop.abort(); throw new Error('the connection closed'); };
    await drain({ signal: stop.signal });
    await tenMinutesLater();
    answer = () => EMPTY;
    const sameDay = await drain();
    expect(sameDay.loops).toMatchObject({ outcome: 'spend_refused', completed: 0, failed: 0 });
    expect(read).toHaveLength(1);
    expect((await jobs()).filter(j => j.status === 'dead')).toEqual([]);

    setSystemTime(new Date(Date.now() + DAY));
    try { await tenMinutesLater(); await drain(); } finally { setSystemTime(); }
    expect(await statuses()).toEqual(['completed:0', 'completed:0', 'completed:0']);
  }, 60_000);

  test('when serve stops while a job is being claimed: no call is made', async () => {
    await readFromYesterday();
    await mail('Deck', Date.now());
    const stop = new AbortController();
    const claiming = new Proxy(engine, { get: (t, k) => k === 'executeRawDirect'
      ? (sql: string, params?: unknown[]) => { if (sql.includes("status = 'active'")) stop.abort(); return t.executeRawDirect(sql, params); }
      : typeof Reflect.get(t, k, t) === 'function' ? (Reflect.get(t, k, t) as (...a: unknown[]) => unknown).bind(t) : Reflect.get(t, k, t) });
    const run = await runFactsDrain(claiming, { owner: 'cycle', yieldMs: 0, log: () => {}, signal: stop.signal });
    expect(run.loops).toMatchObject({ outcome: 'aborted', completed: 0 });
    expect(read).toEqual([]);
    expect((await jobs())[0]!.attempts_made).toBe(0);
  }, 60_000);

  test('when serve stops during a call: the thread goes back to the queue', async () => {
    await readFromYesterday();
    await mail('Deck', Date.now());
    const stop = new AbortController();
    answer = () => { stop.abort(); return EMPTY; };
    expect((await drain({ signal: stop.signal })).loops?.outcome).toBe('aborted');
    expect(await statuses()).toEqual(['waiting:0']);
  }, 60_000);
});

describe('mail from before', () => {
  test('is not read, and one notice names how much there is, the cost and the command', async () => {
    await mail('Old one', Date.now() - 3 * DAY);
    await mail('Old two', Date.now() - 2 * DAY);
    const run = await drain();
    expect(read).toEqual([]);
    expect(run.loops).toMatchObject({ older: 2, completed: 0 });
    expect(run.lines.filter(l => l.includes('gbrain loops read-older'))).toHaveLength(1);
    const notice = takeFactsDrainNotice();
    expect(notice).toMatchObject({ code: 'loops_older_mail', fix: { argv: ['gbrain', 'loops', 'read-older'], consent: ['paid'] } });
    expect(notice!.why).toMatch(/2 older mail thread\(s\) were never checked\. Reading them costs about \$0\.\d\d with/);

    __resetFactsDrainNoticesForTests();
    await mail('New', Date.now() + 1_000);
    expect((await drain()).lines).toEqual([]);
    expect(takeFactsDrainNotice()).toBeNull();
    expect(read).toEqual(['New']);
  }, 60_000);

  test('the start date is stamped once and an unreadable one reads nothing', async () => {
    const since = await mailReadSince(engine, 1_000);
    expect(since).toBe(1_000);
    expect(await mailReadSince(engine)).toBe(1_000);
    expect(await engine.getConfig(MAIL_READ_SINCE_KEY)).toBe(new Date(1_000).toISOString());
    const broken = new Proxy(engine, { get: (t, k) => k === 'getConfig' ? async () => { throw new Error('config unreadable'); } : Reflect.get(t, k, t) });
    await mail('Deck', Date.now());
    const run = await runFactsDrain(broken, { owner: 'cycle', yieldMs: 0, log: () => {} });
    expect(run.loops).toMatchObject({ outcome: 'error' });
    expect(read).toEqual([]);
  }, 60_000);

  test('is not read when a sync queues it, or a dead process gives it back, during a run', async () => {
    await readFromYesterday();
    await mail('Given back', Date.now() - 3 * DAY);
    await diesReading();
    await mail('New', Date.now());
    answer = async (subject) => { if (subject === 'New') await mail('Synced', Date.now() - 2 * DAY); return EMPTY; };
    expect((await drain()).loops).toMatchObject({ completed: 1, older: 2 });
    expect(read).toEqual(['New']);
  }, 60_000);

  test('is what was queued before the first run, also when the clock was set back since', async () => {
    await mail('Old', Date.now() - DAY);
    await mailReadSince(engine, Date.now() - 2 * DAY);
    await drain();
    expect(read).toEqual([]);
    expect(await previewOlderMail(engine)).toMatchObject({ threads: 1 });
  }, 60_000);

  test('stays set aside when the clock was set back and another producer queues the same revision', async () => {
    const arrived = Date.now() - DAY;
    await mail('Old', arrived);
    await mailReadSince(engine, Date.now() - 2 * DAY);
    await twin('Old', arrived);
    await drain();
    await twin('Old', arrived - 1_000);
    await drain();
    expect(read).toEqual([]);
    expect(await previewOlderMail(engine)).toMatchObject({ threads: 1 });
    await mail('Old', Date.now());
    await drain();
    expect(read).toEqual(['Old']);
  }, 60_000);

  test('stays set aside when a dead process held it at the first run and the clock was set back', async () => {
    await mail('Old', Date.now() - DAY);
    await diesReading();
    await mailReadSince(engine, Date.now() - 2 * DAY);
    await drain();
    expect(read).toEqual([]);
    expect(await previewOlderMail(engine)).toMatchObject({ threads: 1 });
  }, 60_000);

  test('counting it changes nothing: reading starts with the first run', async () => {
    await mail('Old', Date.now() - DAY);
    expect(await previewOlderMail(engine)).toMatchObject({ threads: 1 });
    expect(await engine.getConfig(MAIL_READ_SINCE_KEY)).toBeNull();
    await mail('Later', Date.now());
    await drain();
    expect(read).toEqual([]);
    expect(await previewOlderMail(engine)).toMatchObject({ threads: 2 });
  }, 60_000);

  /** What the command does after a yes: approves what the preview counted. */
  const approve = async (sourceId?: string) => runOlderMailAdministration(engine, { action: 'read', ...(sourceId ? { source_id: sourceId } : {}),
    selection: (await previewOlderMail(engine, sourceId ?? null)).selection ?? '', authorization: yes() });

  test('a yes covers only the threads that were counted: when they changed before the answer, nothing is queued', async () => {
    await mail('Counted', Date.now() - 3 * DAY);
    await mail('Hidden', Date.now() - 4 * DAY);
    await drain();
    const hide = (deleted: string) => engine.executeRaw(`UPDATE pages SET deleted_at = ${deleted} WHERE slug = 'emails/hidden'`);
    const after = async (change: () => Promise<unknown>) => {
      const { selection } = await previewOlderMail(engine);
      await change();
      return runOlderMailAdministration(engine, { action: 'read', selection, authorization: yes() });
    };
    await hide('now()');
    expect(await after(() => hide('NULL'))).toEqual({ queued: 0 });
    await hide('now()');
    expect(await after(() => mail('Later', Date.now() - 2 * DAY))).toEqual({ queued: 0 });
    expect((await drain()).loops).toMatchObject({ completed: 0, older: 2 });
    expect(await approve()).toEqual({ queued: 2 });
    await drain();
    expect(read.sort()).toEqual(['Counted', 'Later']);
  }, 60_000);

  test('approved mail is read also when the day\'s amount for new mail is used up', async () => {
    await mail('Old', Date.now() - 2 * DAY);
    await drain();
    await approve();
    await mail('New', Date.now() + 1_000);
    await engine.setConfig('loops.extraction_max_usd_per_day', '0.0001');
    expect((await drain()).loops).toMatchObject({ outcome: 'spend_refused', completed: 1, failed: 0 });
    expect(read).toEqual(['Old']);
    expect((await statuses()).sort()).toEqual(['completed:0', 'delayed:0']);
  }, 60_000);

  test.each([
    [[], { cap_usd: null, uncapped: true }],
    [['--max-usd', '3'], { cap_usd: 3 }],
  ])('the command queues it with the amount the user named %j, and names no other', async (args, authorization) => {
    await mail('Old', Date.now() - 2 * DAY);
    await drain();
    const said = spyOn(process.stderr, 'write').mockImplementation(() => true);
    const answered = spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await readOlderMail(engine, ['--yes', ...args]);
      expect(said.mock.calls.join('\n')).not.toContain('cost cap');
      expect(answered.mock.calls.join('\n')).toContain('1 older mail thread(s) are queued');
    } finally { said.mockRestore(); answered.mockRestore(); }
    const [job] = await engine.executeRaw<{ spend_authorization: unknown }>("SELECT spend_authorization FROM minion_jobs WHERE status = 'waiting'");
    expect(job!.spend_authorization).toMatchObject(authorization);
  }, 60_000);

  test('a yes stays valid when another producer queues the same revision', async () => {
    const arrived = Date.now() - 2 * DAY;
    await mail('Old', arrived);
    await drain();
    await approve();
    await twin('Old', arrived);
    await drain();
    expect(read).toEqual(['Old']);
    expect(await previewOlderMail(engine)).toMatchObject({ threads: 0 });
  }, 60_000);

  test('approved mail leaves room for new mail in the queue', async () => {
    await mail('Old', Date.now() - 2 * DAY);
    await drain();
    await approve();
    expect(await pendingLoopsExtractDepth(engine, SRC)).toBe(0);
  }, 60_000);

  const yes = () => jobSpendAuthorization({ consented_effects: ['paid'], cap_usd: 1, cap_source: 'user', via: 'yes' }, { command: 'loops read-older', argv: ['gbrain', 'loops', 'read-older'] });

  test('is read after a yes, behind new mail, and only the approved source', async () => {
    await mail('Old', Date.now() - 2 * DAY);
    await drain();
    expect(await previewOlderMail(engine)).toMatchObject({ threads: 1, est_usd: expect.any(Number) });
    expect(await previewOlderMail(engine, 'other-mail')).toMatchObject({ threads: 0 });
    expect(await approve('other-mail')).toEqual({ queued: 0 });
    expect(await approve()).toEqual({ queued: 1 });
    await mail('New', Date.now() + 1_000);
    await drain();
    expect(read).toEqual(['New', 'Old']);
    expect(await previewOlderMail(engine)).toMatchObject({ threads: 0, est_usd: 0 });
  }, 60_000);

  test('is counted before the first run set it aside, and new mail is not', async () => {
    await readFromYesterday();
    await mail('Old', Date.now() - 2 * DAY);
    await mail('New', Date.now());
    expect(await previewOlderMail(engine)).toMatchObject({ threads: 1 });
    expect(await approve()).toEqual({ queued: 1 });
    expect(await previewOlderMail(engine)).toMatchObject({ threads: 0 });
    await drain();
    expect(read).toEqual(['New', 'Old']);
  }, 60_000);

  test('is never queued without an approval of the cost', async () => {
    await mail('Old', Date.now() - 2 * DAY);
    await drain();
    for (const authorization of [undefined, {}, { ...yes(), consented_effects: [] }]) {
      expect(runOlderMailAdministration(engine, { action: 'read', selection: 'any', authorization })).rejects.toThrow('approval of the cost');
    }
    expect(await statuses()).toEqual(['paused:0']);
  }, 60_000);

  test('approved mail that was given up on, as when the approved amount ran out, is offered again', async () => {
    await mail('Old', Date.now() - 2 * DAY);
    await drain();
    await approve();
    answer = () => { throw new UnrecoverableError('cost_cap_exceeded: the approved amount ran out'); };
    await drain();
    expect(await statuses()).toEqual(['dead:1']);
    answer = () => EMPTY;
    expect(await previewOlderMail(engine)).toMatchObject({ threads: 1 });
    await approve();
    await drain();
    expect(read).toEqual(['Old', 'Old']);
    expect(await statuses()).toEqual(['completed:0']);
  }, 60_000);

  test('an older thread that new mail reopened is no longer counted: the new mail reads it whole', async () => {
    await mail('Old', Date.now() - 2 * DAY);
    await drain();
    await mail('Old', Date.now() + 1_000);
    expect((await drain()).loops).toMatchObject({ completed: 1, older: 0 });
    expect(read).toEqual(['Old']);
    expect(await previewOlderMail(engine)).toMatchObject({ threads: 0 });
  }, 60_000);
});
