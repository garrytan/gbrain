/**
 * The folder-rule store and coverage reads keep the doctor's statement bound after moving to typed members.
 *
 * Before the C1 port, readAccessStore and coverageRows (src/core/access/policy.ts) sent their statements through
 * `executeRaw`, which the deadline-bound engine (src/core/statement-deadline.ts) ends at the doctor's deadline on
 * Postgres. The doctor reaches both (commands/doctor/checks/folder-access.ts). Now they call readAccessStoreConfig and
 * listAccessCoverage, so each member must run under the read deadline too, or a lock-blocked read keeps its connection
 * after the doctor's budget ends.
 *
 * A fake Postgres engine records, inside each member, whether a read deadline and its signal are in effect.
 */
import { expect, test } from 'bun:test';
import { readDeadline, readDeadlineSignal } from '../src/core/read-deadline.ts';
import { deadlineBoundEngine, withStatementDeadline } from '../src/core/statement-deadline.ts';
import { coverageRows, readAccessStore } from '../src/core/access/policy.ts';

type Seen = Record<string, { deadline: boolean; signal: boolean }>;

function fakePostgres(seen: Seen) {
  const note = (name: string) => { seen[name] = { deadline: readDeadline() !== undefined, signal: readDeadlineSignal() !== undefined }; };
  return {
    kind: 'postgres',
    async executeRaw(_sql: string, _params?: unknown[], opts?: { signal?: AbortSignal }) { seen.executeRaw = { deadline: false, signal: opts?.signal !== undefined }; return []; },
    async readAccessStoreConfig() { note('readAccessStoreConfig'); return { store: 'database' }; },
    async listAccessCoverage() { note('listAccessCoverage'); return []; },
  };
}

function inDeadline<T>(run: () => Promise<T>): Promise<T> {
  const now = Date.now();
  return withStatementDeadline({ startedAt: now, deadlineAt: now + 60_000, expired: false }, run);
}

test('the typed folder-rule store and coverage reads run under the doctor statement deadline on Postgres', async () => {
  const seen: Seen = {};
  const engine = deadlineBoundEngine(fakePostgres(seen));
  await inDeadline(async () => {
    expect(await readAccessStore(engine as never, 'notes')).toBe('database');
    expect(await coverageRows(engine as never, 'notes')).toEqual([]);
  });
  for (const member of ['readAccessStoreConfig', 'listAccessCoverage']) {
    expect(seen[member], member).toEqual({ deadline: true, signal: true });
  }
  expect(seen.executeRaw).toBeUndefined();
});
