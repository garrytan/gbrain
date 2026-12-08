import type {OauthClientInsert,OauthClientPatch,OauthClientPatchGuard,OauthClientPatched} from '../engine-sql/oauth-clients.ts';
import type * as JobsWake from '../engine-sql/jobs-wake.ts';

import type { OauthClientRow } from '../engine-sql/oauth-clients.ts';
import type { AccessTokenInsert } from '../engine-sql/access-tokens.ts';

export interface JobsMembers {
  /** One `access_tokens` row at grant revision 1; its generated id. A repeated token hash is a constraint error (23505). */
  insertAccessToken(row: AccessTokenInsert): Promise<{ id: string }>;
  insertOauthClient(row: OauthClientInsert): Promise<void>;
  patchOauthClient(clientId: string, patch: OauthClientPatch, guard?: OauthClientPatchGuard): Promise<OauthClientPatched|null>;
  listDueWakeWatches(spec?: { ids?: readonly number[] }): Promise<JobsWake.WakeRow[]>;
  settleWakeWatch(settle: JobsWake.WakeWatchSettle): Promise<boolean>;
  claimWakeWatch(id: number, leaseSeconds: number): Promise<{ lease: string; attempts: number } | null>;
  endWakeWatches(spec: JobsWake.EndWakeWatches): Promise<JobsWake.EndedWakeWatch[]>;
  settleWakeForget(settle: JobsWake.WakeForgetSettle): Promise<boolean>;
  claimWakeForgets(spec: { leaseSeconds: number; limit: number }): Promise<JobsWake.WakeForgetClaim[]>;
  queueWakeForget(wakeUser: string, memberId: string | null): Promise<void>;
  countPendingWakeForgets(): Promise<number>;
  listWakeWatches(filter: JobsWake.WakeWatchFilter): Promise<JobsWake.WakeWatchRow[]>;
  readOauthClient(clientId: string): Promise<OauthClientRow | null>;
}
