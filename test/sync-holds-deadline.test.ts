/**
 * The hold reads keep the doctor's statement bound after moving to typed members.
 *
 * Before the C1 port, readGitSourceHolds, readGitHoldRetryPaths and buildHoldReport sent their statements through
 * `executeRaw`, which the deadline-bound engine (src/core/statement-deadline.ts) ends at the doctor's deadline on
 * Postgres. The doctor reaches readGitHoldRetryPaths (persistence/unindexed-files.ts) and readGitSourceHolds. Now they
 * call readGitHoldRecords, readGitHoldRetryRequest and readGitHoldReportInputs, so each member must run under the
 * read deadline too, or a lock-blocked hold read keeps its connection after the doctor's budget ends.
 *
 * A fake Postgres engine records, inside each member, whether a read deadline and its signal are in effect.
 */
import { expect, test } from 'bun:test';
import { readDeadline, readDeadlineSignal } from '../src/core/read-deadline.ts';
import { deadlineBoundEngine, withStatementDeadline } from '../src/core/statement-deadline.ts';
import { readGitHoldRetryPaths, readGitSourceHolds } from '../src/core/persistence/sync-holds.ts';

type Seen = Record<string, { deadline: boolean; signal: boolean }>;

function fakePostgres(seen: Seen) {
  const note = (name: string) => { seen[name] = { deadline: readDeadline() !== undefined, signal: readDeadlineSignal() !== undefined }; };
  return {
    kind: 'postgres',
    async executeRaw(_sql: string, _params?: unknown[], opts?: { signal?: AbortSignal }) { seen.executeRaw = { deadline: false, signal: opts?.signal !== undefined }; return []; },
    async readGitHoldRecords() { note('readGitHoldRecords'); return []; },
    async readGitHoldRetryRequest() { note('readGitHoldRetryRequest'); return []; },
    async readGitHoldReportInputs() { note('readGitHoldReportInputs'); return { summary: [], mirror: null }; },
  };
}

function inDeadline<T>(run: () => Promise<T>): Promise<T> {
  const now = Date.now();
  return withStatementDeadline({ startedAt: now, deadlineAt: now + 60_000, expired: false }, run);
}

test('each typed hold read runs under the doctor statement deadline on Postgres', async () => {
  const seen: Seen = {};
  const engine = deadlineBoundEngine(fakePostgres(seen));
  await inDeadline(async () => {
    await readGitSourceHolds(engine as never, { sourceIds: ['notes'] });
    await readGitHoldRetryPaths(engine as never, 'notes', 'inc-1');
    await engine.readGitHoldReportInputs();
  });
  for (const member of ['readGitHoldRecords', 'readGitHoldRetryRequest', 'readGitHoldReportInputs']) {
    expect(seen[member], member).toEqual({ deadline: true, signal: true });
  }
  expect(seen.executeRaw).toBeUndefined();
});
