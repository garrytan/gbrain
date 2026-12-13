import type {OauthClientInsert,OauthClientPatch,OauthClientPatchGuard,OauthClientPatched} from '../engine-sql/oauth-clients.ts';
import type { AdmitJobPolicy, AdmitJobResult, AdmitJobSpec } from '../engine-sql/jobs.ts';
import type * as JobsWake from '../engine-sql/jobs-wake.ts';

import type { OauthClientRow } from '../engine-sql/oauth-clients.ts';
import type { AccessTokenInsert } from '../engine-sql/access-tokens.ts';

export interface JobsMembers {
  /**
   * Submit one job in one transaction: idempotency key, parameter coalesce, delegated capacity, name quota,
   * backpressure caps and parent checks, then the insert and the parent flip to `waiting-children`. Returns the new
   * row, or an existing one with `coalesced` (and the audit of a cap or parameter coalesce).
   */
  admitJob(spec: AdmitJobSpec, policy: AdmitJobPolicy): Promise<AdmitJobResult>;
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
  /** Record a watch and return its id; a second open watch of the same Wakeshift subscription keeps its row and takes the new expiry. */
  openWakeWatch(watch: JobsWake.WakeWatchInsert): Promise<number>;
  /** Whether a principal key accepted a terms version. */
  hasWakeTermsAcceptance(principalKey: string, termsVersion: string): Promise<boolean>;
  /** Record a terms acceptance (one already recorded stays). */
  recordWakeTermsAcceptance(principalKey: string, termsVersion: string): Promise<void>;
  /** A removed member's Wakeshift state: queue a forget of each user it watched under, end its open watches, drop its terms acceptances. */
  forgetWakeMember(memberId: string): Promise<{ ended: number; queued: number }>;
  /** A revoked token's or deleted OAuth client's Wakeshift state: queue a forget of each user its member-less watches ran under, end its open watches, drop its terms acceptances. */
  forgetWakeCredential(kind: JobsWake.WakeCredentialKind, id: string): Promise<{ ended: number; queued: number }>;
  readOauthClient(clientId: string): Promise<OauthClientRow | null>;
  /** `{ data }` of the job holding the idempotency key, whatever its status, or null (serve-http-webhooks.ts legacyIngestJob). */
  readJobDataByIdempotencyKey(key: string): Promise<{ data: unknown } | null>;
  /** Every OAuth client, deleted ones included, as its inspection columns: newest `created_at` first, then by client id in the engine's text order (serve-http-clients.ts). */
  listAdminClientRows(): Promise<Array<Record<string, unknown>>>;
}
