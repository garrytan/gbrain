import * as chatUsageImpl from '../engine-sql/chat-usage.ts';

// Installed on PGLiteEngine below its class declaration to keep the static
// scoping inventory limited to the approved engine class surface.
export class PgliteChatUsageFacadeMembers {
  declare private readonly cliReads: Parameters<typeof chatUsageImpl.readChatUsage>[0];

  readChatUsage(days: number) {
    return chatUsageImpl.readChatUsage(
      this.cliReads,
      days,
    );
  }
}
