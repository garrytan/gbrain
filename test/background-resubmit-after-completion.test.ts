/**
 * `--background` re-submission (D9 content-hash keys): an identical command after the first job completed queues new
 * work.
 *
 * 1. Protects: `maybeBackground` (and enrich's per-source fan-out) frees a completed row's key before queueing, so
 *    `gbrain embed --stale --background` run again (by hand, or by cron as the CLI header shows) runs again. An
 *    identical command while the first job waits still coalesces onto it, and a failed job still holds its key
 *    (replay is `doctor --remediate`'s job).
 * 2. Fails when: a completed row keeps its key; every later identical command then prints the old `job_id` (the
 *    fan-out, the old ids) and queues nothing.
 * 3. No new seam: the real `runEmbed`, `maybeBackground` and queue on Postgres (DATABASE_URL), where `--background`
 *    queues a job; on PGLite it runs inline and queues nothing (a control).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { lastBackgroundJob, maybeBackground } from '../src/core/cli-options.ts';
import { runEmbed } from '../src/commands/embed.ts';
import { runEnrich } from '../src/commands/enrich.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

/** Runs `fn` with stdout swallowed (the submit prints `job_id=N`) and returns the job it submitted. */
async function submitted(fn: () => Promise<unknown>): Promise<number | null> {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try { await fn(); } finally { process.stdout.write = write; }
  return lastBackgroundJob();
}

const enrichInBackground = (engine: BrainEngine) => maybeBackground({
  engine, args: ['--source', 'default', '--background'], jobName: 'enrich',
  paramBuilder: args => ({ sourceId: args[args.indexOf('--source') + 1] }),
});

if (process.env.DATABASE_URL) {
  describe('an identical --background command after the first job finished (Postgres)', () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let queue: MinionQueue;
    beforeAll(async () => {
      ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      queue = new MinionQueue(engine);
    }, 180_000);
    afterAll(async () => { await close(); }, 180_000);
    beforeEach(async () => { await engine.executeRaw('DELETE FROM minion_jobs'); });

    /** Runs job `id` to `completed`, as a worker does. */
    async function complete(name: string, id: number): Promise<void> {
      const claimed = await queue.claim(`run-${id}`, 30_000, 'default', [name]);
      expect(claimed?.id).toBe(id);
      expect(await queue.completeJob(id, `run-${id}`, { done: true })).toBeTruthy();
    }

    test('gbrain embed --stale --background after the first job completed queues a new job', async () => {
      const first = (await submitted(() => runEmbed(engine, ['--stale', '--background'])))!;
      await complete('embed', first);
      const second = await submitted(() => runEmbed(engine, ['--stale', '--background']));
      expect(second).not.toBe(first);
      expect((await queue.getJob(second!))!.status).toBe('waiting');
      expect((await queue.getJob(first))!.status).toBe('completed');
    });

    test('an identical enrich --background after the first job completed queues a new job', async () => {
      const first = (await submitted(() => enrichInBackground(engine)))!;
      await complete('enrich', first);
      const second = await submitted(() => enrichInBackground(engine));
      expect(second).not.toBe(first);
      expect((await queue.getJob(second!))!.status).toBe('waiting');
    });

    test('gbrain enrich --background over two sources, run again after both jobs completed, queues two new jobs', async () => {
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('second', 'Second') ON CONFLICT DO NOTHING`);
      const fanOut = async () => {
        const log = console.log;
        const err = console.error;
        console.log = () => {};
        console.error = () => {};
        try { await runEnrich(engine, ['--background', '--max-usd', 'off']); } finally { console.log = log; console.error = err; }
        return (await engine.executeRaw<{ id: number; status: string }>(
          `SELECT id, status FROM minion_jobs WHERE name = 'enrich' ORDER BY id`));
      };
      const first = await fanOut();
      expect(first).toHaveLength(2);
      for (const job of first) await complete('enrich', job.id);
      const all = await fanOut();
      expect(all).toHaveLength(4);
      expect(all.filter(job => job.status === 'waiting')).toHaveLength(2);
    });

    test('control: an identical command while the first job waits returns that job', async () => {
      const first = await submitted(() => runEmbed(engine, ['--stale', '--background']));
      const again = await submitted(() => runEmbed(engine, ['--stale', '--background']));
      expect(again).toBe(first);
      expect((await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM minion_jobs WHERE name = 'embed'`))[0]!.n).toBe(1);
    });

    test('control: a failed job still holds its key (replay is doctor --remediate\'s job)', async () => {
      const first = (await submitted(() => runEmbed(engine, ['--stale', '--background'])))!;
      await engine.executeRaw(`UPDATE minion_jobs SET status = 'failed', finished_at = now() WHERE id = $1`, [first]);
      const again = await submitted(() => runEmbed(engine, ['--stale', '--background']));
      expect(again).toBe(first);
    });
  });
}

describe('--background on PGLite', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);
  afterAll(async () => { await engine.disconnect(); });

  test('control: runs inline and queues nothing', async () => {
    const stderr = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      expect(await enrichInBackground(engine)).toBe(false);
    } finally { process.stderr.write = stderr; }
    expect((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM minion_jobs'))[0]!.n).toBe(0);
  });
});
