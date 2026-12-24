import { describe, expect, test } from 'bun:test';
import { cycleSyncProgress } from '../../src/core/cycle/sync-progress.ts';
import type { ProgressReporter } from '../../src/core/progress.ts';

function recorder() {
  const at = { done: 0, total: undefined as number | undefined, ticks: 0 };
  const reporter: ProgressReporter = {
    start() {}, heartbeat() {}, finish() {}, child: () => reporter,
    tick(n = 1) { at.done += n; at.ticks++; },
    setTotal(total) { at.total = total; },
  };
  return { at, report: cycleSyncProgress(reporter) };
}
const place = (at: { done: number; total?: number }) => [at.done, at.total];

describe('cycle sync progress on a managed brain (#14386)', () => {
  test('a cursor event carries its place in the whole run, also after a resume', () => {
    const { at, report } = recorder();
    report({ phase: 'managed_sync.start', bankedFiles: 5_000, total: 145_000 });
    expect(place(at)).toEqual([5_000, 145_000]);
    report({ phase: 'managed_sync.page_committed', bankedFiles: 5_001, total: 145_000 });
    report({ phase: 'managed_sync.page_committed', bankedFiles: 5_001, total: 145_000 });
    expect(place(at)).toEqual([5_001, 145_000]);
  });

  test('a pass counts its batches together, not each from zero, and a later round adds to the total', () => {
    const { at, report } = recorder();
    const round = { round: 1, target: 'a', paths: 300 };
    report({ phase: 'managed_sync.round_admit', round: { ...round, imports: 290, deletes: 10 } });
    report({ phase: 'managed_sync.round_batch', round: { ...round, batch: 1, batches: 2, base: 0 } });
    report({ phase: 'managed_sync.start', bankedFiles: 0, total: 200 });
    report({ phase: 'managed_sync.page_committed', bankedFiles: 200, total: 200 });
    report({ phase: 'managed_sync.round_batch', round: { ...round, batch: 2, batches: 2, base: 200 } });
    report({ phase: 'managed_sync.page_committed', bankedFiles: 40, total: 100 });
    expect(place(at)).toEqual([240, 300]);
    report({ phase: 'managed_sync.page_committed', bankedFiles: 100, total: 100 });
    report({ phase: 'managed_sync.round_admit', round: { ...round, round: 2, imports: 5, deletes: 0 } });
    report({ phase: 'managed_sync.page_committed', bankedFiles: 5, total: 5 });
    expect(place(at)).toEqual([305, 305]);
  });

  test('comparing files moves the step without counting any', () => {
    const { at, report } = recorder();
    report({ phase: 'managed_sync.level_progress', bankedFiles: 0 });
    expect(at).toEqual({ done: 0, total: undefined, ticks: 1 });
  });
});
