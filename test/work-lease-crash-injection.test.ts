/**
 * Crash-safe work leases, monotonic fencing epochs, job effect checkpoints,
 * MinionQueue claim_generation fencing, and child_done dedup tests.
 * Covers T-WL-1 through T-WL-5.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { purgeStaleCheckpoints } from '../src/core/op-checkpoint.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MonotonicLease } from '../src/core/work-lease/monotonic-lease.ts';
import { JobEffectCheckpoint } from '../src/core/work-lease/effect-checkpoint.ts';
import { createFaultHarness } from '../src/core/work-lease/fault-harness.ts';
import {
  InjectedWorkFaultError,
  JOB_EFFECT_CHECKPOINT_OP,
  LeaseFencedError,
  WORK_LEASE_EPOCH_OP,
} from '../src/core/work-lease/types.ts';

describe('T-WL-1..5: MonotonicLease, JobEffectCheckpoint, and MinionQueue fencing (PGLite)', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  });

  afterAll(async () => {
    await engine.disconnect();
  });

  test('T-WL-1: MonotonicLease advances epoch monotonically and fences split-brain stale holder after expiry', async () => {
    const leaseMgr = new MonotonicLease(engine);
    const key = 'work-lease-test-split-brain';

    const a = await leaseMgr.acquire(key, 'worker-a', 200);
    expect(a.acquired).toBe(true);
    if (!a.acquired) throw new Error('expected acquire');
    expect(a.handle.epoch).toBe(1n);

    // Active unexpired lease rejects contender B without advancing epoch.
    const blocked = await leaseMgr.acquire(key, 'worker-b', 5000);
    expect(blocked.acquired).toBe(false);
    expect(await leaseMgr.readCurrentEpoch(key)).toBe(1n);

    // Verify MonotonicLease never pollutes gbrain_cycle_locks (zero interference with legacy writer locks / doctor stale_locks).
    const cycleRows = await engine.executeRaw<{ id: string }>(
      `SELECT id FROM gbrain_cycle_locks WHERE id = $1`,
      [key],
    );
    expect(cycleRows).toEqual([]);

    // Expire worker-a's TTL in op_checkpoints (simulate process pause / network stall).
    await engine.executeRaw(
      `UPDATE op_checkpoints
       SET completed_keys = jsonb_set(completed_keys, '{0,ttl_expires_at}', to_jsonb((now() - interval '5 seconds')::text))
       WHERE op = $1 AND fingerprint = $2`,
      [WORK_LEASE_EPOCH_OP, key],
    );

    // Worker B takes over -> epoch advances strictly to 2n.
    const b = await leaseMgr.acquire(key, 'worker-b', 30_000);
    expect(b.acquired).toBe(true);
    if (!b.acquired) throw new Error('expected takeover');
    expect(b.handle.epoch).toBe(2n);

    // Stale worker A attempts to renew -> fenced!
    const staleRenew = await leaseMgr.renew(a.handle, 30_000);
    expect(staleRenew.renewed).toBe(false);
    if (!staleRenew.renewed) expect(staleRenew.fenced).toBe(true);

    // Stale worker A attempts fenced transaction -> throws LeaseFencedError and rolls back side effect!
    let staleCommitRan = false;
    await expect(
      leaseMgr.withFencedTransaction(a.handle, async (tx) => {
        await tx.executeRaw(
          `INSERT INTO config (key, value) VALUES ('stale_worker_a_write', '"bad"'::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        );
        staleCommitRan = true;
      }),
    ).rejects.toBeInstanceOf(LeaseFencedError);
    expect(staleCommitRan).toBe(false);
    const leaked = await engine.executeRaw(`SELECT key FROM config WHERE key = 'stale_worker_a_write'`);
    expect(leaked).toEqual([]);

    // Stale worker A's release MUST return false and preserve worker B's active lease.
    expect(await leaseMgr.release(a.handle)).toBe(false);

    // Active worker B still succeeds inside fenced transaction and then releases; next acquire advances epoch to 3n.
    await leaseMgr.withFencedTransaction(b.handle, async (tx) => {
      await tx.executeRaw(
        `INSERT INTO config (key, value) VALUES ('worker_b_write', '"ok"'::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      );
    });
    expect(await leaseMgr.release(b.handle)).toBe(true);
    const c = await leaseMgr.acquire(key, 'worker-c', 30_000);
    expect(c.acquired).toBe(true);
    if (!c.acquired) throw new Error('expected acquire c');
    expect(c.handle.epoch).toBe(3n);
    await leaseMgr.release(c.handle);

    // Mid-transaction lease expiry: clock_timestamp() advances past TTL inside an open tx,
    // so post-body fence check MUST throw LeaseFencedError and roll back the in-tx write.
    const shortAcq = await leaseMgr.acquire('lease:mid-tx-expiry', 'holder-short', 120);
    expect(shortAcq.acquired).toBe(true);
    if (!shortAcq.acquired) throw new Error('expected short lease acquire');
    let midTxBodyRan = false;
    await expect(
      leaseMgr.withFencedTransaction(shortAcq.handle, async (tx) => {
        midTxBodyRan = true;
        await tx.executeRaw(
          `INSERT INTO config (key, value) VALUES ('mid_tx_expired_write', '"bad"'::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        );
        await tx.executeRaw(`SELECT pg_sleep(0.25)`);
      }),
    ).rejects.toBeInstanceOf(LeaseFencedError);
    expect(midTxBodyRan).toBe(true);
    const leakedMidTx = await engine.executeRaw(`SELECT key FROM config WHERE key = 'mid_tx_expired_write'`);
    expect(leakedMidTx).toEqual([]);
  });

  test('T-WL-2: JobEffectCheckpoint recovers from injected mid-batch crash with zero duplicate side effects', async () => {
    const leaseMgr = new MonotonicLease(engine);
    const ckpt = new JobEffectCheckpoint(engine);
    const leaseKey = 'work-lease-crash-recovery';
    const ckptKey = 'sync-effects:default:rev-crash-1';

    const items = ['effect:a', 'effect:b', 'effect:c', 'effect:d'];
    const executedEffects: string[] = [];

    // Run 1: inject crash mid-batch on the 3rd effect (after effect:a and effect:b committed).
    const faults = createFaultHarness({ mid_effect_batch: 1 });
    const acq1 = await leaseMgr.acquire(leaseKey, 'worker-1', 30_000);
    if (!acq1.acquired) throw new Error('expected acquire 1');

    let crashed = false;
    try {
      for (let i = 0; i < items.length; i++) {
        await ckpt.runIdempotentEffect({
          checkpointKey: ckptKey,
          effectKey: items[i]!,
          lease: acq1.handle,
          faults: i === 2 ? faults : undefined,
          run: async () => {
            executedEffects.push(items[i]!);
          },
        });
      }
    } catch (err) {
      expect(err).toBeInstanceOf(InjectedWorkFaultError);
      crashed = true;
    }
    expect(crashed).toBe(true);
    expect(executedEffects).toEqual(['effect:a', 'effect:b']);
    await leaseMgr.release(acq1.handle);

    // Run 2: new worker acquires higher epoch and resumes same checkpoint -> only effect:c and effect:d run!
    const acq2 = await leaseMgr.acquire(leaseKey, 'worker-2', 30_000);
    if (!acq2.acquired) throw new Error('expected acquire 2');
    expect(acq2.handle.epoch).toBeGreaterThan(acq1.handle.epoch);

    for (const eff of items) {
      await ckpt.runIdempotentEffect({
        checkpointKey: ckptKey,
        effectKey: eff,
        lease: acq2.handle,
        run: async () => {
          executedEffects.push(eff);
        },
      });
    }
    expect(executedEffects).toEqual(['effect:a', 'effect:b', 'effect:c', 'effect:d']);
    await ckpt.markComplete(ckptKey, acq2.handle, { total: items.length });
    await leaseMgr.release(acq2.handle);
  });

  test('T-WL-3: purgeStaleCheckpoints preserves work-lease-epoch and job-effect-checkpoint rows past 7-day TTL', async () => {
    // Backdate updated_at by 30 days on both durable op classes.
    await engine.executeRaw(
      `UPDATE op_checkpoints SET updated_at = now() - interval '30 days' WHERE op IN ($1, $2)`,
      [WORK_LEASE_EPOCH_OP, JOB_EFFECT_CHECKPOINT_OP],
    );
    await purgeStaleCheckpoints(engine, 7);
    const survivors = await engine.executeRaw<{ op: string; cnt: string }>(
      `SELECT op, count(*)::text AS cnt FROM op_checkpoints WHERE op IN ($1, $2) GROUP BY op ORDER BY op`,
      [WORK_LEASE_EPOCH_OP, JOB_EFFECT_CHECKPOINT_OP],
    );
    expect(survivors.map(r => r.op)).toEqual([JOB_EFFECT_CHECKPOINT_OP, WORK_LEASE_EPOCH_OP]);
    expect(Number(survivors[0]!.cnt)).toBeGreaterThan(0);
    expect(Number(survivors[1]!.cnt)).toBeGreaterThan(0);
  });

  test('T-WL-4: MinionQueue fences completeJob/failJob/renewLock/updateProgress/deferJob/releaseLeaseFullJob on claim_generation', async () => {
    const queue = new MinionQueue(engine);
    const job = await queue.add('test-fenced-op', { step: 1 }, { queue: 'fenced-q' });

    const claim1 = await queue.claim('tok-fenced-1', 10_000, 'fenced-q', ['test-fenced-op']);
    expect(claim1).not.toBeNull();
    expect(claim1!.claim_generation).toBe(1);
    const gen1 = claim1!.claim_generation;
    const tok1 = claim1!.lock_token!;

    // Wrong claim_generation MUST be rejected even with matching lock_token!
    expect(await queue.renewLock(job.id, tok1, 10_000, { claimGeneration: gen1 + 1 })).toBe(false);
    expect(await queue.updateProgress(job.id, tok1, { pct: 50 }, gen1 + 1)).toBe(false);
    expect(await queue.deferJob(job.id, tok1, 'wait', 500, gen1 + 1)).toBeNull();
    expect(await queue.releaseLeaseFullJob(job.id, tok1, 'busy', 500, gen1 + 1)).toBeNull();
    expect(await queue.failJob(job.id, tok1, 'boom', 'failed', 0, undefined, gen1 + 1)).toBeNull();
    expect(await queue.completeJob(job.id, tok1, { ok: true }, gen1 + 1)).toBeNull();

    // Matching claim_generation succeeds on updateProgress and defer -> re-claim bumps claim_generation to 2!
    expect(await queue.updateProgress(job.id, tok1, { pct: 50 }, gen1)).toBe(true);
    const deferred = await queue.deferJob(job.id, tok1, 'retry-later', 0, gen1);
    expect(deferred).not.toBeNull();
    await queue.promoteDelayed();

    const claim2 = await queue.claim('tok-fenced-2', 10_000, 'fenced-q', ['test-fenced-op']);
    expect(claim2).not.toBeNull();
    expect(claim2!.claim_generation).toBe(2);
    // Stale generation 1 cannot complete claim 2!
    expect(await queue.completeJob(job.id, claim2!.lock_token!, { stale: true }, 1)).toBeNull();
    const completed = await queue.completeJob(job.id, claim2!.lock_token!, { ok: true }, 2);
    expect(completed?.status).toBe('completed');
  });

  test('T-WL-5: child_done inbox messages stamp child_claim_generation and deduplicate on (parent_job_id, child_id, child_claim_generation)', async () => {
    const queue = new MinionQueue(engine);
    const parent = await queue.add('test-parent', {}, { queue: 'dedup-q' });
    await engine.executeRaw(`UPDATE minion_jobs SET status = 'waiting-children' WHERE id = $1`, [parent.id]);
    const child = await queue.add('test-child', {}, {
      queue: 'dedup-q',
      parent_job_id: parent.id,
    });
    const claimed = await queue.claim('tok-dedup-1', 10_000, 'dedup-q', ['test-child']);
    expect(claimed).not.toBeNull();
    expect(claimed!.claim_generation).toBe(1);

    const done = await queue.completeJob(child.id, claimed!.lock_token!, { answer: 42 }, claimed!.claim_generation);
    expect(done?.status).toBe('completed');

    // Attempt to re-insert a duplicate child_done for the same (parent, child, child_claim_generation).
    const { insertChildDoneDedup } = await import('../src/core/engine-sql/work-lease.ts');
    const secondInsert = await insertChildDoneDedup(engine, parent.id, {
      type: 'child_done',
      child_id: child.id,
      child_claim_generation: claimed!.claim_generation,
      job_name: child.name,
      result: { answer: 42 },
      outcome: 'complete',
    });
    expect(secondInsert).toBe(false);

    // A user/agent send_job_message carrying malformed type='child_done' (non-integer child_id)
    // must NOT crash CHILD_DONE_DEDUP_SQL with 22P02 or block future legitimate child_done delivery.
    await engine.executeRaw(
      `INSERT INTO minion_inbox (job_id, sender, payload) VALUES ($1, 'user', '{"type":"child_done","child_id":"not-an-int","child_claim_generation":"bad"}'::jsonb)`,
      [parent.id],
    );
    const nextGenInsert = await insertChildDoneDedup(engine, parent.id, {
      type: 'child_done',
      child_id: child.id,
      child_claim_generation: claimed!.claim_generation + 1,
      job_name: child.name,
      result: { answer: 43 },
      outcome: 'complete',
    });
    expect(nextGenInsert).toBe(true);

    const inboxRows = await engine.executeRaw<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM minion_inbox WHERE job_id = $1 AND sender = 'minions' AND payload->>'type' = 'child_done' ORDER BY id`,
      [parent.id],
    );
    expect(inboxRows).toHaveLength(2);
    expect(inboxRows[0]!.payload.child_claim_generation).toBe(1);
    expect(inboxRows[1]!.payload.child_claim_generation).toBe(2);
  });
});
