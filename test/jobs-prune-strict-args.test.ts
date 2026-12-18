/**
 * `gbrain jobs prune` deletes job rows for good, so it runs only on arguments it reads.
 *
 * 1. Protects: an age in another unit, a filter the prune does not apply, a positional, a repeated or empty
 *    `--older-than` each refuse with `invalid_params` and delete nothing; the documented forms still prune by age.
 * 2. Fails when: the age is read with parseInt (`1y` is 1, so every terminal job older than a day goes) or an argument
 *    is dropped (`--status failed` then deletes the completed jobs of every queue).
 * 3. No new seam: the real `runJobs` over PGLite, and over Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runJobs } from '../src/commands/jobs.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { freshBrainFactory } from './helpers/persistence-request-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

/** One completed job per age, in days. Under the ten-row floor of the bulk-purge breaker, which has its own tests. */
const AGES = [0, 3, 10, 20, 45, 100];

for (const kind of testBackends()) {
  describe(`jobs prune arguments ${kind}`, () => {
    let factory: Awaited<ReturnType<typeof freshBrainFactory>>;
    let engine: BrainEngine;
    let scratch: string;

    beforeAll(async () => {
      scratch = mkdtempSync(join(tmpdir(), 'gbrain-jobs-prune-args-'));
      factory = await freshBrainFactory(kind, process.env.DATABASE_URL);
      engine = await factory.fresh();
    }, 120_000);
    afterAll(async () => {
      await factory?.dispose();
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    });

    beforeEach(async () => {
      const queue = new MinionQueue(engine);
      await queue.ensureSchema();
      await engine.executeRaw('DELETE FROM minion_jobs');
      for (const days of AGES) {
        const job = await queue.add('prune-probe', { days });
        const at = new Date(Date.now() - days * 86_400_000 - 60_000).toISOString();
        await engine.executeRaw("UPDATE minion_jobs SET status = 'completed', finished_at = $1, updated_at = $1 WHERE id = $2", [at, job.id]);
      }
    }, 60_000);

    /** Runs `gbrain jobs prune ...args` and answers the refusal code, or null when the command ran. */
    async function prune(...args: string[]): Promise<string | null> {
      const exit = spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
      const out = spyOn(console, 'log').mockImplementation(() => {});
      const err = spyOn(console, 'error').mockImplementation(() => {});
      try {
        await withEnv({ GBRAIN_HOME: scratch, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => runJobs(engine, ['prune', ...args]));
        return null;
      } catch (e) {
        return (e as { code?: string }).code ?? String(e);
      } finally {
        exit.mockRestore(); out.mockRestore(); err.mockRestore();
      }
    }

    async function kept(): Promise<number[]> {
      const rows = await engine.executeRaw<{ days: number }>("SELECT (data->>'days')::int AS days FROM minion_jobs ORDER BY 1");
      return rows.map(row => Number(row.days));
    }

    const refused: string[][] = [
      ['--older-than', '1y'],
      ['--older-than', '6m'],
      ['--older-than', '2w'],
      ['--older-than', '12h'],
      ['--older-than', '1e3'],
      ['--older-than', '1,000d'],
      ['--older-than'],
      ['--older-than=365d'],
      ['--older-than', '30d', '--older-than', '400d'],
      ['--status', 'failed'],
      ['--queue', 'nightly'],
      ['--name', 'something-else'],
      ['400d'],
    ];
    for (const args of refused) {
      test(`${args.join(' ')} is refused and deletes nothing`, async () => {
        const code = await prune(...args);
        expect(await kept()).toEqual(AGES);
        expect(code).toBe('invalid_params');
      });
    }

    const accepted: [string[], number[]][] = [
      [[], [0, 3, 10, 20]],
      [['--older-than', '15d'], [0, 3, 10]],
      [['--older-than', '50'], [0, 3, 10, 20, 45]],
      [['--older-than', '400d'], AGES],
      [['--dry-run'], AGES],
      [['--older-than', '15d', '--dry-run'], AGES],
      [['--older-than', '15d', '--allow-bulk-purge'], [0, 3, 10]],
    ];
    for (const [args, left] of accepted) {
      test(`${args.join(' ') || 'no arguments'} leaves the jobs aged ${left.join(', ')}`, async () => {
        expect(await prune(...args)).toBeNull();
        expect(await kept()).toEqual(left);
      });
    }
  });
}
