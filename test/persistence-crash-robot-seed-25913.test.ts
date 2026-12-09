/**
 * GST-5993: nightly crash-robot seed=25913 failed on both PGLite and Postgres with
 * `projection_drift: after r14: robot-0/people/pat-example facts fence parses but its
 * fence_absent hold is still recorded`.
 *
 * Protects: re-creating a page's `## Facts` fence via unprojected `remember` clears
 * its `fact_fence` `fence_absent` hold atomically on both PGLite and Postgres, with
 * and without the CI crash seams (`consumer:claiming#2` on PGLite, `publication:after_commit#22`
 * on Postgres).
 * Fails when: `clearFenceHold` is omitted from `prepareFenceFactAppend`.
 * Seams: `consumer:claiming#2` (PGLite) and `publication:after_commit#22` (Postgres) in spawned workers.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { runRobotPhase, type RobotRun } from '../scripts/persistence/robot-driver.ts';
import { spawnWorker } from '../scripts/persistence/validate.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

async function replay25913(backend: 'pglite' | 'postgres', databaseUrl: string | undefined, run: RobotRun) {
  const scratch = mkdtempSync(join(tmpdir(), `gbrain-crash-robot-25913-${backend}-`));
  const home = join(scratch, 'home');
  mkdirSync(home);
  const children: ReturnType<typeof spawnWorker>[] = [];
  const databases: string[] = [];
  const admin = databaseUrl ? postgres(databaseUrl, { max: 2, onnotice: () => {} }) : undefined;
  try {
    return await runRobotPhase({
      engine: backend,
      seed: 0,
      seconds: 0,
      scratch,
      home,
      admin,
      databaseUrl,
      pooledUrl: backend === 'postgres' ? process.env.GBRAIN_PGBOUNCER_URL || undefined : undefined,
      databases,
      spawn: spawnWorker,
      track: child => { children.push(child); },
      replay: [run],
      log: () => {},
    });
  } finally {
    await Promise.allSettled(children.map(child => child.kill()));
    if (admin) {
      for (const db of databases) await admin.unsafe(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`).catch(() => {});
      await admin.end().catch(() => {});
    }
    rmSync(scratch, { recursive: true, force: true });
  }
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`GST-5993 crash robot seed=25913 (${backend})`, () => {
    test('remember recreating a dropped facts fence clears its fence_absent hold without crash', async () => {
      const result = await replay25913(backend, databaseUrl, {
        schedule: 'random-25913', seed: 25913, length: 24, crashed: false, violations: [], duration_ms: 0,
      });
      expect(result.crashed_runs).toBe(0);
      expect(result.violations).toEqual([]);
    }, 120_000);

    test('remember recreating a dropped facts fence clears its fence_absent hold across crash recovery', async () => {
      const fault: RobotRun['fault'] = backend === 'postgres'
        ? { point: 'publication:after_commit', nth: 22 }
        : { point: 'consumer:claiming', nth: 2 };
      const result = await replay25913(backend, databaseUrl, {
        schedule: 'random-25913', seed: 25913, length: 24, fault, crashed: true, violations: [], duration_ms: 0,
      });
      expect(result.crashed_runs).toBe(1);
      expect(result.violations).toEqual([]);
    }, 120_000);
  });
}
