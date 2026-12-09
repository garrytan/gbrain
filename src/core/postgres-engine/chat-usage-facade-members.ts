import * as chatUsageImpl from '../engine-sql/chat-usage.ts';
import { unscopedExecutor } from '../engine-sql/brands.ts';
import type { SqlExecutor } from '../engine-sql/executor.ts';

// Installed on PostgresEngine below its class declaration to keep the static
// scoping inventory limited to the approved engine class surface.
export class PostgresChatUsageFacadeMembers {
  declare private readonly engineSql: SqlExecutor;

  readChatUsage(days: number) {
    return chatUsageImpl.readChatUsage(
      unscopedExecutor(this.engineSql, 'chat usage: ledger read ran unscoped through executeRaw'),
      days,
    );
  }
}
