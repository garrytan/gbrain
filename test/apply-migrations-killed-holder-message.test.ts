/**
 * An upgrade killed mid-migration leaves its Postgres lease behind: a re-run is refused for up to 60s on the same host
 * and for up to the 60-minute TTL from another host (a restarted container). The refusal has to say so: "wait for it to
 * finish" alone names a process that will never finish.
 *
 * The formatter runs everywhere; the lease cases run on Postgres when DATABASE_URL is set (PGLite holds a kernel lock).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { hostname } from 'node:os';
import type { BrainEngine } from '../src/core/engine.ts';
import {
  MIGRATION_ORCHESTRATION_LOCK_ID,
  MigrationsRunningError,
  acquireMigrationOrchestrationLock,
  formatMigrationsRunning,
} from '../src/core/migration-orchestration-lock.ts';
import { deadPid } from './helpers/dead-pid.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

describe('formatMigrationsRunning', () => {
  test('a holder that is gone from this host: says it stopped and when to run again', () => {
    const message = formatMigrationsRunning({ host: 'host-example', pid: 4242, lease: { holderGone: true, freesInSeconds: 41, renewedSecondsAgo: 19 } });
    expect(message).toContain('stopped before it finished');
    expect(message).toContain('Run this command again in 41 s');
    expect(message).not.toContain('Wait for it to finish');
  });

  test('a holder that cannot be probed: keeps the wait advice and says when the lock frees itself', () => {
    const message = formatMigrationsRunning({ host: 'host-example', pid: 4242, lease: { holderGone: false, freesInSeconds: 48 * 60, renewedSecondsAgo: 12 * 60 } });
    expect(message).toContain('another apply-migrations is running (host host-example, pid 4242)');
    expect(message).toContain('last renewed 12 min ago');
    expect(message).toContain('frees itself in 48 min');
  });

  test('no lease details: the message is unchanged', () => {
    expect(formatMigrationsRunning({ host: null, pid: null })).toBe('another apply-migrations is running (host unknown, pid unknown). '
      + 'Wait for it to finish; `gbrain doctor` shows migration progress. See docs/guides/write-refusals.md#migrations_running');
  });
});

for (const kind of testBackends().filter(backend => backend === 'postgres')) {
  describe(`apply-migrations refused by a lease a killed run left (${kind})`, () => {
    let engine: BrainEngine;
    let databaseUrl: string;
    let close: () => Promise<void>;
    beforeAll(async () => {
      ({ engine, databaseUrl, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    }, 120_000);
    afterAll(async () => { await close(); });

    async function refusal(pid: number, host: string, minutesAgo: number): Promise<string> {
      await engine.executeRaw('DELETE FROM gbrain_cycle_locks WHERE id = $1', [MIGRATION_ORCHESTRATION_LOCK_ID]);
      await engine.executeRaw(
        `INSERT INTO gbrain_cycle_locks (id, holder_pid, holder_host, acquisition_token, acquired_at, last_refreshed_at, ttl_expires_at)
         VALUES ($1, $2, $3, '00000000-0000-4000-8000-000000000000', now() - $4::int * interval '1 minute', now() - $4::int * interval '1 minute', now() + (60 - $4::int) * interval '1 minute')`,
        [MIGRATION_ORCHESTRATION_LOCK_ID, pid, host, minutesAgo]);
      const error = await acquireMigrationOrchestrationLock({ engine: 'postgres', database_url: databaseUrl }).then(
        async lock => { await lock?.release(); return null; }, (e: unknown) => e);
      expect(error).toBeInstanceOf(MigrationsRunningError);
      return (error as Error).message;
    }

    test('killed on this host a moment ago', async () => {
      const message = await refusal(deadPid(), hostname(), 0);
      expect(message).toContain('stopped before it finished');
      expect(message).toMatch(/Run this command again in ([1-9]|[1-5][0-9]|60) s/);
    });

    test('killed in another container 12 minutes ago', async () => {
      const message = await refusal(4242, 'previous-container-example', 12);
      expect(message).toContain('last renewed 12 min ago');
      expect(message).toContain('frees itself in 48 min');
    });

    test('a live holder on this host is still reported as running', async () => {
      const message = await refusal(process.pid, hostname(), 0);
      expect(message).toContain('another apply-migrations is running');
      expect(message).not.toContain('stopped before it finished');
    });
  });
}
