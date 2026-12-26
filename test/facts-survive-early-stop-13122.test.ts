/**
 * #13122: facts owed by a sync or connector run must survive a run that stops before its facts step (PGLite + PostgreSQL 16).
 *
 * - a connector the provider cuts off, or whose process dies, leaves the pages it saved owed; they are read once, and the
 *   facts an updated page had come back with that read
 * - a sync that is stopped, or blocked by one file, leaves the notes it saved owed
 * - nobody pays twice, `--no-extract` stays free, and pages no run owed facts are never picked up
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { configureGateway, resetGateway, __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { purgeStaleCheckpoints } from '../src/core/op-checkpoint.ts';
import { LockStolenError } from '../src/core/db-lock.ts';
import { __resetShortLivedCliForTests, markShortLivedCliProcess } from '../src/core/facts/cli-process-mode.ts';
import { reconcileDueFactsPages } from '../src/core/facts/durable-coverage.ts';
import { getFactsQueue, __resetFactsQueueForTests } from '../src/core/facts/queue.ts';
import { setFactsDrainOff } from '../src/core/facts/drain-signal.ts';
import { firefliesProvider } from '../src/core/meetings/providers/fireflies.ts';
import { runMeetingsSync } from '../src/core/meetings/meetings-source.ts';
import { parseMeetingsSourceConfig } from '../src/core/meetings/source-config.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import { buildJobContext } from '../src/core/minions/job-context.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { slackApi } from '../src/core/slack/client.ts';
import { runSlackSync } from '../src/core/slack/slack-source.ts';
import { parseSlackSourceConfig } from '../src/core/slack/source-config.ts';
import { json } from './helpers/connector-fixture.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { slackFetch, slackTestToken, slackTs, type FakeSlack } from './helpers/slack-fixture.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-06-15T12:00:00Z');
const MODEL = 'anthropic:claude-haiku-4-5';
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { stdio: 'ignore' });
const commit = (cwd: string) => { git(cwd, 'add', '-A'); git(cwd, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'c'); };
const decision = (n: number) => `Acme Example approved purchase order ${n} for the harbor office.`;
const note = (n: number) => `---\ntitle: Order ${n}\ntype: note\n---\n${decision(n)} The delivery is planned for the first week of the month.\n`;

for (const backend of testBackends()) {
  describe(`facts survive a run that stops early (${backend})`, () => {
    let engine: BrainEngine;
    let cleanupPg: (() => Promise<void>) | null = null;
    let home: string;
    let n = 0;
    /** The orders each model call was shown. */
    let calls: number[][] = [];

    beforeAll(async () => {
      home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-early-stop-')));
      if (backend === 'postgres') {
        const iso = await isolatedPersistencePostgres(requirePostgresTestDatabase());
        engine = iso.engine;
        cleanupPg = iso.close;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
      }
    }, 120_000);

    beforeEach(async () => {
      await engine.executeRaw('TRUNCATE TABLE page_extraction_state, persistence_effects, persistence_requests, minion_jobs, facts, ingest_log, op_checkpoints, pages RESTART IDENTITY CASCADE');
      await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      await engine.setConfig('facts.extraction_model', MODEL);
      __resetFactsQueueForTests();
      __resetShortLivedCliForTests();
      markShortLivedCliProcess(); // as `gbrain sync` does
      resetGateway();
      configureGateway({ chat_model: MODEL, embedding_disabled: true, env: { ANTHROPIC_API_KEY: 'sk-ant-test' } } as never);
      calls = [];
      __setChatTransportForTests((async (request: unknown) => {
        const seen = [...new Set([...JSON.stringify(request).matchAll(/purchase order (\d+)/g)].map(m => Number(m[1])))];
        calls.push(seen);
        const text = JSON.stringify({ facts: seen.map(order => ({ fact: decision(order), kind: 'fact', entity: 'companies/acme-example', confidence: 0.9, notability: 'high' })) });
        return { text, blocks: [{ type: 'text', text }], stopReason: 'end', model: MODEL, providerId: 'anthropic', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } };
      }) as never);
    });

    afterEach(async () => {
      await getFactsQueue().shutdown();
      __resetFactsQueueForTests();
      __resetShortLivedCliForTests();
      __setChatTransportForTests(null);
      resetGateway();
    });

    afterAll(async () => {
      if (cleanupPg) await cleanupPg();
      else await engine.disconnect();
      rmSync(home, { recursive: true, force: true });
    });

    /** Runs every queued fact job with the real handler, the way the job worker does. */
    async function work(db: BrainEngine = engine): Promise<void> {
      const queue = new MinionQueue(db), live = new AbortController().signal;
      for (let job = await queue.claim(randomUUID(), 60_000, 'default', ['facts-absorb']); job; job = await queue.claim(randomUUID(), 60_000, 'default', ['facts-absorb'])) {
        const claimed = job;
        const result = await withEnv({ GBRAIN_HOME: home }, () => makeFactsAbsorbHandler(db)(buildJobContext(db, queue, claimed, claimed.lock_token!, live, live)));
        await queue.completeJob(claimed.id, claimed.lock_token!, result as Record<string, unknown>);
      }
    }
    const orders = async (sourceId: string) => (await engine.executeRaw<{ fact: string }>('SELECT DISTINCT fact FROM facts WHERE source_id = $1 AND expired_at IS NULL', [sourceId]))
      .map(row => Number(/order (\d+)/.exec(row.fact)![1])).sort((a, b) => a - b);
    const pageCount = async (sourceId: string) => (await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages WHERE source_id = $1 AND deleted_at IS NULL', [sourceId]))[0]!.n;
    /** Pages a later run or worker would still read. */
    const waiting = () => engine.executeRaw(`SELECT 1 FROM page_extraction_state WHERE outcome = 'pending' UNION ALL SELECT 1 FROM op_checkpoints WHERE op = 'facts-owed'`);
    /** The engine with `act` run once, next to the first statement that holds `sql`. */
    const beside = (sql: string, when: 'before' | 'after', act: (db: BrainEngine) => Promise<unknown>): BrainEngine => {
      let done = false;
      const db = new Proxy(engine, { get: (target, key, receiver) => key !== 'executeRaw' ? Reflect.get(target, key, receiver) : async (text: string, params?: unknown[]) => {
        const hit = !done && text.includes(sql);
        done ||= hit;
        if (hit && when === 'before') await act(db);
        const rows = await (Reflect.get(target, key, receiver) as BrainEngine['executeRaw']).call(receiver, text, params); // a transaction's engine inherits from this one
        if (hit && when === 'after') await act(db);
        return rows;
      } }) as BrainEngine;
      return db;
    };
    const paid = () => calls.flat().sort((a, b) => a - b);

    async function connectorSource(config: Record<string, unknown>): Promise<string> {
      const id = `stopped-example-${++n}`;
      await engine.executeRaw('INSERT INTO sources (id, name, config) VALUES ($1, $1, $2::text::jsonb)', [id, JSON.stringify(config)]);
      return id;
    }

    describe('connectors', () => {
      /** The first statement of the step that withdraws a changed day's old facts, after the day is stored. */
      const WITHDRAWAL = 'id=ANY($1::bigint[]) AND source_id=$2 AND expired_at IS NULL AND NOT';
      const SLACK = { kind: 'slack', s_channels: ['CGENERAL01'], s_record: 'database', s_history_days: 90, federated: false };
      const instant = (daysAgo: number) => NOW - daysAgo * DAY;
      /** One decision a day, each with a reply, so every day costs one `conversations.replies` request when it is written. */
      const workspace = (days: number): FakeSlack => ({ teamId: 'TACME00001', users: { UALICE0001: { name: 'Alice Example' } }, calls: [],
        channels: [{ id: 'CGENERAL01', name: 'general', messages: Array.from({ length: days }, (_, i) => ({ ts: slackTs(instant(days - i)), user: 'UALICE0001', text: decision(100 + i),
          replies: [{ ts: slackTs(instant(days - i), 2), user: 'UALICE0001', text: 'Noted, thank you.' }] })) }] });

      type Stop = (abort: AbortController) => Response;
      const STOPS: Record<string, Stop> = {
        'its rate limit': () => json({ ok: false, error: 'ratelimited' }, 429, { 'retry-after': '600' }),
        'a revoked token': () => json({ ok: false, error: 'token_revoked' }),
        'its --timeout': abort => { abort.abort(new DOMException('timed out', 'TimeoutError')); throw abort.signal.reason; },
        // What a killed process leaves behind: no step of the stopped run follows this error.
        'the loss of its lock': abort => { abort.abort(new LockStolenError('gbrain-sync')); throw abort.signal.reason; },
      };

      /** One Slack sync; `stop` answers every reply request after the first `days`. */
      const slackRun = (id: string, fake: FakeSlack, opts: Record<string, unknown> = {}, stop?: { days: number; how: Stop } | null, during: { db?: BrainEngine; reply?: (nth: number) => Promise<void> } = {}) => {
        const serve = slackFetch(fake), abort = new AbortController();
        let replies = 0;
        const fetchImpl = async (url: string, init: RequestInit) => {
          if (!url.includes('conversations.replies')) return serve(url, init);
          replies++;
          await during.reply?.(replies);
          return stop && replies > stop.days ? stop.how(abort) : serve(url, init);
        };
        return withEnv({ GBRAIN_HOME: home }, () => runSlackSync(during.db ?? engine, id, parseSlackSourceConfig(SLACK, ''), { noEmbed: true, noSchemaPack: true, signal: abort.signal, ...opts } as never,
          { now: () => NOW, api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: fetchImpl as never, sleep: async () => {}, minDelayMs: 0, now: () => NOW }) }));
      };

      for (const [name, how] of Object.entries(STOPS)) {
        test(`Slack stopped by ${name}: the days it saved are read once, also when only the next sync can queue them`, async () => {
          const id = await connectorSource(SLACK), fake = workspace(4);
          await expect(slackRun(id, fake, {}, { days: 2, how })).rejects.toThrow();
          expect(await pageCount(id)).toBe(2);
          await slackRun(id, fake);
          await work();
          expect([await pageCount(id), await orders(id)]).toEqual([4, [100, 101, 102, 103]]);
          expect(paid()).toEqual([100, 101, 102, 103]);
          await slackRun(id, fake);
          await work();
          expect(calls.length).toBe(4);
        }, 60_000);

        test(`Slack stopped by ${name} after a day changed: the facts of that day come back`, async () => {
          const id = await connectorSource(SLACK), fake = workspace(3), messages = fake.channels[0]!.messages;
          await slackRun(id, fake);
          await work();
          expect(await orders(id)).toEqual([100, 101, 102]);
          messages.push({ ts: slackTs(instant(3), 3), user: 'UALICE0001', text: decision(200) }, { ts: slackTs(instant(2), 3), user: 'UALICE0001', text: decision(201) });
          await expect(slackRun(id, fake, {}, { days: 1, how })).rejects.toThrow();
          await slackRun(id, fake);
          await work();
          expect(await orders(id)).toEqual([100, 101, 102, 200, 201]);
          expect(calls.length).toBe(5);
        }, 60_000);

        test(`Slack stopped by ${name} after a day grew: its old facts stay, and only its new message is read`, async () => {
          const id = await connectorSource(SLACK), fake = workspace(3), messages = fake.channels[0]!.messages;
          await slackRun(id, fake);
          await work();
          const old = await engine.executeRaw('SELECT id FROM facts WHERE source_id = $1 AND expired_at IS NULL ORDER BY id', [id]);
          messages.push({ ts: slackTs(instant(3), 3), user: 'UALICE0001', text: decision(200) }, { ts: slackTs(instant(2), 3), user: 'UALICE0001', text: decision(201) });
          await expect(slackRun(id, fake, {}, { days: 1, how })).rejects.toThrow();
          await slackRun(id, fake);
          await work();
          expect(await engine.executeRaw('SELECT id FROM facts WHERE source_id = $1 AND expired_at IS NULL AND id = ANY($2::bigint[]) ORDER BY id', [id, `{${old.map(row => (row as { id: number }).id).join(',')}}`])).toEqual(old);
          expect(calls.slice(3).map(String).sort()).toEqual(['200', '201']);
        }, 60_000);
      }

      test('Slack stopped by a revoked token: the facts land without another sync', async () => {
        const id = await connectorSource(SLACK);
        await expect(slackRun(id, workspace(4), {}, { days: 2, how: STOPS['a revoked token']! })).rejects.toThrow();
        await work();
        expect(await orders(id)).toEqual([100, 101]);
      }, 60_000);

      const MEETINGS = { kind: 'meetings', m_provider: 'fireflies', m_record: 'database', federated: false };
      /** A Fireflies account with one meeting a day; it refuses after `quota` meetings were served. */
      const fireflies = (days: number, quota = Infinity) => {
        const meetings = Array.from({ length: days }, (_, i) => ({ id: `mtg-${i}`, title: `Weekly planning ${i + 1}`, date: instant(days - i), order: 300 + i }));
        let served = 0;
        return async (_url: string, init: RequestInit) => {
          const { query, variables } = JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> };
          if (query.includes('GbrainUser')) return json({ data: { user: { user_id: 'u-1', email: 'owner@example.invalid', name: 'Owner Example' } } });
          if (query.includes('GbrainTranscripts')) {
            const from = Date.parse(String(variables.fromDate)), to = Date.parse(String(variables.toDate)), skip = Number(variables.skip ?? 0);
            const hits = meetings.filter(m => m.date >= from && m.date < to);
            return json({ data: { transcripts: hits.slice(skip, skip + Number(variables.limit ?? 50)).map(({ id, title, date }) => ({ id, title, date })) } });
          }
          if (++served > quota) return json({ errors: [{ message: 'Too many requests', extensions: { code: 'too_many_requests', metadata: { retryAfter: 600 } } }] });
          const m = meetings.find(x => x.id === variables.id)!;
          return json({ data: { transcript: { id: m.id, title: m.title, date: m.date, duration: 30, transcript_url: `https://app.fireflies.example/view/${m.id}`,
            organizer_email: 'owner@example.invalid', participants: ['owner@example.invalid', 'alice@example.invalid'],
            meeting_attendees: [{ email: 'owner@example.invalid', displayName: 'Owner Example' }, { email: 'alice@example.invalid', displayName: 'Alice Example' }],
            summary: { overview: decision(m.order), action_items: '- Send the follow-up', keywords: ['planning'] } } } });
        };
      };
      const meetingsRun = (id: string, fetchImpl: ReturnType<typeof fireflies>) => withEnv({ GBRAIN_HOME: home }, () => runMeetingsSync(engine, id, parseMeetingsSourceConfig(MEETINGS, ''), { noEmbed: true, noSchemaPack: true } as never,
        { now: () => NOW, provider: firefliesProvider({ token: 'synthetic-fixture-key', userAgent: 'gbrain-test', now: () => NOW, fetchImpl: fetchImpl as never, sleep: async () => {} }) }));

      test('meetings stopped by the daily quota: every meeting is read once', async () => {
        const id = await connectorSource(MEETINGS);
        await expect(meetingsRun(id, fireflies(4, 2))).rejects.toMatchObject({ code: 'rate_limited' });
        expect(await pageCount(id)).toBe(2);
        await meetingsRun(id, fireflies(4));
        await work();
        expect([await pageCount(id), await orders(id)]).toEqual([4, [300, 301, 302, 303]]);
        expect(calls.length).toBe(4);
      }, 60_000);

      /** A serve with nothing to run a queued job: no worker on Postgres, the drain off on PGLite. */
      const residentWithoutWorker = () => { __resetShortLivedCliForTests(); setFactsDrainOff(engine, true); };

      test('with nothing to run a job, the process that syncs next reads the days itself, once', async () => {
        const id = await connectorSource(SLACK), fake = workspace(4);
        await expect(slackRun(id, fake, {}, { days: 2, how: STOPS['the loss of its lock']! })).rejects.toThrow();
        residentWithoutWorker();
        try {
          await slackRun(id, fake);
          await getFactsQueue().drainPending({ timeout: 30_000 });
          expect([await orders(id), paid()]).toEqual([[100, 101, 102, 103], [100, 101, 102, 103]]);
          expect(await engine.executeRaw(`SELECT 1 FROM minion_jobs WHERE name = 'facts-absorb'`)).toEqual([]);
        } finally {
          setFactsDrainOff(engine, false);
        }
      }, 60_000);

      for (const lane of ['a queued job', 'the syncing process'] as const) {
        test(`text a --no-extract sync stored over an owed day is not sent by the next sync (${lane})`, async () => {
          const id = await connectorSource(SLACK), fake = workspace(2);
          await expect(slackRun(id, fake, {}, { days: 1, how: STOPS['the loss of its lock']! })).rejects.toThrow();
          fake.channels[0]!.messages.push({ ts: slackTs(instant(2), 3), user: 'UALICE0001', text: decision(200) });
          await slackRun(id, fake, { noExtract: true });
          if (lane === 'the syncing process') residentWithoutWorker();
          try {
            await slackRun(id, fake);
            await getFactsQueue().drainPending({ timeout: 30_000 });
            await work();
            expect([await pageCount(id), calls.length]).toEqual([2, 0]);
          } finally {
            setFactsDrainOff(engine, false);
          }
        }, 60_000);
      }

      test('fifty days whose text --no-extract replaced do not keep a later owed day waiting for good', async () => {
        const id = await connectorSource(SLACK), fake = workspace(52);
        await expect(slackRun(id, fake, {}, { days: 50, how: killed })).rejects.toThrow();
        for (let i = 0; i < 50; i++) fake.channels[0]!.messages.push({ ts: slackTs(instant(52 - i), 3), user: 'UALICE0001', text: decision(200 + i) });
        await expect(slackRun(id, fake, { noExtract: true }, { days: 50, how: killed })).rejects.toThrow();
        await expect(slackRun(id, fake, {}, { days: 51, how: killed })).rejects.toThrow();
        expect(await pageCount(id)).toBe(51);
        residentWithoutWorker();
        try {
          for (let run = 0; run < 2; run++) {
            await slackRun(id, fake);
            await getFactsQueue().drainPending({ timeout: 30_000 });
          }
          expect([await orders(id), paid()]).toEqual([[150, 151], [150, 151]]);
        } finally {
          setFactsDrainOff(engine, false);
        }
      }, 120_000);

      const killed = STOPS['the loss of its lock']!;
      /** What the background pass and the job worker do while a sync runs. */
      const backgroundPass = async (db: BrainEngine = engine) => { await reconcileDueFactsPages(db); await work(db); };

      test('a worker busy between storing a changed day and withdrawing its old facts does not cost the new ones', async () => {
        const id = await connectorSource(SLACK), fake = workspace(1);
        await slackRun(id, fake);
        await work();
        fake.channels[0]!.messages[0]!.text = decision(200);
        await slackRun(id, fake, {}, null, { db: beside(WITHDRAWAL, 'before', backgroundPass) });
        await work();
        await slackRun(id, fake);
        await work();
        expect([await orders(id), paid()]).toEqual([[200], [100, 200]]);
      }, 60_000);

      test('a changed day another sync finishes before its old facts are withdrawn keeps the new ones', async () => {
        const id = await connectorSource(SLACK), fake = workspace(1);
        await slackRun(id, fake);
        await work();
        fake.channels[0]!.messages[0]!.text = decision(200);
        const other = async () => { await slackRun(id, fake); await work(); };
        await slackRun(id, fake, {}, null, { db: beside(WITHDRAWAL, 'before', other) });
        await other();
        expect([await orders(id), paid()]).toEqual([[200], [100, 200]]);
      }, 60_000);

      test('a fact the new text of a changed day repeats survives another sync that finishes the day first', async () => {
        const id = await connectorSource(SLACK), fake = workspace(1);
        await slackRun(id, fake);
        await work();
        fake.channels[0]!.messages[0]!.text = `${decision(100)} ${decision(200)}`;
        const other = async () => { await slackRun(id, fake); await work(); };
        await slackRun(id, fake, {}, null, { db: beside(WITHDRAWAL, 'before', other) });
        await other();
        expect([await orders(id), calls]).toEqual([[100, 200], [[100], [100, 200]]]);
      }, 60_000);

      test('a changed day of a sync killed before it withdrew the old facts keeps only the new ones', async () => {
        const id = await connectorSource(SLACK), fake = workspace(1);
        await slackRun(id, fake);
        await work();
        fake.channels[0]!.messages[0]!.text = decision(200);
        const db = new Proxy(engine, { get: (target, key, receiver) => key !== 'executeRaw' ? Reflect.get(target, key, receiver) : async (text: string, params?: unknown[]) => {
          if (text.includes(WITHDRAWAL)) throw new LockStolenError('gbrain-sync');
          return (Reflect.get(target, key, receiver) as BrainEngine['executeRaw']).call(receiver, text, params);
        } }) as BrainEngine;
        await slackRun(id, fake, {}, null, { db }).catch(() => undefined);
        await work();
        for (let run = 0; run < 2; run++) { await slackRun(id, fake); await work(); }
        expect([await orders(id), paid()]).toEqual([[200], [100, 200]]);
      }, 60_000);

      test('a changed day over 8,000 characters that a stopped sync of an older gbrain left is read from its start', async () => {
        const id = await connectorSource(SLACK), fake = workspace(2), messages = fake.channels[0]!.messages;
        messages[0]!.text = `${decision(100)}\n${'Nothing else was decided here.\n'.repeat(300)}`;
        await slackRun(id, fake);
        await work();
        messages.push({ ts: slackTs(instant(2), 3), user: 'UALICE0001', text: decision(200) }, { ts: slackTs(instant(1), 3), user: 'UALICE0001', text: decision(201) });
        await expect(slackRun(id, fake, {}, { days: 1, how: STOPS['the loss of its lock']! })).rejects.toThrow();
        expect(await engine.executeRaw(`UPDATE op_checkpoints SET completed_keys = completed_keys #- '{0,retire,ids}' WHERE op = 'facts-owed' AND completed_keys->0->'retire' ? 'ids' RETURNING 1`)).toHaveLength(1);
        for (let run = 0; run < 2; run++) { await slackRun(id, fake); await work(); }
        expect(await orders(id)).toContain(100);
      }, 60_000);

      test('a sync that listed a changed day before another one finished it ends none of the facts that stayed', async () => {
        const id = await connectorSource(SLACK), fake = workspace(1), messages = fake.channels[0]!.messages;
        messages.push({ ts: slackTs(instant(1), 3), user: 'UALICE0001', text: decision(101) });
        await slackRun(id, fake);
        await work();
        messages[1]!.text = decision(201);
        messages.push({ ts: slackTs(instant(1), 4), user: 'UALICE0001', text: decision(200) });
        const listed = Promise.withResolvers<void>(), finished = Promise.withResolvers<void>();
        let second: Promise<unknown> | undefined;
        await slackRun(id, fake, {}, null, { db: beside(WITHDRAWAL, 'before', async () => {
          second = slackRun(id, fake, {}, null, { db: beside('c.fingerprint AS page_id', 'after', async () => { listed.resolve(); await finished.promise; }) });
          await listed.promise;
        }) });
        await work();
        expect(await orders(id)).toEqual([100, 200, 201]);
        finished.resolve();
        await second;
        await work();
        expect(await orders(id)).toEqual([100, 200, 201]);
      }, 60_000);

      test('a --no-extract sync leaves the facts another sync read from a later text of the day', async () => {
        const id = await connectorSource(SLACK), fake = workspace(1);
        await slackRun(id, fake);
        await work();
        fake.channels[0]!.messages[0]!.text = decision(200);
        const later = structuredClone(fake);
        later.channels[0]!.messages[0]!.text = decision(300);
        const other = async () => { await slackRun(id, later); await work(); };
        await slackRun(id, fake, { noExtract: true }, null, { db: beside(WITHDRAWAL, 'before', other) });
        await other();
        expect([await orders(id), paid()]).toEqual([[300], [100, 300]]);
      }, 60_000);

      for (const broken of [['max(id)'], []]) test(`a record that outlives its run costs no fact of the new text${broken.length ? ', also when the newest fact could not be read' : ''}`, async () => {
        const id = await connectorSource(SLACK), fake = workspace(1);
        await slackRun(id, fake);
        await work();
        fake.channels[0]!.messages[0]!.text = decision(200);
        const db = new Proxy(engine, { get: (target, key, receiver) => key !== 'executeRaw' ? Reflect.get(target, key, receiver) : async (text: string, params?: unknown[]) =>
          (Reflect.get(target, key, receiver) as BrainEngine['executeRaw']).call(receiver, ...([...broken, 'DELETE FROM op_checkpoints WHERE op=$1'].some(sql => text.includes(sql)) ? ['SELECT 1/0'] as const : [text, params] as const)) }) as BrainEngine;
        await slackRun(id, fake, {}, null, { db });
        await work();
        for (let run = 0; run < 2; run++) await slackRun(id, fake);
        await backgroundPass();
        expect([await orders(id), paid()]).toEqual([[200], [100, 200]]);
      }, 60_000);

      test('a record that cannot be written costs no page', async () => {
        const id = await connectorSource(SLACK), fake = workspace(1);
        const db = new Proxy(engine, { get: (target, key, receiver) => key !== 'executeRaw' ? Reflect.get(target, key, receiver) : async (text: string, params?: unknown[]) =>
          (Reflect.get(target, key, receiver) as BrainEngine['executeRaw']).call(receiver, ...((params?.[0] === 'facts-owed' && text.startsWith('INSERT')) || text.includes('max(id)') ? ['SELECT 1/0'] as const : [text, params] as const)) }) as BrainEngine;
        await slackRun(id, fake, {}, null, { db });
        await work();
        fake.channels[0]!.messages[0]!.text = decision(200);
        await slackRun(id, fake, {}, null, { db });
        await work();
        expect([await pageCount(id), await orders(id)]).toEqual([1, [200]]);
      }, 60_000);

      test('a run over the page limit starts no paid call while it runs, nor after it was killed', async () => {
        const id = await connectorSource(SLACK), fake = workspace(53);
        await expect(slackRun(id, fake, {}, { days: 52, how: killed }, { reply: async nth => { if (nth === 52) await backgroundPass(); } })).rejects.toThrow();
        await backgroundPass();
        expect(calls).toEqual([]);
        await slackRun(id, fake);
        await work();
        expect([await pageCount(id), await orders(id), paid()]).toEqual([53, [152], [152]]);
      }, 120_000);

      test('a run over the page limit leaves alone what another run owes for the same day', async () => {
        const id = await connectorSource(SLACK), fake = workspace(52), other = workspace(52);
        other.channels[0]!.messages[0]!.text = decision(200);
        await slackRun(id, fake, {}, null, { reply: async nth => {
          if (nth === 52) await expect(slackRun(id, other, {}, { days: 1, how: killed })).rejects.toThrow();
        } });
        await slackRun(id, other);
        await work();
        expect(paid()).toEqual([200]);
      }, 120_000);

      test('checkpoint cleanup keeps an owed day while its source lives', async () => {
        const id = await connectorSource(SLACK), fake = workspace(2);
        await expect(slackRun(id, fake, {}, { days: 1, how: killed })).rejects.toThrow();
        await engine.executeRaw(`UPDATE op_checkpoints SET updated_at = now() - interval '30 days'`);
        await purgeStaleCheckpoints(engine);
        await slackRun(id, fake);
        await work();
        expect([await orders(id), paid()]).toEqual([[100, 101], [100, 101]]);
        await expect(slackRun(id, workspace(4), {}, { days: 1, how: killed })).rejects.toThrow();
        await engine.executeRaw(`UPDATE op_checkpoints SET updated_at = now() - interval '30 days' WHERE op = 'facts-owed'`);
        await engine.executeRaw('DELETE FROM sources WHERE id = $1', [id]);
        await purgeStaleCheckpoints(engine);
        expect(await waiting()).toEqual([]);
      }, 60_000);

      test('one sync command queues at most fifty owed days', async () => {
        const id = await connectorSource({ ...SLACK, s_token_env: 'EARLY_STOP_SLACK_TOKEN' }), fake = workspace(56), real = globalThis.fetch;
        await expect(slackRun(id, fake, {}, { days: 30, how: killed })).rejects.toThrow();
        await expect(slackRun(id, fake, {}, { days: 55, how: killed })).rejects.toThrow();
        const recent = { ...fake, channels: [{ ...fake.channels[0]!, messages: fake.channels[0]!.messages.slice(0, 55) }] };
        globalThis.fetch = slackFetch(recent) as never;
        try {
          await withEnv({ GBRAIN_HOME: home, EARLY_STOP_SLACK_TOKEN: slackTestToken() }, () => performSync(engine, { sourceId: id, noEmbed: true, noSchemaPack: true } as never));
        } finally {
          globalThis.fetch = real;
        }
        expect((await engine.executeRaw(`SELECT 1 FROM minion_jobs WHERE name = 'facts-absorb'`)).length).toBe(50);
      }, 120_000);

      describe('with nothing to run a job', () => {
        /** One owed day, and the next sync's read of it held behind other work of the same page until `release`. */
        const heldRead = async () => {
          const id = await connectorSource(SLACK), fake = workspace(2);
          await expect(slackRun(id, fake, {}, { days: 1, how: killed })).rejects.toThrow();
          const [{ slug }] = await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id = $1', [id]) as [{ slug: string }];
          fake.channels[0]!.messages.pop();
          residentWithoutWorker();
          let release = () => {};
          const gate = new Promise<void>(resolve => { release = resolve; });
          getFactsQueue().enqueue(() => gate, `connector:${id}:${slug}`);
          await slackRun(id, fake);
          return { id, fake, finish: async () => { release(); await getFactsQueue().drainPending({ timeout: 30_000 }); } };
        };
        afterEach(async () => { setFactsDrainOff(engine, false); await engine.setConfig('facts.extraction_enabled', 'true'); await engine.setConfig('facts.default_visibility', 'private'); });

        test('switching extraction off stops a read that still waits', async () => {
          const { finish } = await heldRead();
          await engine.setConfig('facts.extraction_enabled', 'false');
          await finish();
          expect(calls).toEqual([]);
        }, 60_000);

        test('a day made private while its read waits gives private facts', async () => {
          await engine.setConfig('facts.default_visibility', 'world');
          const { id, fake, finish } = await heldRead();
          fake.channels[0]!.isPrivate = true;
          await slackRun(id, fake, { noExtract: true });
          await finish();
          expect(await engine.executeRaw('SELECT DISTINCT visibility FROM facts WHERE source_id = $1 AND expired_at IS NULL', [id])).toEqual([{ visibility: 'private' }]);
        }, 60_000);

        test('text a --no-extract sync stores while the day is being offered is not sent', async () => {
          const id = await connectorSource(SLACK), fake = workspace(2);
          await expect(slackRun(id, fake, {}, { days: 1, how: killed })).rejects.toThrow();
          fake.channels[0]!.messages.pop();
          const edited = structuredClone(fake);
          edited.channels[0]!.messages[0]!.text = decision(200);
          residentWithoutWorker();
          await slackRun(id, fake, {}, null, { db: beside('SELECT compiled_truth, timeline FROM pages', 'after', on => slackRun(id, edited, { noExtract: true }, null, { db: on })) });
          for (let run = 0; run < 2; run++) {
            await getFactsQueue().drainPending({ timeout: 30_000 });
            await slackRun(id, edited);
          }
          await getFactsQueue().drainPending({ timeout: 30_000 });
          expect(calls).toEqual([]);
        }, 60_000);

        test('a day deleted while it is being offered is not sent', async () => {
          const id = await connectorSource(SLACK), fake = workspace(2);
          await expect(slackRun(id, fake, {}, { days: 1, how: killed })).rejects.toThrow();
          fake.channels[0]!.messages.pop();
          residentWithoutWorker();
          await slackRun(id, fake, {}, null, { db: beside('SELECT compiled_truth, timeline FROM pages', 'after', on => on.executeRaw('UPDATE pages SET deleted_at = now() WHERE source_id = $1', [id])) });
          await getFactsQueue().drainPending({ timeout: 30_000 });
          expect([await pageCount(id), await orders(id), calls]).toEqual([0, [], []]);
        }, 60_000);

        test('days a closing process could not queue are read after its restart, once', async () => {
          const id = await connectorSource(SLACK), fake = workspace(2);
          await expect(slackRun(id, fake, {}, { days: 1, how: killed })).rejects.toThrow();
          residentWithoutWorker();
          await getFactsQueue().shutdown();
          await slackRun(id, fake);
          expect([await pageCount(id), calls]).toEqual([2, []]);
          __resetFactsQueueForTests();
          for (let run = 0; run < 2; run++) {
            await slackRun(id, fake);
            await getFactsQueue().drainPending({ timeout: 30_000 });
          }
          expect([await orders(id), paid()]).toEqual([[100, 101], [100, 101]]);
        }, 60_000);

        test('a page that cannot be read once is offered by the next sync, and paid for once', async () => {
          const id = await connectorSource(SLACK), fake = workspace(2);
          await expect(slackRun(id, fake, {}, { days: 1, how: killed })).rejects.toThrow();
          fake.channels[0]!.messages.pop();
          residentWithoutWorker();
          let armed = false, failed = false;
          const base = beside('SELECT compiled_truth, timeline FROM pages', 'after', async () => { armed = true; });
          const db = new Proxy(base, { get: (target, key, receiver) => key !== 'readPageSnapshot' ? Reflect.get(target, key, receiver) : async (...args: Parameters<BrainEngine['readPageSnapshot']>) => {
            if (armed && !failed) { failed = true; throw new Error('synthetic read failure'); }
            return (Reflect.get(target, key, receiver) as BrainEngine['readPageSnapshot']).call(receiver, ...args);
          } }) as BrainEngine;
          await slackRun(id, fake, {}, null, { db });
          for (let run = 0; run < 2; run++) {
            await getFactsQueue().drainPending({ timeout: 30_000 });
            await slackRun(id, fake);
          }
          await getFactsQueue().drainPending({ timeout: 30_000 });
          expect([failed, await orders(id), paid()]).toEqual([true, [100], [100]]);
        }, 60_000);
      });

      test('a run over the page limit owes nothing', async () => {
        const id = await connectorSource(SLACK), fake = workspace(55);
        await slackRun(id, fake);
        await slackRun(id, fake);
        await work();
        expect([await pageCount(id), calls.length]).toEqual([55, 0]);
        expect(await waiting()).toEqual([]);
      }, 120_000);

      test('a stopped sync that a remote caller asked for: the day is queued under that caller, once', async () => {
        const id = await connectorSource(SLACK), fake = workspace(2);
        await expect(slackRun(id, fake, { remote: true }, { days: 1, how: STOPS['the loss of its lock']! })).rejects.toThrow();
        await slackRun(id, fake, { remote: true });
        const jobs = await engine.executeRaw<{ remote: boolean; visibility: string }>(
          `SELECT (data->>'remote_write')::boolean AS remote, data->>'visibility' AS visibility FROM minion_jobs WHERE name = 'facts-absorb' AND data->>'sourceId' = $1`, [id]);
        expect(jobs).toEqual([{ remote: true, visibility: 'private' }, { remote: true, visibility: 'private' }]);
        await work();
        expect([await orders(id), paid()]).toEqual([[100, 101], [100, 101]]);
      }, 60_000);

      test('a stopped sync with --no-extract stays free, also after a later sync', async () => {
        const id = await connectorSource(SLACK), fake = workspace(4);
        await expect(slackRun(id, fake, { noExtract: true }, { days: 2, how: STOPS['its rate limit']! })).rejects.toThrow();
        await slackRun(id, fake, { noExtract: true });
        await work();
        expect([await pageCount(id), calls.length]).toEqual([4, 0]);
        await slackRun(id, fake);
        await work();
        expect(calls.length).toBe(0);
      }, 60_000);
    });

    describe('git sync', () => {
      const sync = (repo: string, sourceId: string, extra: Record<string, unknown> = {}, db: BrainEngine = engine) => withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_CHECKPOINT_EVERY: '1' }, () =>
        performSync(db, { repoPath: repo, sourceId, noPull: true, noEmbed: true, concurrency: 1, ...extra } as never));
      const write = (repo: string, order: number, text = note(order)) => writeFileSync(join(repo, 'notes', `order-${order}.md`), text);

      async function repoSource(): Promise<{ repo: string; id: string }> {
        const id = `stopped-example-${++n}`, repo = mkdtempSync(join(home, 'repo-'));
        git(repo, 'init', '-q');
        mkdirSync(join(repo, 'notes'));
        writeFileSync(join(repo, 'notes', 'start.md'), '---\ntitle: Start\n---\nThe harbor office opened.\n');
        commit(repo);
        await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', [id, repo]);
        expect((await sync(repo, id)).status).toBe('first_sync');
        return { repo, id };
      }
      /** A sync stopped once `files` notes are saved. */
      const stoppedSync = async (repo: string, id: string, files: number, extra: Record<string, unknown> = {}) => {
        const abort = new AbortController();
        const result = await sync(repo, id, { ...extra, signal: abort.signal, onProgress: (p: { phase: string; bankedFiles?: number }) => { if (p.phase === 'import' && (p.bankedFiles ?? 0) >= files) abort.abort(); } });
        expect(result.status).toBe('partial');
      };
      const ORDERS = [1, 2, 3, 4, 5, 6];

      test('a stopped sync, run again: every note is read once', async () => {
        const { repo, id } = await repoSource();
        for (const order of ORDERS) write(repo, order);
        commit(repo);
        await stoppedSync(repo, id, 2);
        expect(await pageCount(id)).toBeLessThan(1 + ORDERS.length);
        expect((await sync(repo, id)).status).toBe('synced');
        await work();
        expect([await pageCount(id), await orders(id), paid()]).toEqual([1 + ORDERS.length, ORDERS, ORDERS]);
        expect((await sync(repo, id)).status).toBe('up_to_date');
        await work();
        expect(calls.length).toBe(ORDERS.length);
      }, 60_000);

      test('a sync killed before it banked its files: every note is read once', async () => {
        const { repo, id } = await repoSource();
        for (const order of ORDERS) write(repo, order);
        commit(repo);
        await stoppedSync(repo, id, 2);
        await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op <> 'facts-owed'`);
        expect((await sync(repo, id)).status).toBe('synced');
        await work();
        expect([await orders(id), paid()]).toEqual([ORDERS, ORDERS]);
      }, 60_000);

      test('a renamed and edited note a stopped sync saved is read once', async () => {
        const { repo, id } = await repoSource();
        const text = note(1) + 'The crane is booked for the whole week and the office stays open.\n'.repeat(8);
        write(repo, 1, text);
        commit(repo);
        await sync(repo, id);
        await work();
        git(repo, 'mv', 'notes/order-1.md', 'notes/order-one.md');
        writeFileSync(join(repo, 'notes', 'order-one.md'), `${text}${decision(9)}\n`);
        for (const order of [2, 3]) write(repo, order);
        commit(repo);
        await stoppedSync(repo, id, 1);
        expect(await engine.executeRaw(`SELECT 1 FROM pages WHERE source_id = $1 AND slug = 'notes/order-one' AND deleted_at IS NULL`, [id])).toHaveLength(1);
        await sync(repo, id);
        await work();
        expect(await orders(id)).toEqual([1, 2, 3, 9]);
        expect(calls.map(seen => seen.join())).toHaveLength(4);
      }, 60_000);

      test('an owed note is queued by a later sync that finds nothing new', async () => {
        const { repo, id } = await repoSource();
        write(repo, 1);
        commit(repo);
        // The facts step reads each page again: this sync gets past its bookmark and not past that read, as when it is killed there.
        let bookmarked = false;
        const seen = beside('last_commit = $', 'after', async () => { bookmarked = true; });
        const db = new Proxy(seen, { get: (target, key, receiver) => key === 'getPage' && bookmarked ? async () => { throw new Error('synthetic stop'); } : Reflect.get(target, key, receiver) }) as BrainEngine;
        expect((await sync(repo, id, {}, db)).status).toBe('synced');
        expect(await engine.executeRaw(`SELECT 1 FROM minion_jobs WHERE name = 'facts-absorb'`)).toEqual([]);
        expect((await sync(repo, id)).status).toBe('up_to_date');
        await work();
        expect([await orders(id), paid()]).toEqual([[1], [1]]);
      }, 60_000);

      test('notes a closing process could not queue are read after its restart, once', async () => {
        const { repo, id } = await repoSource();
        for (const order of ORDERS) write(repo, order);
        commit(repo);
        __resetShortLivedCliForTests();
        setFactsDrainOff(engine, true);
        try {
          await getFactsQueue().shutdown();
          expect((await sync(repo, id)).status).toBe('synced');
          expect(calls).toEqual([]);
          __resetFactsQueueForTests();
          for (let run = 0; run < 2; run++) {
            expect((await sync(repo, id)).status).toBe('up_to_date');
            await getFactsQueue().drainPending({ timeout: 30_000 });
          }
          expect([await orders(id), paid()]).toEqual([ORDERS, ORDERS]);
        } finally {
          setFactsDrainOff(engine, false);
        }
      }, 60_000);

      test('a sync blocked by one file reads the notes it saved, and the corrected file later', async () => {
        const { repo, id } = await repoSource();
        await engine.setConfig('sync.holds', 'fail');
        try {
          for (const order of ORDERS) write(repo, order);
          write(repo, 3, note(3).replace('type: note', 'type: note\nslug: notes/another-page'));
          commit(repo);
          expect((await sync(repo, id)).status).toBe('blocked_by_failures');
          await work();
          expect(await orders(id)).toEqual(ORDERS.filter(order => order !== 3));
          write(repo, 3);
          commit(repo);
          for (let runs = 0; runs < 3 && (await sync(repo, id)).status !== 'up_to_date'; runs++);
          await work();
          expect([await orders(id), paid()]).toEqual([ORDERS, ORDERS]);
        } finally {
          await engine.unsetConfig('sync.holds');
        }
      }, 60_000);

      test('notes a stopped --no-extract sync saved are not read by the sync that resumes it', async () => {
        const { repo, id } = await repoSource();
        for (const order of ORDERS) write(repo, order);
        commit(repo);
        await stoppedSync(repo, id, 2, { noExtract: true });
        const saved = await pageCount(id) - 1;
        expect((await sync(repo, id)).status).toBe('synced');
        await work();
        expect(calls.length).toBe(ORDERS.length - saved);
      }, 60_000);

      test('a run over the page limit owes nothing, stopped or not', async () => {
        const { repo, id } = await repoSource();
        for (let order = 1; order <= 60; order++) write(repo, order);
        commit(repo);
        await stoppedSync(repo, id, 55);
        await work();
        expect(await waiting()).toEqual([]);
        expect(calls.length).toBe(0);
      }, 120_000);
    });
  });
}
