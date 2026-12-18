/**
 * A worker started in process for one job runs that job, not the jobs queued ahead of it.
 *
 * 1. Protects: `gbrain jobs submit <name> --follow` and the remediation runner's inline step (`doctor --remediate`
 *    on a brain whose queue has no worker, PGLite included) start a worker that claims only the job they submitted
 *    (`MinionWorker` `onlyJobId`, passed to `MinionQueue.claim`). The jobs already waiting in the same queue stay
 *    waiting for the queue's own worker or drain (on PGLite: `gbrain jobs work`, or the facts drain, under its spend
 *    caps, for `facts-absorb`).
 * 2. Fails when: the inline worker claims any registered job in the queue. It then runs every older waiting job
 *    first (FIFO within a priority), each to completion, before the one it was started for.
 * 3. No new seam: the real `runJobsSubmit` and `runRemediation`, built-in handlers and worker over PGLite, and
 *    `runJobsSubmit` over Postgres when DATABASE_URL is set. The queued jobs are `shell` jobs running `echo`, and an
 *    `orphans` job for the remediation run.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { runJobsSubmit } from '../src/commands/jobs/submit.ts';
import { runRemediation } from '../src/core/remediation/index.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

type Row = { id: number; status: string; cmd: string };

/** Runs `fn` with console.log, console.error and stderr silenced (the worker prints its startup lines). */
async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const log = spyOn(console, 'log').mockImplementation(() => {});
  const err = spyOn(console, 'error').mockImplementation(() => {});
  const stderr = spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
  try { return await fn(); } finally { log.mockRestore(); err.mockRestore(); stderr.mockRestore(); }
}

function followScenarios(name: 'PGLite' | 'Postgres'): void {
  describe(`jobs submit --follow (${name})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let queue: MinionQueue;
    beforeAll(async () => {
      if (name === 'Postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
      queue = new MinionQueue(engine);
    }, 180_000);
    afterAll(async () => { await close(); }, 180_000);
    beforeEach(async () => { await engine.executeRaw('DELETE FROM minion_jobs'); });

    const rows = async (): Promise<Row[]> => (await engine.executeRaw<Row>(
      `SELECT id, status, data->>'cmd' AS cmd FROM minion_jobs ORDER BY id`)).map(r => ({ ...r, id: Number(r.id) }));

    /** Submits `cmd` the way `gbrain jobs submit shell --params ... --follow` does. */
    const follow = (cmd: string, extra: string[] = []) => quiet(() => withEnv({ GBRAIN_ALLOW_SHELL_JOBS: '1' }, () => runJobsSubmit({
      args: ['submit', 'shell', '--params', JSON.stringify({ cmd, cwd: tmpdir() }), '--follow', ...extra],
      engine, engineOrNull: engine, queue,
    })));

    test('jobs queued ahead of the submitted one stay waiting', async () => {
      for (const n of [1, 2]) await queue.add('shell', { cmd: `echo queued-${n}`, cwd: tmpdir() }, {}, { allowProtectedSubmit: true });
      await follow('echo mine');
      expect((await rows()).map(r => [r.cmd, r.status])).toEqual([
        ['echo queued-1', 'waiting'],
        ['echo queued-2', 'waiting'],
        ['echo mine', 'completed'],
      ]);
    }, 60_000);

    test('a queued job of a higher priority is not run either', async () => {
      await queue.add('shell', { cmd: 'echo urgent', cwd: tmpdir() }, { priority: 0 }, { allowProtectedSubmit: true });
      await follow('echo mine', ['--priority', '5']);
      expect((await rows()).map(r => [r.cmd, r.status])).toEqual([
        ['echo urgent', 'waiting'],
        ['echo mine', 'completed'],
      ]);
    }, 60_000);

    test('control: with nothing queued ahead, the submitted job runs and completes', async () => {
      await follow('echo alone');
      expect((await rows()).map(r => [r.cmd, r.status])).toEqual([['echo alone', 'completed']]);
    }, 60_000);
  });
}

describe('remediation step run inline (PGLite)', () => {
  let engine: PGLiteEngine;
  let schemaVersion: string;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    schemaVersion = (await engine.getConfig('version'))!;
  });
  afterAll(async () => { await engine.disconnect(); });
  beforeEach(async () => {
    await resetPgliteState(engine);
    await engine.setConfig('version', schemaVersion);
  });

  test('the step\'s job runs; a job queued before the run stays waiting', async () => {
    // Three unextracted pages, so the plan schedules extract.stale and runs its job inline.
    await engine.putPage('notes/kickoff-example', {
      type: 'note', title: 'Kickoff', compiled_truth: 'Met [[people/carol-example]] and [[companies/delta-example]].',
    });
    await engine.putPage('people/carol-example', { type: 'person', title: 'Carol Example', compiled_truth: 'An engineer.' });
    await engine.putPage('companies/delta-example', { type: 'company', title: 'Delta Example', compiled_truth: 'A company.' });
    const queued = await new MinionQueue(engine).add('orphans', { note: 'queued before the remediation run' });
    const result = await quiet(() => runRemediation(engine, { targetScore: 0, inlineJobs: true }));
    expect(result.submitted.find(s => s.id === 'extract.stale')?.status).toBe('completed');
    expect((await new MinionQueue(engine).getJob(queued.id))!.status).toBe('waiting');
  }, 120_000);
});

followScenarios('PGLite');
if (process.env.DATABASE_URL) followScenarios('Postgres');
