import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });

test('list_jobs filters terminal status before applying the cursor page limit', async () => {
  const ctx = { engine, config: {}, remote: false, dryRun: false, logger: console } as unknown as OperationContext;
  const insert = (status: string, at: string) => engine.executeRaw(
    "INSERT INTO minion_jobs(name, submission_authority, status, finished_at) VALUES ('lint', '{}', $1, $2)",
    [status, at]);
  const list = (status?: string) => operationsByName.list_jobs.handler(ctx, {
    finished_since: '2026-04-03T08:00:00Z', fields: ['id', 'status'], status, limit: 1,
  }) as Promise<{ jobs: { status: string }[] }>;
  await insert('completed', '2026-04-03T09:00:00Z');
  expect((await list()).jobs[0]?.status).toBe('completed');
  expect((await list('failed')).jobs).toEqual([]);
  await insert('failed', '2026-04-03T10:00:00Z');
  expect((await list('failed')).jobs.map(j => j.status)).toEqual(['failed']);
});
