/**
 * #10484: database-backed sources with no local_path (such as the transcript archive)
 * must route into the connector auto-drain bucket instead of being skipped as checkout sources.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { submitAutoDrains } from '../src/commands/autopilot-dispatch.ts';

let engine: PGLiteEngine;
let queue: MinionQueue;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  queue = new MinionQueue(engine);
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await engine.executeRaw('DELETE FROM minion_jobs');
  await engine.executeRaw('DELETE FROM pages');
  await engine.executeRaw("DELETE FROM sources WHERE id <> 'default'");
  await engine.setConfig('autopilot.auto_drain.threshold', '1');
});

const prose = (tag: string) => `A durable decision about ${tag}, recorded in prose with context. `.repeat(12);

test('source without local_path and without connector kind queues extract-atoms-drain with null repoPath', async () => {
  await engine.executeRaw(
    `INSERT INTO sources(id, name, config) VALUES ('conversations', 'conversations', '{"federated": true}'::jsonb)`,
  );
  for (let i = 0; i < 3; i++) {
    await engine.putPage(
      `articles/conv-${i}`,
      { type: 'article', title: `Conv ${i}`, compiled_truth: prose(`conv-${i}`) } as never,
      { sourceId: 'conversations' },
    );
  }
  await submitAutoDrains(engine, queue, {
    timeoutMs: 60_000,
    jsonMode: true,
    now: () => Date.parse('2026-10-05T12:00:00Z'),
  });
  const jobs = await engine.executeRaw<{ source: string; repo: string | null }>(
    "SELECT data->>'sourceId' AS source, data->>'repoPath' AS repo FROM minion_jobs WHERE name = 'extract-atoms-drain'",
  );
  expect(jobs).toEqual([{ source: 'conversations', repo: null }]);
});
