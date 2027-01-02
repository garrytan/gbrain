import { test, expect } from 'bun:test';
import { timelineOperations } from '../src/core/ops/timeline.ts';

test('timeline preview validates the calendar day before returning a plan', async () => {
  const add = timelineOperations.find(op => op.name === 'add_timeline_entry')!;
  const preview = (date: string) => add.handler(
    { transport: 'cli', remote: false, dryRun: true } as unknown as Parameters<typeof add.handler>[0],
    { slug: 'notes/window', date, summary: 'Sample entry' },
  );
  expect(await preview('2028-02-29')).toMatchObject({ dry_run: true });
  const outcome = await preview('2026-02-30').then(() => 'accepted', (error: { code?: string }) => error.code);
  expect(outcome).toBe('invalid_params');
});
