/**
 * Doctor's cycle_freshness names a phase that fails in every cycle of a source.
 *
 * A per-source autopilot cycle whose phase failed ends `partial`: runCycle still stamps `last_full_cycle_at`, and the
 * job ends `failed` with `job_outcome: 'phase_failed'` (#7188), which the source cooldown skips on purpose. Nothing else
 * read it, so a phase that failed every hour for months left doctor green ("All 1 federated source(s) cycled
 * recently"), while the same failure in brain-wide maintenance warns as global_maintenance_stalled and in unattended
 * upkeep as unattended_maintenance.
 *
 * Fails when: three failed cycles in a row at one phase read as ok. The jobs run through the real worker, so the rows
 * are the ones it stores.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { checkCycleFreshness } from '../src/commands/doctor.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { waitFor } from './helpers/wait-for.ts';

for (const backend of testBackends()) {
let engine: BrainEngine;
let close: () => Promise<void>;
let queue: MinionQueue;

beforeAll(async () => {
  ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
  queue = new MinionQueue(engine);
}, 120_000);
afterAll(async () => { await close?.(); });

beforeEach(async () => {
  await engine.executeRaw('DELETE FROM minion_jobs');
  await engine.executeRaw(`DELETE FROM sources WHERE id = 'notes'`);
  await engine.executeRaw(`UPDATE sources SET local_path = NULL WHERE id = 'default'`);
  await engine.executeRaw(
    `INSERT INTO sources (id, name, local_path, config, archived, created_at) VALUES ('notes', 'notes', '/tmp/notes', $1::text::jsonb, false, NOW())`,
    [JSON.stringify({ last_full_cycle_at: new Date().toISOString() })]);
});

type Outcome = { failed?: string; skipped?: true };

/** Runs one autopilot-cycle job per outcome, in order, with the report shape the handler returns. */
async function cycles(outcomes: Outcome[]): Promise<number[]> {
  const worker = new MinionWorker(engine, { pollInterval: 25 });
  let next: Outcome = {};
  worker.register('autopilot-cycle', async () => {
    if (next.skipped) return { partial: false, status: 'skipped', report: { reason: 'source_in_cooldown', source_id: 'notes' } };
    const phases = ['lint', 'extract', 'extract_facts'].map(phase => phase === next.failed
      ? { phase, status: 'fail', summary: `${phase} phase failed`, error: { message: 'canceling statement due to statement timeout' } }
      : { phase, status: 'ok', summary: 'done' });
    const status = next.failed ? 'partial' : 'ok';
    return { partial: status === 'partial', status, report: { status, phases } };
  });
  const ids: number[] = [];
  const running = worker.start();
  try {
    for (const outcome of outcomes) {
      next = outcome;
      const job = await queue.add('autopilot-cycle', { source_id: 'notes' }, { max_attempts: 1 });
      ids.push(job.id);
      await waitFor(async () => ['completed', 'failed', 'dead'].includes((await queue.getJob(job.id))?.status ?? ''), { timeoutMs: 30_000, label: `cycle ${job.id}` });
    }
  } finally {
    worker.stop();
    await running;
  }
  return ids;
}

describe(`cycle_freshness on a source that cycles on time [${backend}]`, () => {
  test('warns and names the phase that failed in each of the last three cycles', async () => {
    const ids = await cycles([{ failed: 'extract_facts' }, { failed: 'extract_facts' }, { failed: 'extract_facts' }]);
    expect((await queue.getJob(ids[2]!))!.status).toBe('failed');
    const check = await checkCycleFreshness(engine);
    expect(check.status).toBe('warn'); // master: ok
    expect(check.message).toContain("Source 'notes': phase extract_facts failed in each of its last 3 cycles");
    expect(check.message).toContain(`gbrain jobs get ${ids[2]}`);
    expect(check.fix?.argv).toEqual(['gbrain', 'dream', '--source', 'notes', '--phase', 'extract_facts']);
    expect(check.details).toMatchObject({ failing_phases: [{ source_id: 'notes', phase: 'extract_facts', job_id: ids[2] }] });
  }, 120_000);

  test('a skipped run between the failures does not hide them', async () => {
    await cycles([{ failed: 'extract' }, { failed: 'extract' }, { skipped: true }, { failed: 'extract' }]);
    expect((await checkCycleFreshness(engine)).status).toBe('warn');
  }, 120_000);

  test('controls: a success, two failures only, or different phases stay ok', async () => {
    await cycles([{ failed: 'extract_facts' }, { failed: 'extract_facts' }]);
    expect((await checkCycleFreshness(engine)).status).toBe('ok');
    await cycles([{ failed: 'lint' }]);
    expect((await checkCycleFreshness(engine)).status).toBe('ok');
    await cycles([{ failed: 'lint' }, { failed: 'lint' }, {}]);
    expect((await checkCycleFreshness(engine)).status).toBe('ok');
  }, 120_000);
});
}
