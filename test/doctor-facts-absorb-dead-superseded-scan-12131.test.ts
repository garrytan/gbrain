/**
 * #12131: the doctor check that counts `facts-absorb` jobs still dead used a
 * per-row `NOT EXISTS` over completed jobs, which plans a dead x completed
 * nested loop and costs dead x completed rows once old failures have been
 * retried (or when the check is scoped to one source). The same held for the
 * sibling `NOT EXISTS` in the writer-contention query.
 *
 * 1. Protects: the same rows the `NOT EXISTS` produced — dead jobs a later
 *    usable completion for the same page and source superseded are not counted;
 *    skipped, refused, and fence_refused completions do not supersede; a
 *    completion for another source does not; a NULL-slug job has no completion
 *    that matches it (`=` never matches NULL); deferrals a completed job
 *    followed are not writer contention.
 * 2. Fails if a superseded job comes back as still dead, or a still-dead job
 *    (or persistent deferral) goes missing.
 * 3. test/doctor-facts-absorb-history-6761.test.ts covers the reporting shape;
 *    this file pins the row-level semantics the rewrite must keep.
 * 4. No production seam: rows are seeded in minion_jobs and ingest_log, and the
 *    check runs against an on-disk PGLite brain.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { WRITE_DEFERRED_UNADMITTED } from '../src/core/facts/absorb-log.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { LATEST_VERSION } from '../src/core/migrate.ts';
import { factsExtractionEntry } from '../src/commands/doctor/checks/knowledge-health.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await resetPgliteState(engine); await engine.setConfig('version', String(LATEST_VERSION)); });

const DEFERRED = 'writer_lock_unavailable (OperationError): The canonical fact writer is busy; extraction has not started.';
const REFUSED = 'write_refused: revision_conflict (OperationError): The source page changed before fact extraction.';

async function incidents(count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    await engine.logIngest({ source_id: 'default', source_type: 'facts:absorb', source_ref: `notes/incident-${i}`, pages_updated: [], summary: REFUSED });
  }
}

async function check(): Promise<Check> {
  const checks = await factsExtractionEntry.run({ engine, progress: { heartbeat() {} } } as unknown as DoctorContext) as Check[];
  expect(checks).toHaveLength(1);
  return checks[0]!;
}

async function deadJobs(): Promise<Array<Record<string, any>>> {
  const result = await check();
  const facts = (result.details as Record<string, any>).facts_absorb as Record<string, any>;
  return facts.dead_jobs as Array<Record<string, any>>;
}

async function job(slug: string | null, sourceId = 'default'): Promise<number> {
  const added = await new MinionQueue(engine).add('facts-absorb', { slug, sourceId }, { queue: 'default' });
  return added.id;
}

async function finish(id: number, status: 'dead' | 'failed' | 'completed', result?: Record<string, unknown>): Promise<void> {
  await engine.executeRaw(`UPDATE minion_jobs SET status=$2, finished_at=now(),
    error_text=CASE WHEN $2='dead' THEN 'revision_conflict' END, result=$3::jsonb WHERE id=$1`,
  [id, status, JSON.stringify(result ?? {})]);
}

async function completedJob(slug: string, sourceId = 'default', result?: Record<string, unknown>): Promise<void> {
  await finish(await job(slug, sourceId), 'completed', result);
}

describe('facts_extraction_health keeps the superseded-job rows with the single-pass completion scan (#12131)', () => {
  test('a dead job a later usable completion for the same page and source superseded is not counted', async () => {
    const superseded = await job('notes/done');
    await finish(superseded, 'dead');
    await completedJob('notes/done');
    const stuck = await job('notes/stuck');
    await finish(stuck, 'dead');
    expect((await deadJobs()).map(j => j.id)).toEqual([stuck]);
  });

  test('failed counts as dead, and a failed job a later completion superseded is gone too', async () => {
    await incidents(10);
    const failed = await job('notes/failed');
    await finish(failed, 'failed');
    await completedJob('notes/failed');
    expect(await deadJobs()).toEqual([]);
  });

  test('skipped, refused, and fence_refused completions do not supersede', async () => {
    for (const [slug, result] of [
      ['notes/skipped', { skipped: true }],
      ['notes/skipped-reason', { skipped_reason: 'no page' }],
      ['notes/refused', { refused: ['rewrite'] }],
      ['notes/fence', { fence_refused: 2 }],
    ] as const) {
      await finish(await job(slug), 'dead');
      await completedJob(slug, 'default', result as Record<string, unknown>);
    }
    const dead = await deadJobs();
    expect(dead).toHaveLength(4);
    expect(new Set(dead.map(j => j.slug))).toEqual(new Set(['notes/skipped', 'notes/skipped-reason', 'notes/refused', 'notes/fence']));
  });

  test('a completion for another source does not supersede, and a NULL-slug job stays unresolved', async () => {
    const otherSource = await job('notes/cross');
    await finish(otherSource, 'dead');
    await completedJob('notes/cross', 'elsewhere');
    const noSlug = await job(null);
    await finish(noSlug, 'dead');
    await completedJob(null as unknown as string);
    const dead = await deadJobs();
    expect(new Set(dead.map(j => j.id))).toEqual(new Set([otherSource, noSlug]));
  });

  test('a deferral a later completed job for the same page and source followed is not writer contention', async () => {
    // Seven deferrals each followed by a usable completed job: information, not a warning.
    for (let i = 0; i < 7; i++) {
      await engine.logIngest({ source_id: 'notes-src', source_type: 'facts:absorb', source_ref: `notes/page-${i}`, pages_updated: [], summary: `${WRITE_DEFERRED_UNADMITTED}: ${DEFERRED}` });
      await completedJob(`notes/page-${i}`, 'notes-src');
    }
    // An eighth deferral with no later usable completion on its source: the warning fires.
    await engine.logIngest({ source_id: 'notes-src', source_type: 'facts:absorb', source_ref: 'notes/stuck', pages_updated: [], summary: `${WRITE_DEFERRED_UNADMITTED}: ${DEFERRED}` });
    await engine.executeRaw(`UPDATE ingest_log SET created_at = now() - interval '2 hours' WHERE id = (SELECT max(id) FROM ingest_log)`);
    // A completed job on another source does not cover it; a skipped one does not either.
    await completedJob('notes/stuck', 'other-src');
    await completedJob('notes/stuck', 'notes-src', { skipped: true });
    const result = await check();
    expect(result.status).toBe('warn');
    expect(result.details).toMatchObject({ persistent_writer_contention: [{ source_id: 'notes-src', deferred: 1 }] });
  });
});
