/**
 * #11032: `sources retry-held` on a Git source whose hold records are all gone
 * while `sync-hold-summary` still keeps a non-zero count must zero all summary
 * counters (leaving dry-run read-only and never zeroing when real hold rows exist).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { retryHeld } from '../src/commands/sources-retry-held.ts';
import { countGitHolds, GIT_HOLD_OP, GIT_HOLD_SUMMARY_OP, gitHoldFingerprint, summaryFingerprint } from '../src/core/persistence/sync-holds.ts';
import { gitHeldFilesCheck } from '../src/commands/doctor/checks/git-holds.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
afterAll(async () => { await engine.disconnect(); }, 30_000);
beforeEach(async () => { await resetPgliteState(engine); });

async function seedSourceWithStaleSummary(id: string): Promise<string> {
  await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [id]);
  const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>(
    'SELECT incarnation::text AS incarnation FROM sources WHERE id=$1',
    [id],
  );
  await engine.executeRaw(
    `INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,
      jsonb_build_array(jsonb_build_object('source_id',$3::text,'incarnation',$4::text,'count',18,'stale',18,'drift',18,'fences',2)))`,
    [GIT_HOLD_SUMMARY_OP, summaryFingerprint(id, incarnation), id, incarnation],
  );
  return incarnation;
}

describe('retry-held stale sync-hold-summary reconciliation (#11032)', () => {
  test('zeroes a stale summary with no hold records and clears git_held_files doctor check', async () => {
    const id = 'stale-summary-src';
    const incarnation = await seedSourceWithStaleSummary(id);
    expect(await countGitHolds(engine, id, incarnation)).toBe(18);

    // Dry run must write nothing.
    const preview = await retryHeld(engine, id, { dryRun: true });
    expect(preview.items).toHaveLength(0);
    expect(await countGitHolds(engine, id, incarnation)).toBe(18);

    // Real retry-held zeroes count and all sub-counters.
    const receipt = await retryHeld(engine, id);
    expect(receipt.items).toHaveLength(0);
    expect(await countGitHolds(engine, id, incarnation)).toBe(0);

    const [row] = await engine.executeRaw<{ v: Record<string, unknown> }>(
      'SELECT completed_keys->0 AS v FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
      [GIT_HOLD_SUMMARY_OP, summaryFingerprint(id, incarnation)],
    );
    expect(Number(row?.v?.stale)).toBe(0);
    expect(Number(row?.v?.drift)).toBe(0);
    expect(Number(row?.v?.fences)).toBe(0);

    const check = await gitHeldFilesCheck(engine, [id]);
    expect(check.status).toBe('ok');
  });

  test('does not zero summary when an actual sync-hold record exists', async () => {
    const id = 'live-hold-src';
    const incarnation = await seedSourceWithStaleSummary(id);
    await engine.executeRaw(
      `INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,
        jsonb_build_array(jsonb_build_object('source_id',$3::text,'incarnation',$4::text,'path','notes/held.md','code','file_drift','observed_at','2026-12-01T00:00:00Z','held_at','2026-12-01T00:00:00Z','updated_at','2026-12-01T00:00:00Z','message','held','meta',jsonb_build_object())))`,
      [GIT_HOLD_OP, gitHoldFingerprint(id, incarnation, 'notes/held.md'), id, incarnation],
    );

    const receipt = await retryHeld(engine, id);
    expect(receipt.items).toHaveLength(1);
    expect(await countGitHolds(engine, id, incarnation)).toBe(18);
  });

  test('zeroes drifted category sub-counters even when top-level count is already 0', async () => {
    const id = 'drifted-subcounter-src';
    await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [id]);
    const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>(
      'SELECT incarnation::text AS incarnation FROM sources WHERE id=$1',
      [id],
    );
    await engine.executeRaw(
      `INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,
        jsonb_build_array(jsonb_build_object('source_id',$3::text,'incarnation',$4::text,'count',0,'images',3,'stale',0,'fences',1)))`,
      [GIT_HOLD_SUMMARY_OP, summaryFingerprint(id, incarnation), id, incarnation],
    );

    await retryHeld(engine, id);
    const [row] = await engine.executeRaw<{ v: Record<string, unknown> }>(
      'SELECT completed_keys->0 AS v FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
      [GIT_HOLD_SUMMARY_OP, summaryFingerprint(id, incarnation)],
    );
    expect(Number(row?.v?.count)).toBe(0);
    expect(Number(row?.v?.images)).toBe(0);
    expect(Number(row?.v?.fences)).toBe(0);
  });
});
