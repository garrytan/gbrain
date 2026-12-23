import { afterAll, beforeAll, expect, test } from 'bun:test';
import { parseOpArgs } from '../src/cli/main.ts';
import { operationsByName } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
  for (const date of ['2025-02-28', '2025-03-01']) {
    await engine.putPage(`meetings/${date}`, {
      type: 'meeting', title: date, compiled_truth: 'Meeting notes. '.repeat(10), frontmatter: { date },
    });
  }
});
afterAll(async () => { await engine.disconnect(); });

async function backfill(...args: string[]) {
  const op = operationsByName.chronicle_backfill;
  return op.handler({
    engine, remote: false, sourceId: 'default', config: { engine: 'pglite' }, dryRun: false, logger: console,
  }, parseOpArgs(op, args));
}

test('an unreadable date filter cannot widen the paid backfill or its preview', async () => {
  expect(await backfill('--dry-run')).toMatchObject({ queued: 2 });
  expect(await backfill('--since', 'yesterday', '--dated-since', 'March 1, 2025', '--dry-run'))
    .toMatchObject({ queued: 1, skipped: { before_dated_since: 1 } });

  for (const [flag, value] of [
    ['--dated-since', 'last week'], ['--dated-since', '2026-13-45'],
    ['--dated-since', ''], ['--since', ''], ['--since', '   '],
  ]) {
    for (const mode of ['--yes', '--dry-run']) {
      const outcome = await backfill(flag, value, mode).catch(error => error);
      const pending = await engine.executeRaw("SELECT slug FROM chronicle_page_state WHERE trigger='backfill' AND state='pending'");
      expect({ outcome, pending }).toMatchObject({
        outcome: { code: 'invalid_params', message: expect.stringContaining(flag) }, pending: [],
      });
    }
  }
});
