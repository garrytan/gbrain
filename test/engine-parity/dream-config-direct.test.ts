/**
 * BrainEngine parity — the dream breaker's and write deferrals' config map and the retriage job status re-check
 * (engine-sql/dream-cycle.ts), called directly.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: ensureDreamMapConfigRow, lockDreamMapConfigRow, writeDreamMapConfigRow and readDreamJobStatus answer
 *    the same on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1).
 *  - Regression: an engine that answers one of these differently resets a breaker map that exists, loses a written map,
 *    creates a row on a write to a missing key, or reports a job that is gone.
 *  - Seam: the engine members, called with the arm's engine, each inside a transaction as the callers run them. The
 *    database clock the lock returns is compared by its form only.
 *  - Not covered: the callers (cycle/dream-breaker.ts, cycle/dream-write-deferral.ts, commands/dream-retriage.ts), which
 *    still run their own statements. The fixture admits a native store job and uses a harness-only SQL row on SQL arms;
 *    the member under test remains the direct read.
 */
import { describe, expect } from 'bun:test';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const CLOCK = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const lockRow = (row: { value: string; now: string } | null) => row && { value: row.value, clockForm: CLOCK.test(row.now) };

describe('engine parity: dream config map and job status members, called directly', () => {
  parityTest('ensureDreamMapConfigRow creates an empty map once, writeDreamMapConfigRow replaces it, and lockDreamMapConfigRow reads it with the database clock', {
    methods: ['ensureDreamMapConfigRow', 'lockDreamMapConfigRow', 'writeDreamMapConfigRow'],
  }, async (engine) => {
    const key = 'dream.breaker.contained-example';
    const out = {
      missing: lockRow(await engine.lockDreamMapConfigRow(key)),
      created: await engine.transaction(async (tx) => {
        await tx.ensureDreamMapConfigRow(key);
        return lockRow(await tx.lockDreamMapConfigRow(key));
      }),
      written: await engine.transaction(async (tx) => {
        await tx.ensureDreamMapConfigRow(key);
        await tx.lockDreamMapConfigRow(key);
        await tx.writeDreamMapConfigRow(key, JSON.stringify({ 'phase-a': '2026-12-08T00:00:00.000Z' }));
        return lockRow(await tx.lockDreamMapConfigRow(key));
      }),
      ensuredAgain: await engine.transaction(async (tx) => {
        await tx.ensureDreamMapConfigRow(key);
        return lockRow(await tx.lockDreamMapConfigRow(key));
      }),
      writeMissing: await engine.transaction(async (tx) => {
        await tx.writeDreamMapConfigRow('dream.write-deferrals.missing-example', '{"x":1}');
        return lockRow(await tx.lockDreamMapConfigRow('dream.write-deferrals.missing-example'));
      }),
    };
    expect(out.created).toEqual({ value: '{}', clockForm: true });
    expect(out.ensuredAgain?.value).toBe('{"phase-a":"2026-12-08T00:00:00.000Z"}');
    expect(out.writeMissing).toBeNull();
    return out;
  });

  parityTest('readDreamJobStatus answers null for a job that does not exist', {
    methods: ['readDreamJobStatus'],
  }, async (engine) => {
    const out = { gone: await engine.readDreamJobStatus(987_654_321), zero: await engine.readDreamJobStatus(0) };
    expect(out).toEqual({ gone: null, zero: null });
    return out;
  });

  parityTest('readDreamJobStatus returns a populated status and keeps a missing id null', {
    methods: ['readDreamJobStatus'],
  }, async (engine, backend) => {
    let id: number;
    if (backend === 'rust') {
      const job = await (engine as RustEngine).openStore('readDreamJobStatus').brain.admitJob({ maxSpawnDepth: 5, insert: { name: 'dream-fixture', queue: 'default', status: 'paused', priority: 0, data: {}, max_attempts: 3, backoff_type: 'fixed', backoff_delay: 1000, backoff_jitter: 0, on_child_fail: 'fail_parent', remove_on_complete: false, remove_on_fail: false, submission_authority: { version: 1, kind: 'application' } } });
      id = Number(job.row.id);
    } else {
      const [row] = await engine.executeRaw<{ id: number }>(`INSERT INTO minion_jobs (name, queue, status, priority, submission_authority, claim_generation, data, max_attempts, backoff_type, backoff_delay, backoff_jitter, on_child_fail, remove_on_complete, remove_on_fail, created_at, updated_at) VALUES ('dream-fixture', 'default', 'paused', 0, '{"version":1,"kind":"application"}'::jsonb, 0, '{}'::jsonb, 3, 'fixed', 1000, 0, 'fail_parent', false, false, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z') RETURNING id`);
      id = row!.id;
    }
    expect(await engine.readDreamJobStatus(id)).toEqual({ status: 'paused' });
    expect(await engine.readDreamJobStatus(id + 1_000_000)).toBeNull();
    return { populated: 'paused', missing: null };
  });
});
