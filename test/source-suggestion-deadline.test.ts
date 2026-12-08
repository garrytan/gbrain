/**
 * The "did you mean" read behind an unknown source id (src/core/source-resolver.ts `nearestSourceId`) under the
 * doctor's read deadline (src/core/statement-deadline.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: when `--source`, `GBRAIN_SOURCE`, a dotfile or `sources.default` names a source that does not exist,
 *    resolution throws its "not found" error. Inside a doctor check the suggestion read that error makes is bounded by
 *    the doctor deadline: a connection that stops answering ends the read at the deadline, the connection is discarded,
 *    and the error comes back without a suggestion.
 *  - Regression: on master the suggestion was an `executeRaw` statement, which the deadline-bound engine ended at the
 *    deadline. A typed read outside `DEADLINE_BOUND_READS` runs to its end, so a stalled suggestion read outlives the
 *    doctor deadline and the check hangs.
 *  - Why existing coverage misses it: test/doctor-typed-reads-stall.test.ts calls each bounded member directly; it
 *    cannot see which member a resolver path calls.
 *  - Seam: no database. The Postgres engine runs on the recording fake (test/helpers/fake-postgres-sql.ts), as
 *    test/doctor-typed-reads-stall.test.ts does: the source-row check answers "no such source", every other read of
 *    `sources` never answers.
 */
import { expect, setSystemTime, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { deadlineBoundEngine, withStatementDeadline, type StatementDeadline } from '../src/core/statement-deadline.ts';
import { resolveSourceId, SourceTargetError } from '../src/core/source-resolver.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

const never = () => new Promise<never>(() => {});
const DEADLINE_MS = 60;
/** Well under any wait the stalled read could end on its own, well over the timer's slack. */
const SETTLE_MS = 1_000;
/**
 * The existence check answers this late, past the deadline it would have had if the deadline were armed before it.
 * The deadline is armed when the suggestion read starts (the first deadline check after that answer), and the clock the
 * engine's deadline checks read stands still until the stalled read reaches the database, so neither a slow first
 * statement nor a loaded machine before the read is sent (the CI flakes: only the existence check recorded) spends the
 * suggestion read's budget. The engine's timers run on real time throughout.
 */
const EXISTENCE_ANSWER_MS = DEADLINE_MS * 2;
/** Upper bound for the whole call, only so a hang fails the test instead of the runner. */
const HANG_MS = 5_000;

test('a stalled suggestion read for an unknown --source ends by the doctor deadline and gives back its connection', async () => {
  const counts = { discards: 0, releases: 0 };
  const statements: string[] = [];
  let answered = false;
  let armedAt: number | null = null;
  let enteredAt: number | null = null;
  let deadlineAt = Date.now() + HANG_MS;
  const scope: StatementDeadline = {
    startedAt: Date.now(),
    get deadlineAt() {
      if (answered && armedAt === null) { armedAt = Date.now(); deadlineAt = armedAt + DEADLINE_MS; setSystemTime(new Date(armedAt)); }
      return deadlineAt;
    },
    expired: false,
  };
  const fake = makeFakeSql((stmt) => {
    if (!/FROM sources/i.test(stmt.text)) return undefined;
    statements.push(stmt.text);
    // The existence check for the named source: no such source. The doctor deadline starts with the read after it.
    if (/WHERE id\s*=\s*\$1/i.test(stmt.text)) {
      return Bun.sleep(EXISTENCE_ANSWER_MS).then(() => { answered = true; return []; });
    }
    setSystemTime(); // the stalled read is in: the deadline's clock runs from here
    enteredAt ??= Date.now();
    return never();
  });
  const reserve = fake.sql.reserve;
  fake.sql.reserve = async () => {
    const r = await reserve();
    r.discard = () => { counts.discards++; };
    const release = r.release;
    r.release = () => { counts.releases++; release(); };
    return r;
  };
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  const bound = deadlineBoundEngine(engine as unknown as BrainEngine);
  const outcome = await Promise.race([
    withStatementDeadline(scope, () => resolveSourceId(bound, 'notes', '/nowhere/in/particular', { skipLocalSignals: true }))
      .then(() => 'resolved', (error: unknown) => error),
    Bun.sleep(HANG_MS + SETTLE_MS).then(() => 'still pending'),
  ]);
  setSystemTime();
  const endedAt = Date.now();
  expect(outcome, 'the suggestion read did not end by the doctor deadline').not.toBe('still pending');
  expect(armedAt, 'the existence check never answered').not.toBeNull();
  expect(enteredAt, 'the suggestion read never reached the database').not.toBeNull();
  // Measured from the stalled read's arrival: a pause while the clock stood still is not the read's own time.
  expect(endedAt - enteredAt!, 'the suggestion read did not end by the doctor deadline').toBeLessThanOrEqual(DEADLINE_MS + SETTLE_MS);
  // The suggestion read was reached: the existence check and then one stalled read.
  expect(statements.length).toBeGreaterThanOrEqual(2);
  // The unknown source still gets its "not found" error, without a suggestion.
  expect(outcome).toBeInstanceOf(SourceTargetError);
  expect((outcome as Error).message).toBe(
    'Source "notes" not found or is archived. Available active sources: run `gbrain sources list` to see registered sources, ' +
      'or create/restore "notes" before retrying.',
  );
  expect(scope.expired).toBe(true);
  // The stalled connection is discarded, not given back to the pool; a read that answered may release its own.
  expect(counts.discards).toBe(1);
  expect((engine as unknown as { checkoutGauge: { snapshot(): Record<string, number> } }).checkoutGauge.snapshot().reserved).toBe(0);
}, 10_000);
