/** Part 7b (7.5 takes, versions and receipt reads): the SQL facade of group t, merged into Part7b7375SqlMembers (part7b-7375-facade.ts). */
import type { SqlExecutor } from './executor.ts';
import { refuseAborted } from './abort-aware.ts';

export class Part7b7375TakesVersionsSqlMembers {
  declare private readonly engineSql: SqlExecutor;
  /** Postgres only: engineSql whose statement a read-only session default refused (25006) runs once more in BEGIN READ WRITE, as executeRaw's did (#7183). */
  declare private readonly autocommitSql?: SqlExecutor;
  protected get _part7bSql() { return refuseAborted(this.autocommitSql ?? this.engineSql); }
}
