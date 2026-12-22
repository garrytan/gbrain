/**
 * Jobs of one paid command sharing one approved total (#13350), run on PGLite and on Postgres.
 * Seams: the real queue, worker and spend meter; a stub provider that bills what each case says. No provider is called.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { MinionQueue } from '../../src/core/minions/queue.ts';
import { MinionWorker } from '../../src/core/minions/worker.ts';
import { invokeAI, withAIInvocationGuard } from '../../src/core/ai/invocation-guard.ts';
import { chatInvocation } from '../../src/core/ai/guarded-generation.ts';
import { readGroupSpend, reserveGroup, settle } from '../../src/core/minions/budget-meter.ts';
import { __setGroupPressureRetryMsForTests, groupSpendLine, jobGroupAmounts, jobSpendAuthorization, runWithJobSpend, spendSubmitSummary } from '../../src/core/minions/spend-authorization.ts';
import { LAST_CALL_NOTE, requireConsent } from '../../src/core/consent.ts';
import { makeSubagentHandler, type MessagesClient } from '../../src/core/minions/handlers/subagent.ts';
import type { MinionJob, MinionJobContext } from '../../src/core/minions/types.ts';

/** $4 in and $20 out per Mtok, $8 for a 1h cache write, a 1,000,000-token context window. */
export const MODEL = 'anthropic:claude-opus-5-5';
const DONE = ['completed', 'dead', 'failed', 'cancelled'];
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export function groupSpendCases(open: () => Promise<{ engine: BrainEngine; close: () => Promise<void> }>): void {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let queue: MinionQueue;
  beforeAll(async () => { ({ engine, close } = await open()); queue = new MinionQueue(engine); }, 120_000);
  afterAll(async () => { __setGroupPressureRetryMsForTests(null); await close(); });
  beforeEach(async () => {
    // Slow enough that PGLite, which runs in this thread, leaves the calls' timers room to fire.
    __setGroupPressureRetryMsForTests(100);
    for (const t of ['mcp_spend_reservations', 'mcp_spend_log', 'minion_lease_pressure_log', 'minion_jobs']) await engine.executeRaw(`DELETE FROM ${t}`);
  });

  const approval = (capUsd: number, of: number) => jobSpendAuthorization(
    { consented_effects: ['paid'], cap_usd: capUsd, cap_source: 'derived', via: 'yes' },
    { command: 'book-mirror', of, argv: ['gbrain', 'book-mirror', '--slug', 'a-book'] });

  /** One call that may cost `maxCents` and costs `cents`, all of it input. */
  const call = (maxCents: number, cents: number, ms: number) => invokeAI(
    { operation: 'test', kind: 'chat', model: MODEL, maxInputTokens: maxCents * 1250, maxOutputTokens: 0 },
    async () => { await sleep(ms); return 'ok'; }, () => ({ inputTokens: cents * 2500, outputTokens: 0 }));

  async function run(capUsd: number, count: number, concurrency: number, handler: () => Promise<unknown>) {
    const spend = approval(capUsd, count);
    const ids: number[] = [];
    for (let n = 0; n < count; n++) ids.push((await queue.add('subagent', { n }, { max_attempts: 3 }, { allowProtectedSubmit: true, spendAuthorization: spend })).id);
    const worker = new MinionWorker(engine, { pollInterval: 20, concurrency, healthCheckInterval: 0 });
    worker.register('subagent', handler as never);
    const running = worker.start();
    let jobs: MinionJob[] = [];
    let peak = 0;
    try {
      const deadline = Date.now() + 60_000;
      do {
        await sleep(25);
        const g = await readGroupSpend(engine, `group:${spend.group_id}`);
        peak = Math.max(peak, g.committedCents + g.overdueCents + g.liveCents);
        jobs = await Promise.all(ids.map(async id => (await queue.getJob(id))!));
      } while (Date.now() < deadline && jobs.some(j => !DONE.includes(j.status)));
    } finally { worker.stop(); await running; }
    return { jobs, peak, spent: await readGroupSpend(engine, `group:${spend.group_id}`) };
  }

  /** Runs `body` as one claimed job of a fresh group. */
  async function asJob<T>(capUsd: number, body: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await queue.add('subagent', {}, {}, { allowProtectedSubmit: true, spendAuthorization: approval(capUsd, 1) });
    const job = (await queue.claim('tok', 60_000, 'default', ['subagent']))!;
    return runWithJobSpend(engine, job, { id: job.id, name: job.name, data: job.data, attempts_made: 0, signal: signal ?? new AbortController().signal } as unknown as MinionJobContext, body);
  }

  describe('jobs of one command under one approved total', () => {
    test('all finish when their calls cannot run side by side, however often each one waits', async () => {
      const { jobs, spent } = await run(9, 10, 2, async () => { await call(864, 10, 400); return {}; });
      expect(jobs.map(j => j.status)).toEqual(Array.from({ length: 10 }, () => 'completed'));
      expect(jobs.every(j => j.attempts_made <= 1)).toBe(true);
      expect(spent.committedCents).toBeCloseTo(100, 5);
      const [{ n }] = await engine.executeRaw<{ n: number }>('SELECT max(c)::int AS n FROM (SELECT count(*) AS c FROM minion_lease_pressure_log GROUP BY job_id) x') as [{ n: number }];
      expect(n).toBeGreaterThan(6);
    }, 90_000);

    test('fill a total their calls divide exactly while every call bills its maximum', async () => {
      const { jobs, peak, spent } = await run(9, 12, 4, async () => { await call(75, 75, 30); return {}; });
      expect(jobs.map(j => j.status)).toEqual(Array.from({ length: 12 }, () => 'completed'));
      expect(peak).toBeLessThanOrEqual(900);
      expect(spent.committedCents).toBeCloseTo(900, 5);
    }, 90_000);

    test('go over the total by one call at most when the last one costs more than is left, also side by side', async () => {
      const { jobs, spent } = await run(8, 16, 4, async () => { await call(75, 75, 30); return {}; });
      const holds = await engine.executeRaw<{ held: number; paid: number }>('SELECT estimated_cents::float8 AS held, actual_cents::float8 AS paid FROM mcp_spend_reservations');
      expect(holds.length).toBe(11);
      expect(spent.committedCents).toBeCloseTo(825, 5);
      const stopped = jobs.filter(j => j.status === 'dead');
      expect(stopped.length).toBe(5);
      expect(stopped.every(j => j.error_text!.includes('spent $8.25'))).toBe(true);
      const amounts = (await jobGroupAmounts(engine, jobs[0]!.spend_authorization!))!;
      expect(groupSpendLine('book-mirror', amounts)).toBe(`[spend] book-mirror: spent $8.25 of the approved $8.00, $0.25 over.`);
      expect(spendSubmitSummary(jobs[0]!.spend_authorization!, jobs, []).lines[0]).toEndWith(LAST_CALL_NOTE);
    }, 90_000);

    test('whoever approves the total is told how far it can be passed; a run in this process is not', async () => {
      const ask = (queued: boolean) => requireConsent({ command: 'book-mirror', effects: ['paid'], actor: 'agent', what: 'Mirror a book', why: 'w', risk: 'r',
        user_message: 'Spend about $6.00?', argv: ['gbrain', 'book-mirror'], est_usd: 6, args: [], queued }, { interactive: false, preapprovals: {} }).catch(e => e as { consent: { user_message: string } });
      expect(await ask(true)).toMatchObject({ consent: { user_message: `Spend about $6.00? This approves $9.00. ${LAST_CALL_NOTE} Calls to a model whose price or context size is unknown are not limited.` } });
      expect(await ask(false)).toMatchObject({ consent: { user_message: 'Spend about $6.00?' } });
    });

    test('calls of one job side by side go over by one call at most', async () => {
      __setGroupPressureRetryMsForTests(5_000);
      const outcomes = await asJob(1, () => Promise.allSettled(Array.from({ length: 6 }, () => call(30, 30, 20)))).catch(e => e as Error);
      expect(outcomes).toBeInstanceOf(Error);
      const holds = await engine.executeRaw<{ held: number; paid: number }>('SELECT estimated_cents::float8 AS held, actual_cents::float8 AS paid FROM mcp_spend_reservations');
      expect(holds.length).toBe(4);
      expect(holds.reduce((sum, h) => sum + h.paid, 0)).toBeCloseTo(120, 5);
    });

    test('go over by one call at most when silent calls go overdue at different times and one settles late', async () => {
      const key = 'group:late-settlement';
      const start = (cents: number) => reserveGroup(engine, { budgetKey: key, capCents: 100, estimatedCents: cents, model: MODEL, provider: 'anthropic' });
      const overdue = () => engine.executeRaw(`UPDATE mcp_spend_reservations SET expires_at = now() - interval '1 minute' WHERE status = 'pending'`);
      const first = await start(90);
      await overdue();
      const last = await start(100);
      await overdue();
      await settle(engine, first.reservationId, 1);
      await expect(start(100)).rejects.toThrow('exhausted');
      await settle(engine, last.reservationId, 100);
      expect((await readGroupSpend(engine, key)).committedCents).toBeCloseTo(101, 5);
    });

    test('a total spent to the last fraction of a cent admits nothing more', async () => {
      const key = 'group:fractions';
      const start = (cents: number) => reserveGroup(engine, { budgetKey: key, capCents: 1, estimatedCents: cents, model: MODEL, provider: 'anthropic' });
      const paid = await start(0.7);
      await settle(engine, paid.reservationId, 0.7);
      await start(0.3);
      await engine.executeRaw(`UPDATE mcp_spend_reservations SET expires_at = now() - interval '1 minute' WHERE status = 'pending'`);
      const more = await Promise.allSettled([start(50), start(50), start(50)]);
      expect(more.map(m => m.status)).toEqual(['rejected', 'rejected', 'rejected']);
    });

    test('an approval says that a model with a price but no known context size is not limited either; one with the user\'s own cap runs no such call', async () => {
      const spend = approval(1, 1);
      const paid = (cents: number) => invokeAI({ operation: 'test', kind: 'chat', model: MODEL, maxOutputTokens: 0 }, async () => { await sleep(20); return 'ok'; }, () => ({ inputTokens: cents * 2500, outputTokens: 0 }));
      await queue.add('subagent', {}, {}, { allowProtectedSubmit: true, spendAuthorization: spend });
      const job = (await queue.claim('tok', 60_000, 'default', ['subagent']))!;
      const ctx = { id: job.id, name: job.name, data: job.data, attempts_made: 0, signal: new AbortController().signal } as unknown as MinionJobContext;
      await runWithJobSpend(engine, job, ctx, () => Promise.all([paid(90), paid(90)]));
      expect(groupSpendLine('book-mirror', (await jobGroupAmounts(engine, spend))!)).toBe('[spend] book-mirror: spent $1.80 of the approved $1.00, $0.80 over.');
      expect(spendSubmitSummary(spend, [job], []).lines.join('\n')).toContain('A model whose price or context size is unknown is not limited by this derived cap');
      let sent = 0;
      const capped = { ...job, spend_authorization: { ...spend, cap_source: 'user' as const } };
      await expect(runWithJobSpend(engine, capped, ctx, () => invokeAI({ operation: 'test', kind: 'chat', model: MODEL, maxOutputTokens: 0 }, async () => { sent++; return 'ok'; }, () => null))).rejects.toThrow('no_context_ceiling');
      expect(sent).toBe(0);
    });

    test('calls to a model with no known price are reported, not hidden behind $0.00', async () => {
      const spend = approval(5, 1);
      await queue.add('subagent', {}, {}, { allowProtectedSubmit: true, spendAuthorization: spend });
      const job = (await queue.claim('tok', 60_000, 'default', ['subagent']))!;
      const unpriced = () => invokeAI({ operation: 'test', kind: 'chat', model: 'litellm:nobody-priced-this', maxInputTokens: 10, maxOutputTokens: 1 }, async () => 'ok', () => ({ inputTokens: 1, outputTokens: 1 }));
      await runWithJobSpend(engine, job, { id: job.id, name: job.name, data: job.data, attempts_made: 0, signal: new AbortController().signal } as unknown as MinionJobContext,
        async () => { await unpriced(); await unpriced(); });
      expect(groupSpendLine('book-mirror', (await jobGroupAmounts(engine, spend))!))
        .toBe('[spend] book-mirror: spent $0.00 of the approved $5.00. 2 calls whose cost is unknown are not counted.');
    });

    test('a job out of room because calls never reported their cost says what was spent', async () => {
      const silent = () => invokeAI({ operation: 'test', kind: 'chat', model: MODEL, maxInputTokens: 850 * 1250, maxOutputTokens: 0 }, async () => 'ok', () => null);
      let refusal: Error | undefined;
      await asJob(9, async () => {
        await call(100, 50, 0);
        await silent();
        await engine.executeRaw(`UPDATE mcp_spend_reservations SET expires_at = now() - interval '1 minute' WHERE status = 'pending'`);
        await call(100, 50, 0);
      }).catch(e => { refusal = e; });
      expect(refusal!.message).toStartWith('derived_cap_exhausted:');
      expect(refusal!.message).toContain('spent $0.50');
      expect(refusal!.message).toContain('$8.50 is held by calls that never reported what they cost');
      expect(refusal!.message).not.toContain('reached');
      expect((refusal as unknown as { envelope: { fix: { user_message: string } } }).envelope.fix.user_message).toContain('spent $0.50 of its $9.00 budget');
    });
  });

  describe('calls of one job', () => {
    test('that do not fit side by side wait for each other, and none is paid for twice', async () => {
      __setGroupPressureRetryMsForTests(5_000);
      let sent = 0;
      await asJob(9, () => Promise.all(Array.from({ length: 5 }, () => { return call(500, 10, 30).then(() => { sent++; }); })));
      expect(sent).toBe(5);
      const [{ n }] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM mcp_spend_reservations') as [{ n: number }];
      expect(n).toBe(5);
    });

    test('wait for a slow one of their own as long as it takes, instead of dropping what it is paid for', async () => {
      let sent = 0;
      const ask = (ms: number) => call(600, 10, ms).then(() => { sent++; });
      await asJob(9, () => Promise.all([ask(400), sleep(20).then(() => ask(10))]));
      expect(sent).toBe(2);
    });

    test('a resumed job holds the thinking an earlier turn really wrote, also when the output cap was lowered since', async () => {
      const held = async (tokensOut: number | null) => {
        const data = { prompt: `Go, after ${tokensOut} tokens.`, model: MODEL, max_tokens: 1_000, max_turns: 5 };
        const { id } = await queue.add('subagent', data, {}, { allowProtectedSubmit: true });
        const rows: [string, unknown, number | null][] = [['user', [{ type: 'text', text: 'Go.' }], null],
          ['assistant', [{ type: 'thinking', thinking: 'short', signature: 's' }, { type: 'text', text: 'ok' }], tokensOut], ['user', [{ type: 'text', text: 'More.' }], null]];
        for (const [i, [role, blocks, out]] of rows.entries()) {
          await engine.executeRaw(`INSERT INTO subagent_messages (job_id, message_idx, role, content_blocks, tokens_out, model) VALUES ($1, $2, $3, $4::text::jsonb, $5, $6)`,
            [id, i, role, JSON.stringify(blocks), out, MODEL]);
        }
        let seen = 0;
        const client: MessagesClient = { baseURL: 'https://api.anthropic.com', create: async () => ({ id: 'm', type: 'message', role: 'assistant', model: MODEL, stop_reason: 'end_turn', stop_sequence: null,
          content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 1, output_tokens: 1 } }) as never };
        const live = new AbortController().signal;
        await withAIInvocationGuard(async c => { seen = c.maxInputTokens!; return { settle: async () => {} }; }, () => makeSubagentHandler({ engine, client, toolRegistry: [] })({
          id, name: 'subagent', data, attempts_made: 1, idempotency_key: null, signal: live, shutdownSignal: live, deadlineAtMs: null,
          async updateProgress() {}, async updateTokens() {}, async log() {}, async isActive() { return true; }, async readInbox() { return []; } } as unknown as MinionJobContext));
        return seen;
      };
      const lowered = await held(32_000);
      expect(lowered).toBeGreaterThanOrEqual(32_000 + 4_096);
      expect(lowered).toBeLessThan(60_000);
      expect(await held(null)).toBe(1_000_000);
    });

    test('stop waiting when the job is aborted, without sending', async () => {
      __setGroupPressureRetryMsForTests(5_000);
      const stop = new AbortController();
      let second = false;
      const started = Date.now();
      await expect(asJob(9, async () => {
        const first = call(864, 10, 300);
        await sleep(50);
        setTimeout(() => stop.abort(new Error('job cancelled')), 50);
        const waiting = invokeAI({ operation: 'test', kind: 'chat', model: MODEL, maxInputTokens: 500 * 1250, maxOutputTokens: 0 },
          async () => { second = true; return 'ok'; }, () => null);
        await Promise.all([first, waiting]);
      }, stop.signal)).rejects.toThrow('job cancelled');
      expect(second).toBe(false);
      expect(Date.now() - started).toBeLessThan(2_000);
    });

    test('hold only what they send, so two short ones run side by side', async () => {
      let started = 0;
      let both!: () => void;
      const bothStarted = new Promise<void>(r => { both = r; });
      const ask = (text: string) => invokeAI(chatInvocation('test', MODEL, 32_000, { system: 'Summarize.', messages: [{ role: 'user', content: text }] }, {}),
        async () => { if (++started === 2) both(); await Promise.race([bothStarted, sleep(2_000)]); return started; }, () => ({ inputTokens: 1_000, outputTokens: 500 }));
      expect(await asJob(9, () => Promise.all([ask('Chapter one.'), ask('Chapter two.')]))).toEqual([2, 2]);
    });
  });
}
