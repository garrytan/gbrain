import type * as JobsWake from '../engine-sql/jobs-wake.ts';

import type { OauthClientRow } from '../engine-sql/oauth-clients.ts';

export interface JobsMembers {
  countPendingWakeForgets(): Promise<number>;
  listWakeWatches(filter: JobsWake.WakeWatchFilter): Promise<JobsWake.WakeWatchRow[]>;
  readOauthClient(clientId: string): Promise<OauthClientRow | null>;
}
