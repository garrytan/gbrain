/**
 * #6340: the machine-readable unblock contract for a managed catch-up, so an
 * operator agent can run the recovery loop without a person:
 *
 *   status every N minutes → if committed_last_10m == 0 and nothing needs a
 *   human → unblock --apply → rerun the sync it names → else page a person with
 *   the slug.
 *
 * `readSyncStatus` joins the unfinished cursor (position, pinned target, last
 * advance, rate), the pages committed in the last ten minutes, every hold and
 * the last recorded failure, each with the `class` / `safe_actions` /
 * `needs_human` triple from `sync-fault-class.ts`, and one `next` action.
 * `unblockSync` performs the safe action for every hold that has one (a
 * `worktree_dirty` hold whose file is now committed and a `preparation_stalled`
 * hold are scheduled for a re-screen; since #6377 a repair-class hold whose
 * code the content-repair lane clears, `CONTENT_REPAIR_HOLD_KINDS`, takes a
 * bounded hash-bound apply of that kind under the fence-repair caps, then the
 * re-screen) and refuses the rest by name: refusing is the only way it leaves a
 * page out, and it never drops content. A hold whose stored repair state says
 * a person decides (a manual fence reason, a paid wait, a recommended merge) is
 * listed, never retried. `--no-repair` restores the refuse-only behaviour,
 * `--no-llm` keeps the repairs to their free tiers. Both are trusted-local
 * readers (the CLI); paths are source-root relative, and the per-path repair
 * outcomes carry codes, tiers and hashes only.
 */
import type { BrainEngine } from '../engine.ts';
import type { Action } from '../agent-output.ts';
import { isSyncDisabledConfig } from '../sync-policy.ts';
import { managedSyncResumeArgs } from '../sync-reconcile.ts';
import { readManagedSyncFailures, type ManagedSyncFailure } from './sync-failures.ts';
import { carriedHolds, type CarriedHolds, outOfAttemptsHold, fenceAutoRepairFor, fileDriftSide, gitHoldFix, mirrorDatabaseOnlyHold, mirrorKeepDeletedHold, holdEscalation, noteHoldEdit, readGitSourceHolds, recordHoldAttempt, requestGitHoldRetry, type GitHoldRecord } from './sync-holds.ts';
import { findSettledOrphanHolds } from './sync-hold-delete.ts';
import type { FenceAutoRepair } from '../fence-repair/hold-fix.ts';
import { classifySyncFault, HOLD_ATTEMPTS_NEEDS_HUMAN, PAGE_BODY_FAULT_CODES, type SyncFaultVerdict } from './sync-fault-class.ts';
import { CONTENT_REPAIR_KINDS, contentHoldDisposition, runContentLane, type ContentHoldDisposition } from '../repair/content-lane.ts';
import { resolveRepairScope, type RepairKind, type RepairResult } from '../repair/core.ts';
import type { RepairKindSpec } from '../repair/registry.ts';
import { headCommittedBytes } from './sync-page-fault.ts';
import { laneFaultInMessage } from './sync-window.ts';
import { cursorFenceCause, syncKnockOnSql } from './sync-knock-on.ts';
import { listIncompleteSyncReceipts, type SyncSettledIndexes } from './checkpoint-validation.ts';
import { drainEstimate, engineStallProbe } from './sync-drain.ts';
import { readCheckoutRoot } from './applied-watermark.ts';
import { readGitBehind } from './sync-freshness.ts';
import { classifyRecordedFault, classifyTerminal, type TerminalCategory } from './terminal-classify.ts';
import type { PublicCategory } from './public-category.ts';
import { readSyncFile, resolveManagedSyncContext } from './sync-discovery.ts';
import { sha256 } from './digest.ts';
import { passResumeArgs } from './sync-pass-readers.ts';
import { abandonedPasses, openPassRowsStill, passBanked, passConvergence, passStatusNext, passStatusState } from './sync-pass-status.ts';
import { ABANDONED_REPORT_STREAK, MANAGED_SYNC_PASS_OP, passReadClock, readPassRow, SYNC_DELETES_WITHHELD_OP, type PassRow } from './sync-pass-row.ts';
import { SYNC_ADMISSION_SETTING_PARAMS, syncAdmissionEffectParams, syncAdmissionEffectSql, syncAdmissionSettingSql, syncAdmissionStatus } from './sync-admission.ts';
import type { DeletesWithheld } from './sync-markers.ts';
import { listIdentityDowngrades, withIdentityRemedies } from '../sync-identity-downgrades.ts';
import { GIT_PUSH_CODES, readGitPushHolds, type GitPushHold } from './git-push-holds.ts';
import { holderStalled, readDrainLease, type DrainHolder } from './sync-lease.ts';
import { syncLockId } from '../db-lock.ts';
import { ACTIVE_REFRESH_STATES_SQL } from './worktree-refresh-schema.ts';
import { APPLE_CONTACTS_PENDING_DELETES_OP, APPLE_CONTACTS_REVIEW_OP, heldDeletesStatus, identityReviewStatus, type HeldDeletesStatus, type IdentityReviewStatus } from '../apple-contacts/review-status.ts';

export interface SyncStatusHold extends SyncFaultVerdict {
  code: string;
  /** #6712 PR 2: the `classifyTerminal` category of the hold's code and the public category beside it. */
  category: TerminalCategory;
  public_category: PublicCategory;
  slug: string | null;
  path: string;
  /** GST-1209: the failure code a `page_write_failed` hold recorded (`meta.write_failure.code`), so a listing names why it is held. */
  fault_code?: string;
  attempts: number;
  held_since: string;
  /** When the hold can be retried on its own: now (`null`), or never without the named step. */
  retry_after: string | null;
  fix: Action;
}

export interface SyncStatusError extends SyncFaultVerdict {
  code: string;
  /** #6712 PR 2: the `classifyTerminal` category of the recorded failure and the public category beside it. */
  category: TerminalCategory;
  public_category: PublicCategory;
  /** A refinement of `code`: a lane fault (`cancelled`), or #6513 the closed `reason` of a database refusal. */
  detail?: string;
  message: string;
  /** #6513: the receipt's public failure detail (origin, sqlstate, raiser, table, the closed reason; never message text). */
  write_error_detail?: Record<string, unknown>;
  slug?: string;
  path?: string;
  /**
   * The write request the failure's receipt belongs to (`gbrain write-request <id>`). GBRA-287: null when the run stopped
   * in its discovery, freeze or admission phase before any request was admitted, so there is no receipt, root request
   * (`root_cause`) or `write_error_detail` to read; `phase`, `code` and `message` name the error.
   */
  request_id?: string | null;
  phase: ManagedSyncFailure['phase'];
  first_seen: string;
  attempts: number;
  /** GBRA-133 S-60: the runs in a row that stopped on this path with this code and message (`ManagedSyncFailure.repeats`). */
  repeats?: number;
  /** #6643: what caused this failure (a knock-on's root request, or the receipt blocking a checkpoint). */
  root_cause?: ManagedSyncFailure['root_cause'];
  /**
   * #7189: this source's sync committed a page write at `at`, after the failure was last recorded, so the failure no
   * longer says where the sync stands. It stays listed, but sets neither `needs_human`, `state` nor `next`.
   * #7243: also once a later attempt got past the phase the failure stopped in (`by`, `supersededBy`); `age_seconds` is
   * how long ago the failure was last recorded.
   */
  superseded?: { at: string; by?: SupersededBy; age_seconds?: number };
}

/** #7243: what a later attempt reached after a failure: its pass pinned, read the level (or verified it idle), admitted a page, or committed one. */
export type SupersededBy = 'pin' | 'level_read' | 'admission' | 'commit';
const PHASE_RANK: Record<ManagedSyncFailure['phase'], number> = { resume: 0, discovery: 1, freeze: 2, admission: 2, receipt: 3, checkpoint: 3 };
const EVIDENCE_RANK: Record<SupersededBy, number> = { pin: 0, level_read: 1, admission: 2, commit: 3 };

/**
 * #7243: the latest evidence, newer than the failure's last record, that a later attempt got past the phase the failure
 * stopped in (a commit passes every phase; an admission passes discovery and admission; a level read passes discovery;
 * a pin passes a stop before the level read). Null: nothing later got that far, so the failure still says where sync stands.
 */
export function supersedingAttempt(phase: ManagedSyncFailure['phase'], failureAt: string, evidence: Partial<Record<SupersededBy, string | null>>): { at: string; by: SupersededBy } | null {
  const after = Date.parse(failureAt);
  const passed = (Object.entries(evidence) as Array<[SupersededBy, string | null | undefined]>)
    .filter((entry): entry is [SupersededBy, string] => !!entry[1] && Date.parse(entry[1]) > after && EVIDENCE_RANK[entry[0]] >= (PHASE_RANK[phase] ?? 3))
    .sort((a, b) => EVIDENCE_RANK[b[0]] - EVIDENCE_RANK[a[0]]);
  return passed[0] ? { at: new Date(passed[0][1]).toISOString(), by: passed[0][0] } : null;
}

/** #7243: the process holding the source's drain lease while it still renews it (`readDrainLease` with `live`, #7596), with the Minions job id when it is a sync job and whether it stalled. */
export type SyncStatusLive = DrainHolder & { job_id: number | null; stalled: boolean };

export interface SyncStatus {
  source_id: string;
  /** GST-3256: apple-contacts contacts whose email or phone matches two or more people (absent when there are none). */
  identity_reviews?: IdentityReviewStatus[];
  /** GST-3256: apple-contacts deletions the delete floor holds pending (absent when none are held). */
  held_deletes?: HeldDeletesStatus;
  /** #7243: the commit the source's sync applied through (`sources.last_commit`, stamped when a sync converges), or null before the first. */
  last_commit: string | null;
  /**
   * GBRA-133: when the source's sync last converged (`sources.last_sync_at`: every path of its target imported, deleted or
   * held), and when a managed sync write of the source last committed. A source still importing after its last convergence
   * reads `last_committed_at` newer than `last_sync_at`, so it does not read as stale while it is catching up.
   */
  last_sync_at: string | null;
  last_committed_at: string | null;
  /**
   * GST-3329: whether autopilot's per-source cycle, the freshness loop and `gbrain sync --all` sync this source. Off when
   * `config.syncEnabled` is false (`gbrain sources set-sync <id> off`): they skip it without a log line, and only an explicit
   * `gbrain sync --source <id>` runs it. When off, `why` says so and `fix` is the read-only preview that turns it back on.
   */
  automatic_sync: { enabled: boolean; why?: string; fix?: Action };
  /**
   * #7243: the job doing the work now: the holder of the source's drain lease (a serve pass, a sync job, a CLI sync, the
   * cycle), its heartbeat and progress, `job_id` when it is a Minions sync job, and `stalled` once it has made no commit
   * or save for the stall window. Null when nothing holds the lease, or (#7596) its holder stopped renewing it.
   */
  live: SyncStatusLive | null;
  /**
   * #7596: the newest pass is open but no process holds the drain lease: its process was killed or crashed before it ended
   * the pass. `since` is the pass row's last write; `holder` is the process whose lock row outlived it (a SIGKILL leaves
   * one until a takeover), with the pages it committed, or null when the lock was released. Null otherwise.
   */
  interrupted: { pass_id: string; since: string; holder: DrainHolder | null } | null;
  run_id: string | null;
  cursor: { index: number; total: number; pinned_target: string | null; last_advance_at: string | null; done: boolean } | null;
  /** Managed sync page requests of the source committed in the last ten minutes (waived entries are not requests). */
  committed_last_10m: number;
  /** #6706: the active `sync` Minions job draining this cursor (its `next` watches it), or null. */
  live_job_id: number | null;
  rate_pages_per_min: number | null;
  eta_seconds: number | null;
  holds: SyncStatusHold[];
  /** GBRA-542: holds carried by design (a read-only mirror's database-only pages), by class with a sample; absent when none. */
  carried?: CarriedHolds[];
  /**
   * #6729: renames whose page identity was not kept and whose pair has no disposition yet (old page soft-deleted with its
   * facts and links, held from the purge), each with its remedy: `gbrain repair rename-identity` preview and apply argv,
   * consent and when the purge hold releases.
   */
  identity_downgrades: import('../sync-identity-downgrades.ts').IdentityDowngradeEntry[];
  last_error: SyncStatusError | null;
  /** Whether anything (a hold or the last error) waits on a person; the first such reason. */
  needs_human: boolean;
  human_reason?: string;
  /** #7189: what `needs_human` comes from: a hold (named, so a `last_error.needs_human: false` beside it is not a contradiction) or the last error. */
  needs_human_from: { kind: 'hold'; path: string; slug: string | null; code: string } | { kind: 'last_error'; code: string } | null;
  /** The resume arguments after `gbrain sync` for this source's cursor (its stored options when one exists). */
  resume_argv: string[];
  /**
   * #6643: for a cursor whose checkpoint has not committed, every receipt that would block it now (empty: the next sync
   * commits it). #6712 PR 0: always present; empty when no checkpoint is pending (no cursor, a finished one, or one
   * still before its checkpoint step).
   */
  checkpoint_blockers: Array<{ request_id: string; slug: string; state: string; code: string | null; index: number | null; recovery: boolean; knock_on: boolean }>;
  /** #6643: every managed-sync cursor of the source under its current incarnation, newest first (at most 20). */
  cursors: SyncStatusCursor[];
  /** #6650: the source's terminal write receipts that did not commit, summarized (`terminal-failures.ts`); `unknown` when the bounded read timed out. */
  terminal_failures: SyncTerminalSummary;
  /**
   * #6831: for a Google or GitHub connector source, the error its connector runs keep ending on (null once a run
   * finishes). Connector runs keep no managed-sync cursor, so this never sets `last_error`, the cursor's `next` or `needs_human`.
   */
  connector_last_error: import('./connector-status.ts').ConnectorLastError | null;
  /** #7010: Git effects of the source whose local commit has not reached the remote (retrying or parked on a push code), with the fix; `next` falls back to a parked or conflicted one's fix. */
  git_push_holds: GitPushHold[];
  /**
   * GBRA-161 PR 2: pages of the source whose facts or takes fence the generation primitive held (`fence_absent`: the
   * page was written without the fence, so its rows stayed live), at most 20, each with the ask-the-user fix. `next`
   * falls back to the first one's fix.
   */
  fence_holds: import('../generations/fence.ts').FenceHoldEntry[];
  /**
   * #7679: the active `gbrain sources refresh` of the source's worktree, or null: its state, the process recorded as its
   * holder, whether that process still holds the refresh lock (`orphaned`; null when the lock is on another host), and the
   * fix. An orphaned refresh's fix names `--resume`, and `next` takes it unless a person's decision comes first.
   */
  worktree_refresh: ({ refresh_id: string; state: string; updated_at: string } & Awaited<ReturnType<typeof import('./worktree-refresh.ts').refreshHolderReport>>) | null;
  next: Action | null;
  /**
   * #6712 PR 2 (L5): the source's state in the sync outcome vocabulary (`synced` | `resumable` | `blocked`) and why
   * (`SYNC_STATUS_REASONS`). Never `synced` while a probe this read relies on did not answer.
   */
  state: SyncStatusState;
  reason: SyncStatusReason;
  /** #6712 PR 2: the source's oldest unfinished request (its running one first), bounded; works without a cursor. `unknown` when the read timed out. */
  oldest_blocker: { status: 'ok'; request: { request_id: string; state: string; phase: string | null; step: string | null; lapsed: boolean; blocked_by: { predicate: string; state: string | null; intervention: boolean } | null } | null }
    | { status: 'unknown'; reason: string };
  /** #6712 PR 2: requests of the source still holding a publication recovery record (they hold their root), bounded. */
  recovery: { status: 'ok'; count: number; first: { request_id: string; slug: string; blocked: boolean } | null } | { status: 'unknown'; reason: string };
  /**
   * #6712 PR 2: whether each heavy read ran. A plain `sync status` skips them (the fields keep their types: arrays stay
   * empty, `terminal_failures` reads `unknown`); `not_read` carries the `--detail` command that runs them. An agent never
   * reads an empty skipped field as "none".
   */
  checkpoint_blockers_read: SyncStatusRead;
  cursors_read: SyncStatusRead;
  terminal_failures_read: SyncStatusRead;
  /**
   * #6712 PR 4a: the read-only shadow of the level-triggered pass (sync-convergence.ts), \`dry_run: true\`; a heavy read, so
   * only \`--detail\` runs it (\`convergence_read\`). Null when not read, on a brain that is not managed, or for a company-brain
   * source; \`status: 'unavailable'\` names why a read could not run. No other field's meaning depends on it.
   */
  convergence: import('./sync-convergence.ts').ConvergenceReceipt | { dry_run: true; status: 'unavailable'; code: string; message: string } | import('./sync-pass-status.ts').PassConvergence | null;
  convergence_read: SyncStatusRead;
  /** #6712 PR 4b: `sync.admission` (brain-wide), when it was set, and whether it is in effect for this source (sync-admission.ts). */
  admission: import('./sync-admission.ts').SyncAdmissionStatus;
  /**
   * GBRA-150: pages this source synced more than its freshness target ago that search still cannot fully see (no vector,
   * no chunks, quarantined, or gone), each with its reason and fix (landing-gaps.ts). A heavy read: only `--detail`
   * runs it (`landing_read`); null when not read.
   */
  landing: import('./landing-gaps.ts').LandingGaps | null;
  landing_read: SyncStatusRead;
}
export type SyncStatusState = 'synced' | 'resumable' | 'blocked';
type RefreshProbeRow = { id: string; worktree_id: string; state: import('./worktree-refresh-schema.ts').WorktreeRefreshState; source_ids: string[]; outcome: Record<string, unknown>; old_head: string; target_head: string; barrier_sequence: string | number | null; created_at: string; updated_at: string; owner_host_id: string | null };
/** Why the source is in its state; one closed list. */
export const SYNC_STATUS_REASONS = ['nothing_pending', 'held_by_design', 'held_needs_human', 'cursor_unfinished', 'live_job', 'last_error', 'holds_actionable', 'recovery_pending', 'request_pending',
  'status_unknown', 'needs_human', 'head_blocked', 'recovery_blocked',
  // #6712 PR 4b (design v3.2 §9): the live pass's reasons.
  'pass_unfinished', 'not_converged', 'settle_mismatch', 'deletes_withheld', 'selection_scoped', 'admission_paused', 'writeback_failed',
  // #7355: passes keep stopping before they end.
  'pass_abandoned',
  // #7596: the newest pass's process stopped (killed or crashed) without ending it.
  'pass_interrupted',
  // GST-2869: a termination signal (SIGTERM or SIGHUP) stopped the newest pass, which recorded its stop.
  'pass_terminated',
  // GST-2515: nothing else is pending, but the checkout's HEAD is past the last synced commit.
  'commits_waiting'] as const;
export type SyncStatusReason = typeof SYNC_STATUS_REASONS[number];
export type SyncStatusRead = { status: 'read' } | { status: 'not_read'; fix: Action };
/** The bound of each default probe (the oldest blocker, the recovery records). */
export const SYNC_STATUS_PROBE_MS = 2_000;

export type SyncTerminalSummary = { status: 'unknown'; reason: string } | {
  status: 'ok'; window_days: number; active_blockers: Array<{ kind: 'recovery' | 'checkpoint'; request_id: string; slug?: string; category: string }>;
  unresolved: { rows: number; distinct_slugs: number; distinct_intents: number; oldest_age_seconds: number | null };
  historical_rows: number; new_last_24h: number; defects: number;
  categories: Array<{ category: string; public_category: PublicCategory; code: string; origin: string | null; rows: number; unresolved: number }>; drill_down: string[];
};

/** #6650: the source's slice of the terminal-failure summary, with PR A's checkpoint blockers passed in rather than recomputed. */
async function terminalSummary(engine: BrainEngine, sourceId: string, blockers: SyncStatus['checkpoint_blockers']): Promise<SyncTerminalSummary & { recovery_next?: Action }> {
  const { readTerminalFailureSummary } = await import('./terminal-failures.ts');
  const summary = await readTerminalFailureSummary(engine, { sourceIds: [sourceId], checkpointBlockers: new Map([[sourceId, blockers ?? []]]) });
  if (summary.status === 'unknown') return { status: 'unknown', reason: summary.reason };
  const s = summary.sources[0];
  const recovery = s?.active_blockers.find(b => b.kind === 'recovery');
  return { status: 'ok', window_days: summary.window_days, ...(recovery ? { recovery_next: recovery.action } : {}),
    active_blockers: (s?.active_blockers ?? []).map(b => ({ kind: b.kind, request_id: b.request_id, ...(b.slug ? { slug: b.slug } : {}), category: b.category })),
    unresolved: { rows: s?.unresolved.rows ?? 0, distinct_slugs: s?.unresolved.distinct_slugs ?? 0, distinct_intents: s?.unresolved.distinct_intents ?? 0, oldest_age_seconds: s?.unresolved.oldest_age_seconds ?? null },
    historical_rows: s?.historical_rows ?? 0, new_last_24h: s?.new_last_24h ?? 0, defects: (s?.defects ?? []).reduce((sum, d) => sum + d.rows, 0),
    categories: (s?.categories ?? []).slice(0, 10).map(c => ({ category: c.category, public_category: c.public_category, code: c.code, origin: c.origin, rows: c.rows, unresolved: c.unresolved })),
    drill_down: ['gbrain', 'sources', 'writer', 'failures', sourceId, '--group-by', 'category', '--json'] };
}

interface CursorHeader { runId: string; index: number; total: number; target: string | null; done?: boolean;
  progress?: { startedAt: number; startIndex: number; lastAt: number; lastIndex: number };
  processingOptions?: { noEmbed?: boolean; noExtract?: boolean; noSchemaPack?: boolean }; syncOptions?: Parameters<typeof managedSyncResumeArgs>[0]['syncOptions'];
  binding?: { worktree_id?: string }; settled?: SyncSettledIndexes;
  pending?: { requestId?: string; intent?: { kind?: string; supersededRequests?: string[]; settled?: SyncSettledIndexes | null } } }

/**
 * The newest cursor a current sync of the source can select: #6518, one recorded under its current incarnation.
 * #6643: the cursor the recorded failure belongs to comes first, so the shown cursor, its error and `next` agree.
 */
async function cursorHeader(engine: BrainEngine, sourceId: string, incarnation: string, failedKey: string | null): Promise<{ header: CursorHeader; key: string } | null> {
  const rows = await engine.executeRaw<{ header: CursorHeader; key: string }>(
    `SELECT completed_keys->0 AS header, fingerprint AS key FROM op_checkpoints WHERE op='managed-sync' AND completed_keys->0->>'sourceId'=$1 AND completed_keys->0->>'incarnation'=$2
      ORDER BY (fingerprint=$3) DESC, updated_at DESC LIMIT 1`, [sourceId, incarnation, failedKey ?? '']);
  return rows[0] ?? null;
}

/** #6518: whether an unfinished cursor of the source stands under an incarnation it no longer has (nothing current resumes it). */
async function retiredCursorStands(engine: BrainEngine, sourceId: string, incarnation: string): Promise<{ first_seen: string } | null> {
  const [row] = await engine.executeRaw<{ first_seen: string }>(`SELECT to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS first_seen FROM op_checkpoints
    WHERE op='managed-sync' AND completed_keys->0->>'sourceId'=$1 AND completed_keys->0->>'incarnation'<>$2 AND COALESCE(completed_keys->0->>'done','false')<>'true' ORDER BY updated_at LIMIT 1`, [sourceId, incarnation]);
  return row ?? null;
}

/**
 * #6377: the verdict of a repair-class hold follows its stored repair state. A fence hold whose state is `manual` (a
 * manual-only reason, a gate rejection, a model failure the run does not retry) or `paid` (spend only the user raises),
 * and a slug-conflict hold the lane decided a person must settle (`merge_recommended`, `content_repair_needs_human`),
 * is `needs_human`: the lane will not act on it again until the file changes. `detail` lets the fault table name the
 * paragraph for the lane's codes when it knows them; otherwise the hold's own code decides.
 */
export function holdVerdict(record: GitHoldRecord, auto: FenceAutoRepair | undefined, now = Date.now()): SyncFaultVerdict {
  const escalation = holdEscalation(record, now);
  const content = record.meta.content_repair ? { content_repair: { ...record.meta.content_repair, path: record.path, slug: record.slug } } : {};
  if (record.code === 'origin_conflict' && record.meta.reason) return classifySyncFault({ code: record.code, detail: 'origin_conflict_decision', ...escalation });
  if (record.code === 'page_identity_changed') return classifySyncFault({ code: record.code, detail: 'page_identity_decision', ...escalation });
  if (record.code === 'file_drift' && fileDriftSide(record.meta) === 'unknown') return classifySyncFault({ code: record.code, detail: 'file_drift_unknown', ...escalation });
  if (mirrorDatabaseOnlyHold(record)) return classifySyncFault({ code: record.code, detail: 'file_drift_mirror_database_only' });
  if (mirrorKeepDeletedHold(record)) return classifySyncFault({ code: record.code, detail: 'mirror_keep_deleted' });
  const bodyFault = record.code === 'page_write_failed' ? record.meta.write_failure?.code : undefined;
  if (bodyFault && PAGE_BODY_FAULT_CODES.has(bodyFault)) return classifySyncFault({ code: record.code, detail: `freeze_${bodyFault}`, ...escalation });
  const disposition = contentHoldDisposition(record, auto);
  if (disposition.action !== 'listed' || disposition.state === 'owner') return classifySyncFault({ code: record.code, ...escalation, ...content });
  const verdict = classifySyncFault({ code: record.code, ...escalation, detail: disposition.reason, ...content });
  if (verdict.needs_human) return verdict;
  const reason = disposition.state === 'paid'
    ? `Model repair of ${record.path} waits on a setting only the user changes (${disposition.reason}); the hold's fix names it.`
    : `gbrain will not repair ${record.path} by itself (${disposition.reason}); the hold's fix names the exact edit or decision.`;
  return { ...verdict, safe_actions: ['none'], needs_human: true, human_reason: reason };
}

/** #7199: whether a hold waits on a person; a sync run counts its own holds this way (sync-holds.ts buildHoldReport). */
export const holdNeedsHuman = (record: GitHoldRecord, auto: FenceAutoRepair | undefined): boolean => holdVerdict(record, auto).needs_human;

function holdStatus(record: GitHoldRecord, auto?: FenceAutoRepair): SyncStatusHold {
  const attempts = record.meta.attempts ?? 1;
  const verdict = holdVerdict(record, auto);
  const terminal = classifyRecordedFault({ source_id: record.source_id, code: record.code, slug: record.slug });
  const fix = gitHoldFix(record, auto);
  // #6712 PR 2: an abandoned edit is the person's to commit or restore; unblock then finds the file clean and schedules it.
  const faultCode = record.code === 'page_write_failed' ? record.meta.write_failure?.code : undefined;
  return { code: record.code, category: terminal.category, public_category: terminal.public_category, slug: record.slug, path: record.path, ...(faultCode ? { fault_code: faultCode } : {}),
    attempts, held_since: record.held_at, ...verdict,
    retry_after: verdict.safe_actions[0] === 'retry' || verdict.safe_actions[0] === 'retry_when_clean' ? null : 'after the named step',
    fix: verdict.needs_human && record.code === 'worktree_dirty' ? { ...fix, ask_user: true, user_message: verdict.human_reason } : fix };
}

/**
 * `detail` (default true for library callers; the CLI's plain `sync status` passes false) runs the heavy reads: the
 * terminal-failure summary, the checkpoint blocker list and the live-cursor join. Without it each is skipped with its
 * `<field>_read` sibling, and the bounded oldest-blocker and recovery probes still run.
 */
export async function readSyncStatus(engine: BrainEngine, sourceId: string, opts: { detail?: boolean } = {}): Promise<SyncStatus> {
  const detail = opts.detail !== false;
  // #6712 PR 4b (design §9): the pass row and the withheld-delete record ride the source read (primary-key probes), so the plain status keeps its statement budget.
  const admissionSql = syncAdmissionSettingSql(4);
  const [source] = await engine.executeRaw<{ incarnation: string; last_commit: string | null; last_sync_at: Date | string | null; drain_lock: boolean; pass_value: PassRow['value'] | null; pass_updated_at: Date | string | null; pass_read_at: Date | string; withheld: DeletesWithheld | null;
    admission_stored: string | null; admission_row_value: string | null; admission_set_at: string | null; admission_pinned: boolean | null; admission_destructive: boolean | null;
    writeback_failed: string | null; refresh: RefreshProbeRow | string | null; identity_reviews: unknown; held_deletes: unknown; config: unknown }>(
    `SELECT s.incarnation::text AS incarnation, s.last_commit, s.last_sync_at, EXISTS (SELECT 1 FROM gbrain_cycle_locks l WHERE l.id=$7) AS drain_lock,
      p.completed_keys->0 AS pass_value, p.updated_at AS pass_updated_at, now() AS pass_read_at, w.completed_keys->0 AS withheld, ${admissionSql.columns}, ${syncAdmissionEffectSql(7, 's')},
      (SELECT r.request_id::text FROM persistence_effects e JOIN persistence_requests r ON r.id=e.request_id WHERE e.kind='git' AND e.state='failed' AND NOT (e.data ? 'settled')
        AND e.request_id IN (SELECT id::uuid FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(p.completed_keys->0->'obligations'->'converged'->'writeback')='array'
          THEN p.completed_keys->0->'obligations'->'converged'->'writeback' ELSE '[]'::jsonb END) AS w(id)) ORDER BY e.id LIMIT 1) AS writeback_failed,
      (SELECT row_to_json(f) FROM (SELECT r.id,r.worktree_id,r.state,r.source_ids,r.outcome,r.old_head,r.target_head,r.barrier_sequence,r.created_at,r.updated_at,w.owner_host_id FROM persistence_worktree_refreshes r
        LEFT JOIN persistence_worktrees w ON w.id=r.worktree_id WHERE s.id=ANY(r.source_ids) AND r.state IN ${ACTIVE_REFRESH_STATES_SQL} LIMIT 1) f) AS refresh,
      (SELECT ir.completed_keys FROM op_checkpoints ir WHERE ir.op='${APPLE_CONTACTS_REVIEW_OP}' AND ir.fingerprint=s.id) AS identity_reviews,
      (SELECT hd.completed_keys FROM op_checkpoints hd WHERE hd.op='${APPLE_CONTACTS_PENDING_DELETES_OP}' AND hd.fingerprint=s.id) AS held_deletes, s.config FROM sources s
      LEFT JOIN op_checkpoints p ON p.op=$2 AND p.fingerprint=s.id||':'||s.incarnation::text
      LEFT JOIN op_checkpoints w ON w.op=$3 AND w.fingerprint=s.id||':'||s.incarnation::text
      ${admissionSql.joins}
      WHERE s.id=$1 AND s.archived IS NOT TRUE`, [sourceId, MANAGED_SYNC_PASS_OP, SYNC_DELETES_WITHHELD_OP, ...SYNC_ADMISSION_SETTING_PARAMS, ...syncAdmissionEffectParams(sourceId)]);
  if (!source) throw Object.assign(new Error(`Source ${sourceId} does not exist.`), { code: 'not_found' });
  const failures = (await readManagedSyncFailures(engine, [sourceId])).filter(failure => failure.code !== 'sync_incomplete');
  const selected = await cursorHeader(engine, sourceId, source.incarnation, failures[0]?.cursor_key ?? null);
  const header = selected?.header ?? null;
  // Counted by completion time through persistence_requests_compactable, which leaves out requests that still hold a recovery record: those few are counted apart. A compacted one has no intent left to match.
  const recentSync = `WHERE source_id=$1 AND state='committed' AND NOT compacted AND intent->>'kind' IN ('managed_sync_import','managed_sync_delete') AND completed_at > now() - interval '10 minutes'`;
  // #7010: the push-hold probe rides this statement, so a source with no held Git effect costs no extra round trip (GBRA-161 PR 2: so does the fence-hold probe).
  const [committed] = await engine.executeRaw<{ n: number | string; git_push_held: boolean; fence_held: boolean; last_committed_at: Date | string | null }>(`SELECT (SELECT COUNT(*) FROM persistence_requests ${recentSync} AND recovery IS NULL) + (SELECT COUNT(*) FROM persistence_requests ${recentSync} AND recovery IS NOT NULL) AS n,
      EXISTS (SELECT 1 FROM persistence_effects e
      WHERE e.source_id=$1 AND e.kind='git' AND e.state IN ('queued','running','failed') AND e.error_code IN ('targets_parked', ${GIT_PUSH_CODES.map(code => `'${code}'`).join(',')})
        AND NOT (e.data ? 'settled')) AS git_push_held,
      EXISTS (SELECT 1 FROM derived_generations g WHERE g.source_id=$1 AND g.kind IN ('fact_fence','take_fence') AND g.state='held') AS fence_held,
      (SELECT r.completed_at FROM persistence_source_bindings b CROSS JOIN LATERAL (SELECT q.completed_at FROM persistence_requests q WHERE q.worktree_id=b.worktree_id AND q.source_incarnation=b.source_incarnation
        AND q.state='committed' AND COALESCE(q.intent->>'kind','') LIKE 'managed_sync_%' ORDER BY q.completed_at DESC LIMIT 1) r WHERE b.source_id=$1) AS last_committed_at`, [sourceId]);
  const records = await observeDirtyEditors(engine, sourceId, source.incarnation,
    ((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? []).filter(hold => hold.incarnation === source.incarnation));
  const auto = await fenceAutoRepairFor(engine, records);
  const holds = records.map(record => holdStatus(record, auto));
  const repairable = records.filter(record => contentHoldDisposition(record, auto).action === 'repair').length;
  // #6643: the shown cursor is the one this failure belongs to whenever that cursor stands, so error and `next` agree.
  const failure = failures[0];
  const reason = typeof failure?.write_error_detail?.reason === 'string' ? failure.write_error_detail.reason : null;
  // #6643: a stop the run itself declared, then the root's recorded cause, then a knock-on, then the lane fault or reason.
  const rootCause = failure?.root_cause;
  const laneFault = failure?.code === 'knock_on_exhausted' ? null
    : (failure && cursorFenceCause(failure.write_error_detail) !== 'window_dropped' ? cursorFenceCause(failure.write_error_detail) : null)
      ?? (rootCause?.cause === 'outside_fence' || rootCause?.cause === 'run_replaced' ? rootCause.cause : null)
      ?? (rootCause && failure && ['cancelled', 'revision_conflict'].includes(failure.code) ? 'knock_on' : null)
      ?? (failure?.code === 'cancelled' ? laneFaultInMessage(failure.message) : null) ?? reason;
  const retired = failure || header ? null : await retiredCursorStands(engine, sourceId, source.incarnation);
  const repairPreview: Action = { argv: ['gbrain', 'repair', 'managed-sync-orphans', '--source', sourceId], consent: [], actor: 'agent', requires_exclusive: false,
    why: 'Previews the sync bookkeeping nothing current can resume or clear (an old incarnation\'s cursor and failure rows, stale mirror rows) with the hash its --apply takes; writes nothing.' };
  const recorded = failure ? classifyRecordedFault({ source_id: sourceId, code: failure.code, request_id: failure.request_id, error_detail: failure.write_error_detail ?? null, message: failure.message }) : null;
  const lastError: SyncStatusError | null = failure ? { code: failure.code, category: recorded!.category, public_category: recorded!.public_category,
    ...(laneFault ? { detail: laneFault } : {}), message: failure.message, ...(failure.write_error_detail ? { write_error_detail: failure.write_error_detail } : {}),
    path: failure.path, phase: failure.phase, first_seen: failure.first_seen, attempts: failure.attempts,
    request_id: failure.request_id ?? null, ...(rootCause ? { root_cause: rootCause } : {}),
    ...(failure.repeats ? { repeats: failure.repeats } : {}),
    ...classifySyncFault({ code: failure.code, detail: laneFault, message: failure.message, repeated: failure.repeats ? { path: failure.path, runs: failure.repeats } : null }) }
    : retired ? { code: 'cursor_incarnation_retired', category: 'sync_fault', public_category: 'superseded', message: `An unfinished sync cursor of ${sourceId} was recorded under an incarnation the source no longer has; no current sync selects it, and it says nothing about whether the current files are imported. `
      + `Retire it with ${repairPreview.argv!.join(' ')} (preview, then --apply with the printed hash).`, phase: 'resume', first_seen: retired.first_seen, attempts: 1, ...classifySyncFault({ code: 'cursor_incarnation_retired' }) } : null;
  const iso = (value: Date | string | null | undefined) => value == null ? null : new Date(value).toISOString();
  if (failure && lastError) {
    const [seen] = await engine.executeRaw<{ failure_at: Date | string | null; committed_at: Date | string | null; admitted_at: Date | string | null; now_at: Date | string }>(`SELECT now() AS now_at,
      (SELECT f.updated_at FROM op_checkpoints f WHERE f.op='managed-sync-failure' AND f.fingerprint=$2) AS failure_at,
      (SELECT r.completed_at FROM persistence_source_bindings b CROSS JOIN LATERAL (SELECT q.completed_at FROM persistence_requests q WHERE q.worktree_id=b.worktree_id AND q.source_incarnation=b.source_incarnation
        AND q.state='committed' AND COALESCE(q.intent->>'kind','') LIKE 'managed_sync_%' ORDER BY q.completed_at DESC LIMIT 1) r WHERE b.source_id=$1) AS committed_at,
      (SELECT max(r.created_at) FROM persistence_source_bindings b JOIN persistence_requests r ON r.worktree_id=b.worktree_id AND r.source_incarnation=b.source_incarnation
        WHERE b.source_id=$1 AND r.state<>'committed' AND r.intent->>'kind' IN ('managed_sync_import','managed_sync_delete')) AS admitted_at`, [sourceId, failure.cursor_key]);
    // #7243: the newest pass (its row rides the source read) is evidence too: it pinned, and it read the level unless it stopped before.
    const pass = source.pass_value?.telemetry;
    const levelRead = pass && (pass.outcome === 'up_to_date' || Object.keys(pass.timings_ms ?? {}).length > 0) ? pass.started_at : null;
    const later = seen?.failure_at ? supersedingAttempt(failure.phase, iso(seen.failure_at)!, { commit: iso(seen.committed_at), admission: iso(seen.admitted_at), level_read: levelRead ?? null, pin: pass?.started_at ?? null }) : null;
    if (later) lastError.superseded = { ...later, age_seconds: Math.max(0, Math.round((Date.parse(iso(seen!.now_at)!) - Date.parse(iso(seen!.failure_at)!)) / 1000)) };
  }
  const liveError = lastError?.superseded ? null : lastError;
  const unfinished = !!header && !header.done;
  const remaining = header ? Math.max(0, Number(header.total) - Number(header.index)) : null;
  const p = header?.progress;
  const estimate = unfinished && p ? drainEstimate(remaining, p.lastIndex - p.startIndex, p.lastAt - p.startedAt) : { rate_pages_per_min: null, eta_seconds: null };
  // #6712 PR 4b (design §9): the pass row (one primary-key read) and the withheld-delete record make the live `convergence` block.
  const passRow: PassRow | null = source.pass_value && source.pass_updated_at
    ? { value: source.pass_value, updated_at: new Date(source.pass_updated_at).toISOString(), read_at: new Date(source.pass_read_at).toISOString() } : null;
  const withheld = passRow ? source.withheld : null;
  // #7243: whoever holds the drain lease is the job doing the work, a serve-owned pass included (one primary-key probe rode the source read).
  // #7596: a holder that stopped renewing it was killed; an open pass with no live holder was interrupted, not running.
  // A lease that could not be read decides nothing (undefined): the pass keeps the quiet-window rule.
  const lease = source.drain_lock ? await readDrainLease(engine, sourceId).catch(() => undefined) : null;
  const holder = lease?.live ? lease.holder : null;
  // #7614: a pass that ended and released its lease between the source read and the lease read is not interrupted: the open row must still be the one read above.
  // A re-read that failed decides nothing either: the pass keeps the quiet-window rule.
  const raced = source.drain_lock && lease !== undefined && !holder && passRow?.value.telemetry.outcome === 'open'
    && !(await openPassRowsStill(engine, [{ source_id: sourceId, row: passRow }]).catch(() => undefined))?.has(sourceId);
  const interrupted = lease === undefined || raced || passRow?.value.telemetry.outcome !== 'open' ? undefined : !holder;
  // GBRA-542: a pass that stopped after committing work is not counted toward pass_abandoned (read only when the streak could reach it).
  const banked = passRow && abandonedPasses(passRow, passReadClock(passRow), interrupted) >= ABANDONED_REPORT_STREAK
    ? await passBanked(engine, sourceId, source.incarnation, passRow.value.telemetry).catch(() => undefined) : undefined;
  const passState = passRow ? passStatusState(passRow, withheld, source.writeback_failed, passReadClock(passRow), interrupted, banked) : null;
  const resume = !header && passRow ? passResumeArgs(sourceId, passRow) : managedSyncResumeArgs({ sourceId, processingOptions: header?.processingOptions, syncOptions: header?.syncOptions });
  // GST-2843: passes parked because they only re-hold a page that keeps moving under them (each rewrote its hold for a moved basis,
  // up to the attempt cap): that hold's own ask is the decision, not the pass step.
  const moving = passState?.[1] === 'pass_abandoned' ? holds.find((hold, i) => hold.needs_human && hold.attempts >= HOLD_ATTEMPTS_NEEDS_HUMAN
    && records[i]!.meta.basis_moved && records[i]!.run_id === passRow!.value.telemetry.pass_id) : undefined;
  const human = moving ?? holds.find(hold => hold.needs_human) ?? (liveError?.needs_human ? liveError : undefined);
  // GST-3256: an apple-contacts contact that matches two or more people waits for the owner; the source keeps syncing.
  const identityReviews = identityReviewStatus(sourceId, source.identity_reviews);
  const heldDeletes = heldDeletesStatus(sourceId, source.held_deletes);
  const reviewWaiting = heldDeletes ?? identityReviews.find(review => review.needs_human);
  const refreshRow = typeof source.refresh === 'string' ? JSON.parse(source.refresh) as RefreshProbeRow : source.refresh;
  const worktreeRefresh = refreshRow ? { refresh_id: refreshRow.id, state: refreshRow.state, updated_at: new Date(refreshRow.updated_at).toISOString(),
    ...await (await import('./worktree-refresh.ts')).refreshHolderReport(engine, refreshRow) } : null;
  // An orphaned or recovery_required refresh wedges the worktree, so its fix leads; one whose holder this host cannot probe is only the last fallback.
  const refreshFix = worktreeRefresh?.liveness === 'orphaned' || worktreeRefresh?.state === 'recovery_required' ? worktreeRefresh.fix : null;
  // GBRA-2454: saves run beside a refresh's import and a refused one is told to read this status, so what it still has to import is pending here.
  const importing = worktreeRefresh?.liveness === 'live' && worktreeRefresh.state === 'syncing';
  // #6643: a knock-on or a superseded run is not a failure of its page: the resume re-freezes the entry.
  const selfHealing = liveError?.detail === 'knock_on' || liveError?.detail === 'run_replaced';
  const actionable = holds.filter(hold => !hold.needs_human && hold.safe_actions[0] !== 'none');
  const verify = { argv: ['gbrain', 'sync', 'status', '--source', sourceId, '--json'] };
  // #6706: a live sync job already drains this cursor; the agent watches it instead of starting a second drainer beside it.
  const holderJob = holder?.kind === 'job' && holder.id && /^\d+$/.test(holder.id) ? Number(holder.id) : null;
  const liveJob = unfinished && !human ? holderJob ?? await (await import('./sync-movement.ts')).liveSyncJob(engine, sourceId, lease === undefined ? undefined : holder) : null;
  const refreshImports: Action = { argv: verify.argv, consent: [], actor: 'agent', requires_exclusive: false, verify,
    why: `Refresh ${worktreeRefresh?.refresh_id} is importing the commits this source waits for; start no sync beside it. Read this status again after a short wait, until it says synced.` };
  const next: Action | null = liveJob !== null
    ? { argv: ['gbrain', 'jobs', 'get', String(liveJob), '--json'], consent: [], actor: 'agent', requires_exclusive: false, verify,
      why: `Sync job #${liveJob} is draining this cursor (${header!.index}/${header!.total}); it resumes the frozen manifest on its own, so watch it rather than running a second sync beside it.` }
    : human
    ? { ...('fix' in human ? human.fix : { argv: ['gbrain', 'sources', 'status', sourceId, '--json'], consent: [], actor: 'host_admin' as const, requires_exclusive: false, why: human.human_reason ?? '' }),
      user_message: `Sync of source ${sourceId} needs a decision: ${'slug' in human && human.slug ? `page ${human.slug} (${('path' in human ? human.path : undefined) ?? ''})` : `code ${human.code}`}: ${human.human_reason ?? 'see the hold'}` }
    : refreshFix ? refreshFix
    : actionable.length
      ? { argv: ['gbrain', 'sync', 'unblock', '--source', sourceId, '--apply', '--json'], consent: [], actor: 'agent', requires_exclusive: false, verify,
        why: `${actionable.length} held file(s) have a safe action: unblock schedules each one whose condition holds (a committed edit, a stalled preparation) for a re-screen`
          + `${repairable ? `, repairs the ${repairable} content hold(s) the content-repair lane clears (hash-bound repairs under the fences.repair caps, one receipt per file, then the re-screen)` : ''}`
          + ' and names the sync to run; it refuses the rest by name and drops nothing.' }
      : retired ? { ...repairPreview, verify }
      : importing && unfinished && !liveError ? refreshImports
      : unfinished || liveError
        ? { argv: ['gbrain', 'sync', ...resume], consent: [], actor: 'agent', requires_exclusive: false, verify,
          why: liveError && selfHealing ? `The last run stopped on a page that only waited on another page of the same sync (${liveError.detail}); the same sync re-freezes it under a fresh request${liveError.root_cause?.request_id ? `, and request ${liveError.root_cause.request_id} is what it waited on` : ''}.`
            : liveError ? `The last run recorded ${liveError.code} (${liveError.class}); the same sync retries it: it holds or re-freezes the stopped entry in place, or rediscovers the source from HEAD.`
            : `The cursor stands at ${header!.index}/${header!.total}; the same command resumes it against the frozen manifest.` }
        : null;
  const [oldest, recovery] = await Promise.all([oldestBlocker(engine, sourceId), recoveryProbe(engine, sourceId)]);
  const notRead = (field: string): { status: 'not_read'; fix: Action } => ({ status: 'not_read', fix: { argv: ['gbrain', 'sync', 'status', '--source', sourceId, '--detail', '--json'], consent: [], actor: 'agent',
    requires_exclusive: false, why: `This status skipped the ${field} read (a heavy read); --detail runs it. Read-only.` } });
  const blockers = detail ? await checkpointBlockers(engine, header) : { checkpoint_blockers: [] };
  // #6650: a receipt still holding a recovery record holds its root, so a source with nothing else to do names it as `next`.
  const { recovery_next, ...terminal } = detail ? await terminalSummary(engine, sourceId, blockers.checkpoint_blockers)
    : { status: 'unknown' as const, reason: 'not_read: run sync status with --detail', recovery_next: recovery.status === 'ok' && recovery.first ? recoveryAction(sourceId, recovery.first) : undefined };
  const connectorLastError = await (await import('./connector-status.ts')).readConnectorLastError(engine, sourceId);
  const gitPushHolds = committed?.git_push_held ? await readGitPushHolds(engine, [sourceId]) : [];
  const fenceHolds = committed?.fence_held ? await (await import('../generations/fence.ts')).fenceHoldEntries(engine, [sourceId]) : [];
  const settled = statusState({ human: !!(liveError?.needs_human), heldForHuman: holds.some(hold => hold.needs_human), oldest, recovery, liveJob: liveJob !== null, unfinished, lastError: !!liveError, actionable: actionable.length > 0, holds: holds.length > 0, pass: passState });
  // GST-2515: a source with nothing else pending is not synced while its checkout has commits past the last synced commit.
  // A scoped convergence keeps last_commit by design, a hold that needs a person keeps its own reason, a writeback still
  // integrating is the source's own commit, and an open worktree refresh (but one that is importing) or fence hold names its own next step.
  const waiting = (settled[1] === 'nothing_pending' || settled[1] === 'held_by_design') && !gitPushHolds.length && !fenceHolds.length && (!worktreeRefresh || importing) && source.last_commit
    ? await commitsPastLastSync(engine, sourceId, source.last_commit) : null;
  const [state, stateReason]: [SyncStatusState, SyncStatusReason] = waiting ? ['resumable', 'commits_waiting'] : settled;
  const admission = await syncAdmissionStatus(engine, sourceId, source.incarnation,
    { stored: source.admission_stored, row_value: source.admission_row_value, set_at: source.admission_set_at, pinned: source.admission_pinned, destructive: source.admission_destructive });
  const passNext = passRow && passState && passState[1] === stateReason ? passStatusNext(sourceId, passState[1], passRow, resume, source.writeback_failed, interrupted, banked, withheld) : null;
  // GST-2843: while the pass is what keeps the source from converging, its step leads; a held page's decision stays in holds and human_reason.
  const passLeads = passNext !== null && liveJob === null && !moving && (!!human || (!refreshFix && actionable.length > 0));
  return { source_id: sourceId, last_commit: source.last_commit, last_sync_at: iso(source.last_sync_at), last_committed_at: iso(committed?.last_committed_at),
    automatic_sync: isSyncDisabledConfig(source.config) ? { enabled: false,
      why: `config.syncEnabled is false for ${sourceId}, so autopilot's per-source cycle, the freshness loop and gbrain sync --all skip it; only an explicit gbrain sync --source ${sourceId} syncs it, and commits wait until one runs.`,
      fix: { argv: ['gbrain', 'sources', 'set-sync', sourceId, 'on', '--dry-run'], consent: [], actor: 'user', requires_exclusive: false, verify,
        why: `Whether gbrain syncs a source automatically is the owner's setting; this preview writes nothing, and the same command without --dry-run turns it on.` } } : { enabled: true },
    live: holder ? { ...holder, job_id: holderJob, stalled: holderStalled(holder, lease?.db_now) } : null,
    interrupted: interrupted && passRow ? { pass_id: passRow.value.telemetry.pass_id, since: passRow.updated_at, holder: lease?.holder ?? null } : null, run_id: header?.runId ?? null,
    cursor: header ? { index: Number(header.index), total: Number(header.total), pinned_target: header.target ?? null, last_advance_at: p ? new Date(p.lastAt).toISOString() : null, done: !!header.done } : null,
    committed_last_10m: Number(committed?.n ?? 0), ...estimate, live_job_id: liveJob ?? holderJob, holds, ...(carriedHolds(records).length ? { carried: carriedHolds(records) } : {}), identity_downgrades: await withIdentityRemedies(engine, await listIdentityDowngrades(engine, [sourceId])), last_error: lastError, needs_human: (passLeads && passNext ? passNext.ask_user === true : !!human) || !!reviewWaiting,
    ...(human ? { human_reason: human.human_reason } : reviewWaiting ? { human_reason: reviewWaiting.human_reason } : {}), ...(identityReviews.length ? { identity_reviews: identityReviews } : {}), ...(heldDeletes ? { held_deletes: heldDeletes } : {}),
    needs_human_from: !human ? null : 'path' in human && 'held_since' in human ? { kind: 'hold', path: human.path, slug: human.slug, code: human.code } : { kind: 'last_error', code: human.code },
    resume_argv: resume, ...blockers, cursors: detail ? await liveCursors(engine, sourceId, source.incarnation, selected?.key ?? null, failures) : [],
    terminal_failures: terminal, connector_last_error: connectorLastError, git_push_holds: gitPushHolds, fence_holds: fenceHolds, worktree_refresh: worktreeRefresh, next: (passLeads && passNext ? passNext : next) ?? recovery_next ?? passNext ?? (stateReason === 'request_pending' && oldest.status === 'ok' && oldest.request ? { argv: ['gbrain', 'sync', ...resume], consent: [], actor: 'agent', requires_exclusive: false, verify,
      why: `Write request ${oldest.request.request_id} of this source is still ${oldest.request.state}${oldest.request.step ? ` (step ${oldest.request.step})` : ''}; a running owner finishes it on its own, and the next sync of this source drains it.` } satisfies Action
      : stateReason === 'commits_waiting' && importing ? refreshImports
      : stateReason === 'commits_waiting' ? { argv: ['gbrain', 'sync', ...resume], consent: [], actor: 'agent', requires_exclusive: false, verify,
      why: `The checkout's HEAD is ${waiting} commit(s) past the last synced commit ${source.last_commit?.slice(0, 12)}; this sync imports them.` } satisfies Action
      : stateReason === 'status_unknown' ? { argv: ['gbrain', 'sync', 'status', '--source', sourceId, '--json'], consent: [], actor: 'agent', requires_exclusive: false, verify,
      why: `The oldest-blocker or recovery probe did not answer within ${SYNC_STATUS_PROBE_MS / 1000} s, so this status does not know the state (it is not reported synced). Rerun it after a short wait; gbrain doctor --json checks the database if it keeps timing out.` } satisfies Action
      : gitPushHolds.find(hold => hold.conflict || hold.parked)?.fix ?? fenceHolds[0]?.fix ?? (worktreeRefresh?.liveness === 'unknown' ? worktreeRefresh.fix : null)),
    state, reason: stateReason,
    oldest_blocker: oldest, recovery, checkpoint_blockers_read: detail ? { status: 'read' } : notRead('checkpoint blocker list'),
    cursors_read: detail ? { status: 'read' } : notRead('live cursor'), terminal_failures_read: detail ? { status: 'read' } : notRead('terminal-failure summary'),
    convergence: passRow ? await passConvergence(engine, { sourceId, incarnation: source.incarnation, row: passRow, holds: records, admission, withheld })
      : detail ? await (await import('./sync-pass.ts')).statusConvergence(engine, sourceId) : null,
    convergence_read: passRow || detail ? { status: 'read' } : notRead('convergence shadow'),
    admission, landing: detail ? await (await import('./landing-gaps.ts')).readLandingGaps(engine, sourceId) : null,
    landing_read: detail ? { status: 'read' } : notRead('landing-gap') };
}

/**
 * #6712 PR 2: the state and its reason, from what this read saw; a probe that did not answer never yields `synced`.
 * GBRA-150: `blocked` means the source cannot advance without a person or an operator, the same meaning as a sync run's
 * drain outcome and a sync job's `blocked` progress. A run that stopped on a decision (`human`: the last error needs a
 * person) blocks; a file hold that waits on a person while the rest of the source keeps syncing (`heldForHuman`) does
 * not: it reads `synced` with reason `held_needs_human` (or whatever else is pending), and `needs_human`/`next` still
 * carry the decision.
 */
function statusState(s: { human: boolean; heldForHuman: boolean; oldest: SyncStatus['oldest_blocker']; recovery: SyncStatus['recovery']; liveJob: boolean; unfinished: boolean; lastError: boolean;
  actionable: boolean; holds: boolean; pass?: [SyncStatusState, SyncStatusReason] | null }): [SyncStatusState, SyncStatusReason] {
  if (s.human) return ['blocked', 'needs_human'];
  if (s.recovery.status === 'ok' && s.recovery.first?.blocked) return ['blocked', 'recovery_blocked'];
  if (s.oldest.status === 'ok' && s.oldest.request?.blocked_by?.intervention && s.oldest.request.state === 'queued') return ['blocked', 'head_blocked'];
  if (s.liveJob) return ['resumable', 'live_job'];
  if (s.unfinished) return ['resumable', 'cursor_unfinished'];
  if (s.lastError) return ['resumable', 'last_error'];
  // #6712 PR 4b: never `synced` while the newest pass is open or ended unconverged (a scoped convergence stays `synced`).
  if (s.pass && s.pass[0] !== 'synced') return s.pass;
  if (s.actionable) return ['resumable', 'holds_actionable'];
  if (s.recovery.status === 'ok' && s.recovery.count > 0) return ['resumable', 'recovery_pending'];
  if (s.oldest.status === 'ok' && s.oldest.request) return ['resumable', 'request_pending'];
  if (s.oldest.status !== 'ok' || s.recovery.status !== 'ok') return ['resumable', 'status_unknown'];
  if (s.pass) return s.pass;
  return ['synced', s.heldForHuman ? 'held_needs_human' : s.holds ? 'held_by_design' : 'nothing_pending'];
}

/**
 * GST-2515: how many commits the source's checkout on this host has past `lastCommit`; null when none, or when Git cannot say.
 * A company-brain source syncs to its approved revision, never to HEAD, so commits past it are not waiting.
 */
async function commitsPastLastSync(engine: BrainEngine, sourceId: string, lastCommit: string): Promise<number | null> {
  const [company] = await engine.executeRaw<{ id: string }>("SELECT id FROM sources WHERE id=$1 AND config->'company_brain' IS NOT NULL", [sourceId]);
  if (company) return null;
  const root = (await readCheckoutRoot(engine, sourceId).catch(() => undefined))?.root;
  const lag = root ? await readGitBehind(root, lastCommit).catch(() => null) : null;
  return lag?.commits ? lag.commits : null;
}

/** #6712 PR 2: the source's oldest unfinished request, read through the drain's own bounded head probe. */
async function oldestBlocker(engine: BrainEngine, sourceId: string): Promise<SyncStatus['oldest_blocker']> {
  const head = engineStallProbe(engine, sourceId).head!;
  try {
    const row = await Promise.race([head(), new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no answer within ${SYNC_STATUS_PROBE_MS} ms`)), SYNC_STATUS_PROBE_MS + 1_000).unref?.())]);
    if (!row) return { status: 'ok', request: null };
    return { status: 'ok', request: { request_id: row.write_request_id ?? row.request_id ?? '', state: row.head_state, phase: row.claim?.phase ?? null, step: row.claim?.step ?? null, lapsed: row.claim?.lapsed === true,
      blocked_by: row.blocked_by ? { predicate: row.blocked_by.predicate, state: row.blocked_by.state, intervention: row.blocked_by.intervention } : null } };
  } catch (error) {
    return { status: 'unknown', reason: error instanceof Error ? error.message : String(error) };
  }
}

/** #6712 PR 2: the source's requests holding a publication recovery record, bounded; it needs no cursor. */
async function recoveryProbe(engine: BrainEngine, sourceId: string): Promise<SyncStatus['recovery']> {
  try {
    const rows = await engine.executeRaw<{ n: number | string; request_id: string | null; slug: string | null; blocked: boolean | null }>(
      `SELECT (SELECT count(*) FROM persistence_requests WHERE source_id=$1 AND recovery IS NOT NULL) AS n, f.request_id::text AS request_id, f.slug,
         f.blocked_reason IN ('unexpected_staging_bytes','unexpected_file_bytes') AS blocked
       FROM (SELECT 1) one LEFT JOIN LATERAL (SELECT request_id, slug, blocked_reason FROM persistence_requests WHERE source_id=$1 AND recovery IS NOT NULL ORDER BY sequence LIMIT 1) f ON true`, [sourceId], { timeoutMs: SYNC_STATUS_PROBE_MS, signal: AbortSignal.timeout(SYNC_STATUS_PROBE_MS + 500) });
    const row = rows[0];
    const count = Number(row?.n ?? 0);
    return { status: 'ok', count, first: count && row?.request_id ? { request_id: row.request_id, slug: row.slug ?? '', blocked: row.blocked === true } : null };
  } catch (error) {
    return { status: 'unknown', reason: error instanceof Error ? error.message : String(error) };
  }
}

/** The recovery record's next step, as the terminal-failure summary names it (`classifyTerminal`'s recovery verdict). */
function recoveryAction(sourceId: string, first: { request_id: string; slug: string; blocked: boolean }): Action {
  return classifyTerminal({ request_id: first.request_id, source_id: sourceId, slug: first.slug, operation: 'submit_job', state: 'running', error_code: null, recovery: true,
    blocked_reason: first.blocked ? 'unexpected_file_bytes' : null, compacted: false })!.action;
}

/**
 * #6650: `checkpoint_blockers` of the cursor `readSyncStatus` would show for the source, without the rest of the status
 * (doctor's terminal-failure summary reuses them; it never recomputes the checkpoint's rule).
 */
export async function readCheckpointBlockers(engine: BrainEngine, sourceId: string): Promise<NonNullable<SyncStatus['checkpoint_blockers']>> {
  const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1 AND archived IS NOT TRUE', [sourceId]);
  if (!source) return [];
  const failures = (await readManagedSyncFailures(engine, [sourceId])).filter(failure => failure.code !== 'sync_incomplete');
  const selected = await cursorHeader(engine, sourceId, source.incarnation, failures[0]?.cursor_key ?? null);
  return (await checkpointBlockers(engine, selected?.header ?? null)).checkpoint_blockers;
}

/**
 * #6643: a cursor at its end whose checkpoint has not committed lists every receipt that would block that checkpoint now
 * (the checkpoint's own refusal names only the first), each marked when it is a knock-on; empty means the next sync commits it.
 */
async function checkpointBlockers(engine: BrainEngine, header: CursorHeader | null): Promise<{ checkpoint_blockers: Array<Omit<Awaited<ReturnType<typeof listIncompleteSyncReceipts>>[number], 'internal_id'> & { knock_on: boolean }> }> {
  const intent = header?.pending?.intent;
  if (!header || header.done || intent?.kind !== 'managed_sync_checkpoint' || !header.binding?.worktree_id) return { checkpoint_blockers: [] };
  const rows = await listIncompleteSyncReceipts(engine, header.binding.worktree_id, header.runId, intent.supersededRequests ?? [], intent.settled ?? null);
  const knockOns = new Set(rows.length ? (await engine.executeRaw<{ id: string }>(`SELECT id::text AS id FROM persistence_requests r
    WHERE r.id = ANY($1::text[]::uuid[]) AND ${syncKnockOnSql('r')}`, [rows.map(row => row.internal_id)])).map(row => row.id) : []);
  return { checkpoint_blockers: rows.map(({ internal_id, ...row }) => ({ ...row, recovery: row.recovery === true, knock_on: knockOns.has(internal_id) })) };
}

/** #6643: one managed-sync cursor of the source (the cursor key digests the writer principal, authority and options, so a source can have several). */
export interface SyncStatusCursor {
  key_prefix: string; run_id: string; index: number; total: number; done: boolean;
  /** The principal whose syncs select this cursor (with matching options). */
  writer: { kind: string; id: string } | null;
  pending: { request_id: string; kind: string | null; state: string | null } | null;
  updated_at: string;
  /** The cursor the top-level `cursor`, `run_id`, `last_error` and `next` describe (the one with the recorded failure, else the newest). */
  shown: boolean;
  /** The code of this cursor's recorded failure, if any. */
  last_error_code: string | null;
  resume_argv: string[];
}

async function liveCursors(engine: BrainEngine, sourceId: string, incarnation: string, shownKey: string | null, failures: Array<{ cursor_key: string; code: string }>): Promise<SyncStatusCursor[]> {
  const rows = await engine.executeRaw<{ fingerprint: string; header: CursorHeader & { authority?: { writer?: { principal?: { kind: string; id: string } } }; pending?: { requestId?: string; intent?: { kind?: string } } };
    updated_at: string; state: string | null }>(
    `SELECT c.fingerprint, c.completed_keys->0 AS header, to_char(c.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at, r.state
       FROM op_checkpoints c LEFT JOIN persistence_requests r ON r.source_id=$1 AND r.request_id::text=c.completed_keys->0->'pending'->>'requestId'
      WHERE c.op='managed-sync' AND c.completed_keys->0->>'sourceId'=$1 AND c.completed_keys->0->>'incarnation'=$2 ORDER BY c.updated_at DESC LIMIT 20`, [sourceId, incarnation]);
  return rows.map(row => ({ key_prefix: row.fingerprint.slice(0, 12), run_id: row.header.runId, index: Number(row.header.index), total: Number(row.header.total), done: !!row.header.done,
    writer: row.header.authority?.writer?.principal ?? null,
    pending: row.header.pending?.requestId ? { request_id: row.header.pending.requestId, kind: row.header.pending.intent?.kind ?? null, state: row.state } : null,
    updated_at: row.updated_at, shown: row.fingerprint === shownKey, last_error_code: failures.find(failure => failure.cursor_key === row.fingerprint)?.code ?? null,
    resume_argv: managedSyncResumeArgs({ sourceId, processingOptions: row.header.processingOptions, syncOptions: row.header.syncOptions }) }));
}

/** #6377: what the content-repair lane did to one held path during `unblock --apply`; codes, tiers and hashes only. */
export interface UnblockRepairOutcome {
  kind: RepairKind;
  /** `repaired` (the write committed, hold cleared or re-screened), `held` (the kind recorded why), `needs_human` (a person decides), `skipped` (not this run: owner, busy, moved, preview). */
  outcome: 'repaired' | 'held' | 'needs_human' | 'skipped';
  /** The kind's reason code for anything but `repaired`. */
  reason?: string;
  tier?: string;
  llm_usd?: number;
  /** The write's location-only receipt fields (mode, tier, classes, hashes, commit state); never content. */
  receipt?: Record<string, unknown>;
  /** The exact next step for this path. */
  next: Action;
}

export type UnblockApplied =
  | { path: string; slug: string | null; code: string; action: 'retry_when_clean' | 'retry'; detail: string }
  | { path: string; slug: string | null; code: string; action: 'repair'; detail: string; repair: UnblockRepairOutcome };

export interface UnblockOutcome {
  source_id: string;
  apply: boolean;
  /** Holds whose safe action ran (or, without --apply, would run). */
  applied: UnblockApplied[];
  /** Holds unblock leaves in place, each with why and the step that clears it. */
  refused: Array<{ path: string; slug: string | null; code: string; reason: string; needs_human: boolean; fix: Action }>;
  /** The sync to run after an apply (the cursor's stored options), or the first refusal's fix when nothing applied. */
  next: Action | null;
}

export interface UnblockOptions {
  apply: boolean;
  /** Today's refuse-only behaviour for repair-class holds. */
  noRepair?: boolean;
  /** Repairs keep to their free tiers. */
  noLlm?: boolean;
  /** The lane's paid allowance for this unblock (undefined: the kinds' own caps). */
  maxLlmUsd?: number;
  /** Replaces the registered repair kinds (tests pass stub specs). */
  registry?: readonly RepairKindSpec[];
}

/** The longest one `unblock --apply` spends repairing; the kinds stop `time_budget` past it and the next unblock resumes. */
export const UNBLOCK_REPAIR_BUDGET_MS = 120_000;

const quiet = { info() {}, warn() {}, error() {} };

/** Location-only fields of a kind's outcome detail (its prose `message` and the legacy commit step are printed, not stored). */
function receiptOf(detail: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!detail) return undefined;
  const { message: _message, commit_step: _step, why: _why, fix: _fix, ...rest } = detail;
  return Object.keys(rest).length ? rest : undefined;
}

/** The sha256 of a held file's uncommitted bytes, when they can be read. */
function workingHashOf(root: string, path: string): { workingHash?: string } {
  try { const bytes = readSyncFile(root, path); return bytes ? { workingHash: sha256(bytes) } : {}; } catch { return {}; }
}

/**
 * #6712 PR 2 (L4): before a `worktree_dirty` hold is called abandoned, its uncommitted bytes are read from the checkout
 * now; bytes that changed since the hold last looked are a live editor (`edited_at` refreshed, no attempt counted), so a
 * hold escalates only when nobody touched the edit for a day. Holds that would not escalate are not read, and a hold whose
 * bytes match the hash it already records costs no statement (#7339). Status, unblock and the soak sweep all look through this.
 */
export async function observeDirtyEditors(engine: BrainEngine, sourceId: string, incarnation: string, holds: GitHoldRecord[], now = Date.now()): Promise<GitHoldRecord[]> {
  const due = holds.filter(hold => hold.code === 'worktree_dirty' && classifySyncFault({ code: hold.code, ...holdEscalation(hold, now) }).needs_human);
  if (!due.length) return holds;
  const context = await resolveManagedSyncContext(engine, { sourceId, noPull: true }).catch(() => null);
  if (!context) return holds;
  const fresh = new Map<string, GitHoldRecord>();
  for (const hold of due) {
    const { workingHash } = workingHashOf(context.root, hold.path);
    const updated = workingHash === undefined || workingHash === hold.meta.working_hash ? null : await noteHoldEdit(engine, { sourceId, incarnation, path: hold.path, workingHash });
    if (updated) fresh.set(hold.path, updated);
  }
  return holds.map(hold => fresh.get(hold.path) ?? hold);
}

/**
 * Performs the safe action for every hold that has one. `retry_when_clean` (`worktree_dirty`): the file is re-screened only
 * when its working-tree bytes are committed at HEAD now; still-dirty files are refused `still_dirty`. `retry`
 * (`preparation_stalled`): scheduled for a re-screen. `repair` (#6377; a hold whose code `CONTENT_REPAIR_HOLD_KINDS` maps to
 * a lane kind, unless `noRepair`): the kind runs on exactly those paths as one bounded apply under its caps (each item bound
 * to the bytes the kind's plan read), each path reports `repaired | held | needs_human | skipped` with the
 * kind's receipt or reason, and repaired paths are scheduled for the re-screen. #6712 PR 2: an applied action that leaves
 * the hold standing (still dirty, a repair that held) counts one failed attempt on the hold. A hold whose attempts reached
 * `HOLD_ATTEMPTS_NEEDS_HUMAN` over `HOLD_ESCALATE_MS`, a `concurrent_write` hold, a repair-class hold whose stored state waits on a person, the
 * user's spend decision or the owner host, and a repair-class hold no lane kind clears yet are refused by name with their
 * fix. Idempotent: scheduling twice is one re-screen, a repaired file is `already_clean` on the next pass, and a preview
 * writes nothing.
 */
export async function unblockSync(engine: BrainEngine, sourceId: string, opts: UnblockOptions): Promise<UnblockOutcome> {
  const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1 AND archived IS NOT TRUE', [sourceId]);
  if (!source) throw Object.assign(new Error(`Source ${sourceId} does not exist.`), { code: 'not_found' });
  const holds = await observeDirtyEditors(engine, sourceId, source.incarnation,
    ((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? []).filter(hold => hold.incarnation === source.incarnation));
  const [failed] = (await readManagedSyncFailures(engine, [sourceId])).filter(failure => failure.code !== 'sync_incomplete');
  const header = (await cursorHeader(engine, sourceId, source.incarnation, failed?.cursor_key ?? null))?.header;
  const passRow = header ? null : await readPassRow(engine, sourceId, source.incarnation);
  const resume = passRow ? passResumeArgs(sourceId, passRow) : managedSyncResumeArgs({ sourceId, processingOptions: header?.processingOptions, syncOptions: header?.syncOptions });
  const context = holds.length ? await resolveManagedSyncContext(engine, { sourceId, noPull: true }).catch(() => null) : null;
  const settledOrphans = context
    ? await findSettledOrphanHolds(engine, sourceId, context, holds).catch(() => new Set<string>()) // silent-read-ok: fail closed — orphan screen error keeps holds intact for unblock
    : new Set<string>();
  const auto = await fenceAutoRepairFor(engine, holds);
  const applied: UnblockOutcome['applied'] = [], refused: UnblockOutcome['refused'] = [];
  const repairs = new Map<RepairKind, GitHoldRecord[]>();
  const verify = { argv: ['gbrain', 'sync', 'status', '--source', sourceId, '--json'] };
  const unblockApply: Action = { argv: ['gbrain', 'sync', 'unblock', '--source', sourceId, '--apply', '--json'], consent: [], actor: 'agent', requires_exclusive: false, verify,
    why: 'Runs the lane kind on this path as a hash-bound apply under the fences.repair caps and schedules the re-screen.' };
  for (const hold of holds) {
    if (settledOrphans.has(hold.path)) {
      applied.push({ path: hold.path, slug: hold.slug, code: hold.code, action: 'retry', detail: 'page is deleted and file is gone from HEAD and working tree; scheduled for a re-screen' });
      continue;
    }
    const status = holdStatus(hold, auto);
    const refuse = (reason: string) => refused.push({ path: hold.path, slug: hold.slug, code: hold.code, reason, needs_human: status.needs_human, fix: status.fix });
    if (status.needs_human && hold.code !== 'worktree_dirty') { refuse(status.human_reason ?? 'needs a person'); continue; }
    if (hold.code === 'worktree_dirty') {
      const committed = context ? headCommittedBytes(context, hold.path) : null;
      if (!committed && status.needs_human) { refuse(status.human_reason ?? 'needs a person'); continue; }
      if (!committed) {
        refuse(context ? 'still_dirty: the working-tree bytes are not committed at HEAD yet' : 'checkout_unreadable: the source checkout could not be resolved');
        if (opts.apply && context) await recordHoldAttempt(engine, { sourceId, incarnation: source.incarnation, path: hold.path, code: hold.code, ...workingHashOf(context.root, hold.path) });
        continue;
      }
      applied.push({ path: hold.path, slug: hold.slug, code: hold.code, action: 'retry_when_clean', detail: `committed at HEAD as blob ${committed.oid.slice(0, 12)}; scheduled for a re-screen` });
      continue;
    }
    if (outOfAttemptsHold(hold.code)) {
      applied.push({ path: hold.path, slug: hold.slug, code: hold.code, action: 'retry', detail: `attempt ${(hold.meta.attempts ?? 1) + 1} of ${HOLD_ATTEMPTS_NEEDS_HUMAN}; scheduled for a re-screen` });
      continue;
    }
    const disposition: ContentHoldDisposition = opts.noRepair ? { action: 'unsupported' } : contentHoldDisposition(hold, auto);
    if (disposition.action === 'listed') { refuse(`${disposition.state}: ${disposition.reason}; the content-repair lane will not retry it until the file changes`); continue; }
    if (disposition.action === 'unsupported') { refuse(`${status.safe_actions[0]}: not something unblock performs; run the fix it names`); continue; }
    repairs.set(disposition.kind, [...(repairs.get(disposition.kind) ?? []), hold]);
    if (!opts.apply) {
      applied.push({ path: hold.path, slug: hold.slug, code: hold.code, action: 'repair', detail: `would run gbrain repair ${disposition.kind} on this path under the fences.repair caps; --apply repairs it and schedules the re-screen`,
        repair: { kind: disposition.kind, outcome: 'skipped', reason: 'preview', next: unblockApply } });
    }
  }
  const retry = applied.filter(entry => entry.action !== 'repair').map(entry => entry.path);
  if (opts.apply && repairs.size) {
    const kinds = CONTENT_REPAIR_KINDS.filter(kind => repairs.has(kind));
    const paths = [...repairs.values()].flat().map(hold => hold.path);
    const startedAt = Date.now();
    const lane = await runContentLane(engine, await resolveRepairScope(engine, sourceId), { apply: true, kinds, only: paths, noLlm: opts.noLlm, maxLlmUsd: opts.maxLlmUsd,
      deadline: Date.now() + UNBLOCK_REPAIR_BUDGET_MS, sourceFlag: sourceId, logger: quiet, ...(opts.registry ? { registry: opts.registry } : {}) });
    const after = new Map((((await readGitSourceHolds(engine, { sourceIds: [sourceId] }))[0]?.holds ?? [])).map(hold => [hold.path, hold]));
    const syncNext: Action = { argv: ['gbrain', 'sync', ...resume], consent: [], actor: 'agent', requires_exclusive: false, verify, why: 'Re-imports the repaired file and clears or re-screens its hold.' };
    for (const [kind, records] of repairs) {
      const result: RepairResult | undefined = lane.results.find(r => r.kind === kind);
      const stop = lane.stopped.find(s => s.kind === kind);
      for (const hold of records) {
        const item = result?.outcome_items?.find(o => o.detail?.path === hold.path || (hold.slug !== null && o.item === `${sourceId}:${hold.slug}`));
        const current = after.get(hold.path) ?? hold;
        const fix = gitHoldFix(current, auto);
        // A path the kind planned reports its own outcome; one it kept out of the plan recorded why on the hold (its state decides), or was never reached.
        const state = item?.outcome === 'repaired' ? null : contentHoldDisposition(current, auto);
        const recorded = current.meta.fence_repair && Date.parse(current.meta.fence_repair.at) >= startedAt ? current.meta.fence_repair.reason : undefined;
        const outcome: UnblockRepairOutcome['outcome'] = item?.outcome === 'repaired' ? 'repaired'
          : state?.action === 'listed' ? (state.state === 'needs_human' ? 'needs_human' : 'held')
            : item ? (item.outcome === 'held' ? 'held' : 'skipped') : recorded ? 'held' : 'skipped';
        const reason = outcome === 'repaired' ? undefined : state?.action === 'listed' ? state.reason : item ? item.reason : recorded ?? stop?.reason ?? 'not_planned';
        const detail = item?.detail as Record<string, unknown> | undefined;
        const message = typeof detail?.message === 'string' ? detail.message : undefined;
        const llmUsd = item?.llm_usd;
        if (outcome === 'repaired') retry.push(hold.path);
        else if (outcome === 'held') await recordHoldAttempt(engine, { sourceId, incarnation: source.incarnation, path: hold.path, code: hold.code });
        applied.push({ path: hold.path, slug: hold.slug, code: hold.code, action: 'repair',
          detail: outcome === 'repaired' ? `repaired by gbrain repair ${kind}${typeof detail?.tier === 'string' ? ` (${detail.tier})` : ''}; scheduled for a re-screen`
            : `${outcome} (${reason})${message ? `: ${message}` : !item && stop ? `: ${stop.message}` : ''}`,
          repair: { kind, outcome, ...(reason ? { reason } : {}), ...(typeof detail?.tier === 'string' ? { tier: detail.tier } : {}), ...(llmUsd !== undefined ? { llm_usd: llmUsd } : {}),
            ...(receiptOf(detail) ? { receipt: receiptOf(detail) } : {}), next: outcome === 'repaired' ? syncNext : outcome === 'skipped' && (!item || stop) ? unblockApply : fix } });
      }
    }
  }
  if (opts.apply && retry.length) await requestGitHoldRetry(engine, sourceId, source.incarnation, retry);
  const repaired = applied.filter(entry => entry.action === 'repair' && entry.repair.outcome === 'repaired').length;
  const next: Action | null = applied.length
    ? opts.apply
      ? retry.length
        ? { argv: ['gbrain', 'sync', ...resume], consent: [], actor: 'agent', requires_exclusive: false, verify,
          why: `${retry.length} held file(s) are scheduled for a re-screen${repaired ? ` (${repaired} repaired by the content-repair lane, each with its receipt above)` : ''}; the sync imports each one that now passes and holds again what still fails, without blocking the rest.` }
        : (applied.find((entry): entry is Extract<UnblockApplied, { action: 'repair' }> => entry.action === 'repair')?.repair.next ?? refused[0]?.fix ?? null)
      : { argv: ['gbrain', 'sync', 'unblock', '--source', sourceId, '--apply', '--json'], consent: [], actor: 'agent', requires_exclusive: false, verify,
        why: `${applied.length} held file(s) would be ${repairs.size ? 'repaired or ' : ''}scheduled for a re-screen; nothing was written. --apply ${repairs.size ? 'runs the hash-bound repairs under the fences.repair caps, ' : ''}schedules the re-screens and prints the sync to run.` }
    : refused[0]?.fix ?? null;
  return { source_id: sourceId, apply: opts.apply, applied, refused, next };
}
