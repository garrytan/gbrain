import type {OauthClientInsert,OauthClientPatch,OauthClientPatchGuard,OauthClientPatched} from '../engine-sql/oauth-clients.ts';
import type { AdmitJobPolicy, AdmitJobResult, AdmitJobSpec, ClaimJobSpec, JobRow } from '../engine-sql/jobs.ts';
import type { CancelJobsSpec, FailedJobError, JobInsightRows, JobInsightSpec, JobSpendTreeSpec, JobStatsRead, LeasePressureFilter, ListJobsFilter, QueueFamilyRow, SpendTreeRow, TtlCancelledCount, WaitingScopeState } from '../engine-sql/jobs-queue.ts';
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

  // Minion queue statements beyond admission (engine-sql/jobs-queue.ts). The queue keeps the policy around them.
  /** Live jobs whose authority is not exactly the application authority, by id (the claim gate's review read). */
  listUnreviewedJobs(): Promise<Array<{ id: number; submission_authority: unknown }>>;
  /** Every `delayed` job whose delay has passed, moved back to `waiting`; the promoted rows. */
  promoteDelayedJobs(): Promise<JobRow[]>;
  /** Whether a waiting job of `names` in `queue` carries the watchdog mark and was requeued at least `waitMs` ago. */
  hasOverdueWatchdogSuspect(queue: string, names: readonly string[], waitMs: number): Promise<boolean>;
  /** Deletes a job in a terminal status; false when it is live or gone. */
  deleteTerminalJob(id: number): Promise<boolean>;
  /** Cancels the live roots in `ids` and their descendants in one transaction, notifying and waking their parents. */
  cancelJobs(ids: readonly number[], spec?: CancelJobsSpec): Promise<JobRow[]>;
  /** Pauses a waiting, active or delayed job and clears its lock; null otherwise. */
  pauseJob(id: number): Promise<JobRow | null>;
  /** Returns a paused job to waiting; null when it is not paused. */
  resumeJob(id: number): Promise<JobRow | null>;
  /** Jobs matching every given filter (status, queue, name, owner stamp), newest first; 50 from offset 0 by default. */
  listJobs(filter?: ListJobsFilter): Promise<JobRow[]>;
  /** The reads behind `describeJobs`: submitters, queue positions, slot holders, live children, live leases and foreign child tokens. */
  readJobInsight(spec: JobInsightSpec): Promise<JobInsightRows>;
  /** The settled and unsettled spend reservations of each described job and its (owned) descendants. */
  readJobSpendTree(spec: JobSpendTreeSpec): Promise<SpendTreeRow[]>;
  /** The counts behind `jobs stats`: by status, per-name intake and outflow since `since`, waiting depth, stalled leases and the wedge of `queue`. */
  readJobStats(since: Date, queue: string): Promise<JobStatsRead>;
  /** The `jobs stats` per-queue lines: private `dream-inline-*` queues fold into one family; families bytewise. */
  readQueueFamilyStats(since: Date): Promise<QueueFamilyRow[]>;
  // The `jobs stats` side reads (engine-sql/jobs-queue.ts). SELECTs only.
  /** Cancelled jobs whose error text matches the LIKE pattern, finished within `withinSeconds`, by name: most first, ties by name. */
  countTtlCancelledByName(reasonLike: string, withinSeconds: number): Promise<TtlCancelledCount[]>;
  /** The waiting jobs in the scope of the job `jobId` (of this name and queue), and its id and age while its lease is live. */
  readWaitingScopeState(spec: { name: string; queue: string; jobId: number }): Promise<WaitingScopeState>;
  /** The lease-pressure bounces that match every given field (none given counts them all). */
  countLeasePressure(filter?: LeasePressureFilter): Promise<number>;
  /** Jobs named `name` that completed within the last `withinSeconds`. */
  countRecentCompletedJobs(name: string, withinSeconds: number): Promise<number>;
  /** The id and error text of every dead or failed job updated within the last `withinSeconds`, by id. */
  listRecentFailedJobErrors(withinSeconds: number): Promise<FailedJobError[]>;
  // The worker's job lifecycle (engine-sql/jobs.ts). Rows come back raw; the queue maps them with `rowToMinionJob`.
  /** One job by id, or null. */
  getJob(id: number): Promise<JobRow | null>;
  /** Claims the next waiting job (priority, then age; two claimers never take one row); null when nothing is claimable. */
  claimNextJob(spec: ClaimJobSpec): Promise<JobRow | null>;
  /** Extends the lease of an active job this token still holds; false when the claim moved on. */
  renewJobLease(id: number, lockToken: string, lockDurationMs: number, opts?: { signal?: AbortSignal }): Promise<boolean>;
  /** Completes an active job this token holds, with the parent bookkeeping, in one transaction; null on a stale token. */
  completeJob(id: number, lockToken: string, result?: Record<string, unknown>): Promise<JobRow | null>;
  /** Fails (or delays) an active job this token holds, with the parent policy, in one transaction; null on a stale token. */
  failJob(id: number, lockToken: string, errorText: string, newStatus: 'delayed' | 'failed' | 'dead', backoffMs?: number, result?: Record<string, unknown>): Promise<JobRow | null>;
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
}
