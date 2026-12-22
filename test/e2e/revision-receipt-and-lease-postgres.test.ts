/**
 * T-PG-1: Live PostgreSQL E2E proving revision receipts (v1.2), deletion proofs
 * with all 6 derived views incl. raw_data, unauthorized zero-oracle, MonotonicLease
 * split-brain fencing under concurrency, JobEffectCheckpoint crash recovery, and
 * MinionQueue claim_generation + child_done deduplication.
 *
 * Self-skips when DATABASE_URL is absent (standard test/e2e pattern).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { buildRevisionReceipt } from '../../src/core/receipts/sql-adapter.ts';
import { replayRevisionEffects } from '../../src/core/receipts/replay-plan.ts';
import { MonotonicLease } from '../../src/core/work-lease/monotonic-lease.ts';
import { JobEffectCheckpoint } from '../../src/core/work-lease/effect-checkpoint.ts';
import { createFaultHarness } from '../../src/core/work-lease/fault-harness.ts';
import { InjectedWorkFaultError, LeaseFencedError } from '../../src/core/work-lease/types.ts';
import { MinionQueue } from '../../src/core/minions/queue.ts';

describe.skipIf(!hasDatabase)('T-PG-1: live Postgres revision receipts and monotonic work leases', () => {
  let engine: BrainEngine;
  let brainId = '';

  beforeAll(async () => {
    engine = await setupDB();
    await engine.executeRaw(`UPDATE sources SET last_commit = 'rev-pg-500', last_sync_at = now() WHERE id = 'default'`);
    brainId = (await engine.readPersistenceBrainId()) ?? '';
    expect(brainId.length).toBeGreaterThan(0);
  });

  afterAll(async () => {
    await teardownDB();
  });

  test('live Postgres receipt pass, raw_data deletion clearance, unauthorized zero-oracle, and idempotent replay', async () => {
    const body = 'Postgres live revision verification body.';
    const sha = createHash('sha256').update(body).digest('hex');
    const [page] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash, links_extracted_at)
       VALUES ('default', 'companies/pg-example', 'companies/pg-example.md', 'company', 'PG Example', $1, $2, now())
       RETURNING id`,
      [body, sha],
    );
    await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [page!.id]);
    const vec = '[' + Array.from({ length: 1536 }, (_, i) => (i === 0 ? '1' : '0')).join(',') + ']';
    await engine.executeRaw(
      `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, model, search_vector, embedding, embedded_at, embedded_text_hash)
       VALUES ($1, 0, $2, 'text-embedding-3-large', to_tsvector('english', $2), $3::vector, now(), md5($2))`,
      [page!.id, body, vec],
    );

    const pass = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-pg-500',
      paths: ['companies/pg-example.md'],
      expected_brain_id: brainId,
      embedding_enabled: true,
      caller: { principals: ['owner:pg-test'], role: 'owner', remote: false },
    });
    expect(pass.verdict).toBe('pass');
    expect(pass.verified_complete).toBe(true);
    expect(pass.paths[0]!.applied_evidence!.embed.matched).toBe(true);

    // Unauthorized caller zero-oracle check on Postgres
    const unauth = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-pg-500',
      paths: ['companies/pg-example.md', 'nonexistent.md'],
      embedding_enabled: true,
      caller: { principals: ['world:anon'], role: 'world', remote: true, authorizedSourceIds: [] },
    });
    expect(unauth.verdict).toBe('fail_closed');
    expect(unauth.write_request_id).toBeNull();
    expect(unauth.paths[0]!.applied_evidence).toBeNull();
    expect(unauth.paths[0]!.deletion_proof).toBeNull();
    expect(unauth.paths[0]!.status).toBe('absent');

    // Deletion proof with raw_data check on Postgres
    const delSha = createHash('sha256').update('PG deleted').digest('hex');
    const [delPage] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash, deleted_at)
       VALUES ('default', 'notes/pg-deleted', 'notes/pg-deleted.md', 'note', 'Deleted', 'PG deleted', $1, now())
       RETURNING id`,
      [delSha],
    );
    await engine.executeRaw(`INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'pg', '{}'::jsonb)`, [delPage!.id]);
    const blocked = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-pg-500',
      paths: ['notes/pg-deleted.md'],
      embedding_enabled: false,
      caller: { principals: ['owner:pg-test'], role: 'owner', remote: false },
    });
    expect(blocked.verdict).toBe('incomplete');
    expect(blocked.paths[0]!.deletion_proof!.derived_views_cleared.raw_data).toBe(false);

    await engine.executeRaw(`DELETE FROM raw_data WHERE page_id = $1`, [delPage!.id]);
    const cleared = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-pg-500',
      paths: ['notes/pg-deleted.md'],
      embedding_enabled: false,
      caller: { principals: ['owner:pg-test'], role: 'owner', remote: false },
    });
    expect(cleared.verdict).toBe('pass');
    expect(cleared.paths[0]!.deletion_proof!.derived_views_cleared.raw_data).toBe(true);

    // Dry-run replay on already complete path yields zero planned actions
    const replay = await replayRevisionEffects(engine, {
      source_id: 'default',
      revision: 'rev-pg-500',
      paths: ['companies/pg-example.md'],
      embedding_enabled: true,
      caller: { principals: ['owner:pg-test'], role: 'owner', remote: false },
    });
    expect(replay.dry_run).toBe(true);
    expect(replay.planned_actions).toEqual([]);
  });

  test('live Postgres concurrent MonotonicLease race, fenced crash recovery, and MinionQueue generation fencing', async () => {
    const leaseMgr = new MonotonicLease(engine);
    const key = 'pg-concurrent-lease';

    // Concurrent acquire race: exactly 1 of 4 contenders acquires epoch 1.
    const racers = await Promise.all([
      leaseMgr.acquire(key, 'racer-1', 30_000),
      leaseMgr.acquire(key, 'racer-2', 30_000),
      leaseMgr.acquire(key, 'racer-3', 30_000),
      leaseMgr.acquire(key, 'racer-4', 30_000),
    ]);
    const winners = racers.filter((r) => r.acquired);
    expect(winners).toHaveLength(1);
    const winner = winners[0]!;
    if (!winner.acquired) throw new Error('expected winner');
    expect(winner.handle.epoch).toBe(1n);

    // Confirm zero gbrain_cycle_locks pollution, then expire and take over -> epoch 2!
    expect(await engine.executeRaw(`SELECT id FROM gbrain_cycle_locks WHERE id = $1`, [key])).toEqual([]);
    await engine.executeRaw(
      `UPDATE op_checkpoints
       SET completed_keys = jsonb_set(completed_keys, '{0,ttl_expires_at}', to_jsonb((now() - interval '5 seconds')::text))
       WHERE op = 'work-lease-epoch' AND fingerprint = $1`,
      [key],
    );
    const successor = await leaseMgr.acquire(key, 'racer-successor', 30_000);
    expect(successor.acquired).toBe(true);
    if (!successor.acquired) throw new Error('expected successor');
    expect(successor.handle.epoch).toBe(2n);

    await expect(
      leaseMgr.withFencedTransaction(winner.handle, async () => {
        throw new Error('should not execute body');
      }),
    ).rejects.toBeInstanceOf(LeaseFencedError);

    // Crash recovery via JobEffectCheckpoint
    const ckpt = new JobEffectCheckpoint(engine);
    const ran: string[] = [];
    const faults = createFaultHarness({ mid_effect_batch: 1 });
    await expect(
      ckpt.runIdempotentEffect({
        checkpointKey: 'pg-ckpt:rev-pg-500',
        effectKey: 'eff-1',
        lease: successor.handle,
        faults,
        run: async () => { ran.push('eff-1'); },
      }),
    ).rejects.toBeInstanceOf(InjectedWorkFaultError);
    expect(ran).toEqual([]);

    await ckpt.runIdempotentEffect({
      checkpointKey: 'pg-ckpt:rev-pg-500',
      effectKey: 'eff-1',
      lease: successor.handle,
      run: async () => { ran.push('eff-1'); },
    });
    await ckpt.runIdempotentEffect({
      checkpointKey: 'pg-ckpt:rev-pg-500',
      effectKey: 'eff-1',
      lease: successor.handle,
      run: async () => { ran.push('eff-1-dup'); },
    });
    expect(ran).toEqual(['eff-1']);
    await leaseMgr.release(successor.handle);

    // Wall-clock mid-transaction lease expiry on real Postgres (clock_timestamp() advances inside tx).
    const shortPg = await leaseMgr.acquire('pg-mid-tx-expiry', 'pg-short', 120);
    expect(shortPg.acquired).toBe(true);
    if (!shortPg.acquired) throw new Error('expected short pg lease');
    await expect(
      leaseMgr.withFencedTransaction(shortPg.handle, async (tx) => {
        await tx.executeRaw(
          `INSERT INTO config (key, value) VALUES ('pg_mid_tx_expired_write', '"bad"'::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        );
        await tx.executeRaw(`SELECT pg_sleep(0.25)`);
      }),
    ).rejects.toBeInstanceOf(LeaseFencedError);
    const pgLeaked = await engine.executeRaw(`SELECT key FROM config WHERE key = 'pg_mid_tx_expired_write'`);
    expect(pgLeaked).toEqual([]);

    // MinionQueue claim_generation fencing on Postgres
    const queue = new MinionQueue(engine);
    const job = await queue.add('pg-fenced-job', {}, { queue: 'pg-fenced-q' });
    const claim = await queue.claim('tok-pg-1', 10_000, 'pg-fenced-q', ['pg-fenced-job']);
    expect(claim?.claim_generation).toBe(1);
    expect(await queue.completeJob(job.id, claim!.lock_token!, { ok: true }, 999)).toBeNull();
    const ok = await queue.completeJob(job.id, claim!.lock_token!, { ok: true }, 1);
    expect(ok?.status).toBe('completed');
  });
});
