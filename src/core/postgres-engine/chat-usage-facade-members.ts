import * as chatUsageImpl from '../engine-sql/chat-usage.ts';

// Installed on PostgresEngine below its class declaration to keep the static
// scoping inventory limited to the approved engine class surface.
export class PostgresChatUsageFacadeMembers {
  declare private readonly cliReads: Parameters<typeof chatUsageImpl.readChatUsage>[0];

  readChatUsage(days: number) {
    return chatUsageImpl.readChatUsage(
      this.cliReads,
      days,
    );
  }
}
