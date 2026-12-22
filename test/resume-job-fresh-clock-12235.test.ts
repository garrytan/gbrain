/**
 * #12235: a resumed job kept the start time of the run before its pause, so a pause longer than the job's wall-clock
 * budget got it dead-lettered by the first sweep after it ran again.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) {
  describe(`resume_job [${backend}]`, () => {
    let engine: BrainEngine, close: () => Promise<void>, queue: MinionQueue;
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
      queue = new MinionQueue(engine);
    }, 120_000);
    afterAll(async () => { await close?.(); });

    test('the wall-clock budget counts from the run after the pause', async () => {
      const ctx = { engine, config: {}, sourceId: 'default', remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
      const age = (id: number) => engine.executeRaw("UPDATE minion_jobs SET started_at = now() - interval '2 hours' WHERE id = $1", [id]);
      const { id } = await queue.add('demo-work', {}, { timeout_ms: 60_000 });
      expect((await queue.claim('before', 30_000, 'default', ['demo-work']))?.id).toBe(id);
      await age(id);
      await operationsByName['pause_job']!.handler(ctx, { id });
      await operationsByName['resume_job']!.handler(ctx, { id });
      expect((await queue.claim('after', 30_000, 'default', ['demo-work']))?.id).toBe(id);
      expect(await queue.handleWallClockTimeouts(30_000)).toEqual([]);
      expect((await queue.getJob(id))!.status).toBe('active');

      await age(id);
      expect((await queue.handleWallClockTimeouts(30_000)).map(job => job.id)).toEqual([id]);
    });
  });
}
