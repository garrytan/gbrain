/**
 * #11044: a managed run re-attaching the children of an already-synthesized transcript must look them up by
 * exact idempotency key. A `left(idempotency_key, …)` predicate cannot use the unique index and scans all of
 * minion_jobs once per transcript.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runPhaseSynthesize } from '../src/core/cycle/synthesize.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { interruptAfterChild, managedSynthesisFixture } from './helpers/managed-synthesis-fixture.ts';

let engine: PGLiteEngine;
let dataDir: string;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'gbrain-reattach-11044-'));
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
  engine = new PGLiteEngine();
  await engine.connect({ database_path: join(dataDir, 'pglite') });
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await disposePersistenceConsumer(engine);
  await engine.disconnect();
  resetGateway();
  rmSync(dataDir, { recursive: true, force: true });
});

test('managed re-attach attaches only the exact completed child keys, not any key sharing the prefix', async () => {
  await managedSynthesisFixture([engine], async ({ sourceId, opts }) => {
    await interruptAfterChild(engine, sourceId, opts);
    const [child] = await engine.executeRaw<{ id: number; idempotency_key: string }>(
      "SELECT id, idempotency_key FROM minion_jobs WHERE status='completed' AND idempotency_key LIKE 'dream:synth-v2:%' ORDER BY id");
    // Shares the completed child's key as a prefix and `:c`, but is not a `:c<i>of<n>` chunk key.
    const [stray] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO minion_jobs (submission_authority, name, queue, status, data, idempotency_key, finished_at)
       VALUES ('{"version":1,"kind":"application"}'::jsonb, 'subagent', 'dream-inline-done', 'completed',
               jsonb_build_object('source_id', $1::text), $2, now()) RETURNING id`,
      [sourceId, `${child.idempotency_key}:cstray`]);
    const result = await runPhaseSynthesize(engine, opts);
    const attached = ((result.details.child_outcomes ?? []) as Array<{ jobId: number }>).map(o => Number(o.jobId));
    expect(attached).toEqual([Number(child.id)]);
    expect(attached).not.toContain(Number(stray.id));
  });
}, 240_000);
