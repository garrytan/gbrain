import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';

let engine: PGLiteEngine;
let queue: MinionQueue;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
  queue = new MinionQueue(engine);
});
afterAll(async () => {
  await engine.disconnect();
});

test('resumeJob clears the start time of the run before the pause', async () => {
  const { id } = await queue.add('demo-work', {}, { timeout_ms: 3000 });
  const claimed = await queue.claim('tok-12235', 30_000, 'default', ['demo-work']);
  expect(claimed?.id).toBe(id);
  await engine.executeRaw(
    `UPDATE minion_jobs SET started_at = now() - interval '2 hours' WHERE id = $1`,
    [id],
  );
  await queue.pauseJob(id);
  const resumed = await queue.resumeJob(id);
  const rows = await engine.executeRaw<{ status: string; started_at: unknown }>(
    'SELECT status, started_at FROM minion_jobs WHERE id = $1',
    [id],
  );
  expect(resumed?.status).toBe('waiting');
  expect(rows[0].status).toBe('waiting');
  expect(rows[0].started_at).toBeNull();
});
