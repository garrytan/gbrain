/**
 * #12285: an explicit managed sync behind an active autopilot_freshness run must defer
 * via JobDeferredError (30s) rather than coalescing into a skippable sync_in_progress result.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { makeSyncHandler } from '../src/core/minions/handlers/sync.ts';
import { JobDeferredError } from '../src/core/minions/errors.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw(`UPDATE sources SET config = '{"syncEnabled":false}' WHERE id = 'default'`);
  await engine.executeRaw('UPDATE persistence_brain SET enabled = true');
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

async function activate(automatic: boolean) {
  const data = { sourceId: 'default', noPull: true, ...(automatic ? { embed_reason: 'autopilot_freshness' } : {}) };
  const { id } = await new MinionQueue(engine).add('sync', data);
  await engine.executeRaw(
    `UPDATE minion_jobs SET status = 'active', started_at = now(),
      lock_until = now() + interval '5 minutes', lock_token = $2, claim_generation = claim_generation + 1
      WHERE id = $1`,
    [id, 'fixture-' + id],
  );
  return { id, data, name: 'sync', signal: new AbortController().signal } as unknown as MinionJobContext;
}

test('explicit sync defers with JobDeferredError behind active autopilot_freshness run', async () => {
  const scheduled = await activate(true);
  const requested = await activate(false);
  const run = makeSyncHandler(engine);
  const outcome = await run(requested).catch((err) => err);
  expect(await run(scheduled)).toMatchObject({ reason: 'sync_disabled' });
  expect(outcome).toBeInstanceOf(JobDeferredError);
  expect((outcome as JobDeferredError).retryInMs).toBe(30_000);
});

test('older ordinary sync drain still satisfies explicit sync even beside a freshness run', async () => {
  await activate(true);
  await activate(false);
  const requested = await activate(false);
  const outcome = await makeSyncHandler(engine)(requested);
  expect(outcome).toMatchObject({ skipped: true, reason: 'sync_in_progress' });
});
