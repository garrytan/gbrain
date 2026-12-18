/**
 * An aggregator that runs again still sees its children's results.
 *
 * 1. Protects: the subagent_aggregator reads its children's child_done messages without consuming them, so a second
 *    run of the same aggregator job (its first attempt failed after the read and was retried, the stall sweep
 *    requeued it after its worker died, or an operator ran `jobs retry`) aggregates the same children with the same
 *    outcomes and results as a first run.
 * 2. Fails when: the aggregator reads through `readInbox`, which marks the messages read. The second run then finds
 *    no message for any child and completes with every child `failed` ("no child_done message observed in inbox"),
 *    dropping the results the children paid for.
 * 3. No new seam: the real queue, `buildJobContext` and handler over PGLite, and over Postgres when DATABASE_URL is
 *    set; the fan-out is built as `gbrain agent run --fanout-manifest` builds it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { buildJobContext } from '../src/core/minions/job-context.ts';
import { subagentAggregatorHandler, type AggregatorResult } from '../src/core/minions/handlers/subagent-aggregator.ts';
import type { MinionJob } from '../src/core/minions/types.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const LEASE_MS = 30_000;
const signal = new AbortController().signal;

function scenarios(name: 'PGLite' | 'Postgres'): void {
  describe(`subagent_aggregator that runs again (${name})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let queue: MinionQueue;
    beforeAll(async () => {
      if (name === 'Postgres') {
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
    afterAll(async () => { await close(); });
    beforeEach(async () => {
      await engine.executeRaw('DELETE FROM minion_inbox');
      await engine.executeRaw('DELETE FROM minion_jobs');
    });

    /** An aggregator and two subagent children; the first child answers, the second answers or dies. */
    async function fanOutAndFinishChildren(secondDies = false): Promise<{ aggId: number; kids: number[] }> {
      const agg = await queue.add('subagent_aggregator', { children_ids: [] }, { max_stalled: 3 }, { allowProtectedSubmit: true });
      const kids: number[] = [];
      for (const prompt of ['first question', 'second question']) {
        const child = await queue.add('subagent', { prompt }, { parent_job_id: agg.id, on_child_fail: 'continue', max_stalled: 3 },
          { allowProtectedSubmit: true });
        kids.push(child.id);
      }
      await engine.executeRaw(`UPDATE minion_jobs SET data = jsonb_set(data, '{children_ids}', $1::text::jsonb) WHERE id = $2`,
        [JSON.stringify(kids), agg.id]);
      for (let i = 0; i < kids.length; i++) {
        const token = `child-${i}`;
        const child = await queue.claim(token, LEASE_MS, 'default', ['subagent']);
        expect(child?.id).toBe(kids[i]);
        if (secondDies && i === 1) await queue.failJob(child!.id, token, 'provider refused', 'dead');
        else await queue.completeJob(child!.id, token, { answer: `answer to ${String(child!.data.prompt)}` });
      }
      expect((await queue.getJob(agg.id))!.status).toBe('waiting');
      return { aggId: agg.id, kids };
    }

    async function claimAggregator(token: string): Promise<MinionJob> {
      const job = await queue.claim(token, LEASE_MS, 'default', ['subagent_aggregator']);
      expect(job).not.toBeNull();
      return job!;
    }

    /** First run: the handler reads its messages, then a transient database error ends the attempt. */
    async function firstRunFailsAfterTheRead(token: string): Promise<MinionJob> {
      const job = await claimAggregator(token);
      const ctx = buildJobContext(engine, queue, job, token, signal, signal);
      const flaky = { ...ctx, updateProgress: async () => { throw new Error('write CONNECTION_CLOSED'); } };
      await expect(subagentAggregatorHandler(flaky)).rejects.toThrow('CONNECTION_CLOSED');
      return job;
    }

    async function run(token: string): Promise<AggregatorResult> {
      const job = await claimAggregator(token);
      return subagentAggregatorHandler(buildJobContext(engine, queue, job, token, signal, signal));
    }

    const answered = (r: AggregatorResult) => r.children.map(c => [c.outcome, c.result, c.error]);
    const BOTH_ANSWERED = [
      ['complete', { answer: 'answer to first question' }, null],
      ['complete', { answer: 'answer to second question' }, null],
    ];

    test('a retried attempt aggregates the children its failed attempt had read', async () => {
      const { aggId } = await fanOutAndFinishChildren();
      await firstRunFailsAfterTheRead('agg-1');
      await queue.failJob(aggId, 'agg-1', 'write CONNECTION_CLOSED', 'delayed', 0);
      expect((await queue.promoteDelayed()).map(j => j.id)).toEqual([aggId]);

      const result = await run('agg-2');
      expect(answered(result)).toEqual(BOTH_ANSWERED);
      expect(result.summary).toMatchObject({ complete: 2, failed: 0 });
    });

    test('a run after a stall requeue (its worker died after the read) aggregates the same children', async () => {
      const { aggId } = await fanOutAndFinishChildren();
      const first = await run('agg-1');
      expect(answered(first)).toEqual(BOTH_ANSWERED);
      // The worker dies before it records the completion; the stall sweep requeues the job.
      await engine.executeRaw(`UPDATE minion_jobs SET lock_until = now() - interval '1 minute' WHERE id = $1`, [aggId]);
      expect((await queue.handleStalled(0)).requeued.map(j => j.id)).toEqual([aggId]);

      expect(answered(await run('agg-2'))).toEqual(BOTH_ANSWERED);
    });

    test('jobs retry of a dead aggregator aggregates the children again', async () => {
      const { aggId } = await fanOutAndFinishChildren();
      await firstRunFailsAfterTheRead('agg-1');
      await queue.failJob(aggId, 'agg-1', 'write CONNECTION_CLOSED', 'dead');
      expect((await queue.retryJob(aggId))?.status).toBe('waiting');

      expect(answered(await run('agg-2'))).toEqual(BOTH_ANSWERED);
    });

    test('a first run reports an answered child and a dead one, as before', async () => {
      await fanOutAndFinishChildren(true);
      const result = await run('agg-1');
      expect(answered(result)).toEqual([
        ['complete', { answer: 'answer to first question' }, null],
        ['dead', null, 'provider refused'],
      ]);
      expect(result.summary).toMatchObject({ complete: 1, dead: 1, failed: 0 });
    });
  });
}

scenarios('PGLite');
if (process.env.DATABASE_URL) scenarios('Postgres');
