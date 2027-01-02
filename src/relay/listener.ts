/**
 * Harness-agnostic outbound relay listener (`gbrain relay listen --harness <id>`).
 *
 * Connects to the relay control plane via the mode-0600 Unix-domain socket
 * (`UpstreamIpcClient`) or an injected `RelayStore`, routes typed
 * `bobochang.*.v1` intents deterministically through an `UpstreamHarnessAdapter`
 * (ZERO LLM calls), and runs the periodic GHome `resolved.json` reconciler so
 * parent approvals are never stranded while honoring the 10-minute
 * `undoable_until` undo window.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CRISIS_ALERT_INTENT, PARENT_CARD_INTENTS, PARENT_TRIAGED_INTENTS } from './parent-card-intents.ts';
import { relaySanitize } from './sanitize.ts';
import { validateIntentPayload } from './schema.ts';
import { assertPrivateFile } from './store-sqlite-open.ts';
import {
  RELAY_V1_1_INTENTS,
  type ActivityDetailedDigestRequest,
  type ChoreListPayload,
  type GamesAllowlistPayload,
  type HomeworkCheckinInput,
  type HomeworkSyncEnvelope,
  type KarmaSyncRequest,
  type RelayAnyIntentName,
  type RelayAwaitingParentCursor,
  type RelayIntentName,
  type RelayReconcilerRecord,
  type RelayStarBalance,
  type RelayStore,
  type RelayStoredActivityDigest,
  type RelayStoredKarmaState,
  type RelayUpstreamRespondInput,
  type RelayUpstreamStatus,
  type RelayUpstreamWorkItem,
  type RewardsBalanceResponse,
  type ScheduleSyncResponse,
  type VideoPermissionRequest,
} from './types.ts';
import { evaluateVideoPermissionPolicy } from './video-permission-policy.ts';
import { validateUpstreamResponse, type UpstreamIpcClient } from './upstream-ipc.ts';
import {
  reconcileResolvedEntries,
  type ReconcilePassSummary,
  type ReconcilerBackend,
} from './harness/ghome-reconciler.ts';
import {
  buildTriageCardFromWork,
  OpenClawAdapter,
  type OpenClawAdapterOptions,
} from './harness/openclaw-adapter.ts';
import type { UpstreamHarnessAdapter } from './harness/types.ts';

export const SUPPORTED_RELAY_HARNESSES = ['openclaw'] as const;
export type SupportedRelayHarness = (typeof SUPPORTED_RELAY_HARNESSES)[number];

/** Ordinary hand-offs that may be running at once; safety alerts are never held back by this. */
const MAX_RUNNING_HANDOFFS = 4;
/** Longer than HANDOFF_HANG_LIMIT_MS, so a card is never leased again while its program still runs. */
const HANDOFF_LEASE_MS = 180_000;
const DEFERRED_LEASE_MS = 5000;
const STOP_GRACE_MS = 10_000;

/** `retry`: the card did not reach the parent; the message stays leased and is handed over again when the lease ends. */
type WorkOutcome = 'triaged' | 'answered' | 'failed' | 'retry';

async function settlesWithin(done: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([done.then(() => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

export interface RelayUpstreamTransport extends ReconcilerBackend {
  register(opts: {
    endpoint_id: string;
    harness_id: string;
    capabilities?: Record<string, unknown>;
    nowMs?: number;
  }): Promise<void> | void;
  heartbeat(endpoint_id: string, status?: RelayUpstreamStatus, nowMs?: number): Promise<void> | void;
  pull(opts: {
    endpoint_id: string;
    limit: number;
    lease_ms: number;
    nowMs?: number;
  }): Promise<RelayUpstreamWorkItem[]> | RelayUpstreamWorkItem[];
  progress(opts: {
    op_id: string;
    lease_epoch: number;
    status: 'dispatched' | 'awaiting_parent';
    lease_extend_ms?: number;
    nowMs?: number;
  }): Promise<boolean> | boolean;
  getStarBalance?(child_id: string): Promise<RelayStarBalance> | RelayStarBalance;
  putActivityDigest?(child_id: string, digest: ActivityDetailedDigestRequest, nowMs?: number): Promise<RelayStoredActivityDigest> | RelayStoredActivityDigest;
  syncHomeworkForChild?(child_id: string, checkins: HomeworkCheckinInput[], nowMs?: number): Promise<HomeworkSyncEnvelope> | HomeworkSyncEnvelope;
  upsertKarmaState?(child_id: string, payload: KarmaSyncRequest, nowMs?: number): Promise<RelayStoredKarmaState> | RelayStoredKarmaState;
}

export function createStoreBackedTransport(store: RelayStore): RelayUpstreamTransport {
  return {
    register: (opts) => {
      store.registerEndpoint(opts);
    },
    heartbeat: (endpoint_id, status, nowMs) => {
      store.touchEndpoint(endpoint_id, status ?? 'online', nowMs);
    },
    pull: (opts) => store.pullUpstreamWork(opts),
    progress: (opts) => store.markUpstreamProgress(opts),
    respond: (input: RelayUpstreamRespondInput, nowMs?: number) => {
      const work = store.getWorkByOpId(input.op_id);
      if (!work || work.message_id !== input.message_id) {
        return { applied: false, reason: 'not_found' };
      }
      if (validateUpstreamResponse(input, work) !== null) {
        store.respondUpstreamWork(
          {
            op_id: input.op_id,
            message_id: input.message_id,
            lease_epoch: input.lease_epoch,
            status: 'failed',
            response: null,
            result_chunks: null,
            error_code: 'upstream_response_rejected',
            expected_reconciler_generation: input.expected_reconciler_generation,
          },
          nowMs,
        );
        return { applied: false, reason: 'response_rejected' };
      }
      return store.respondUpstreamWork(input, nowMs);
    },
    respondChoreCheckin: (input, nowMs) => store.respondChoreCheckin(input, nowMs),
    respondRewardRedeem: (input, nowMs) => store.respondRewardRedeem(input, nowMs),
    getStarBalance: (child_id) => store.getStarBalance(child_id),
    listAwaitingParent: (limit?: number, after?: RelayAwaitingParentCursor) => store.listAwaitingParentWork(limit, after),
    getWorkByOpId: (op_id: string) => store.getWorkByOpId(op_id),
    getReconcilerState: (queue_id: string) => store.getReconcilerState(queue_id),
    upsertReconcilerState: (record: RelayReconcilerRecord) => store.upsertReconcilerState(record),
    listPendingReconcilerStates: () => store.listPendingReconcilerStates(),
    applyChoreStarAward: (opts) => store.applyChoreStarAward(opts),
    recordVideoPermissionAudit: (record, nowMs) => store.recordVideoPermissionAudit(record, nowMs),
    getVideoPermissionAudit: (op_id) => store.getVideoPermissionAudit(op_id),
    overrideVideoPermissionAudit: (input) => store.overrideVideoPermissionAudit(input),
    putActivityDigest: (child_id, digest, nowMs) => store.putActivityDigest(child_id, digest, nowMs),
    syncHomeworkForChild: (child_id, checkins, nowMs) => store.syncHomeworkForChild(child_id, checkins, nowMs),
    upsertKarmaState: (child_id, payload, nowMs) => store.upsertKarmaState(child_id, payload, nowMs),
  };
}

export function createIpcBackedTransport(client: UpstreamIpcClient): RelayUpstreamTransport {
  return {
    register: async (opts) => {
      await client.register(opts);
    },
    heartbeat: async (endpoint_id, status) => {
      await client.heartbeat({ endpoint_id, status });
    },
    pull: (opts) => client.pull({ endpoint_id: opts.endpoint_id, limit: opts.limit, lease_ms: opts.lease_ms }),
    progress: (opts) => client.progress(opts),
    respond: (input) => client.respond(input),
    respondChoreCheckin: (input) => client.respondChoreCheckin(input),
    respondRewardRedeem: (input) => client.respondRewardRedeem(input),
    getStarBalance: (child_id) => client.getStarBalance(child_id),
    listAwaitingParent: (limit, after) => client.awaitingParent(limit, after),
    getWorkByOpId: (op_id) => client.getWorkByOpId(op_id),
    getReconcilerState: (queue_id) => client.getReconciler(queue_id),
    upsertReconcilerState: (record) => client.putReconciler(record),
    listPendingReconcilerStates: () => client.reconcilerPending(),
    applyChoreStarAward: (opts) =>
      client.applyChoreStarAward({
        child_id: opts.child_id,
        op_id: opts.op_id,
        stars_delta: opts.stars_delta,
        local_date: opts.local_date,
      }),
    recordVideoPermissionAudit: (record) => client.recordVideoPermissionAudit(record),
    getVideoPermissionAudit: (op_id) => client.getVideoPermissionAudit(op_id),
    overrideVideoPermissionAudit: (input) =>
      client.overrideVideoPermissionAudit({
        op_id: input.op_id,
        decision: input.decision,
        reply_message: input.reply_message,
        pin_verified: input.pin_verified,
        override_op_id: input.override_op_id,
        override_resolved_at: input.override_resolved_at,
      }),
  };
}

function validatePolicySection<T>(
  rawSection: unknown,
  sectionName: string,
  intent: RelayIntentName,
): Record<string, T> | undefined {
  if (rawSection === undefined) return undefined;
  if (!rawSection || typeof rawSection !== 'object' || Array.isArray(rawSection)) {
    throw new Error(`Relay policy file section "${sectionName}" must be an object keyed by child_id`);
  }
  const validated: Record<string, T> = {};
  for (const [childId, entry] of Object.entries(rawSection as Record<string, unknown>)) {
    const check = validateIntentPayload(intent, 'response', entry);
    if (!check.ok) {
      throw new Error(`Relay policy file "${sectionName}.${childId}" failed schema validation: ${check.message}`);
    }
    if (!relaySanitize(entry, 'outbound').ok) {
      throw new Error(`Relay policy file "${sectionName}.${childId}" failed outbound secret/path sanitization`);
    }
    validated[childId] = entry as T;
  }
  return validated;
}

/**
 * Load and validate a private JSON policy snapshot file providing optional
 * per-child schedule, chores, rewards, and games responses for
 * `gbrain relay listen --policy-file`.
 */
export function loadRelayPolicyFile(filePath: string): RelayPolicyProvider {
  assertPrivateFile(filePath, 'relay policy file');
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Relay policy file must contain a JSON object');
  }
  const scheduleByChild = validatePolicySection<ScheduleSyncResponse>(
    parsed.schedule,
    'schedule',
    'bobochang.schedule.sync.v1',
  );
  const choresByChild = validatePolicySection<ChoreListPayload>(
    parsed.chores,
    'chores',
    'bobochang.chore.list.v1',
  );
  const rewardsByChild = validatePolicySection<RewardsBalanceResponse>(
    parsed.rewards,
    'rewards',
    'bobochang.rewards.balance.v1',
  );
  const gamesByChild = validatePolicySection<GamesAllowlistPayload>(
    parsed.games,
    'games',
    'bobochang.games.allowlist.v1',
  );
  let videoPermissionAiByChild: Map<string, boolean> | undefined;
  if (parsed.video_permission_ai_enabled !== undefined) {
    if (
      !parsed.video_permission_ai_enabled ||
      typeof parsed.video_permission_ai_enabled !== 'object' ||
      Array.isArray(parsed.video_permission_ai_enabled)
    ) {
      throw new Error('Relay policy file section "video_permission_ai_enabled" must be an object keyed by child_id');
    }
    videoPermissionAiByChild = new Map<string, boolean>();
    for (const [childId, enabled] of Object.entries(parsed.video_permission_ai_enabled as Record<string, unknown>)) {
      if (typeof enabled !== 'boolean') {
        throw new Error(`Relay policy file "video_permission_ai_enabled.${childId}" must be a boolean`);
      }
      videoPermissionAiByChild.set(childId, enabled);
    }
  }

  const provider: RelayPolicyProvider = {};
  if (scheduleByChild) {
    provider.getScheduleSync = (childId) => scheduleByChild[childId] ?? null;
  }
  if (choresByChild) {
    provider.getChoreList = (childId) => choresByChild[childId] ?? null;
  }
  if (rewardsByChild) {
    provider.getRewardsBalance = (childId) => rewardsByChild[childId] ?? null;
  }
  if (gamesByChild) {
    provider.getGamesAllowlist = (childId) => gamesByChild[childId] ?? null;
  }
  if (videoPermissionAiByChild) {
    const map = videoPermissionAiByChild;
    provider.allowAiVideoPermission = (childId) => (map.has(childId) ? map.get(childId)! : null);
  }
  return provider;
}

/**
 * Resolve the configured star reward (1..50) for a `bobochang.chore.checkin.v1`
 * work item from a policy provider's chore list, or undefined when unavailable.
 */
export async function resolveConfiguredChoreStars(
  policyProvider: RelayPolicyProvider | undefined,
  work: RelayUpstreamWorkItem,
): Promise<number | null> {
  if (!policyProvider?.getChoreList || work.intent !== 'bobochang.chore.checkin.v1') return null;
  const ruleId = typeof work.payload?.rule_id === 'string' ? work.payload.rule_id : null;
  if (!ruleId) return null;
  const choreList = await policyProvider.getChoreList(work.child_id);
  const matched = choreList?.chores?.find((c) => c.rule_id === ruleId);
  if (!matched || !Number.isInteger(matched.stars) || matched.stars < 1 || matched.stars > 50) return null;
  return matched.stars;
}

export function createHarnessAdapter(
  harness: string,
  opts: OpenClawAdapterOptions,
): UpstreamHarnessAdapter {
  if (harness === 'openclaw') {
    return new OpenClawAdapter(opts);
  }
  throw new Error(
    `Unsupported relay harness "${harness}". Supported harnesses: ${SUPPORTED_RELAY_HARNESSES.join(', ')}.`,
  );
}

/** Optional deterministic policy snapshots for read-only child intents. */
export interface RelayPolicyProvider {
  getScheduleSync?(childId: string): Promise<ScheduleSyncResponse | null> | ScheduleSyncResponse | null;
  getChoreList?(childId: string): Promise<ChoreListPayload | null> | ChoreListPayload | null;
  getRewardsBalance?(childId: string): Promise<RewardsBalanceResponse | null> | RewardsBalanceResponse | null;
  getGamesAllowlist?(childId: string): Promise<GamesAllowlistPayload | null> | GamesAllowlistPayload | null;
  allowAiVideoPermission?(childId: string): Promise<boolean | null> | boolean | null;
}

export interface RelayListenerOptions {
  transport: RelayUpstreamTransport;
  adapter: UpstreamHarnessAdapter;
  endpointId?: string;
  pollIntervalMs?: number;
  reconcileIntervalMs?: number;
  leaseMs?: number;
  batchSize?: number;
  /** How long a tick waits for one hand-off before it goes on and lets the program finish in the background. */
  handoffWaitMs?: number;
  defaultUndoWindowMs?: number;
  policyProvider?: RelayPolicyProvider;
  onLog?: (line: string) => void;
}

export interface RelayListenerTickResult {
  pulled: number;
  triaged: number;
  answered: number;
  failed: number;
  reconcile: ReconcilePassSummary;
}

interface QueuedCard {
  work: RelayUpstreamWorkItem;
  firstTry: boolean;
  nowMs: number;
  queuedAt: number;
  tick: RelayListenerTickResult;
}

export class RelayListener {
  readonly endpointId: string;
  private readonly transport: RelayUpstreamTransport;
  private readonly adapter: UpstreamHarnessAdapter;
  private readonly pollIntervalMs: number;
  private readonly reconcileIntervalMs: number;
  private readonly leaseMs: number;
  private readonly batchSize: number;
  private readonly handoffWaitMs: number;
  private readonly defaultUndoWindowMs?: number;
  private readonly policyProvider?: RelayPolicyProvider;
  private readonly onLog?: (line: string) => void;

  private readonly handoffs = new Map<string, { work: RelayUpstreamWorkItem; done: Promise<void> }>();
  /** Parent cards leased but not handed over yet. They wait here, so requests that need no parent never wait for them. */
  private readonly cardQueue = new Map<string, QueuedCard>();
  private cardsDone: Promise<void> | null = null;
  private running = false;
  private stopped: Promise<void> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;
  private stopResolve: (() => void) | null = null;

  constructor(opts: RelayListenerOptions) {
    this.endpointId = opts.endpointId ?? `relay-${opts.adapter.id}-${randomBytes(6).toString('hex')}`;
    this.transport = opts.transport;
    this.adapter = opts.adapter;
    this.pollIntervalMs = opts.pollIntervalMs ?? 2000;
    this.reconcileIntervalMs = opts.reconcileIntervalMs ?? 5000;
    this.leaseMs = opts.leaseMs ?? 60_000;
    this.batchSize = opts.batchSize ?? 20;
    this.handoffWaitMs = opts.handoffWaitMs ?? 2000;
    this.defaultUndoWindowMs = opts.defaultUndoWindowMs;
    this.policyProvider = opts.policyProvider;
    this.onLog = opts.onLog;
  }

  supportedIntents(): RelayAnyIntentName[] {
    const intents: RelayAnyIntentName[] = [
      'bobochang.watch_seed.fetch.v1',
      'bobochang.device_check.report.v1',
      ...PARENT_TRIAGED_INTENTS,
      ...RELAY_V1_1_INTENTS,
    ];
    if (this.policyProvider?.getScheduleSync) intents.push('bobochang.schedule.sync.v1');
    if (this.policyProvider?.getChoreList) intents.push('bobochang.chore.list.v1');
    // Authoritative star ledger is always readable via transport.getStarBalance
    if (this.transport.getStarBalance || this.policyProvider?.getRewardsBalance) {
      intents.push('bobochang.rewards.balance.v1');
    }
    if (this.policyProvider?.getGamesAllowlist) intents.push('bobochang.games.allowlist.v1');
    return intents;
  }

  async register(): Promise<void> {
    await this.transport.register({
      endpoint_id: this.endpointId,
      harness_id: this.adapter.id,
      capabilities: {
        adapter_version: this.adapter.version,
        triaged_intents: [...PARENT_TRIAGED_INTENTS],
        supported_intents: this.supportedIntents(),
      },
    });
  }

  async reconcileOnce(nowMs = Date.now()): Promise<ReconcilePassSummary> {
    const readResult = await this.adapter.readResolvedEntries();
    return reconcileResolvedEntries({
      backend: this.transport,
      readResult,
      nowMs,
      defaultUndoWindowMs: this.defaultUndoWindowMs,
      onError: (queueId, err) => {
        this.onLog?.(`[relay-reconcile] ${queueId} error: ${err instanceof Error ? err.message : String(err)}`);
      },
    });
  }

  async runOnce(nowMs = Date.now()): Promise<RelayListenerTickResult> {
    const health = await this.adapter.probeHealth();
    await this.transport.heartbeat(this.endpointId, health.status, nowMs);

    if (health.status === 'offline') {
      const reconcile = await this.reconcileOnce(nowMs);
      return { pulled: 0, triaged: 0, answered: 0, failed: 0, reconcile };
    }

    const items = await this.transport.pull({
      endpoint_id: this.endpointId,
      limit: this.batchSize,
      lease_ms: this.leaseMs,
      nowMs,
    });

    const tick: RelayListenerTickResult = { pulled: items.length, triaged: 0, answered: 0, failed: 0, reconcile: {} as ReconcilePassSummary };

    for (const item of items) {
      if (item.intent && PARENT_CARD_INTENTS.has(item.intent)) this.queueCard(item, nowMs, tick);
    }
    for (const item of items) {
      if (this.stopped) break;
      if (!item.intent || !PARENT_CARD_INTENTS.has(item.intent)) await this.settleItem(item, nowMs, tick);
    }

    if (!this.running) await this.cardsDone;
    tick.reconcile = await this.reconcileOnce(nowMs);
    return tick;
  }

  private queueCard(work: RelayUpstreamWorkItem, nowMs: number, tick: RelayListenerTickResult): void {
    if (this.keptRunning(work)) return;
    const firstTry = this.cardQueue.get(work.op_id)?.firstTry ?? work.lease_epoch === 1;
    this.cardQueue.set(work.op_id, { work, firstTry, nowMs, queuedAt: Date.now(), tick });
    this.startCards();
  }

  /** Leased again while its program still runs (the machine slept): keep the one hand-off, under the new lease. */
  private keptRunning(work: RelayUpstreamWorkItem): boolean {
    const current = this.handoffs.get(work.op_id);
    if (current) current.work.lease_epoch = work.lease_epoch;
    return current !== undefined;
  }

  private startCards(): void {
    this.cardsDone ??= this.handOverCards().finally(() => {
      this.cardsDone = null;
      if (this.cardQueue.size > 0) this.startCards();
    });
  }

  /**
   * One program at a time: the next starts when the last has ended or taken
   * `handoffWaitMs`, since two that save the parent's list at once can lose a
   * card. A new alert goes first. Alerts that failed already and other cards
   * take turns, so neither holds up the other.
   */
  private async handOverCards(): Promise<void> {
    let alertsTurn = false;
    while (this.cardQueue.size > 0 && !this.stopped) {
      const waiting = [...this.cardQueue.values()];
      const alerts = waiting.filter((card) => card.work.intent === CRISIS_ALERT_INTENT);
      const other = waiting.find((card) => card.work.intent !== CRISIS_ALERT_INTENT);
      const next: QueuedCard = alerts.find((card) => card.firstTry) ?? (alertsTurn ? alerts[0] ?? other : other ?? alerts[0])!;
      alertsTurn = next === other;
      this.cardQueue.delete(next.work.op_id);
      await this.startHandoff(next.work, next.nowMs + Date.now() - next.queuedAt, next.tick);
    }
    this.cardQueue.clear();
  }

  /** Handle one item and count it. A hand-off that ends after its tick still updates that tick's counts. */
  private async settleItem(item: RelayUpstreamWorkItem, nowMs: number, tick: RelayListenerTickResult): Promise<void> {
    const startedAt = Date.now();
    let outcome: WorkOutcome;
    try {
      outcome = await this.handleWorkItem(item, nowMs);
      if (outcome === 'retry') await this.holdLease(item, this.leaseMs, nowMs + Date.now() - startedAt);
    } catch (err) {
      this.onLog?.(`[relay-listen] item ${item.op_id} failed: ${err instanceof Error ? err.message : String(err)}`);
      outcome = 'failed';
    }
    tick[outcome === 'retry' ? 'failed' : outcome]++;
  }

  private holdLease(work: RelayUpstreamWorkItem, leaseMs: number, nowMs: number): Promise<boolean> | boolean {
    return this.transport.progress({
      op_id: work.op_id,
      lease_epoch: work.lease_epoch,
      status: 'dispatched',
      lease_extend_ms: leaseMs,
      nowMs,
    });
  }

  /**
   * Hand one card to the parent's program without letting a slow or hung
   * program hold up the rest of the queue. The lease outlives the program, so
   * a slow one still gets the card once.
   */
  private async startHandoff(work: RelayUpstreamWorkItem, nowMs: number, tick: RelayListenerTickResult): Promise<void> {
    if (this.keptRunning(work)) return;
    try {
      const ordinary = [...this.handoffs.values()].filter((h) => h.work.intent !== CRISIS_ALERT_INTENT).length;
      if (this.running && work.intent !== CRISIS_ALERT_INTENT && ordinary >= MAX_RUNNING_HANDOFFS) {
        await this.holdLease(work, DEFERRED_LEASE_MS, nowMs);
        return;
      }
      if (!(await this.holdLease(work, HANDOFF_LEASE_MS, nowMs))) {
        this.onLog?.(`[relay-listen] stale lease or cancelled message for ${work.op_id}; not handed over`);
        tick.failed++;
        return;
      }
    } catch (err) {
      this.onLog?.(`[relay-listen] item ${work.op_id} failed: ${err instanceof Error ? err.message : String(err)}`);
      tick.failed++;
      return;
    }
    const done = this.settleItem(work, nowMs, tick).finally(() => {
      this.handoffs.delete(work.op_id);
    });
    this.handoffs.set(work.op_id, { work, done });
    if (!(await settlesWithin(done, this.handoffWaitMs))) {
      this.onLog?.(`[relay-listen] parent card ${work.op_id} is still being handed over; continuing with the queue`);
    }
  }

  /** Wait until every running hand-off has ended (at most the adapter's own hang limit). */
  async settleHandoffs(): Promise<void> {
    await this.cardsDone;
    while (this.handoffs.size > 0) await Promise.all([...this.handoffs.values()].map((h) => h.done));
  }

  private async handleWorkItem(
    work: RelayUpstreamWorkItem,
    nowMs: number,
  ): Promise<WorkOutcome> {
    if (!work.intent) {
      await this.transport.respond(
        {
          op_id: work.op_id,
          message_id: work.message_id,
          lease_epoch: work.lease_epoch,
          status: 'failed',
          response: null,
          error_code: 'unsupported_message_kind',
        },
        nowMs,
      );
      return 'failed';
    }

    if (work.intent === 'bobochang.device_check.report.v1') {
      const reportId = typeof work.payload?.report_id === 'string' ? work.payload.report_id : '';
      await this.transport.respond(
        {
          op_id: work.op_id,
          message_id: work.message_id,
          lease_epoch: work.lease_epoch,
          status: 'answered',
          response: { recorded: true, report_id: reportId },
        },
        nowMs,
      );
      return 'answered';
    }

    if (work.intent === 'bobochang.youtube.video_permission.v1') {
      return this.handleVideoPermissionWorkItem(work, nowMs);
    }

    if (work.intent === 'bobochang.activity.detailed_digest.v1') {
      return this.handleDetailedDigestWorkItem(work, nowMs);
    }

    if (work.intent === 'bobochang.homework.sync.v1' && this.transport.syncHomeworkForChild) {
      const checkins = Array.isArray(work.payload?.checkins)
        ? (work.payload.checkins as HomeworkCheckinInput[])
        : [];
      const env = await this.transport.syncHomeworkForChild(work.child_id, checkins, nowMs);
      await this.transport.respond(
        {
          op_id: work.op_id,
          message_id: work.message_id,
          lease_epoch: work.lease_epoch,
          status: 'answered',
          response: env as unknown as Record<string, unknown>,
        },
        nowMs,
      );
      return 'answered';
    }

    if (work.intent === 'bobochang.karma.sync.v1' && work.payload && this.transport.upsertKarmaState) {
      const stored = await this.transport.upsertKarmaState(
        work.child_id,
        work.payload as unknown as KarmaSyncRequest,
        nowMs,
      );
      await this.transport.respond(
        {
          op_id: work.op_id,
          message_id: work.message_id,
          lease_epoch: work.lease_epoch,
          status: 'answered',
          response: {
            recorded: true,
            child_id: stored.child_id,
            total_karma: stored.total_karma,
            level_title: stored.level_title,
            pillar_scores: stored.pillar_scores,
            bedtime_9pm_streak: stored.bedtime_9pm_streak,
            tomorrow_bonus_watch_minutes: stored.tomorrow_bonus_watch_minutes,
            meals_completed_today: stored.meals_completed_today,
            synced_at_iso: stored.synced_at_iso,
          },
        },
        nowMs,
      );
      return 'answered';
    }

    if (PARENT_TRIAGED_INTENTS.has(work.intent as RelayIntentName)) {
      const card = buildTriageCardFromWork(work);
      let submitRes: { accepted: boolean; detail?: string };
      try {
        submitRes =
          work.intent === CRISIS_ALERT_INTENT
            ? await this.adapter.notifyCrisisAlert(card)
            : await this.adapter.submitTriageCard(card);
      } catch (err) {
        this.onLog?.(`[relay-listen] triage submit threw for ${work.op_id}, will retry: ${err instanceof Error ? err.message : String(err)}`);
        return 'retry';
      }
      if (!submitRes.accepted) {
        await this.transport.respond(
          {
            op_id: work.op_id,
            message_id: work.message_id,
            lease_epoch: work.lease_epoch,
            status: 'failed',
            response: null,
            error_code: 'triage_submit_rejected',
          },
          nowMs,
        );
        return 'failed';
      }
      const progressed = await this.transport.progress({
        op_id: work.op_id,
        lease_epoch: work.lease_epoch,
        status: 'awaiting_parent',
        nowMs,
      });
      if (!progressed) {
        this.onLog?.(`[relay-listen] stale lease or cancelled message for ${work.op_id}; skipping reconciler state`);
        return 'failed';
      }
      const choreStars = await resolveConfiguredChoreStars(this.policyProvider, work);
      await this.transport.upsertReconcilerState({
        queue_id: work.queue_id,
        op_id: work.op_id,
        message_id: work.message_id,
        child_id: work.child_id,
        intent: work.intent,
        ghome_op_id: null,
        decision: null,
        resolved_at: null,
        undoable_until: null,
        generation: 0,
        state: 'awaiting_parent',
        delivered_at: null,
        updated_at: new Date(nowMs).toISOString(),
        chore_stars: choreStars,
      });
      return 'triaged';
    }

    const deterministic = await this.resolvePolicyIntent(work);
    if (deterministic) {
      await this.transport.respond(
        {
          op_id: work.op_id,
          message_id: work.message_id,
          lease_epoch: work.lease_epoch,
          status: 'answered',
          response: deterministic,
        },
        nowMs,
      );
      return 'answered';
    }

    await this.transport.respond(
      {
        op_id: work.op_id,
        message_id: work.message_id,
        lease_epoch: work.lease_epoch,
        status: 'failed',
        response: null,
        error_code: 'policy_unavailable',
      },
      nowMs,
    );
    return 'failed';
  }

  private async handleVideoPermissionWorkItem(
    work: RelayUpstreamWorkItem,
    nowMs: number,
  ): Promise<WorkOutcome> {
    if (!work.payload || !validateIntentPayload('bobochang.youtube.video_permission.v1', 'request', work.payload).ok) {
      await this.transport.respond(
        {
          op_id: work.op_id,
          message_id: work.message_id,
          lease_epoch: work.lease_epoch,
          status: 'failed',
          response: null,
          error_code: 'invalid_video_permission_payload',
        },
        nowMs,
      );
      return 'failed';
    }

    const req = work.payload as unknown as VideoPermissionRequest;
    const parentAllowAi = this.policyProvider?.allowAiVideoPermission
      ? await this.policyProvider.allowAiVideoPermission(work.child_id)
      : null;
    const verdict = evaluateVideoPermissionPolicy(req, nowMs, this.defaultUndoWindowMs, {
      parentAllowAiInstantDecision: parentAllowAi,
    });

    if (verdict.action === 'approve' || verdict.action === 'decline') {
      const auditCard = buildTriageCardFromWork(work, verdict);
      let auditSubmitted = false;
      try {
        auditSubmitted = (await this.adapter.submitTriageCard(auditCard)).accepted;
      } catch (err) {
        this.onLog?.(`[relay-listen] video_permission audit card threw for ${work.op_id}: ${err instanceof Error ? err.message : String(err)}`);
        auditSubmitted = false;
      }
      // Fail-closed for instant AI approval: never silently auto-approve without emitting a parent audit card.
      if (verdict.action === 'approve' && !auditSubmitted) {
        await this.transport.respond(
          {
            op_id: work.op_id,
            message_id: work.message_id,
            lease_epoch: work.lease_epoch,
            status: 'failed',
            response: null,
            error_code: 'audit_card_submit_rejected',
          },
          nowMs,
        );
        return 'failed';
      }

      const auditPayload = {
        op_id: work.op_id,
        queue_id: work.queue_id,
        request_id: req.request_id,
        child_id: work.child_id,
        video_id: req.video_id,
        decision: verdict.decision,
        decided_by: verdict.decided_by,
        reply_message: verdict.reply_message,
        risk_level: req.safety_scan.risk_level,
        intelligibility_score: verdict.effective_intelligibility_score,
        requires_parent_pin: verdict.requires_parent_pin,
        undoable_until: verdict.undoable_until,
      };
      const settled = await this.transport.respond(
        {
          op_id: work.op_id,
          message_id: work.message_id,
          lease_epoch: work.lease_epoch,
          status: 'answered',
          response: {
            decision: verdict.decision,
            decided_by: verdict.decided_by,
            reply_message: verdict.reply_message,
            undoable_until: verdict.undoable_until,
            video_id: req.video_id,
          },
          video_permission_audit: auditPayload,
        },
        nowMs,
      );
      if (!settled.applied) {
        this.onLog?.(`[relay-listen] stale lease or terminal video_permission ${work.op_id}: ${settled.reason ?? 'not_applied'}`);
        return 'failed';
      }
      if (this.transport.recordVideoPermissionAudit && this.transport.getVideoPermissionAudit) {
        const persistedAudit = await this.transport.getVideoPermissionAudit(work.op_id);
        if (!persistedAudit) {
          await this.transport.recordVideoPermissionAudit(auditPayload, nowMs);
        }
      }
      return 'answered';
    }

    // Escalate to parent triage card (awaiting_parent)
    const card = buildTriageCardFromWork(work, verdict);
    let submitRes: { accepted: boolean; detail?: string };
    try {
      submitRes = await this.adapter.submitTriageCard(card);
    } catch (err) {
      this.onLog?.(`[relay-listen] video_permission triage submit threw for ${work.op_id}, will retry: ${err instanceof Error ? err.message : String(err)}`);
      return 'retry';
    }
    if (!submitRes.accepted) {
      await this.transport.respond(
        {
          op_id: work.op_id,
          message_id: work.message_id,
          lease_epoch: work.lease_epoch,
          status: 'failed',
          response: null,
          error_code: 'triage_submit_rejected',
        },
        nowMs,
      );
      return 'failed';
    }
    const progressed = await this.transport.progress({
      op_id: work.op_id,
      lease_epoch: work.lease_epoch,
      status: 'awaiting_parent',
      nowMs,
    });
    if (!progressed) {
      this.onLog?.(`[relay-listen] stale lease or cancelled video_permission for ${work.op_id}`);
      return 'failed';
    }
    await this.transport.upsertReconcilerState({
      queue_id: work.queue_id,
      op_id: work.op_id,
      message_id: work.message_id,
      child_id: work.child_id,
      intent: work.intent!,
      ghome_op_id: null,
      decision: null,
      resolved_at: null,
      undoable_until: null,
      generation: 0,
      state: 'awaiting_parent',
      delivered_at: null,
      updated_at: new Date(nowMs).toISOString(),
      bobochang_decision: 'awaiting_parent',
      decided_by: 'parent',
      reply_message: null,
      video_id: req.video_id,
    });
    return 'triaged';
  }

  private async handleDetailedDigestWorkItem(
    work: RelayUpstreamWorkItem,
    nowMs: number,
  ): Promise<WorkOutcome> {
    if (!work.payload || !validateIntentPayload('bobochang.activity.detailed_digest.v1', 'request', work.payload).ok) {
      await this.transport.respond(
        {
          op_id: work.op_id,
          message_id: work.message_id,
          lease_epoch: work.lease_epoch,
          status: 'failed',
          response: null,
          error_code: 'invalid_digest_payload',
        },
        nowMs,
      );
      return 'failed';
    }
    const digest = work.payload as unknown as ActivityDetailedDigestRequest;
    if (this.transport.putActivityDigest) {
      await this.transport.putActivityDigest(work.child_id, digest, nowMs);
    }
    const card = buildTriageCardFromWork(work);
    let cardAccepted = false;
    try {
      cardAccepted = (await this.adapter.submitTriageCard(card)).accepted;
    } catch (err) {
      this.onLog?.(`[relay-listen] digest card submit threw for ${work.op_id}: ${err instanceof Error ? err.message : String(err)}`);
      cardAccepted = false;
    }
    if (!cardAccepted) {
      // Leave leased (do not settle as answered) so the lease expires and the parent card is retried.
      return 'retry';
    }
    await this.transport.respond(
      {
        op_id: work.op_id,
        message_id: work.message_id,
        lease_epoch: work.lease_epoch,
        status: 'answered',
        response: { recorded: true, digest_id: digest.digest_id },
      },
      nowMs,
    );
    return 'answered';
  }

  private async resolvePolicyIntent(
    work: RelayUpstreamWorkItem,
  ): Promise<Record<string, unknown> | null> {
    switch (work.intent) {
      case 'bobochang.schedule.sync.v1': {
        const res = await this.policyProvider?.getScheduleSync?.(work.child_id);
        return res ? { ...res } : null;
      }
      case 'bobochang.chore.list.v1': {
        const res = await this.policyProvider?.getChoreList?.(work.child_id);
        return res ? { ...res } : null;
      }
      case 'bobochang.rewards.balance.v1': {
        const policySnap = await this.policyProvider?.getRewardsBalance?.(work.child_id);
        if (this.transport.getStarBalance) {
          const live = await this.transport.getStarBalance(work.child_id);
          return {
            balance_version: live.balance_version,
            total_stars: live.total_stars,
            streak_days: live.streak_days,
            available_rewards: policySnap?.available_rewards ?? [],
          };
        }
        return policySnap ? { ...policySnap } : null;
      }
      case 'bobochang.games.allowlist.v1': {
        const res = await this.policyProvider?.getGamesAllowlist?.(work.child_id);
        return res ? { ...res } : null;
      }
      default:
        return null;
    }
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.stopped = null;
    try {
      await this.register();
      await this.runOnce();
    } catch (err) {
      await this.stop();
      throw err;
    }
    if (this.stopped) return this.stopped;

    const safeTick = async (): Promise<void> => {
      if (!this.running || this.inFlight) return;
      this.inFlight = true;
      try {
        await this.runOnce();
      } catch (err) {
        this.onLog?.(`[relay-listen] tick error: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        this.inFlight = false;
      }
    };

    const safeReconcile = async (): Promise<void> => {
      if (!this.running || this.inFlight) return;
      this.inFlight = true;
      try {
        await this.reconcileOnce();
      } catch (err) {
        this.onLog?.(`[relay-listen] reconcile error: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        this.inFlight = false;
      }
    };

    this.pollTimer = setInterval(() => {
      void safeTick();
    }, this.pollIntervalMs);

    this.reconcileTimer = setInterval(() => {
      void safeReconcile();
    }, this.reconcileIntervalMs);

    await new Promise<void>((resolve) => {
      this.stopResolve = resolve;
    });
  }

  /** Every caller waits for the same shutdown, so none closes the store under a hand-off that is still being recorded. */
  async stop(): Promise<void> {
    if (this.running) {
      this.running = false;
      this.stopped = this.shutDown();
    }
    await this.stopped;
  }

  private async shutDown(): Promise<void> {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    await settlesWithin(this.settleHandoffs(), STOP_GRACE_MS);
    try {
      await this.transport.heartbeat(this.endpointId, 'offline');
    } catch {
      // silent-read-ok: best-effort offline heartbeat during listener shutdown
    }
    await this.adapter.close();
    this.stopResolve?.();
    this.stopResolve = null;
  }
}
