/**
 * A job id on the command line is one positive integer, or nothing happens.
 *
 * 1. Protects: `jobs delete`, `jobs cancel`, `jobs retry`, `jobs get` and `agent logs` act on the job that was named.
 *    An argument that only starts with digits (a request UUID, a comma list, a decimal) and a second id are refused.
 * 2. Fails when: the id is read with parseInt, which answers 9 for `9b1deb4d-…` and 12 for `12,34`, or when only
 *    the first of several ids is read.
 * 3. No new seam: the real `runJobs` and `runAgent` over PGLite, and over Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgent } from '../src/commands/agent.ts';
import { runJobs } from '../src/commands/jobs.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { freshBrainFactory } from './helpers/persistence-request-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

for (const kind of testBackends()) {
  describe(`job id argument ${kind}`, () => {
    let factory: Awaited<ReturnType<typeof freshBrainFactory>>;
    let engine: BrainEngine;
    let scratch: string;
    let ids: [number, number, number];

    beforeAll(async () => {
      scratch = mkdtempSync(join(tmpdir(), 'gbrain-job-id-'));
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
      const created: number[] = [];
      for (let i = 0; i < 3; i++) created.push((await queue.add('id-probe', {})).id);
      ids = created as [number, number, number];
    }, 60_000);

    async function setStatus(status: string): Promise<void> {
      await engine.executeRaw(`UPDATE minion_jobs SET status = $1, finished_at = CASE WHEN $1 = 'waiting' THEN NULL ELSE now() END`, [status]);
    }

    /** Status by position among the three seeded jobs; a deleted job is null. */
    async function statuses(): Promise<(string | null)[]> {
      const rows = await engine.executeRaw<{ id: number | string; status: string }>('SELECT id, status FROM minion_jobs');
      return ids.map(id => rows.find(row => Number(row.id) === id)?.status ?? null);
    }

    async function run(command: () => Promise<void>): Promise<{ exit: number | null; out: string }> {
      let code: number | null = null;
      const lines: string[] = [];
      const keep = (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); };
      const exit = spyOn(process, 'exit').mockImplementation(((value?: number) => { code = value ?? 0; throw new Error(`exit ${code}`); }) as never);
      const out = spyOn(console, 'log').mockImplementation(keep);
      const err = spyOn(console, 'error').mockImplementation(keep);
      try {
        await withEnv({ GBRAIN_HOME: scratch, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, command);
      } catch (e) {
        if (code === null) throw e;
      } finally {
        exit.mockRestore(); out.mockRestore(); err.mockRestore();
      }
      return { exit: code, out: lines.join('\n') };
    }
    const jobs = (...args: string[]) => run(() => runJobs(engine, args));

    /** Arguments that are not one id. Each of them starts with, or contains, the id of a real job. */
    const notOneId: [string, () => string[]][] = [
      ['a request UUID that starts with a job id', () => [`${ids[0]}b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d`]],
      ['a comma list', () => [`${ids[1]},${ids[2]}`]],
      ['a decimal', () => [`${ids[2]}.9`]],
      ['an id with a suffix', () => [`${ids[1]}abc`]],
      ['two ids', () => [String(ids[1]), String(ids[2])]],
    ];

    describe('jobs delete', () => {
      beforeEach(() => setStatus('completed'));
      for (const [what, args] of notOneId) {
        test(`${what} deletes nothing`, async () => {
          const result = await jobs('delete', ...args());
          expect(await statuses()).toEqual(['completed', 'completed', 'completed']);
          expect(result.exit).not.toBeNull();
          expect(result.exit).not.toBe(0);
        });
      }
      test('an id deletes that job', async () => {
        expect((await jobs('delete', String(ids[1]))).exit).toBeNull();
        expect(await statuses()).toEqual(['completed', null, 'completed']);
      });
    });

    describe('jobs cancel', () => {
      for (const [what, args] of notOneId) {
        test(`${what} cancels nothing`, async () => {
          const result = await jobs('cancel', ...args());
          expect(await statuses()).toEqual(['waiting', 'waiting', 'waiting']);
          expect(result.exit).not.toBeNull();
          expect(result.exit).not.toBe(0);
        });
      }
      test('an id cancels that job', async () => {
        expect((await jobs('cancel', String(ids[1]))).exit).toBeNull();
        expect(await statuses()).toEqual(['waiting', 'cancelled', 'waiting']);
      });
    });

    describe('jobs retry', () => {
      beforeEach(() => setStatus('failed'));
      for (const [what, args] of notOneId) {
        test(`${what} retries nothing`, async () => {
          const result = await jobs('retry', ...args());
          expect(await statuses()).toEqual(['failed', 'failed', 'failed']);
          expect(result.exit).not.toBeNull();
          expect(result.exit).not.toBe(0);
        });
      }
      test('an id retries that job', async () => {
        expect((await jobs('retry', String(ids[1]))).exit).toBeNull();
        expect(await statuses()).toEqual(['failed', 'waiting', 'failed']);
      });
    });

    describe('jobs get', () => {
      for (const [what, args] of notOneId) {
        test(`${what} shows no job`, async () => {
          const result = await jobs('get', ...args());
          expect(result.out).not.toContain('id-probe');
          expect(result.exit).not.toBeNull();
          expect(result.exit).not.toBe(0);
        });
      }
      test('an id shows that job', async () => {
        const result = await jobs('get', String(ids[1]));
        expect(result.exit).toBeNull();
        expect(result.out).toContain(`Job #${ids[1]}: id-probe`);
      });
    });

    describe('agent logs', () => {
      for (const [what, args] of notOneId.filter(([what]) => what !== 'two ids')) {
        test(`${what} is a usage error`, async () => {
          const result = await run(() => runAgent(engine, ['logs', ...args()]));
          expect(result.out).toContain('is not a valid job id');
          expect(result.exit).toBe(2);
        });
      }
      test('an id is accepted', async () => {
        const result = await run(() => runAgent(engine, ['logs', String(ids[1])]));
        expect(result.out).not.toContain('is not a valid job id');
        expect(result.exit).not.toBe(2);
      });
    });
  });
}
