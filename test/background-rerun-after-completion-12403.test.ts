/**
 * #12403: `--background` keys its job by the command's arguments, and a completed job held that key forever, so an
 * identical later command printed the old job id and queued nothing. A completed job now frees the key; a live or
 * failed one still holds it. Postgres only: on PGLite `--background` runs inline.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { runEmbed } from '../src/commands/embed.ts';
import { runEnrich } from '../src/commands/enrich.ts';
import { lastBackgroundJob, maybeBackground } from '../src/core/cli-options.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

for (const backend of testBackends()) {
  describe(`repeating a finished command [${backend}]`, () => {
    let engine: BrainEngine, close: () => Promise<void>, queue: MinionQueue;
    beforeAll(async () => {
      ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
      queue = new MinionQueue(engine);
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('team-example', 'team-example') ON CONFLICT DO NOTHING");
    }, 120_000);
    afterAll(async () => { await close?.(); });
    beforeEach(async () => { await engine.executeRaw('DELETE FROM minion_jobs'); });

    const add = (rerun_completed?: boolean) => queue.add('demo-work', {}, { idempotency_key: 'cli:demo', ...(rerun_completed ? { rerun_completed } : {}) });
    const finish = async (name: string) => {
      const job = await queue.claim('tok', 30_000, 'default', [name]);
      await queue.completeJob(job!.id, 'tok');
    };

    test('a completed job frees the key only for a caller that asks, and keeps it on record', async () => {
      const first = await add(true);
      expect((await add(true)).id).toBe(first.id);
      await finish('demo-work');
      expect((await add()).id).toBe(first.id);
      const second = await add(true);
      expect(second).toMatchObject({ status: 'waiting' });
      expect(second.id).not.toBe(first.id);
      expect((await queue.getJob(first.id))!.data).toMatchObject({ __released_idempotency_key: 'cli:demo' });
    });

    test('identical commands racing after a completion queue one job', async () => {
      await add(true);
      await finish('demo-work');
      const raced = await Promise.all(Array.from({ length: 6 }, () => add(true)));
      expect(new Set(raced.map(job => job.id)).size).toBe(1);
    });

    test('a failed job still holds its key', async () => {
      const first = await add(true);
      await engine.executeRaw("UPDATE minion_jobs SET status = 'failed', finished_at = now() WHERE id = $1", [first.id]);
      expect((await add(true)).id).toBe(first.id);
    });

    if (backend !== 'postgres') return;

    test('a racing submission keeps the job its rival queued, even when that job finishes first', async () => {
      await add(true);
      await finish('demo-work');
      const late = await engine.transaction(async tx => {
        await tx.executeRaw('SELECT 1');
        const rival = await add(true);
        await finish('demo-work');
        const job = await new MinionQueue(tx).add('demo-work', {}, { idempotency_key: 'cli:demo', rerun_completed: true });
        return { job: job.id, rival: rival.id };
      });
      expect(late.job).toBe(late.rival);
      expect((await add(true)).id).not.toBe(late.rival);
    });

    const quietly = async (run: () => Promise<unknown>) => {
      const spies = [spyOn(process.stdout, 'write').mockImplementation((() => true) as never), spyOn(console, 'log').mockImplementation(() => {}), spyOn(console, 'error').mockImplementation(() => {})];
      try { await run(); } finally { spies.forEach(spy => spy.mockRestore()); }
    };
    const jobs = async (name: string) => (await engine.executeRaw<{ status: string }>('SELECT status FROM minion_jobs WHERE name = $1 ORDER BY id', [name])).map(row => row.status);

    for (const [name, submit] of [
      ['embed', () => runEmbed(engine, ['--stale', '--background'])],
      ['extract-conversation-facts', () => maybeBackground({ engine, args: ['--background'], jobName: 'extract-conversation-facts', paramBuilder: () => ({}) })],
    ] as const) {
      test(`${name} --background queues new work after its first job completed`, async () => {
        await quietly(submit);
        const first = lastBackgroundJob();
        await quietly(submit);
        expect(lastBackgroundJob()).toBe(first);
        await finish(name);
        await quietly(submit);
        expect(await jobs(name)).toEqual(['completed', 'waiting']);
      }, 60_000);
    }

    test('enrich --background over several sources queues each source again', async () => {
      const submit = () => quietly(() => runEnrich(engine, ['--background', '--yes', '--max-usd', '1']));
      await submit();
      const before = await jobs('enrich');
      expect(before.length).toBeGreaterThan(1);
      for (const _ of before) await finish('enrich');
      await submit();
      expect((await jobs('enrich')).filter(status => status === 'waiting')).toHaveLength(before.length);
    }, 60_000);
  });
}
