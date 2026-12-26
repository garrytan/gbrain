/**
 * GST-7217: a database answer lost around a commit never queues a job twice, pays a model twice or drops a paid answer.
 *
 * Protects:
 *  - Job admission: a lost commit answer is settled with the original transaction, so the caller gets the queued job; a
 *    rolled-back admission runs again; an outcome that stays unknown is `write_outcome_unknown` naming the job, and
 *    nothing is submitted a second time.
 *  - Timeline extraction asks the model once per input: a stored answer is published without a second call
 *    (also when the second answer would be worded differently), and a call with no known result stops until a person asks.
 *  - The stored answer is a copy of private text: a page purge, a claim purge, removing the source and seven unused days
 *    clear it, and a purge during the call keeps the answer out.
 *  - A stop that is not deliberate (a lost lock, a dead worker) leaves the call unknown; a purge or a narrowed reader
 *    between the call and a repeated save keeps the answer off the page.
 *  - Import builds the links of pages an interrupted run saved without them.
 * Fails when: a retry calls the model again, a second job row appears, or a purged page's answer is still stored.
 * Seams: injected judge and synthesis; a wrapper that commits and then throws the driver's CONNECTION_CLOSED. PGLite in
 * the unit lane; the e2e wrapper reruns every case on Postgres, where the connection-loss cases run too.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { operationsByName } from '../src/core/operations.ts';
import { runPhaseChronicle } from '../src/core/cycle/chronicle.ts';
import { runChronicleBackfill } from '../src/core/chronicle/backfill.ts';
import type { ChronicleEventProposal } from '../src/core/chronicle/extract-events.ts';
import { runImport } from '../src/commands/import.ts';
import { importCodeFile, importImageFile } from '../src/core/import-file.ts';
import { makeImportHandler } from '../src/core/minions/handlers/import.ts';
import { jobAdmissionUnknown } from '../src/core/engine-sql/jobs.ts';
import { markNotAdmitted, OperationError } from '../src/core/ops/contract.ts';
import { jobRefusal } from '../src/core/minions/refusal.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { settledTransaction, throughConnectionLoss } from '../src/core/settled-transaction.ts';
import { beginPaidCall, mayAskAgain, readPaidCall, savePaidAnswer, sweepPaidCalls, type PaidCallKey } from '../src/core/ai/paid-call.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { LockStolenError } from '../src/core/db-lock.ts';
import { invokeAI } from '../src/core/ai/invocation-guard.ts';
import { jobSpendAuthorization, runWithJobSpend } from '../src/core/minions/spend-authorization.ts';
import type { MinionJob, MinionJobContext } from '../src/core/minions/types.ts';
import { stuckBatches } from '../src/core/ai/batch/ledger.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase } from './helpers/test-backends.ts';

const databaseUrl = process.env.GBRAIN_TEST_BACKEND === 'postgres' ? requirePostgresTestDatabase() : undefined;
let template: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
beforeAll(async () => { if (databaseUrl) template = await persistencePostgresTemplate(databaseUrl); }, 120_000);
afterAll(async () => { await template?.dispose(); });
const brain = (run: (b: ManagedBrain) => Promise<void>) => managedBrain(run, { open: template?.clone });
const onPostgres = databaseUrl ? test : test.skip;

const closed = () => Object.assign(new Error('write CONNECTION_CLOSED 127.0.0.1:5432'), { code: 'CONNECTION_CLOSED' });

type Drop = 'after' | 'before' | null;

/** `after`: the transaction commits and its answer is lost; `before`: the connection goes before COMMIT, so it rolls back. */
async function dropping<T>(drop: Drop | undefined, begin: (run: (tx: BrainEngine) => Promise<T>) => Promise<T>, run: (tx: BrainEngine) => Promise<T>): Promise<T> {
  if (drop === 'before') return begin(async tx => { await run(tx); throw closed(); });
  const value = await begin(run);
  if (drop === 'after') throw closed();
  return value;
}

/** A PGLite engine that recovers as Postgres does, whose next transactions lose their connection as `drops` says. */
function lossy(engine: BrainEngine): { engine: BrainEngine; drops: Drop[]; away: boolean } {
  const state = { engine: Object.create(engine) as BrainEngine, drops: [] as Drop[], away: false };
  // The write consumer runs its claims on an engine derived from the one it was given, with a connection of its own.
  const target = (self: BrainEngine | undefined) => self === undefined || self === state.engine || engine.kind !== 'postgres' ? engine : self;
  const members = {
    kind: 'postgres',
    transaction<T>(this: BrainEngine | undefined, run: (tx: BrainEngine) => Promise<T>, opts?: Parameters<BrainEngine['transaction']>[1]) {
      return dropping(state.drops.shift(), r => engine.transaction.call(target(this), r, opts) as Promise<T>, run);
    },
    async executeRaw(this: BrainEngine | undefined, sql: string, params?: unknown[]) { if (state.away) throw closed(); return engine.executeRaw.call(target(this), sql, params); },
    async reconnect() {},
  };
  for (const [name, value] of Object.entries(members)) Object.defineProperty(state.engine, name, { value, configurable: true, writable: true });
  return state;
}

/** `engine` whose own reads go through `read`; the engines it lends to transactions and to the write consumer keep their connection. */
function reading(engine: BrainEngine, read: (sql: string, run: (params?: unknown[]) => Promise<unknown[]>, params?: unknown[]) => Promise<unknown[]>): BrainEngine {
  const wrapped: BrainEngine = Object.create(engine, { executeRaw: { configurable: true, writable: true, value(this: BrainEngine, sql: string, params?: unknown[]) {
    return read(sql, (asked = params) => engine.executeRaw.call(this === wrapped ? engine : this, sql, asked), params);
  } } });
  return wrapped;
}

/** The same loss on the live Postgres engine, its background publisher included; `restore` ends it. */
function lossyPostgres(engine: BrainEngine): { drops: Drop[]; restore(): void } {
  const drops: Drop[] = [];
  const original = engine.transaction;
  engine.transaction = function <T>(this: BrainEngine & { _pageTransaction?: boolean }, run: (tx: BrainEngine) => Promise<T>, opts?: Parameters<BrainEngine['transaction']>[1]): Promise<T> {
    const begin = (r: (tx: BrainEngine) => Promise<T>) => original.call(this, r, opts) as Promise<T>;
    return this._pageTransaction ? begin(run) : dropping(drops.shift(), begin, run);
  } as BrainEngine['transaction'];
  return { drops, restore: () => { engine.transaction = original; } };
}

const jobs = async (engine: BrainEngine) => Number((await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM minion_jobs WHERE name='lost-answer-probe'"))[0]!.n);

describe('job admission', () => {
  test('a lost commit answer returns the queued job, and a rolled-back one is queued once', () => brain(async ({ engine }) => {
    for (const [i, drop] of (['after', 'before'] as const).entries()) {
      const lost = lossy(engine);
      lost.drops.push(drop);
      const job = await new MinionQueue(lost.engine).add('lost-answer-probe', { i });
      expect(await jobs(engine)).toBe(i + 1);
      expect((await engine.executeRaw('SELECT data FROM minion_jobs WHERE id=$1', [job.id]))[0]).toMatchObject({ data: { i } });
    }
  }), 120_000);

  test('an outcome that stays unknown names the job and is never retried', () => brain(async ({ engine }) => {
    const lost = lossy(engine);
    lost.drops.push('after');
    let runs = 0;
    const error = await settledTransaction(lost.engine, async tx => {
      runs++;
      await tx.executeRaw("INSERT INTO config (key, value) VALUES ('lost.answer.probe','1')");
      lost.away = true;
      return '41';
    }, { unknown: jobAdmissionUnknown, pausesMs: [1, 1] }).catch(e => e as OperationError);
    expect(error).toMatchObject({ code: 'write_outcome_unknown', reason: 'job_admission_unknown', retryable: false, fix: { argv: ['gbrain', 'jobs', 'get', '41'] } });
    expect(runs).toBe(1);
    expect(jobRefusal(error)).toMatchObject({ code: 'write_outcome_unknown' });
  }), 120_000);

  test('a transaction that wrote nothing keeps its value, and a restarted server ends as unknown', () => brain(async ({ engine }) => {
    const lost = lossy(engine);
    lost.drops.push('after');
    let runs = 0;
    const unknown = () => new Error('unknown');
    expect(await settledTransaction(lost.engine, async tx => { runs++; await tx.executeRaw('SELECT 1'); return 'found'; }, { unknown })).toBe('found');
    expect(runs).toBe(1);

    const restarted = lossy(reading(engine, (sql, run, params) => run(sql.includes('txid_status') ? [params![0], 'another start'] : params)));
    restarted.drops.push('after');
    await expect(settledTransaction(restarted.engine, async tx => {
      runs++;
      await tx.executeRaw("INSERT INTO config (key, value) VALUES ('lost.answer.restart','1')");
    }, { unknown, pausesMs: [1, 1] })).rejects.toThrow('unknown');
    expect(runs).toBe(2);
  }), 120_000);

  test('an error that is not a lost connection passes through at once', () => brain(async ({ engine }) => {
    const lost = lossy(engine);
    let runs = 0;
    await expect(settledTransaction(lost.engine, async () => { runs++; throw new Error('refused'); }, { unknown: () => new Error('unknown') })).rejects.toThrow('refused');
    await expect(throughConnectionLoss(lost.engine, async () => { runs++; throw new Error('refused'); })).rejects.toThrow('refused');
    expect(runs).toBe(2);
  }), 120_000);
});

const DAY = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
const MEETING = 'meetings/pilot';
const CLAIM = 'Alice agreed to ship the quartz-heron beta';
const content = (tail = '') => `---\ntype: meeting\ntitle: Pilot review\ndate: ${DAY}\n---\n\n${'Alice and Bob walked the launch plan and agreed on the next steps for the beta. '.repeat(3)}${tail}`;
const event = (what: string): ChronicleEventProposal => ({ when: DAY, who: ['people/alice-example'], what, kind: 'commitment' });
const put = (b: ManagedBrain, slug: string, text: string) => operationsByName.put_page!.handler(b.ctx, { slug, content: text });
const ready = (engine: BrainEngine) => engine.executeRaw(
  "UPDATE chronicle_page_state SET next_attempt_at=CASE WHEN next_attempt_at IS NULL THEN NULL ELSE now()-interval '1 second' END, decided_at=now()-interval '1 hour'");
const row = async (engine: BrainEngine) => (await engine.executeRaw<{ state: string; reason: string | null; cost_attempts: number[] }>(
  'SELECT state, reason, cost_attempts FROM chronicle_page_state ORDER BY updated_at DESC LIMIT 1'))[0]!;
const events = async (engine: BrainEngine) => (await engine.executeRaw<{ what: string }>(
  "SELECT frontmatter->'event'->>'what' AS what FROM pages WHERE type='event' AND deleted_at IS NULL ORDER BY 1")).map(r => r.what);
const stored = (engine: BrainEngine) => engine.executeRaw<{ phase: string; state: string; result_body: string | null }>(
  "SELECT phase, state, result_body FROM model_batch_items WHERE phase IN ('chronicle','enrich') ORDER BY id");
const pageId = async (engine: BrainEngine, slug: string) => Number((await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1', [slug]))[0]!.id);

async function purgeClaim(b: ManagedBrain, claim = CLAIM): Promise<void> {
  const [fact] = await b.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1', [claim]);
  const shown = await operationsByName.purge_fact!.handler(b.ctx, { id: Number(fact!.id), dry_run: true }) as { confirm_token: string; expected_revision: string };
  await operationsByName.purge_fact!.handler(b.ctx, { id: Number(fact!.id), confirm: shown.confirm_token, expected_revision: shown.expected_revision, reason: 'test purge' });
}

async function meeting(b: ManagedBrain): Promise<void> {
  await b.engine.setConfig('chronicle.auto_settle_seconds', '0');
  await put(b, MEETING, content());
  await ready(b.engine);
}

describe('timeline extraction', () => {
  test('publishing that failed is repeated with the stored answer, not with a second paid call', () => brain(async b => {
    await meeting(b);
    let calls = 0;
    let broken = true;
    const engine = Object.create(b.engine, { readPageSnapshot: { configurable: true, writable: true, value: async (...args: Parameters<BrainEngine['readPageSnapshot']>) => {
      if (calls > 0 && broken) throw new Error('the publish step broke');
      return b.engine.readPageSnapshot(...args);
    } } }) as BrainEngine;
    const judge = async () => ({ events: [event(++calls === 1 ? CLAIM : `${CLAIM}, said another way`)] });
    await runPhaseChronicle(engine, { judge }).catch(() => undefined);
    expect(await stored(b.engine)).toMatchObject([{ phase: 'chronicle', state: 'succeeded' }]);
    broken = false;
    await ready(b.engine);
    await runPhaseChronicle(b.engine, { judge });
    expect(calls).toBe(1);
    expect(await events(b.engine)).toEqual([CLAIM]);
    expect(await stored(b.engine)).toEqual([]);
    expect((await row(b.engine)).state).toBe('extracted');
  }), 120_000);

  test('a call whose answer never landed is not repeated until a person backfills the page', () => brain(async b => {
    await meeting(b);
    let calls = 0;
    const judge = async () => {
      calls++;
      if (calls === 1) throw Object.assign(new Error('killed'), { name: 'AbortError' });
      return { events: [event(CLAIM)] };
    };
    const killed = new AbortController();
    const dying = async () => { killed.abort(new Error('lock-lost')); return judge(); };
    await runPhaseChronicle(b.engine, { judge: dying, signal: killed.signal }).catch(() => undefined);
    expect(await stored(b.engine)).toMatchObject([{ state: 'asked', result_body: null }]);

    // The first call may still be running, so the page waits instead of failing.
    await ready(b.engine);
    await runPhaseChronicle(b.engine, { judge });
    expect(calls).toBe(1);
    expect((await row(b.engine)).state).toBe('pending');

    await b.engine.executeRaw("UPDATE model_batch_items SET updated_at=now()-interval '1 hour'");
    for (let run = 0; run < 2; run++) {
      await ready(b.engine);
      await runPhaseChronicle(b.engine, { judge });
      expect(await row(b.engine)).toMatchObject({ state: 'failed', reason: 'judge_outcome_unknown' });
    }
    expect(calls).toBe(1);

    await runChronicleBackfill(b.engine, { dryRun: true, limit: 5 });
    expect(await stored(b.engine)).toMatchObject([{ state: 'asked' }]);
    expect((await runChronicleBackfill(b.engine, { yes: true, limit: 5 })).queued).toBe(1);
    await runPhaseChronicle(b.engine, { judge });
    expect(calls).toBe(2);
    expect(await events(b.engine)).toEqual([CLAIM]);
  }), 120_000);

  test('a lock taken over during the call leaves it unknown; a backfilled page that ended so can be backfilled again', () => brain(async b => {
    await meeting(b);
    await b.engine.executeRaw("UPDATE chronicle_page_state SET trigger='backfill'");
    let calls = 0;
    const stolen = new AbortController();
    await runPhaseChronicle(b.engine, { signal: stolen.signal, judge: async () => { calls++; stolen.abort(new LockStolenError('gbrain-cycle')); throw stolen.signal.reason; } }).catch(() => undefined);
    expect(await stored(b.engine)).toMatchObject([{ state: 'asked' }]);
    await b.engine.executeRaw("UPDATE model_batch_items SET updated_at=now()-interval '1 hour'");
    await ready(b.engine);
    const judge = async () => { calls++; return { events: [event(CLAIM)] }; };
    // A worker killed while it records that outcome leaves nothing half written: without the used-up attempts no backfill would revive the page.
    const killed = lossy(b.engine).engine;
    const transaction = killed.transaction;
    Object.defineProperty(killed, 'transaction', { value: <T>(run: (tx: BrainEngine) => Promise<T>) => transaction(tx => run(Object.create(tx, { executeRaw: { value: async (sql: string, params?: unknown[]) => {
      if (sql.includes('GREATEST(attempts')) throw new Error('worker killed');
      return tx.executeRaw(sql, params);
    } } }) as BrainEngine)) });
    await runPhaseChronicle(killed, { judge }).catch(() => undefined);
    expect((await row(b.engine)).reason).not.toBe('judge_outcome_unknown');
    await ready(b.engine);
    await runPhaseChronicle(b.engine, { judge });
    expect(await row(b.engine)).toMatchObject({ state: 'failed', reason: 'judge_outcome_unknown' });
    expect(calls).toBe(1);
    expect((await runChronicleBackfill(b.engine, { yes: true, limit: 5 })).queued).toBe(1);
    await runPhaseChronicle(b.engine, { judge });
    expect(calls).toBe(2);
    expect(await events(b.engine)).toEqual([CLAIM]);
  }), 120_000);

  test('a run whose row another run took over makes no call and leaves that run its attempt', () => brain(async b => {
    await meeting(b);
    let calls = 0;
    const takeOver = () => b.engine.executeRaw('UPDATE chronicle_page_state SET attempts=attempts+1');
    for (const [i, when] of (['before', 'after'] as const).entries()) {
      const late = reading(lossy(b.engine).engine, async (sql, run) => {
        const counts = sql.includes('SET attempts=attempts+1');
        if (counts && when === 'before') await takeOver();
        const rows = await run();
        if (counts && when === 'after') await takeOver();
        return rows;
      });
      await runPhaseChronicle(late, { judge: async () => { calls++; return { events: [event(CLAIM)] }; } });
      expect({ when, calls }).toEqual({ when, calls: 0 });
      expect(await stored(b.engine)).toEqual([]);
      expect((await b.engine.executeRaw<{ attempts: number }>('SELECT attempts FROM chronicle_page_state'))[0]!.attempts).toBe([1, 3][i]!);
      await ready(b.engine);
    }
  }), 120_000);

  test('a run whose row another run took over during the call leaves its answer to that run', () => brain(async b => {
    await meeting(b);
    let calls = 0;
    const judge = async () => {
      if (++calls === 1) await b.engine.executeRaw('UPDATE chronicle_page_state SET attempts=attempts+1');
      return { events: [event(CLAIM)] };
    };
    await runPhaseChronicle(b.engine, { judge });
    expect((await row(b.engine)).state).toBe('pending');
    expect(await stored(b.engine)).toMatchObject([{ state: 'succeeded' }]);
    await ready(b.engine);
    await runPhaseChronicle(b.engine, { judge });
    expect({ calls, state: (await row(b.engine)).state, events: await events(b.engine) }).toEqual({ calls: 1, state: 'extracted', events: [CLAIM] });
  }), 120_000);

  const OTHER = 'Bob booked the launch venue';
  /** An engine that runs `then` once, right after the first of its transactions that ran a statement matching `sql`. */
  const after = (engine: BrainEngine, sql: RegExp, then: () => Promise<void>) => {
    const wrapped = Object.create(engine) as BrainEngine;
    const state = { engine: wrapped, ran: false };
    Object.defineProperty(wrapped, 'transaction', { configurable: true, writable: true, value: async function <T>(this: BrainEngine, run: (tx: BrainEngine) => Promise<T>, opts?: Parameters<BrainEngine['transaction']>[1]) {
      let seen = false;
      const value = await engine.transaction.call(this === wrapped ? engine : this, tx => run(Object.create(tx, { executeRaw: { configurable: true, writable: true, value: (text: string, params?: unknown[]) => {
        seen ||= sql.test(text);
        return tx.executeRaw(text, params);
      } } }) as BrainEngine), opts) as T;
      if (seen && !state.ran) { state.ran = true; await then(); }
      return value;
    } });
    return state;
  };

  test.each([[CLAIM, 'a claim the answer quotes', false], ['Carol prefers tea', 'an unrelated claim', true]])('purging "%s", %s, while the events are being written', (purged, _what, kept) => brain(async b => {
    await meeting(b);
    await operationsByName.remember!.handler(b.ctx, { fact: purged, entity: 'people/alice-example', provenance: 'test, 2026-12-22' });
    let calls = 0;
    const judge = async () => { calls++; return { events: [event(OTHER), event(CLAIM)] }; };
    // The first event is admitted; the purge lands before the next one.
    const hooked = after(b.engine, /INSERT INTO persistence_requests/, async () => {
      while (!(await events(b.engine)).length) await new Promise(done => setTimeout(done, 50));
      await purgeClaim(b, purged);
    });
    await runPhaseChronicle(hooked.engine, { judge });
    expect(hooked.ran).toBe(true);
    expect((await events(b.engine)).sort()).toEqual(kept ? [CLAIM, OTHER] : [OTHER]);
    expect(await row(b.engine)).toMatchObject(kept ? { state: 'extracted' } : { state: 'failed', reason: 'judge_outcome_unknown' });
    if (!kept) expect(await b.engine.executeRaw("SELECT slug FROM persistence_requests WHERE intent::text ILIKE '%quartz-heron%'")).toEqual([]);
    expect(calls).toBe(1);

    // Every live event belongs to its page, so none outlives it.
    await operationsByName.delete_page!.handler(b.ctx, { slug: MEETING, expected_revision: (await b.engine.readPageSnapshot(MEETING, { sourceId: 'default' }))!.revision });
    for (let cycle = 0; cycle < 2; cycle++) await runPhaseChronicle(b.engine, { judge });
    expect(await events(b.engine)).toEqual([]);
  }), 120_000);

  test('a purge between judging and saving keeps the claim out of an event that was already live', () => brain(async b => {
    await meeting(b);
    await runPhaseChronicle(b.engine, { judge: async () => ({ events: [event(OTHER)] }) });
    expect(await events(b.engine)).toEqual([OTHER]);
    await operationsByName.remember!.handler(b.ctx, { fact: CLAIM, entity: 'people/alice-example', provenance: 'test, 2026-12-22' });
    await operationsByName.put_page!.handler(b.ctx, { slug: MEETING, content: content(' Venue booked.'),
      expected_revision: (await b.engine.readPageSnapshot(MEETING, { sourceId: 'default' }))!.revision });
    await ready(b.engine);
    // Same day, people and words, so the same event page; only the place now quotes the claim.
    const hooked = after(b.engine, /INSERT INTO derived_generation_activations/, () => purgeClaim(b));
    await runPhaseChronicle(hooked.engine, { judge: async () => ({ events: [{ ...event(OTHER), where: CLAIM }] }) });
    expect(hooked.ran).toBe(true);
    expect(await b.engine.executeRaw("SELECT slug FROM pages WHERE frontmatter::text||compiled_truth ILIKE '%quartz-heron%'")).toEqual([]);
    expect(await b.engine.executeRaw("SELECT slug FROM persistence_requests WHERE intent::text ILIKE '%quartz-heron%'")).toEqual([]);
    expect(await events(b.engine)).toEqual([OTHER]);
  }), 120_000);

  test('a claim purged from another page during the call never becomes an event, and the page is not paid for again on its own', () => brain(async b => {
    await meeting(b);
    await operationsByName.remember!.handler(b.ctx, { fact: CLAIM, entity: 'people/alice-example', provenance: 'test, 2026-12-22' });
    let calls = 0;
    const judge = async () => { calls++; await purgeClaim(b); return { events: [event(CLAIM)] }; };
    await runPhaseChronicle(b.engine, { judge });
    expect(await events(b.engine)).toEqual([]);
    expect(await row(b.engine)).toMatchObject({ state: 'failed', reason: 'judge_outcome_unknown' });
    expect(await stored(b.engine)).toMatchObject([{ state: 'asked', result_body: null }]);
    await ready(b.engine);
    await runPhaseChronicle(b.engine, { judge });
    expect(calls).toBe(1);
  }), 120_000);

  test('only a provider failure and a deliberate stop allow a second call', () => {
    const after = (reason: unknown) => mayAskAgain(AbortSignal.abort(reason));
    expect(mayAskAgain(undefined)).toBe(true);
    for (const reason of ['worker-shutdown', 'watchdog', 'SIGTERM', 'autopilot shutdown', 'timeout', 'cancelled']) expect([reason, after(new Error(reason))]).toEqual([reason, true]);
    for (const reason of ['lock-lost', 'lock-renewal-failed', 'worker-gone', 'something else']) expect([reason, after(new Error(reason))]).toEqual([reason, false]);
    expect(after(new LockStolenError('cycle', 'refresh timeout'))).toBe(false);
  });

  test('a deliberate stop may ask again, and an unusable answer is not kept', () => brain(async b => {
    await meeting(b);
    const stop = new AbortController();
    await runPhaseChronicle(b.engine, { signal: stop.signal, judge: async () => { stop.abort(new Error('worker-shutdown')); throw stop.signal.reason; } }).catch(() => undefined);
    expect(await stored(b.engine)).toEqual([]);
    await b.engine.executeRaw("UPDATE chronicle_page_state SET next_attempt_at=NULL");
    await runPhaseChronicle(b.engine, { judge: async () => ({ events: [], failure: 'parse_failed' }) });
    expect(await stored(b.engine)).toEqual([]);
    expect(await row(b.engine)).toMatchObject({ state: 'failed', reason: 'judge_parse_failed' });
  }), 120_000);

  onPostgres('a connection lost at any commit after the call costs one call and leaves one event', () => brain(async b => {
    for (let at = 0; at < 6; at++) {
      const slug = `${MEETING}-${at}`;
      await b.engine.setConfig('chronicle.auto_settle_seconds', '0');
      await put(b, slug, content(`Run ${at}.`));
      await ready(b.engine);
      const lost = lossyPostgres(b.engine);
      let calls = 0;
      const what = `${CLAIM} number ${at}`;
      const judge = async () => { calls++; lost.drops.push(...Array.from({ length: at }, () => null), 'after'); return { events: [event(calls === 1 ? what : `${what}, reworded`)] }; };
      await runPhaseChronicle(b.engine, { judge }).catch(() => undefined);
      lost.restore();
      await ready(b.engine);
      await runPhaseChronicle(b.engine, { judge });
      expect({ at, calls }).toEqual({ at, calls: 1 });
      expect((await events(b.engine)).filter(e => e.startsWith(what))).toEqual([what]);
    }
  }), 300_000);
});

describe('the stored answer', () => {
  const keep = async (b: ManagedBrain, slug: string, inputHash = 'h1') => {
    const key: PaidCallKey = { phase: 'chronicle', sourceId: 'default', pageId: await pageId(b.engine, slug), inputHash };
    const [{ content_hash }] = await b.engine.executeRaw<{ content_hash: string }>('SELECT content_hash FROM pages WHERE id=$1', [key.pageId]) as [{ content_hash: string }];
    const call = await beginPaidCall(b.engine, key, { contentHash: content_hash });
    return { key, save: (text: string) => savePaidAnswer(b.engine, key, slug, call!, JSON.stringify({ events: [event(text)] })) };
  };
  const texts = async (engine: BrainEngine) => (await stored(engine)).filter(r => r.result_body !== null).length;

  test('purging the page clears it, also when the purge ran during the call', () => brain(async b => {
    await put(b, MEETING, content());
    const a = await keep(b, MEETING, 'h1');
    await a.save(CLAIM);
    expect(await readPaidCall(b.engine, a.key)).toMatchObject({ state: 'answered' });
    const running = await keep(b, MEETING, 'h2');
    expect(await texts(b.engine)).toBe(0);
    await operationsByName.delete_page!.handler(b.ctx, { slug: MEETING, purge: true, expected_revision: (await b.engine.readPageSnapshot(MEETING, { sourceId: 'default' }))!.revision });
    expect(await b.engine.executeRaw('SELECT 1 FROM pages WHERE slug=$1', [MEETING])).toEqual([]);
    await running.save(CLAIM);
    expect(await texts(b.engine)).toBe(0);
  }), 120_000);

  test('purging a claim clears the answers that quote it and those of the pages that held it', () => brain(async b => {
    await put(b, MEETING, content());
    await put(b, 'meetings/other', content('Other.'));
    await (await keep(b, MEETING)).save(CLAIM);
    await (await keep(b, 'meetings/other')).save('An unrelated decision');
    await operationsByName.remember!.handler(b.ctx, { fact: CLAIM, entity: 'people/alice-example', provenance: 'test, 2026-12-22' });
    const running = await keep(b, 'meetings/other', 'h2');
    await purgeClaim(b);
    await running.save(CLAIM); // asked before the purge, answered after it
    const left = await stored(b.engine);
    expect(JSON.stringify(left)).not.toContain('quartz-heron');
    // The page is known to be paid for, so it is not asked about again on its own.
    expect(left.map(r => r.state)).toEqual(['asked', 'asked']);
  }), 120_000);

  test('an answer about a version of the page that was edited during the call is not stored', () => brain(async b => {
    await put(b, MEETING, content(CLAIM));
    const running = await keep(b, MEETING);
    await operationsByName.put_page!.handler(b.ctx, { slug: MEETING, content: content(), expected_revision: (await b.engine.readPageSnapshot(MEETING, { sourceId: 'default' }))!.revision });
    await running.save(CLAIM);
    expect(await stored(b.engine)).toEqual([]);
  }), 120_000);

  test('the 72-hour purge and a direct delete clear it', () => brain(async b => {
    for (const slug of [MEETING, 'meetings/other']) { await put(b, slug, content(slug)); await (await keep(b, slug)).save(CLAIM); }
    // The members an unmanaged brain runs, with the managed writer's guard out of the way.
    await b.engine.executeRaw('ALTER TABLE pages DISABLE TRIGGER USER');
    try {
      await b.engine.executeRaw("UPDATE pages SET deleted_at=now()-interval '80 hours' WHERE slug=$1", [MEETING]);
      await b.engine.purgeDeletedPages(72);
      expect(await texts(b.engine)).toBe(1);
      await b.engine.deletePages(['meetings/other'], { sourceId: 'default' });
      expect(await texts(b.engine)).toBe(0);
    } finally {
      await b.engine.executeRaw('ALTER TABLE pages ENABLE TRIGGER USER');
    }
  }), 120_000);

  test('an answer that turns seven days old while the sweep runs stays known as paid', () => brain(async b => {
    await put(b, MEETING, content());
    await (await keep(b, MEETING)).save(CLAIM);
    let aged = false;
    await sweepPaidCalls(Object.create(b.engine, { executeRaw: { value: async (sql: string, params?: unknown[]) => {
      const rows = await b.engine.executeRaw(sql, params);
      if (!aged) { aged = true; await b.engine.executeRaw("UPDATE model_batch_items SET updated_at=now()-interval '8 days'"); }
      return rows;
    } } }) as BrainEngine);
    expect(await stored(b.engine)).toHaveLength(1);
  }), 120_000);

  test('removing the source, a new page version and seven unused days clear it; the batch check never reports it', () => brain(async b => {
    await put(b, MEETING, content());
    await (await keep(b, MEETING, 'h1')).save(CLAIM);
    await b.engine.executeRaw("UPDATE model_batch_items SET updated_at=now()-interval '4 days'");
    expect((await stuckBatches(b.engine)).unapplied).toEqual([]);
    await b.engine.executeRaw("UPDATE model_batch_items SET updated_at=now()-interval '8 days'");
    await runPhaseChronicle(b.engine, { judge: async () => ({ events: [] }) });
    expect(await stored(b.engine)).toMatchObject([{ phase: 'chronicle', state: 'asked', result_body: null }]);
    // Removing a source removes its rows: the ledger's foreign key cascades.
    expect(await b.engine.executeRaw("SELECT confdeltype::text AS on_delete FROM pg_constraint WHERE conrelid='model_batch_items'::regclass AND confrelid='sources'::regclass")).toEqual([{ on_delete: 'c' }]);
  }), 120_000);
});

describe('import', () => {
  test('a run over unchanged pages builds the links an interrupted run left out', () => brain(async b => {
    const dir = join(b.root, 'notes'); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.md'), '---\ntype: note\ntitle: A\n---\n\nSee [[notes/b]].\n');
    writeFileSync(join(dir, 'b.md'), '---\ntype: note\ntitle: B\n---\n\nPlain.\n');
    await runImport(b.engine, [b.root, '--no-embed'], { sourceId: 'default', noExtract: true });
    const links = () => b.engine.executeRaw("SELECT 1 FROM links l JOIN pages p ON p.id=l.from_page_id WHERE p.slug='notes/a'");
    expect(await links()).toEqual([]);
    const second = await runImport(b.engine, [b.root, '--no-embed'], { sourceId: 'default' });
    expect(second.imported).toBe(0);
    expect((await links()).length).toBe(1);
  }), 120_000);

  test('a folder imported again through a dropped connection keeps what the brain added to its pages', () => brain(async b => {
    const dir = join(b.root, '..', 'notes'); mkdirSync(dir, { recursive: true });
    const file = (text: string) => writeFileSync(join(dir, 'alice-example.md'), `---\ntype: person\ntitle: Alice Example\n---\n\n${text}\n`);
    file('Alice runs sales.');
    await runImport(b.engine, [dir, '--no-embed'], { sourceId: 'default' });
    await operationsByName.add_timeline_entry!.handler(b.ctx, { slug: 'alice-example', date: DAY, summary: 'Signed the renewal' });
    for (const [drop, role] of [['before', 'marketing'], ['after', 'finance']] as const) {
      file(`Alice runs ${role}.`);
      const lost = lossy(b.engine);
      lost.drops.push(drop);
      expect(await runImport(lost.engine, [dir, '--no-embed', '--workers', '1'], { sourceId: 'default' })).toMatchObject({ imported: 1, errors: 0 });
      expect(lost.drops).toEqual([]);
      const { page } = (await b.engine.readPageSnapshot('alice-example', { sourceId: 'default' }))!;
      expect(page.compiled_truth).toContain(`Alice runs ${role}.`);
      expect(`${page.compiled_truth}\n${page.timeline}`.split('Signed the renewal')).toHaveLength(2);
    }
  }), 120_000);
});

describe('import of a file with paid output', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 120_000);
  afterAll(() => engine.disconnect());
  beforeEach(() => resetPgliteState(engine));

  test('a run over unchanged pages writes nothing when their links are built, also when another page has none yet', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-unchanged-import-'));
    try {
      writeFileSync(join(dir, 'a.md'), '---\ntype: note\ntitle: A\n---\n\nSee [[b]].\n');
      writeFileSync(join(dir, 'b.md'), '---\ntype: note\ntitle: B\n---\n\nPlain.\n');
      expect(await runImport(engine, [dir, '--no-embed'], { sourceId: 'default' })).toMatchObject({ imported: 2 });
      await engine.putPage('extracts/receipt', { type: 'note', title: 'Receipt', compiled_truth: 'See [[b]].' }, { sourceId: 'default' });
      expect(await engine.countStalePagesForExtraction({ sourceId: 'default' })).toBe(1);
      const writes = async () => (await engine.executeRaw<{ value: string }>('SELECT last_value::text AS value FROM page_generation_clock_seq'))[0]!.value;
      const before = await writes();
      expect(await runImport(engine, [dir, '--no-embed'], { sourceId: 'default' })).toMatchObject({ imported: 0, skipped: 2 });
      expect(await writes()).toBe(before);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);

  test('a lost save is repeated with the embeddings already paid for, before the commit and around it, also inside an import job', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-lost-import-'));
    try {
      configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'sk-test' } });
      const lost = lossy(engine);
      let embeds = 0;
      let drops: ('before' | 'after')[] = [];
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
        embeds++;
        lost.drops.push(...drops);
        return { embeddings: values.map(() => Array(1536).fill(0.01)), usage: { tokens: 0 } };
      }) as unknown as Parameters<typeof __setEmbedTransportForTests>[0]);
      writeFileSync(join(dir, 'a.md'), '---\ntype: note\ntitle: A\n---\n\nPaid text.\n');
      drops = ['before', 'before'];
      expect(await runImport(lost.engine, [dir, '--workers', '1'], { sourceId: 'default', noExtract: true })).toMatchObject({ imported: 1, errors: 0 });
      expect(embeds).toBe(1);

      writeFileSync(join(dir, 'a.md'), '---\ntype: note\ntitle: A\n---\n\nOther paid text.\n');
      drops = ['after'];
      const signal = new AbortController().signal;
      await makeImportHandler(lost.engine)({ data: { dir, sourceId: 'default' }, signal } as unknown as MinionJobContext);
      expect(embeds).toBe(2);
      expect((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM content_chunks WHERE embedding IS NOT NULL'))[0]!.n).toBe(1);

      // The answer stays unknown: the job ends instead of paying again by its own retry.
      writeFileSync(join(dir, 'a.md'), '---\ntype: note\ntitle: A\n---\n\nThird paid text.\n');
      let gone = false; // the database also stays away for everything the run still has to record
      const restarted = Object.create(lost.engine, {
        executeRaw: { value: async (sql: string, params?: unknown[]) => {
          if (gone) throw new Error('the database is gone');
          gone = sql.includes('txid_status');
          return engine.executeRaw(sql, gone ? [params![0], 'another start'] : params);
        } },
        transaction: { value: async (...args: Parameters<BrainEngine['transaction']>) => { if (gone) throw new Error('the database is gone'); return lost.engine.transaction(...args); } },
      }) as BrainEngine;
      const refused = await makeImportHandler(restarted)({ data: { dir, sourceId: 'default' }, signal } as unknown as MinionJobContext).catch((error: unknown) => error);
      expect(refused).toMatchObject({ code: 'write_outcome_unknown', reason: 'paid_call_unanswered', retryable: false });
      expect(jobRefusal(refused)).toBeTruthy();
      expect(embeds).toBe(3);
      drops = [];

      writeFileSync(join(dir, 'a.md'), '---\ntype: note\ntitle: A\n---\n\nFree text.\n');
      const page = lost.engine.transaction;
      let dropped = false;
      Object.defineProperty(lost.engine, 'transaction', { configurable: true, writable: true, value: async (...args: Parameters<BrainEngine['transaction']>) => {
        if (dropped) return page(...args);
        dropped = true;
        throw closed();
      } });
      expect(await runImport(lost.engine, [dir, '--no-embed', '--workers', '1'], { sourceId: 'default', noExtract: true })).toMatchObject({ imported: 1, errors: 0 });
      expect({ dropped, embeds }).toEqual({ dropped: true, embeds: 3 });
    } finally {
      __setEmbedTransportForTests(null);
      resetGateway();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test('an image or a code file whose save lost its connection is saved with the output already paid for', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-lost-image-'));
    const realFetch = globalThis.fetch;
    try {
      const lost = lossy(engine);
      let calls = 0;
      globalThis.fetch = (async () => {
        calls++;
        lost.drops.push('before');
        return new Response(JSON.stringify({ data: [{ embedding: Array(1024).fill(0.1), index: 0 }], model: 'voyage-multimodal-3' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as unknown as typeof fetch;
      configureGateway({ embedding_model: 'voyage:voyage-multimodal-3', embedding_multimodal_model: 'voyage:voyage-multimodal-3', embedding_dimensions: 1024, env: { VOYAGE_API_KEY: 'test-key' } });
      writeFileSync(join(dir, 'a.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
      expect(await importImageFile(lost.engine, join(dir, 'a.png'), 'a.png', { sourceId: 'default' })).toMatchObject({ status: 'imported' });
      expect({ calls, left: lost.drops }).toEqual({ calls: 1, left: [] });

      resetGateway();
      configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'sk-test' } });
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
        calls++;
        lost.drops.push('before');
        return { embeddings: values.map(() => Array(1536).fill(0.01)), usage: { tokens: 0 } };
      }) as unknown as Parameters<typeof __setEmbedTransportForTests>[0]);
      expect(await importCodeFile(lost.engine, 'src/a.ts', 'export function launch() { return 1; }\n', { sourceId: 'default' })).toMatchObject({ status: 'imported' });
      expect({ calls, left: lost.drops }).toEqual({ calls: 2, left: [] });
    } finally {
      globalThis.fetch = realFetch;
      __setEmbedTransportForTests(null);
      resetGateway();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
