/**
 * MinionQueue.getJobs (what `gbrain jobs list` prints) orders jobs that share a created_at by id,
 * newest first, like the list_jobs op, so --limit keeps the same jobs every time.
 * Fails when: the query orders by created_at alone and LIMIT/OFFSET keep or skip whichever tied
 * jobs the scan reaches first.
 * Seams: none (production entry points). PGLite always, Postgres when DATABASE_URL
 * is set (test/postgres-unit-arms.txt lane).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: jobs list over tied created_at`, () => {
    let engine: BrainEngine; let close: () => Promise<void>;
    let ids: number[] = [];
    const list = async (limit: number, offset = 0) => (await new MinionQueue(engine).getJobs({ limit, offset })).map(job => Number(job.id));
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      for (let i = 0; i < 24; i++) await engine.executeRaw(`INSERT INTO minion_jobs(name, status, submission_authority) VALUES ('tie', 'completed', '{}'::jsonb)`);
      await engine.executeRaw(`UPDATE minion_jobs SET created_at = '2026-01-15T12:00:00Z'`);
      // Move some of the newest jobs to the end of the heap, so scan order is not id order in either direction.
      await engine.executeRaw(`UPDATE minion_jobs SET name = name WHERE id % 3 = 0`);
      ids = (await engine.executeRaw<{ id: number }>(`SELECT id FROM minion_jobs ORDER BY id DESC`)).map(row => Number(row.id));
    }, 120_000);
    afterAll(async () => { await close(); });

    test('every limit is a prefix of the same newest-first order', async () => {
      for (const limit of [1, 5, 11, 24]) expect(await list(limit)).toEqual(ids.slice(0, limit));
    });

    test('offset pages concatenate to the whole listing', async () => {
      const walked: number[] = [];
      for (let offset = 0; offset < ids.length; offset += 5) walked.push(...await list(5, offset));
      expect(walked).toEqual(ids);
    });
  });
}
