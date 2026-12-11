/**
 * GST-6166 clean-room regression for #11354: recover a committed job claim
 * when the database reply is lost (CONNECTION_STUCK or retryable connection drop).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { recoverCommittedClaim } from '../src/core/minions/claim-readback.ts';
import { waitForValue } from './helpers/wait-for.ts';
import { withEnv } from './helpers/with-env.ts';

describe('#11354 worker recovers committed claim after lost database reply', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  });

  afterAll(async () => {
    await engine.disconnect();
  });

  test('worker runs a committed claim once under its original lock token after CONNECTION_STUCK', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-wave6-claim-'));
    try {
      await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_MINION_STALL_RECLAIM_GRACE_MS: '0' }, async () => {
        const queue = new MinionQueue(engine);
        const submitted = await queue.add('claim-readback-job', {}, { queue: 'wave6-readback', max_stalled: 1, max_attempts: 1 });
        const origDirect = engine.executeRawDirect.bind(engine);
        let lostToken: string | undefined;

        engine.executeRawDirect = async <T>(...args: Parameters<PGLiteEngine['executeRawDirect']>) => {
          const [sql, params] = args;
          const rows = await origDirect<T>(...args);
          if (!lostToken && params?.[2] === 'wave6-readback' && sql.includes('claim_generation = claim_generation + 1') && rows.length) {
            lostToken = String(params[0]);
            expect((await queue.getJob(submitted.id))?.status).toBe('active');
            throw Object.assign(new Error('simulated lost claim reply'), { code: 'CONNECTION_STUCK' });
          }
          return rows;
        };

        const worker = new MinionWorker(engine, {
          queue: 'wave6-readback',
          pollInterval: 20,
          stalledInterval: 80,
          lockDuration: 1000,
          healthCheckInterval: 0,
        });
        const observedTokens: Array<string | null> = [];
        worker.register('claim-readback-job', async job => {
          observedTokens.push((await queue.getJob(job.id))?.lock_token ?? null);
          return {};
        });

        const running = worker.start();
        try {
          const settled = await Promise.race([
            waitForValue(async () => {
              const row = await queue.getJob(submitted.id);
              return row?.status === 'completed' || row?.status === 'dead' ? row : null;
            }, { label: 'worker completes recovered claim' }),
            running.then(() => { throw new Error('worker exited before recovered claim completed'); }),
          ]);
          expect(lostToken).toBeDefined();
          expect(observedTokens).toEqual([lostToken!]);
          expect(settled).toMatchObject({ status: 'completed', attempts_started: 1, attempts_made: 0, stalled_counter: 0 });
        } finally {
          worker.stop();
          try {
            await running;
          } finally {
            engine.executeRawDirect = origDirect;
          }
        }
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 20_000);

  test('claim readback respects queue, token, lease extension, expiry, second connection drop, and non-connection errors', async () => {
    const queue = new MinionQueue(engine);
    const lane = 'wave6-fence';
    const token = 'worker-fence:token-1';
    await queue.add('fence-job', {}, { queue: lane });
    const waitingJob = await queue.add('fence-job', {}, { queue: lane });
    const claimed = await queue.claim(token, 2_000, lane, ['fence-job']);
    expect(claimed).not.toBeNull();

    const stuck = Object.assign(new Error('stuck'), { code: 'CONNECTION_STUCK' });
    const failReconnect = async () => { throw new Error('reconnect must not run on CONNECTION_STUCK'); };

    expect(await recoverCommittedClaim(engine, 'wrong-queue', token, 60_000, stuck, failReconnect)).toBeNull();
    expect(await recoverCommittedClaim(engine, lane, 'wrong-token', 60_000, stuck, failReconnect)).toBeNull();

    // Short remaining lease is atomically extended to lockDurationMs on recovery without claiming waitingJob.
    const priorLeaseMs = claimed!.lock_until!.getTime();
    const extended = await recoverCommittedClaim(engine, lane, token, 60_000, stuck, failReconnect);
    expect(extended?.id).toBe(claimed!.id);
    expect(extended!.lock_until!.getTime()).toBeGreaterThan(priorLeaseMs + 30_000);
    expect((await queue.getJob(waitingJob.id))?.status).toBe('waiting');

    // A job stamped with a longer per-job lock_duration_ms (e.g. 5-minute sync lease) keeps its own lease on recovery, not the 30s worker default.
    const longLane = 'wave6-long-lease';
    const longToken = 'worker-fence:token-long';
    await queue.add('sync-long-job', {}, { queue: longLane, lock_duration_ms: 300_000 });
    const longClaimed = await queue.claim(longToken, 30_000, longLane, ['sync-long-job']);
    expect(longClaimed?.lock_duration_ms).toBe(300_000);
    await engine.executeRaw("UPDATE minion_jobs SET lock_until = now() + interval '2 seconds' WHERE id = $1::int", [longClaimed!.id]);
    const beforeLongRecover = Date.now();
    const longRecovered = await recoverCommittedClaim(engine, longLane, longToken, 30_000, stuck, failReconnect);
    expect(longRecovered?.id).toBe(longClaimed!.id);
    expect(longRecovered!.lock_until!.getTime() - beforeLongRecover).toBeGreaterThan(250_000);

    // Retryable ECONNRESET invokes reconnect and still recovers the committed claim.
    let reconnected = 0;
    const reset = Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' });
    const recovered = await recoverCommittedClaim(engine, lane, token, 60_000, reset, async () => { reconnected++; });
    expect(reconnected).toBe(1);
    expect(recovered?.id).toBe(claimed!.id);

    // Expired lease must not be recovered or extended.
    await engine.executeRaw("UPDATE minion_jobs SET lock_until = now() - interval '1 second' WHERE id = $1::int", [claimed!.id]);
    expect(await recoverCommittedClaim(engine, lane, token, 60_000, stuck, failReconnect)).toBeNull();

    // Second connection failure yields null; unexpected read error propagates.
    expect(await recoverCommittedClaim({ executeRawDirect: async () => { throw stuck; } }, lane, token, 60_000, stuck, failReconnect)).toBeNull();
    await expect(
      recoverCommittedClaim({ executeRawDirect: async () => { throw new Error('sql syntax failure'); } }, lane, token, 60_000, stuck, failReconnect),
    ).rejects.toThrow('sql syntax failure');
  });
});
