/**
 * #12855: list_jobs with finished_since must apply the status filter inside SQL before LIMIT.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

test('list_jobs finished_since filters status in SQL before cursor page limit', async () => {
  const ctx = { engine, config: {}, remote: false, dryRun: false, logger: console } as unknown as OperationContext;
  const insert = (status: string, at: string) =>
    engine.executeRaw(
      "INSERT INTO minion_jobs(name, submission_authority, status, finished_at) VALUES ('lint', '{}', $1, $2)",
      [status, at],
    );
  const list = (status?: string) =>
    operationsByName.list_jobs.handler(ctx, {
      finished_since: '2026-04-03T08:00:00Z',
      fields: ['id', 'status'],
      status,
      limit: 1,
    }) as Promise<{ jobs: Array<{ status: string }> }>;

  await insert('completed', '2026-04-03T09:00:00Z');
  expect((await list()).jobs.map((j) => j.status)).toEqual(['completed']);
  expect((await list('failed')).jobs).toEqual([]);

  await insert('failed', '2026-04-03T10:00:00Z');
  expect((await list('failed')).jobs.map((j) => j.status)).toEqual(['failed']);
  expect((await list('completed')).jobs.map((j) => j.status)).toEqual(['completed']);
});
