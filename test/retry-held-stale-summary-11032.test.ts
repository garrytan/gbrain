/**
 * #11032: `sources retry-held` on a source whose hold records are all gone (a purge took the held pages) but whose
 * `sync-hold-summary` counter still counts them.
 * Protects: the retry reports no held files and leaves the summary at zero, so `git_held_files` stops warning.
 * Fails when: the counter keeps the dead count after retry-held found no record.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { retryHeld } from '../src/commands/sources-retry-held.ts';
import { countGitHolds } from '../src/core/persistence/sync-holds.ts';

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
afterAll(async () => { await engine.disconnect(); });

test('retry-held drops a summary count that has no hold records', async () => {
  const id = 'stale-summary';
  await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [id]);
  const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [id]);
  await engine.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES('sync-hold-summary',$1,
    jsonb_build_array(jsonb_build_object('source_id',$2::text,'incarnation',$3::text,'count',18,'stale',18,'drift',18)))`, [`${id}:${incarnation}`, id, incarnation]);
  expect(await countGitHolds(engine, id, incarnation)).toBe(18);

  // A dry run writes nothing.
  await retryHeld(engine, id, { dryRun: true });
  expect(await countGitHolds(engine, id, incarnation)).toBe(18);

  const receipt = await retryHeld(engine, id);
  expect(receipt.items.length).toBe(0);
  expect(await countGitHolds(engine, id, incarnation)).toBe(0);
});
