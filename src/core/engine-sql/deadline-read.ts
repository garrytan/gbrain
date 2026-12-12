/**
 * The deadline-bound read of the part 7b doctor members. On master the doctor's checks sent these statements through its
 * deadline-bound `executeRaw`, so the server ended them at the doctor's statement deadline. The typed members that replaced
 * them run on the engine's own executor, which does not read the doctor's deadline; `deadlineRead` picks the engine's bounded
 * read (`preparationRead`, Postgres only) when a read deadline or its signal is in force, and the member's own executor otherwise.
 * A module-level function, not a facade method: a facade method would be one more member of both engines' prototypes.
 */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';
import { readDeadline, readDeadlineSignal } from '../read-deadline.ts';

/** What a SQL engine carries for this read: `preparationRead` is Postgres only (postgres-engine.ts); `_pageTransaction` is set on a page transaction's engine view (engine-key.ts), whose reads stay on the transaction. */
interface DeadlineReadEngine {
  preparationRead?: <U>(fn: (exec: SqlExecutor) => Promise<U>) => Promise<U>;
  _pageTransaction?: unknown;
}

/** Runs `read` on the engine's bounded executor under a read deadline (Postgres), else on `plain()`. `engine` is the facade's `this`. */
export function deadlineRead<T>(engine: object, plain: () => SqlExecutor, read: (exec: SqlExecutor) => Promise<T>): Promise<T> {
  const host = engine as DeadlineReadEngine;
  return host.preparationRead && !host._pageTransaction && (readDeadline() !== undefined || readDeadlineSignal())
    ? host.preparationRead(exec => read(refuseAborted(exec))) : read(plain());
}
