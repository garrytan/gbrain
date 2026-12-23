/**
 * #12400: `gbrain jobs submit <name> --follow` and each in-process `doctor --remediate` step started an ordinary
 * worker, which ran every job already waiting in the queue first, facts extraction held back by its spend caps
 * included. The in-process worker now claims its own job and that job's descendants only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runJobsSubmit } from '../src/commands/jobs/submit.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { runRemediation } from '../src/core/remediation/run.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

for (const backend of testBackends()) {
  describe(`an in-process worker for one job [${backend}]`, () => {
    let engine: BrainEngine, close: () => Promise<void>, queue: MinionQueue, home: string;
    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), 'gbrain-own-job-'));
      ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
      queue = new MinionQueue(engine);
    }, 120_000);
    afterAll(async () => { await close?.(); rmSync(home, { recursive: true, force: true }); });
    beforeEach(async () => { await engine.executeRaw('DELETE FROM minion_jobs'); });

    const isolated = (fn: () => Promise<void>) => withEnv({ GBRAIN_HOME: home, GBRAIN_ALLOW_SHELL_JOBS: '1', DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, fn);
    const status = async (id: number) => (await queue.getJob(id))!.status;

    test('--follow runs the submitted job and leaves older and higher-priority jobs waiting', () => isolated(async () => {
      const older = await queue.add('shell', { cmd: 'echo older', cwd: home }, {}, { allowProtectedSubmit: true });
      const urgent = await queue.add('shell', { cmd: 'echo urgent', cwd: home }, { priority: -10 }, { allowProtectedSubmit: true });
      const held = await queue.add('facts-absorb', { slug: 'notes/held-example', sourceId: 'default' }, {});
      await runJobsSubmit({ args: ['submit', 'shell', '--params', JSON.stringify({ cmd: 'echo mine', cwd: home }), '--follow'], engine, engineOrNull: engine, queue } as never);
      expect(await Promise.all([older, urgent, held].map(job => status(job.id)))).toEqual(['waiting', 'waiting', 'waiting']);
      const rows = await engine.executeRaw<{ status: string }>("SELECT status FROM minion_jobs WHERE data->>'cmd' = 'echo mine'");
      expect(rows).toEqual([{ status: 'completed' }]);
    }), 60_000);

    test('a remediation step leaves the queued jobs waiting', () => isolated(async () => {
      for (let i = 0; i < 3; i++) {
        await engine.putPage(`notes/remediate-${i}`, { type: 'note', title: `Note ${i}`, compiled_truth: `Synthetic note ${i}.`, timeline: '', frontmatter: {} } as never);
      }
      const queued = await queue.add('orphans', {}, { priority: -10 });
      const result = await runRemediation(engine, { targetScore: 0, inlineJobs: true, maxJobs: 1 });
      expect(result.submitted.map(step => step.status)).toEqual(['completed']);
      expect(await status(queued.id)).toBe('waiting');
    }), 120_000);

    test('the claim reaches the job and its descendants, never a stranger', async () => {
      const stranger = await queue.add('demo-work', {}, { priority: -10 });
      const parent = await queue.add('demo-work', {});
      const child = await queue.add('demo-work', {}, { parent_job_id: parent.id });
      const grandchild = await queue.add('demo-work', {}, { parent_job_id: child.id });
      const claim = () => queue.claim('tok', 30_000, 'default', ['demo-work'], { onlyTree: parent.id });
      expect((await claim())?.id).toBe(grandchild.id);
      await queue.completeJob(grandchild.id, 'tok');
      expect((await claim())?.id).toBe(child.id);
      await queue.completeJob(child.id, 'tok');
      expect((await claim())?.id).toBe(parent.id);
      expect(await claim()).toBeNull();
      expect(await status(stranger.id)).toBe('waiting');
    });
  });
}
