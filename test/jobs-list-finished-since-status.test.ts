import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { runJobs } from '../src/commands/jobs.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { emptyHome, withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
  await engine.executeRaw(`
    INSERT INTO minion_jobs (submission_authority, name, status, finished_at) VALUES
      ('{}', 'sync', 'completed', '2026-01-01T01:00:00Z'),
      ('{}', 'sync', 'failed',    '2026-01-01T02:00:00Z')
  `);
});

afterAll(async () => {
  await engine.disconnect();
});

test('jobs list applies status before the finished-event limit and carries it to the next page', async () => {
  const args = ['list', '--finished-since', '2026-01-01T00:00:00Z', '--limit', '1'];
  await withEnv({ GBRAIN_HOME: emptyHome(), GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined }, async () => {
    const output = spyOn(console, 'log').mockImplementation(() => {});
    try {
      async function page(...filters: string[]) {
        output.mockClear();
        await runJobs(engine, [...args, ...filters, '--json']);
        return JSON.parse(output.mock.calls[0][0]);
      }
      expect((await page()).jobs).toMatchObject([{ status: 'completed' }]);
      const failed = await page('--status', 'failed');
      expect(failed.jobs).toMatchObject([{ status: 'failed' }]);
      expect((await page('--status', 'dead')).jobs).toEqual([]);

      output.mockClear();
      await runJobs(engine, [...args, '--status', 'failed']);
      expect(output.mock.calls.at(-1)?.[0]).toEndWith(`--finished-since ${failed.next_cursor} --status failed --limit 1`);
    } finally {
      output.mockRestore();
    }
  });
});
