/** The executor accessor every part 7b 7.3/7.5 group facade runs its statements through. */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';

export class Part7b7375Base {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  protected get _part7bSql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
}
