import { parseSubmissionAuthority, type SubmissionAuthority } from './submission-authority.ts';
import { parseSpendAuthorization, type JobSpendContext, type SpendAuthorization } from './spend-record.ts';
import type { MadeFrom } from '../cycle/dream-visibility.ts';
import type { DoomLoopConfigSnapshot, DoomLoopDiagnostic } from './doom-loop.ts';
/**
 * Minions — BullMQ-inspired Postgres-native job queue for GBrain.
 *
 * Usage:
 *   const queue = new MinionQueue(engine);
 *   const job = await queue.add('sync', { full: true });
 *
 *   const worker = new MinionWorker(engine);
 *   worker.register('sync', async (job) => {
 *     await runSync(engine, job.data);
 *     return { pages_synced: 42 };
 *   });
 *   await worker.start();
 */

// --- Status & Type Unions ---

export type MinionJobStatus =
  | 'waiting'
  | 'active'
  | 'completed'
  | 'failed'
  | 'delayed'
  | 'dead'
  | 'cancelled'
  | 'waiting-children'
  | 'paused';

export type BackoffType = 'fixed' | 'exponential';

export type ChildFailPolicy = 'fail_parent' | 'remove_dep' | 'ignore' | 'continue';

// --- Job Record ---

export interface MinionJob {
  id: number;
  name: string;
  queue: string;
  status: MinionJobStatus;
  priority: number;
  data: Record<string, unknown>;
  /** Internal authority column; never accepted from job data or remote options. */
  submission_authority?: SubmissionAuthority | null;
  /** Submit-time spend authorization (spend-authorization.ts); never read from job data. */
  spend_authorization?: SpendAuthorization | null;
  /** The column holds a value the strict parser rejects; the worker refuses to run the job. */
  spend_authorization_invalid?: true;

  // Retry
  max_attempts: number;
  attempts_made: number;
  attempts_started: number;
  backoff_type: BackoffType;
  backoff_delay: number;
  backoff_jitter: number;

  // Stall detection
  stalled_counter: number;
  max_stalled: number;
  lock_token: string | null;
  lock_until: Date | null;

  // Scheduling
  delay_until: Date | null;

  // Dependencies
  parent_job_id: number | null;
  on_child_fail: ChildFailPolicy;

  // Token accounting
  tokens_input: number;
  tokens_output: number;
  tokens_cache_read: number;

  // v7: subagent + parity
  depth: number;
  max_children: number | null;
  timeout_ms: number | null;
  timeout_at: Date | null;
  /** Per-job lock lease (ms, #4145). NULL = worker-global lockDuration default. */
  lock_duration_ms: number | null;
  remove_on_complete: boolean;
  remove_on_fail: boolean;
  idempotency_key: string | null;
  /** Private dream-inline queue owner job, when this job is owned by an inline parent. */
  private_queue_owner_job_id: number | null;
  /** Private dream-inline queue owner token; random per phase run. */
  private_queue_owner_token: string | null;
  /** Renewable private-queue lease. Startup recovery may cancel only after this expires. */
  private_queue_lease_until: Date | null;

  // v12: scheduler polish — quiet-hours gate + deterministic stagger
  quiet_hours: Record<string, unknown> | null;
  stagger_key: string | null;

  // Results
  result: Record<string, unknown> | null;
  progress: unknown | null;
  error_text: string | null;
  stacktrace: string[];

  // Timestamps
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  updated_at: Date;

  /** Submission metadata, NOT a DB column: set only by MinionQueue.add()
   *  when it returned an EXISTING row instead of inserting (idempotency
   *  fast-path, backpressure cap-hit, or the ON CONFLICT zero-row fallback).
   *  rowToMinionJob never sets it; absent on fresh inserts and on rows read
   *  back later. Surfaces in `jobs submit`'s JSON output — intended and
   *  additive, so scripts can tell a real dispatch from a coalesce. */
  coalesced?: boolean;
}

// --- Input Types ---

export interface MinionJobInput {
  name: string;
  data?: Record<string, unknown>;
  queue?: string;
  priority?: number;
  max_attempts?: number;
  backoff_type?: BackoffType;
  backoff_delay?: number;
  backoff_jitter?: number;
  /**
   * Per-job override for how many stall windows are tolerated before the
   * queue dead-letters the job. When omitted, the schema column DEFAULT
   * applies (bumped 1 → 3 in v0.14, now 5 as of v0.13.1's audit). Clamped
   * to [1, 100] on insert. For long-running handlers (LLM loops etc.) that
   * should survive a worker kill mid-run, set max_stalled: 3+.
   */
  max_stalled?: number;
  delay?: number; // ms delay before eligible
  parent_job_id?: number;
  on_child_fail?: ChildFailPolicy;

  // v7: subagent + parity
  /** Cap on live (non-terminal) children of THIS job. NULL/undefined = unlimited. */
  max_children?: number;
  /** Wall-clock per-job deadline in ms. Set on claim → timeout_at. Terminal on expire (no retry). */
  timeout_ms?: number;
  /** Per-job lock lease in ms (#4145). Clamped to [5s,1h]; NULL/undefined → handler map, then worker default. INSERT-only: an idempotency-key re-submit never mutates the first submitter's lease. */
  lock_duration_ms?: number;
  /** DELETE row on successful completion (after token rollup + child_done insert). */
  remove_on_complete?: boolean;
  /** DELETE row on terminal failure (after parent failure hook). */
  remove_on_fail?: boolean;
  /** Override the queue's maxSpawnDepth for THIS submission only. */
  max_spawn_depth?: number;
  /** Global dedup key. Same key returns the existing job, no second row created. */
  idempotency_key?: string;
  /**
   * Internal: owner metadata for parent-owned `dream-inline-*` queues. Used by
   * startup recovery to distinguish crashed owners from live private queues.
   */
  private_queue_owner_job_id?: number | null;
  private_queue_owner_token?: string | null;
  private_queue_lease_ms?: number | null;
  /** Submission backpressure: cap waiting jobs with this name before inserting
   *  a new row. Scope is (name, queue, source), where source reads
   *  data.sourceId ?? data.source_id; a submission with NO source key counts
   *  ALL rows for (name, queue) — the NULL-as-wildcard arm is intentional and
   *  relied on by existing rate-cap callers. For single-flight semantics see
   *  maxPending (exact scoping, counts in-flight work too). */
  maxWaiting?: number;
  /** Submission single-flight: cap PENDING jobs — waiting rows plus LIVE-LOCK
   *  active rows (status='active' AND lock_until > now()) — for this
   *  (name, queue, source) scope before inserting a new row. Expired-lock
   *  actives belong to a dead/blocked worker and never count, so a wedged
   *  worker cannot suppress dispatch (new waiting rows keep feeding the
   *  waitingClaimable>0 wedge detectors); dead/cancelled/completed never
   *  count either. Cap-hit returns the most-recent waiting row, else the
   *  most-recent live-lock active row, stamped `coalesced: true`. Scope is
   *  EXACT (unlike maxWaiting): COALESCE(data.sourceId, data.source_id)
   *  compared with IS NOT DISTINCT FROM — a NULL-source submission matches
   *  only NULL-source rows, never a wildcard. If both maxPending and
   *  maxWaiting are supplied, both guards apply; maxPending is checked
   *  first. Internal option (autopilot dispatch single-flight); not exposed
   *  as a public submit flag yet — semantics exclude delayed/paused/
   *  waiting-children rows deliberately. */
  maxPending?: number;
  /**
   * Admission param-coalescing override. When unset, the per-name default
   * (admission.ts PARAM_COALESCE_DEFAULT, config-overridable via
   * minions.coalesce_params.<name>) applies — on for 'subagent'. When
   * active, a parentless submit whose payload hash (sha256 of
   * stable-stringified data, __owner_client_id INCLUDED so owner lanes never
   * cross) matches a WAITING row for the same (name, queue) returns that row
   * with `coalesced: true` instead of inserting a duplicate. Parented
   * submits never coalesce regardless of this flag.
   */
  coalesce_params?: boolean;

  // v12: scheduler polish
  /**
   * Quiet-hours window evaluated at claim time. Jobs whose current wall-clock
   * falls inside the window are deferred (delay +15m) or skipped per policy.
   * Example: `{start:22,end:7,tz:"America/Los_Angeles",policy:"defer"}`.
   */
  quiet_hours?: { start: number; end: number; tz: string; policy?: 'skip' | 'defer' };
  /**
   * Deterministic stagger key. When multiple jobs share a key (same cron fire),
   * their claim order is decorrelated by hash-based minute-offset. Optional.
   */
  stagger_key?: string;
}

/** Constructor options for MinionQueue (v7). */
export interface MinionQueueOpts {
  /** Max parent→child→grandchild depth. Default 5. Enforced on add() with parent_job_id. */
  maxSpawnDepth?: number;
  /** Max attachment size in bytes. Default 5 MiB. */
  maxAttachmentBytes?: number;
}

export interface MinionWorkerOpts {
  queue?: string;
  /** #7242: called (never awaited, errors swallowed) after each job this worker ran settles; terminal-hook.ts re-reads the row. */
  onJobSettled?: (job: MinionJob) => void;
  concurrency?: number; // default 1
  lockDuration?: number; // ms, default 30000
  stalledInterval?: number; // ms, default 30000
  maxStalledCount?: number; // default 1
  pollInterval?: number; // ms, default 5000 (for PGLite fallback)
  /** RSS threshold in MB. When exceeded, worker triggers graceful shutdown
   *  so a supervisor can respawn it. 0 or undefined = disabled. */
  maxRssMb?: number;
  /** Optional injection point for RSS readback. Defaults to
   *  `() => process.memoryUsage().rss`. Tests inject deterministic sequences. */
  getRss?: () => number;
  /** Periodic RSS check interval in ms, default 60000. Catches the freeze
   *  case where all concurrency slots are wedged with zero job completions
   *  so the per-job check never fires. */
  rssCheckInterval?: number;
  /** Self-health-check interval in ms. 0 = disabled. Default: 60000 (1 minute).
   *  Automatically disabled when running under a supervisor (GBRAIN_SUPERVISED=1).
   *  Provides DB liveness probes and stall detection for bare `gbrain jobs work`
   *  deployments managed by external process managers (systemd, Docker, cron). */
  healthCheckInterval?: number;
  /** Stall detection: ms of continuous idle (waiting>0, inFlight=0, no completions)
   *  before emitting the first warning. Default: 300000 (5 minutes). */
  stallWarnAfterMs?: number;
  /** Stall detection: ms of continuous idle before emitting `'unhealthy'` with
   *  reason='stalled'. Default: 600000 (10 minutes). Must be > stallWarnAfterMs. */
  stallExitAfterMs?: number;
  /** DB liveness probe: number of consecutive failed `SELECT 1` probes before
   *  emitting `'unhealthy'` with reason='db_dead'. Default: 3. */
  dbFailExitAfter?: number;
  /** Per-probe wall-clock timeout in ms. A `SELECT 1` that hangs longer than
   *  this counts as a failure (fed into dbFailExitAfter). Without this, a
   *  hung probe would wedge the recursive setTimeout chain forever and
   *  silently disable the health monitor. Default: 10000 (10 seconds). */
  dbProbeTimeoutMs?: number;
  /** issue #5: 'process' runs each claimed job in a SIGKILL-able child
   *  process (blast radius = 1 job). Default 'inline' (today's behavior).
   *  Requires childCliInvocation; the CLI layer resolves + validates it. */
  jobIsolation?: 'inline' | 'process';
  /** How to invoke the gbrain CLI for job children (resolved fail-fast at
   *  worker startup by the CLI layer; structurally ChildCliInvocation from
   *  job-isolation.ts — kept inline here to avoid an import cycle). */
  childCliInvocation?: { cmd: string; argsPrefix: string[] } | null;
  /** tini path for wrapping job children ('' = absent, direct spawn). */
  childTiniPath?: string;
  /** #7242: job names that count against the long-job lane. Default: lanes.ts DEFAULT_LONG_JOB_NAMES. */
  longJobNames?: readonly string[];
  /** #7242: slots kept free of long jobs when concurrency >= 2 (at least one slot still takes long jobs). Default 1; 0 disables. */
  shortJobReservedSlots?: number;
  /** GST-2529: how long a watchdog-marked job waits before this worker stops claiming to drain and run it alone. Default 60000.
   *  The worker looks for such a job at most every 5 s and otherwise claims in plain priority order. */
  watchdogSuspectWaitMs?: number;
  /** Claim only this job and its descendants (#12400): an in-process worker started for one job never runs the rest of the queue. */
  onlyJobTree?: number;
}

// --- Job Context (passed to handlers) ---

export interface MinionJobContext {
  id: number;
  name: string;
  data: Record<string, unknown>;
  /** Internal authority column; never accepted from job data or remote options. */
  submission_authority?: SubmissionAuthority | null;
  /** Set by runWithJobSpend for a spend-authorized job: its group record and meter key. */
  spend?: JobSpendContext;
  attempts_made: number;
  /** The job row's idempotency key (null when it was queued without one); ingest_capture records an applied capture under it (GST-1856). */
  idempotency_key: string | null;
  /** AbortSignal for cooperative cancellation (fires on timeout, cancel, pause, or lock loss). */
  signal: AbortSignal;
  /** Absolute wall-clock deadline (epoch ms) from the claim-time `timeout_at` stamp,
   *  or null when the job has no per-job timeout. This is the DB's ground truth —
   *  the same instant handleTimeouts() dead-letters against — so handlers that
   *  spawn bounded sub-work (e.g. autopilot-cycle's subagent phases) can budget
   *  from the REMAINING time instead of a fixed constant that may exceed it. */
  deadlineAtMs: number | null;
  /** AbortSignal that fires only on worker process SIGTERM/SIGINT. Handlers sensitive
   *  to deploy restarts (e.g. the shell handler, which must run a SIGTERM → 5s → SIGKILL
   *  sequence on its child) listen to this in addition to `signal`. Most handlers can
   *  ignore it — workers give them the full 30s cleanup race to finish naturally. */
  shutdownSignal: AbortSignal;
  /** Set in an isolated job child, where every stop arrives as the same SIGTERM: whether the worker itself is stopping. */
  workerStopping?: () => boolean;
  /** Update structured progress (not just 0-100). */
  updateProgress(progress: unknown): Promise<void>;
  /** Accumulate token usage for this job. */
  updateTokens(tokens: TokenUpdate): Promise<void>;
  /** Append a log message or transcript entry to the job's stacktrace array. */
  log(message: string | TranscriptEntry): Promise<void>;
  /** Check if the lock is still held (for long-running jobs). */
  isActive(): Promise<boolean>;
  /** Read unread inbox messages (marks as read). */
  readInbox(): Promise<InboxMessage[]>;
}

export type MinionHandler = (job: MinionJobContext) => Promise<unknown>;

// --- Inbox Message ---

export interface InboxMessage {
  id: number;
  job_id: number;
  sender: string;
  payload: unknown;
  sent_at: Date;
  read_at: Date | null;
}

export function rowToInboxMessage(row: Record<string, unknown>): InboxMessage {
  return {
    id: row.id as number,
    job_id: row.job_id as number,
    sender: row.sender as string,
    payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload,
    sent_at: new Date(row.sent_at as string),
    read_at: row.read_at ? new Date(row.read_at as string) : null,
  };
}

// --- Child-done inbox message (auto-posted on every terminal transition) ---

/**
 * Posted into the parent's inbox when a child reaches a terminal state.
 *
 * Pre-v0.15: only success paths (completeJob) emitted this. Failed/dead/
 * cancelled children produced no payload, which stranded aggregator-style
 * parents that needed to wait for N children regardless of outcome.
 *
 * v0.15: failJob, cancelJob, and handleTimeouts also emit child_done with
 * the appropriate `outcome`, so the aggregator handler can count "N children
 * resolved" without worrying about which rail each one took.
 *
 * Backwards compatible: old ChildDoneMessage consumers only read child_id,
 * job_name, and result (non-null on success). Outcome and error are additive.
 */
export type ChildOutcome = 'complete' | 'failed' | 'dead' | 'cancelled' | 'timeout';

export interface ChildDoneMessage {
  type: 'child_done';
  child_id: number;
  job_name: string;
  result: unknown;
  /**
   * Terminal outcome. When absent (from a pre-v0.15 writer that didn't set
   * it), consumers should treat the message as 'complete' — the legacy writer
   * only emitted on success paths.
   */
  outcome?: ChildOutcome;
  /** Set when outcome !== 'complete'. Mirrors minion_jobs.error_text. */
  error?: string | null;
}

// --- Attachments (v7) ---

/** Caller-supplied attachment payload. content is base64-encoded bytes. */
export interface AttachmentInput {
  filename: string;
  content_type: string;
  /** Base64-encoded file bytes. Validated server-side. */
  content_base64: string;
}

/** Persisted attachment row (without inline bytes; use getAttachment to fetch). */
export interface Attachment {
  id: number;
  job_id: number;
  filename: string;
  content_type: string;
  storage_uri: string | null;
  size_bytes: number;
  sha256: string;
  created_at: Date;
}

export function rowToAttachment(row: Record<string, unknown>): Attachment {
  return {
    id: row.id as number,
    job_id: row.job_id as number,
    filename: row.filename as string,
    content_type: row.content_type as string,
    storage_uri: (row.storage_uri as string) || null,
    size_bytes: row.size_bytes as number,
    sha256: row.sha256 as string,
    created_at: new Date(row.created_at as string),
  };
}

// --- Token Update ---

export interface TokenUpdate {
  input?: number;
  output?: number;
  cache_read?: number;
}

// --- Structured Progress (convention, not enforced) ---

export interface AgentProgress {
  step: number;
  total: number;
  message: string;
  tokens_in: number;
  tokens_out: number;
  last_tool: string;
  started_at: string;
}

// --- Transcript Entry ---

export type TranscriptEntry =
  | { type: 'log'; message: string; ts: string }
  | { type: 'tool_call'; tool: string; args_size: number; result_size: number; ts: string }
  | { type: 'llm_turn'; model: string; tokens_in: number; tokens_out: number; ts: string }
  | { type: 'error'; message: string; stack?: string; ts: string };

// --- Abort-reason literals (single source of truth) ---
//
// Per-job abort sites construct `new Error(REASON)`; classification sites
// (worker.ts INFRASTRUCTURE_ABORT_REASONS, child-job-runner.ts
// PER_JOB_ABORT_REASONS) match on the message. Deriving both sets from these
// constants keeps a rename at an abort site from silently flipping child
// classification (maintainability review).

/** Infrastructure faults: released, no attempt burned; stall sweeper requeues. */
export const ABORT_REASON_LOCK_RENEWAL_FAILED = 'lock-renewal-failed';
export const ABORT_REASON_LOCK_LOST = 'lock-lost';
/** Job-targeted aborts: keep their existing attempt semantics. */
export const ABORT_REASON_TIMEOUT = 'timeout';

// --- Errors ---

export { JobDeferredError, UnrecoverableError } from './errors.ts';

// --- Row Mapping ---

function spendAuthorizationFields(raw: unknown): Pick<MinionJob, 'spend_authorization' | 'spend_authorization_invalid'> {
  try { return { spend_authorization: parseSpendAuthorization(raw) }; }
  catch { return { spend_authorization: null, spend_authorization_invalid: true }; }
}

export function rowToMinionJob(row: Record<string, unknown>): MinionJob {
  return {
    id: row.id as number,
    name: row.name as string,
    queue: row.queue as string,
    status: row.status as MinionJobStatus,
    priority: row.priority as number,
    submission_authority: parseSubmissionAuthority(row.submission_authority),
    ...spendAuthorizationFields(row.spend_authorization),
    data: (typeof row.data === 'string' ? JSON.parse(row.data) : row.data ?? {}) as Record<string, unknown>,
    max_attempts: row.max_attempts as number,
    attempts_made: row.attempts_made as number,
    attempts_started: row.attempts_started as number,
    backoff_type: row.backoff_type as BackoffType,
    backoff_delay: row.backoff_delay as number,
    backoff_jitter: row.backoff_jitter as number,
    stalled_counter: row.stalled_counter as number,
    max_stalled: row.max_stalled as number,
    lock_token: (row.lock_token as string) || null,
    lock_until: row.lock_until ? new Date(row.lock_until as string) : null,
    delay_until: row.delay_until ? new Date(row.delay_until as string) : null,
    parent_job_id: (row.parent_job_id as number | null) ?? null,
    on_child_fail: row.on_child_fail as ChildFailPolicy,
    tokens_input: (row.tokens_input as number) ?? 0,
    tokens_output: (row.tokens_output as number) ?? 0,
    tokens_cache_read: (row.tokens_cache_read as number) ?? 0,
    depth: (row.depth as number) ?? 0,
    max_children: (row.max_children as number) ?? null,
    timeout_ms: (row.timeout_ms as number) ?? null,
    lock_duration_ms: (row.lock_duration_ms as number) ?? null,
    timeout_at: row.timeout_at ? new Date(row.timeout_at as string) : null,
    remove_on_complete: row.remove_on_complete === true,
    remove_on_fail: row.remove_on_fail === true,
    idempotency_key: (row.idempotency_key as string) || null,
    private_queue_owner_job_id: (row.private_queue_owner_job_id as number | null) ?? null,
    private_queue_owner_token: (row.private_queue_owner_token as string) || null,
    private_queue_lease_until: row.private_queue_lease_until ? new Date(row.private_queue_lease_until as string) : null,
    quiet_hours: row.quiet_hours ? (typeof row.quiet_hours === 'string' ? JSON.parse(row.quiet_hours) : row.quiet_hours) as Record<string, unknown> : null,
    stagger_key: (row.stagger_key as string) || null,
    result: row.result ? (typeof row.result === 'string' ? JSON.parse(row.result) : row.result) as Record<string, unknown> : null,
    progress: row.progress ? (typeof row.progress === 'string' ? JSON.parse(row.progress) : row.progress) : null,
    error_text: (row.error_text as string) || null,
    stacktrace: row.stacktrace ? (typeof row.stacktrace === 'string' ? JSON.parse(row.stacktrace) : row.stacktrace) as string[] : [],
    created_at: new Date(row.created_at as string),
    started_at: row.started_at ? new Date(row.started_at as string) : null,
    finished_at: row.finished_at ? new Date(row.finished_at as string) : null,
    updated_at: new Date(row.updated_at as string),
  };
}

// ---------------------------------------------------------------------------
// Subagent runtime (v0.15+)
// ---------------------------------------------------------------------------

/**
 * Input payload for the 'subagent' handler. Shape is intentionally narrow —
 * tool registry and provider config resolve via handler-side defaults + env,
 * not per-job data, so restart/replay uses the same behavior.
 */
/** GBRA-60: the transcript a dream synthesis child's pages are verified against, and the stamp they carry. */
export interface DreamOutputSpec {
  /** The transcript path (or conversation-page URI) the cycle discovered; stamped as `raw_source`. */
  raw_source: string;
  /** sha256 of the transcript content the cycle discovered; a child that reads other bytes does not verify. */
  transcript_hash: string;
  /** The cycle date the prompt gave as today (`dream_cycle_date`, the verify `checkedAt`). */
  cycle_date: string;
  /** `dream.synthesize.quote_verify`; false stamps without verifying. */
  quote_verify: boolean;
  /** #4618: the capturing seat. */
  seat?: string;
}

export interface SubagentHandlerData {
  /** Top-level user turn kicking off the loop. */
  prompt: string;
  /** Optional subagent definition path (skills/subagents/*.md or plugin). */
  subagent_def?: string;
  /** Anthropic model id. Defaults to sonnet at handler resolution time. */
  model?: string;
  /** Max assistant turns before the loop fails with stop_reason='max_turns'. */
  max_turns?: number;
  /**
   * Per-turn max output tokens (#2778). Resolution: this field →
   * `agent.max_output_tokens` config → 8192 default. The pre-#2778
   * hardcoded 4096 made pages >~12KB unwritable via put_page.
   */
  max_tokens?: number;
  /**
   * Whitelist of tool names the agent may call. MUST be a subset of the
   * derived registry names — invalid entries are rejected at tool-dispatch
   * time, not silently ignored. Empty array = no tools.
   */
  allowed_tools?: string[];
  /** System prompt override. When omitted, the handler builds one. */
  system?: string;
  /** Template variables for subagent_def. Arbitrary JSON-serializable. */
  input_vars?: Record<string, unknown>;
  /**
   * Connected-gbrains brain id (v0.19+, PR 0 plumbing only).
   *
   * CURRENT BEHAVIOR: stamped onto every tool-call's `OperationContext.
   * brainId` but NOT yet used to select an engine at dispatch time.
   * `gbrain agent run` does not yet accept a `--brain` flag that would
   * populate this field — all subagent jobs submitted by the CLI today
   * default to the host engine. The field + handler acceptance exist so
   * PR 1 can add the registry lookup + CLI flag in a single commit.
   *
   * FUTURE (PR 1): setting `brain_id: "yc-media"` at job submission will
   * cause every tool call from the subagent to run against the yc-media
   * engine via BrainRegistry.getBrain() at buildOpContext time.
   */
  brain_id?: string;
  /**
   * Trusted-workspace allow-list for put_page (v0.23 dream cycle).
   *
   * When set, the subagent's put_page calls are bounded to slugs matching
   * any of these prefix globs (e.g. ["wiki/personal/reflections/*",
   * "wiki/originals/*"]). When unset/empty, the legacy
   * `wiki/agents/<subagentId>/...` namespace check applies.
   *
   * Trust comes from PROTECTED_JOB_NAMES gating subagent submission — MCP
   * cannot reach this field. Only cycle.ts (synthesize/patterns phases)
   * and direct CLI submitters set it.
   */
  allowed_slug_prefixes?: string[];
  /**
   * Brain source the subagent's tool calls are scoped to (#1586).
   *
   * When set, every tool-call `OperationContext.sourceId` uses this value
   * instead of the legacy 'default', so put_page writes land in the cycle's
   * resolved source. Same trust story as `allowed_slug_prefixes`:
   * PROTECTED_JOB_NAMES gates subagent submission, so only cycle.ts and
   * direct CLI submitters can set it. Validated via `validateSourceId` at
   * tool-registry build time.
   */
  source_id?: string;
  /**
   * When true, a job must complete at least one put_page write or FAIL
   * (UnrecoverableError → dead, idempotency key released) instead of
   * reporting `completed` with zero pages. Set by the dream
   * synthesize + patterns fan-outs (jobs whose entire purpose is writing
   * pages). Left unset for open-ended `gbrain agent run` jobs, where one
   * rejected write plus a useful read-only answer is a legitimate
   * completion — those still get truthful pages_* counts on the result.
   * Same trust story as `allowed_slug_prefixes` (PROTECTED_JOB_NAMES).
   */
  require_writes?: boolean;
  /**
   * #5540 — only meaningful with `require_writes: true`. A clean finish
   * (`end_turn`) with zero attempted put_page calls completes instead of
   * dead-lettering when at least one tool execution completed. All attempted
   * writes failing, a dirty stop, or a prose-only finish still fail. Workers
   * that predate the field ignore it and keep the strict behavior.
   */
  allow_clean_zero_writes?: boolean;
  /**
   * #6297 — byte budget on this job's `get_page` results (the dream patterns
   * child, `dream.patterns.child_read_budget_kb`). Past it a read returns a
   * short summary instead of the page, so the replayed transcript stays
   * bounded. Counted from the job's own tool-execution ledger, so a crash
   * replay keeps the budget. Trusted field (PROTECTED_JOB_NAMES); unset = no budget.
   */
  read_budget_bytes?: number;
  /**
   * #4216 — synthesis execution mode. 'oneshot' = single structured
   * completion + programmatic validated writes, falling back to the agentic
   * loop in the SAME job when the output fails validation. Unset/'agentic'
   * = the classic multi-turn tool loop. Trusted field (PROTECTED_JOB_NAMES);
   * old binaries ignore it and run agentic — safe mixed-version degradation.
   */
  mode?: 'agentic' | 'oneshot';
  /**
   * #4216/CDX-9 — the exact transcript hash suffix every oneshot page slug
   * must end with (`<hash6>` or `<hash6>-c<idx>` for chunked transcripts).
   * The suffix is the idempotency boundary between transcripts; oneshot
   * validation enforces it structurally instead of trusting prompt
   * discipline. Set by the dream fan-out alongside `mode`.
   */
  oneshot_slug_suffix?: string;
  /**
   * #6160 — the namespaces a oneshot synthesis child may write (the cycle's
   * resolved reflections and originals prefixes). Oneshot validation uses
   * them as its task shapes instead of guessing from the allow-list's
   * spelling, so root-level and custom namespaces validate. Absent on jobs
   * queued by older builds, which keep the allow-list derivation.
   */
  oneshot_task_prefixes?: string[];
  /**
   * GBRA-60: a managed dream synthesis child verifies and stamps each oneshot page against this transcript before it
   * writes it (cycle/synthesize-child-verify.ts), so a strict source commits each output once. Trusted field
   * (PROTECTED_JOB_NAMES); a delegated (remote-owned) job ignores it. Absent on jobs queued by older builds, whose
   * outputs postprocessing verifies and republishes.
   */
  dream_output?: DreamOutputSpec;
  /**
   * The job writes from a page marked private, so every page it writes carries `visibility: private` from its first
   * write (cycle/dream-visibility.ts), and it appends no timeline entry to another page. Trusted field
   * (PROTECTED_JOB_NAMES).
   */
  private_output?: boolean;
  /**
   * The job's tools also read the private pages of `source_id`, so a job that writes from private pages finds and updates
   * the pages it wrote before. Only together with `private_output`; ignored without it and for a delegated job.
   */
  reads_private?: boolean;
  /**
   * What a dream child writes from. Each write checks it again, and once one of these pages is private the job writes as
   * with `private_output`. Trusted field (PROTECTED_JOB_NAMES). A job queued by an older build without it is checked by
   * its `dream_output.raw_source` or `corpus_source.raw_source`, and its outputs again by the submitting phase.
   */
  made_from?: MadeFrom;
  /**
   * #7850: the session-corpus file a dream synthesis child writes for, the corpus dir and the source incarnation discovery
   * resolved it to. The child resolves the file again (read-only) before any model call and refuses
   * (`session_source_changed: <reason>`) when the session no longer resolves to `source_id` or the incarnation changed; a
   * child without it is re-checked from `dream_output.raw_source` and the configured corpus dir. Trusted field
   * (PROTECTED_JOB_NAMES); a delegated (remote-owned) job ignores it.
   */
  corpus_source?: { raw_source: string; corpus_dir: string; incarnation: string };
  /**
   * GBRA-60: the agent loop's put_page stages each page instead of writing it (minions/tools/staged-put-page.ts): every
   * check put_page runs before journaling still refuses, but the page lives only in this job's tool-execution ledger
   * until the submitting phase publishes it (a managed patterns run grounds, stamps and publishes the staged pages as
   * one maintenance batch, so a strict source commits each page once). Staged writes count for require_writes. Trusted
   * field: 'subagent' is a PROTECTED_JOB_NAMES job, submit_agent never copies it, and a delegated (remote-owned) job
   * ignores it. A replacement tool registry (SubagentDeps.toolRegistry) does not stage.
   */
  stage_writes?: boolean;
  /**
   * v0.41 Approach C: opt out of the auto-generated tool-usage preamble
   * that `buildSystemPrompt()` splices into `system`. Default behavior
   * (omitted or false) prepends a deterministic preamble listing each
   * tool's name + usage_hint. Set to `true` to keep `system` byte-for-byte
   * as provided.
   *
   * Use when the caller has hand-tuned a complete system prompt for a
   * specific subagent (no benefit from auto-generated guidance, prompt
   * cache hits ride entirely on the caller-supplied prefix).
   */
  system_no_tool_preamble?: boolean;
  /**
   * v0.41 E6 — opt OUT of classifier-gated auto-resubmit on terminal
   * failures. Default behavior (omitted or false) runs the
   * `RECOVERABLE_CLUSTERS` self-fix path when the failure classifies as
   * one of {`prompt_too_long`, `tool_schema_mismatch`, `malformed_json`}.
   * Set true to disable per-job (useful for graders / probes where a
   * retry would muddy the signal).
   */
  no_self_fix?: boolean;
  /**
   * v0.41 E6 — internal marker set by `submitSelfFixChild` so the
   * chain-depth walker can count self-fix ancestors. Counter starts at
   * 0 on a fresh user-submitted job; increments by 1 per chain hop.
   */
  is_self_fix_child?: boolean;
  /**
   * v0.41 E6 — which classifier bucket triggered this self-fix child.
   * Read by audit + diagnostic surfaces (jobs get / dashboard).
   */
  self_fix_cluster?: string;
  /**
   * GST-5462 (sb2-07): per-job doom-loop config override. Trusted local jobs
   * may configure thresholds; remote submit_agent callers are clamped so they
   * can never disable or loosen operator thresholds.
   */
  doom_loop?: Partial<DoomLoopConfigSnapshot>;
}

/**
 * Input for the 'subagent_aggregator' handler. Claims AFTER all children
 * resolve and aggregates their results into a brain page.
 */
export interface AggregatorHandlerData {
  /** The subagent child job ids this aggregator is waiting on. */
  children_ids: number[];
  /**
   * Optional template for the synthesis prompt. When omitted, the handler
   * uses a generic "summarize these N results" prompt.
   */
  aggregate_prompt_template?: string;
  /**
   * Target slug for the aggregated brain page. When present, a trusted-CLI
   * put_page (viaSubagent=false) writes the final aggregation there.
   */
  output_slug?: string;
}

/** Tool execution context passed to every ToolDef.execute. */
export interface ToolCtx {
  /** Engine for DB-backed tools (brain_query, put_page, etc.). */
  engine: import('../engine.ts').BrainEngine;
  /** The subagent job id (used for audit + put_page namespace enforcement). */
  jobId: number;
  /** Always true for LLM-invoked tools — matches MCP trust boundary. */
  remote: true;
  /** Fired on cooperative abort (timeout, lock loss, cancel, SIGTERM). */
  signal?: AbortSignal;
}

/**
 * A tool the subagent can call. Names match Anthropic's constraint
 * `^[a-zA-Z0-9_-]{1,64}$` — no dots. The input_schema is the JSONSchema
 * shipped to the Anthropic Messages API verbatim; ToolDef is the single
 * Anthropic-compatible envelope, not an MCP McpToolDef (those have a
 * different shape — ".inputSchema" vs ".input_schema").
 *
 * `idempotent: true` is required for the two-phase replay path: on resume,
 * a 'pending' row can be re-executed. Non-idempotent tools need a separate
 * resume policy and are not supported in v0.15.
 */
export interface ToolDef {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  idempotent: boolean;
  execute(input: unknown, ctx: ToolCtx): Promise<unknown>;
  /**
   * v0.41 Approach C: one-line hint surfaced verbatim in the subagent
   * system prompt's tool preamble. Tells the model WHEN to use this tool.
   * The `description` tells the model HOW; the `usage_hint` tells WHEN.
   *
   * Field-report case: a `shell` tool sat in the registry and the subagent
   * never used it because nothing told the model "to write a file, use
   * shell." Per-tool hints surface that directly. Plugin authors get this
   * affordance for free.
   *
   * Optional — omitted tools just don't get a hint line. Must be a single
   * line (no embedded newlines) so the rendered preamble stays scannable.
   */
  usage_hint?: string;
}

/**
 * Anthropic content-block subset we persist in subagent_messages.content_blocks.
 * This is structural — we don't gatekeep on unknown block types (future SDK
 * additions pass through). Use the string-literal discriminant on 'type'.
 */
export type ContentBlock =
  | { type: 'text'; text: string; [k: string]: unknown }
  | { type: 'tool_use'; id: string; name: string; input: unknown; [k: string]: unknown }
  | { type: 'tool_result'; tool_use_id: string; content: unknown; is_error?: boolean; [k: string]: unknown }
  | { type: string; [k: string]: unknown };

/** Stop reason reported to the caller when the subagent loop terminates. */
export type SubagentStopReason =
  | 'end_turn'    // Anthropic says end_turn and last message has no tool_use
  | 'max_turns'   // hit max_turns budget before end_turn
  | 'max_tokens'  // final turn hit the output-token cap — result text is TRUNCATED (#2778)
  | 'refusal'     // detected via stop_reason + content shape
  | 'doom_loop'   // stopped after repeated identical tool outcomes (GST-5462)
  | 'error';      // unrecoverable (empty response retry exhausted, etc.)

/**
 * #4216 — why a oneshot attempt fell back to the agentic loop. Owned here
 * (the lower layer) so subagent-oneshot.ts and the result type can never
 * drift; 'no_put_page_tool' and 'too_many_pages' distinguish operator
 * misconfiguration and contract overflow from model-output failures in the
 * fallback_reasons telemetry.
 */
export type OneshotFallbackReason =
  | 'unparseable' | 'length' | 'refusal' | 'bad_slug' | 'no_wikilink'
  | 'empty_no_skip' | 'oneshot_timeout' | 'no_put_page_tool' | 'too_many_pages';

/** Terminal result payload emitted by the subagent handler. */
export interface SubagentResult {
  /** Concatenated text from the final assistant message. */
  result: string;
  /** Number of assistant turns consumed. */
  turns_count: number;
  /** Why the loop stopped. */
  stop_reason: SubagentStopReason;
  /** Rollup of tokens across all turns. */
  tokens: {
    in: number;
    out: number;
    cache_read: number;
    cache_create: number;
  };
  /**
   * #4217 structural write accounting, merged by finalizeWriteAccounting on
   * every subagent job. attempted = settled rows only (complete + failed);
   * pending rows count toward neither.
   */
  pages_attempted?: number;
  pages_written?: number;
  pages_failed?: number;
  /**
   * #4216 — which execution path produced this result: 'oneshot' (single
   * structured call), 'agentic_fallback' (oneshot attempt failed validation,
   * same job fell through to the loop), or 'agentic' (mode never requested
   * oneshot). Absent on pre-wave results.
   */
  synth_mode_used?: 'oneshot' | 'agentic_fallback' | 'agentic';
  /**
   * #4216 — why the oneshot attempt fell back (only on synth_mode_used =
   * 'agentic_fallback').
   */
  fallback_reason?: OneshotFallbackReason;
  /** #4216 — slugs written by the oneshot path (operator visibility supplement). */
  written_refs?: Array<{ slug: string; status: 'complete' | 'failed' }>;
  /** #4216 — true when a retried oneshot job finalized from a prior invocation's ledger. */
  recovered?: boolean;
  /**
   * #5590 — true when the oneshot model answered with the explicit skip
   * contract (`{"pages":[],"skipped":true}`): a legitimate zero-write
   * completion that `require_writes` must not dead-letter.
   */
  oneshot_skipped?: boolean;
  /** GST-5462: diagnostic summary when stop_reason === 'doom_loop'. */
  doom_loop?: DoomLoopDiagnostic;
}

/**
 * GST-359 C2: the attested actor an agent job belongs to, then its audience (GBRA-231). submit_agent stores one of them in
 * the accepted grant (`submission_authority.grant.actor` or `.actingFor`); every owner-fenced job read and cancel also
 * matches both, so behind one client a job is visible only to the person or audience it was submitted for, and a job
 * with neither only to calls asserting neither.
 */
export type JobActor = readonly [string, string, string, string];

/** The actor of a caller without an attested actor or an audience. */
export const NO_JOB_ACTOR: JobActor = ['', '', '', ''];

/** An audience as jobActorSql compares it: its distinct entries sorted and joined by commas ('' for none). */
export function jobAudienceKey(audience: readonly string[] | null | undefined): string {
  return [...new Set(audience ?? [])].sort().join(',');
}

/** SQL: the job's accepted actor and audience equal the four parameters starting at `$first`. `alias` is a code-provided table alias. */
export function jobActorSql(first: number, alias?: string): string {
  const grant = `${alias ? alias + '.' : ''}submission_authority->'grant'`;
  const actingFor = `${grant}->'actingFor'`;
  const audience = `COALESCE(CASE WHEN jsonb_typeof(${actingFor}) = 'array' THEN (SELECT string_agg(DISTINCT e COLLATE "C", ',' ORDER BY e COLLATE "C") FROM jsonb_array_elements_text(${actingFor}) e) WHEN ${actingFor} IS NOT NULL THEN '!' END, '') = $${first + 3}::text`;
  return [...['system', 'external_id', 'member'].map((key, i) => `COALESCE(${grant}->'actor'->>'${key}', '') = $${first + i}::text`), audience].join(' AND ');
}

/**
 * GST-4010: the remote caller a fenced job read or control matches (ops/jobs.ts agentOwnerFence). `principal` is the
 * verifier-derived credential every remote submission records as submission_authority.principal; `clientId` matches the
 * `__owner_client_id` stamp of agent rows queued before submission authority existed; `actor` is jobActorSql's.
 */
export interface JobOwner { principal: { kind: string; id: string } | null; clientId: string | null; actor: JobActor }

/**
 * SQL: the job belongs to the JobOwner in the seven parameters starting at `$first` (jobOwnerParams). A job with a
 * recorded principal matches on that principal only, so caller-visible data can never claim a remote job; a job with
 * none (local or pre-authority rows) matches only its `__owner_client_id` stamp. Either way its actor and audience must
 * equal the caller's. `alias` is a code-provided table alias.
 */
export function jobOwnedSql(first: number, alias?: string): string {
  const t = alias ? `${alias}.` : '';
  const principal = `${t}submission_authority->'principal'`;
  return `((${principal}->>'kind' = $${first}::text AND ${principal}->>'id' = $${first + 1}::text)
      OR (${principal} IS NULL AND ${t}data->>'__owner_client_id' = $${first + 2}::text)) AND ${jobActorSql(first + 3, alias)}`;
}

export function jobOwnerParams(owner: JobOwner): unknown[] {
  return [owner.principal?.kind ?? null, owner.principal?.id ?? null, owner.clientId, ...owner.actor];
}
