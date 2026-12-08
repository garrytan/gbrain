import type * as JobsWake from '../engine-sql/jobs-wake.ts';

import type { OauthClientRow } from '../engine-sql/oauth-clients.ts';

export interface JobsMembers {
  settleWakeForget(settle: JobsWake.WakeForgetSettle): Promise<boolean>;
  claimWakeForgets(spec: { leaseSeconds: number; limit: number }): Promise<JobsWake.WakeForgetClaim[]>;
  queueWakeForget(wakeUser: string, memberId: string | null): Promise<void>;
  countPendingWakeForgets(): Promise<number>;
  listWakeWatches(filter: JobsWake.WakeWatchFilter): Promise<JobsWake.WakeWatchRow[]>;
  readOauthClient(clientId: string): Promise<OauthClientRow | null>;
}
