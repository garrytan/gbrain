/**
 * sync.ts — the connector sync orchestrator.
 *
 * Pipeline: resolve credential → build the real ConnectorClient → probe →
 * read the config-scalar watermark → list newest-first stopping at
 * (watermark − windowDays) → skip conversations whose `updatedAt` the source
 * already ingested → fetch the rest → spool in batches in the provider's
 * native-export shape → runTranscriptsIngest (reuses redaction, slugging,
 * splitting, idempotency) → advance the watermark ONLY on a clean run →
 * logIngest receipt → stamp last_sync_at → engine-branched embed kickoff →
 * prune the spool.
 *
 * All progress is keyed by (provider, source): the watermark, last_sync_at,
 * a `synced` ledger (conversation id → ingested updatedAt) that lets a capped
 * `--limit` run move on to older conversations, and a `failed` ledger. A
 * conversation that fails to fetch OR to ingest QUARANTINE_ATTEMPTS times at
 * the same updatedAt is quarantined: it no longer holds the watermark back,
 * but its entry stays until it imports and it is retried by id on a backoff
 * even after the watermark passes it (#6387, see failed-ledger.ts). While any
 * entry is unresolved the run reports `partial` with `unresolved`. An edit
 * (new updatedAt) or an uncapped `--full` retries it at once; a full listing that no
 * longer contains it drops it as `gone`. Aborts and auth stops never count as
 * a conversation's failure. Ingest outcomes are attributed per conversation
 * (session id = conversation id), so one failing conversation never blocks
 * its batch.
 *
 * STATE LIVES IN CONFIG SCALARS (`connectors.<p>.source.<id>.*`), NOT
 * op_checkpoint: op_checkpoint stores a completed-KEY set with no scalar since,
 * and purgeStaleCheckpoints GCs rows after 7 days — which would wipe the
 * watermark on any >7-day gap and trigger a full re-fetch (the exact hammer
 * that flags an account). The config table is durable and never GC'd.
 */

import type { BrainEngine } from '../engine.ts';
import { updateConfigIfFieldMatches } from '../engine-sql/config.ts';
import { shellQuote } from '../agent-output.ts';
import type { OperationContext } from '../ops/contract.ts';
import { runTranscriptsIngest } from '../transcripts/ingest.ts';
import type { TranscriptsIngestResult } from '../transcripts/ingest.ts';
import { submitEmbedBackfill } from '../embed-backfill-submit.ts';
import { runEmbedCore } from '../../commands/embed.ts';
import {
  ConnectorAuthError,
  ConnectorClient,
  ConnectorCredentialFormatError,
  ConnectorForbiddenError,
  ConnectorHttpError,
  ConnectorNetworkError,
  ConnectorRateLimitedError,
  ConnectorRunLimitError,
} from './client.ts';
import type { ConnectorFetch } from './client.ts';
import { getConnectorProvider } from './registry.ts';
import { resolveCredential } from './credentials.ts';
import { CONNECTOR_SPOOL_BATCH, pruneSpool, removeSpool, writeSpool } from './spool.ts';
import type { ChatHistoryProvider, ConnectorProviderName, ConversationStub, ProbeResult } from './types.ts';
import { QUARANTINE_ATTEMPTS, connectorTargetArgv, fullSyncArgv, planConnectorFetch, readFailedLedger, recordFailedAttempt } from './failed-ledger.ts';
import {
  authErrorAtKey,
  connectorSourceKey,
  DEFAULT_EMBED_KICKOFF_MIN_PAGES,
  DEFAULT_WINDOW_DAYS,
  readConnectorState,
  writeConnectorState,
} from './config-keys.ts';

export const CONNECTOR_SYNC_VERSION = 1;
export { QUARANTINE_ATTEMPTS };

export type ConnectorSyncStatus =
  | 'success'
  | 'nothing_new'
  | 'partial'
  | 'auth_required'
  | 'forbidden'
  | 'rate_limited'
  | 'dry_run'
  | 'not_supported';

export type EmbedKickoffOutcome =
  | 'postgres_submitted'
  | 'pglite_inline'
  | 'cooldown'
  | 'spend_capped'
  | 'stalled'
  | 'no_worker_surface'
  | 'below_threshold'
  | 'none';

export interface ConnectorSyncResult {
  status: ConnectorSyncStatus;
  provider: ConnectorProviderName;
  listed: number;
  fetched: number;
  fetchErrors: number;
  ingest?: {
    imported: number;
    skipped: number;
    errored: number;
    redactions: number;
    partsDeleted: number;
    cleanScan: boolean;
    drift: boolean;
  };
  watermarkAdvancedTo?: string;
  /** Listed conversations skipped because this source already ingested that updatedAt. */
  skippedUnchanged: number;
  /** Conversation ids quarantined after repeated fetch or ingest failures (retried by id on a backoff). */
  quarantined: string[];
  /** Conversation ids whose write was accepted and is still publishing: not synced, and they hold the watermark. */
  pending: string[];
  /** Conversations in the failed ledger after this run: not archived yet (#6387). */
  unresolved: number;
  /** Unresolved conversations that only a `--full` sync can retry (recorded before their org was). */
  held: string[];
  /** Failed conversations a complete `--full` listing no longer contains; dropped from the ledger. */
  gone: string[];
  spoolPaths: string[];
  embedKickoff: EmbedKickoffOutcome;
  /**
   * Why the run stopped early: CONSECUTIVE_FETCH_FAILURE_LIMIT fetches failed in a row (#7482), or it reached its
   * conversation cap, request ceiling or deadline (--limit, --max-requests, --deadline).
   */
  stopReason?: 'consecutive_fetch_failures' | 'max_requests' | 'deadline' | 'limit';
  capped?: boolean;
  noProgress?: boolean;
  no_progress?: boolean;
  repair_active?: boolean;
  repair_stalled?: boolean;
  remaining_listed?: number;
  resume_argv?: string[];
  resume_command?: string;
  /** Whether the listing reached its end. */
  listComplete?: boolean;
  /** Dry run: conversations a real run would fetch from what was listed. */
  wouldFetch?: number;
  hint?: string;
}

/**
 * #7482: this many conversation fetches failing in a row on a provider-wide error (a 5xx or no response, each after
 * its own bounded retries) stop the run. An item error such as a 404 says the provider is answering, so it resets the run.
 */
export const CONSECUTIVE_FETCH_FAILURE_LIMIT = 5;

type TerminalStatus = 'auth_required' | 'forbidden' | 'rate_limited';

/** Probe failures that end the run before listing; drift and network fall through to `partial`. */
const PROBE_TERMINAL: Partial<Record<Exclude<ProbeResult, { ok: true }>['kind'], TerminalStatus>> = {
  unauthorized: 'auth_required',
  invalid_credential: 'auth_required',
  forbidden_fingerprint: 'forbidden',
  rate_limited: 'rate_limited',
};

/** What the user does about a run that ended on a terminal status. */
function terminalHint(term: TerminalStatus, provider: ChatHistoryProvider): string {
  if (term === 'rate_limited') {
    return 'The provider is rate limiting this account; the sync stopped instead of retrying. Wait before the next ' +
      'sync (an automatic schedule picks up where this run stopped).';
  }
  if (term === 'forbidden') {
    return 'The provider blocked this request (bot/challenge). Use the cookie-capture lane or ' +
      'the official export + `gbrain transcripts ingest`.';
  }
  return provider.sessionInstructions();
}

export interface ConnectorSyncDeps {
  /** Pre-built client (tests). When absent, one is built from the credential. */
  client?: ConnectorClient;
  /** Fetch seam for the client + credential refresh. */
  fetchImpl?: ConnectorFetch;
  /** Override the transcripts ingest fn (tests). */
  runIngest?: typeof runTranscriptsIngest;
  /** Override the Postgres embed-kickoff submit (tests). */
  submitEmbedBackfill?: typeof submitEmbedBackfill;
  /** Override the PGLite inline embed (tests). */
  runEmbedCore?: typeof runEmbedCore;
  /** Injectable clock for the watermark trailing-window math + spool stamps. */
  now?: () => number;
  /** Injectable sleep/pacing override forwarded to a self-built client. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Base-URL override so a self-built client points at a fixture server. */
  baseUrlOverride?: string;
  log?: (msg: string) => void;
}

export interface ConnectorSyncOpts {
  provider: ConnectorProviderName;
  brainId?: string;
  /** Target source; default 'default'. */
  sourceId?: string;
  /** Ignore the watermark (first backfill / repair). */
  full?: boolean;
  /** False for scheduled autopilot runs; defaults to true for explicit CLI/direct runs. */
  explicit?: boolean;
  /** List-only preview: no detail fetches, no writes, no watermark change. */
  dryRun?: boolean;
  /** Max conversations fetched this run; a cap ⇒ NOT a clean run. */
  limit?: number;
  /** Gap-heal trailing window behind the watermark (days). Default 7. */
  windowDays?: number;
  /** Embed during ingest (default OFF — the kickoff catches up post-run). */
  embed?: boolean;
  /** Request ceiling for this run, capped at MAX_CONNECTOR_REQUESTS_PER_RUN (#7515). */
  maxRequests?: number;
  /** Epoch ms after which the run starts no request (#7515). */
  deadlineAt?: number;
  deadlineSec?: number;
  signal?: AbortSignal;
  /** The CLI's trusted-local operation context, handed to the transcripts ingest: a writer-claimed brain refuses the direct import without it. */
  context?: OperationContext;
  onProgress?: (p: { phase: 'list' | 'fetch' | 'ingest'; listed: number; fetched: number; imported: number }) => void;
  deps?: ConnectorSyncDeps;
}

type RepairBounds = Pick<ConnectorSyncOpts, 'limit' | 'maxRequests' | 'deadlineSec' | 'windowDays' | 'embed'>;
interface ConnectorRepair {
  version: 1;
  repairId: string;
  provider: ConnectorProviderName;
  sourceId: string;
  brain?: string;
  mode: 'full';
  startedAt: string;
  completed: Record<string, string>;
  failedInRepair?: Record<string, number>;
  bounds: RepairBounds;
  consecutiveNoProgress: number;
}

const SCHEDULED_REPAIR_STALL_THRESHOLD = 2;

async function prepareRepair(engine: BrainEngine, input: ConnectorSyncOpts, sourceId: string, now: () => number) {
  const key = connectorSourceKey(input.provider, sourceId, 'repair');
  const raw = await engine.getConfig(key);
  let repair: ConnectorRepair | undefined;
  let existed = false;
  let repairStalled = false;
  if (raw) {
    existed = true;
    try { repair = JSON.parse(raw) as ConnectorRepair; } catch { repair = undefined; }
    if (repair?.version !== 1 || repair.mode !== 'full' || repair.provider !== input.provider || repair.sourceId !== sourceId ||
        !repair.completed || !repair.bounds) throw new Error(`Invalid connector repair at ${key}; use --cancel-repair to discard it.`);
    const hasExplicitBounds = input.limit !== undefined || input.maxRequests !== undefined || input.deadlineSec !== undefined || input.deadlineAt !== undefined;
    if (input.explicit === false && !input.full && !hasExplicitBounds && (repair.consecutiveNoProgress ?? 0) >= SCHEDULED_REPAIR_STALL_THRESHOLD) {
      // Do not starve scheduled incremental syncs on a stalled tight-bound repair; preserve the record for explicit CLI action.
      repair = undefined;
      existed = false;
      repairStalled = true;
    }
  } else if (input.full && !input.dryRun) {
    repair = {
      version: 1, repairId: crypto.randomUUID(), provider: input.provider, sourceId, brain: input.brainId, mode: 'full',
      startedAt: new Date(now()).toISOString(), completed: {}, failedInRepair: {}, bounds: {}, consecutiveNoProgress: 0,
    };
  }
  const prior = repair?.bounds;
  const bounds: RepairBounds = {
    limit: input.limit ?? prior?.limit,
    maxRequests: input.maxRequests ?? prior?.maxRequests,
    deadlineSec: input.deadlineSec ?? (input.deadlineAt === undefined ? prior?.deadlineSec : Math.max(1, Math.ceil((input.deadlineAt - now()) / 1000))),
    windowDays: input.windowDays ?? prior?.windowDays,
    embed: input.embed || prior?.embed,
  };
  const opts = {
    ...input, ...bounds, brainId: input.brainId ?? repair?.brain,
    deadlineAt: input.deadlineAt ?? (bounds.deadlineSec === undefined ? undefined : now() + bounds.deadlineSec * 1000),
  };
  let persisted = existed;
  let cancelledExternally = false;
  async function saveRepair(clear = false): Promise<boolean> {
    if (!repair || input.dryRun || cancelledExternally) return false;
    const nextValue = clear ? '' : JSON.stringify(repair);
    if (persisted) {
      const updated = await updateConfigIfFieldMatches(engine, key, 'repairId', repair.repairId, nextValue);
      if (!updated) {
        cancelledExternally = true;
        return false;
      }
      persisted = !clear;
      return true;
    }
    await engine.setConfig(key, nextValue);
    persisted = !clear;
    return true;
  }
  if (repair && !input.dryRun) repair.bounds = bounds;
  return { repair, existed, repairStalled, opts, saveRepair };
}

function setResume(base: ConnectorSyncResult, opts: ConnectorSyncOpts, sourceId: string, remaining: number, progress: number) {
  if (base.stopReason === 'consecutive_fetch_failures') return;
  if (base.capped && !base.stopReason && base.listComplete) base.stopReason = 'limit';
  if (!base.stopReason) return;
  const argv = ['gbrain', 'connectors', 'sync', opts.provider, ...connectorTargetArgv(sourceId, opts.brainId)];
  if (opts.maxRequests !== undefined) argv.push('--max-requests', String(opts.maxRequests));
  if (opts.deadlineSec !== undefined) argv.push('--deadline', `${opts.deadlineSec}s`);
  if (opts.limit !== undefined) argv.push('--limit', String(opts.limit));
  if (opts.windowDays !== undefined) argv.push('--window-days', String(opts.windowDays));
  if (opts.embed) argv.push('--embed');
  if (opts.dryRun) argv.push('--dry-run');
  base.resume_argv = argv;
  base.resume_command = shellQuote(argv);
  base.remaining_listed = remaining;
  const durableCompletions = progress + (base.ingest?.imported ?? 0) + (base.ingest?.skipped ?? 0);
  base.no_progress = base.noProgress = durableCompletions === 0;
}

async function listStubs(provider: ChatHistoryProvider, client: ConnectorClient, opts: ConnectorSyncOpts, stopBefore: string | undefined) {
  const stubs: ConversationStub[] = [];
  try {
    for await (const stub of provider.listConversations(client, { signal: opts.signal, stopBefore })) {
      stubs.push(stub);
      opts.onProgress?.({ phase: 'list', listed: stubs.length, fetched: 0, imported: 0 });
    }
    return { stubs, listErrored: false };
  } catch (error) {
    return { stubs, listErrored: true, error };
  }
}

/** Subtract `days` from an ISO timestamp, returning a Z-form ISO string. */
export function subtractDays(iso: string, days: number, now: () => number): string {
  const base = iso ? Date.parse(iso) : now();
  const ms = (Number.isFinite(base) ? base : now()) - days * 86_400_000;
  return new Date(ms).toISOString();
}

function buildClient(
  provider: ChatHistoryProvider,
  cred: import('./types.ts').ConnectorCredential,
  opts: ConnectorSyncOpts,
  deps: ConnectorSyncDeps,
): ConnectorClient {
  if (deps.client) return deps.client;
  return new ConnectorClient({
    baseUrl: deps.baseUrlOverride ?? provider.baseUrl,
    headers: () => provider.authHeaders(cred),
    refresh: provider.refreshAccessToken ? (client) => provider.refreshAccessToken!(cred, client) : undefined,
    maxRequests: opts.maxRequests,
    deadlineAt: opts.deadlineAt,
    fetchImpl: deps.fetchImpl,
    sleep: deps.sleep,
    now: deps.now,
    log: deps.log,
  });
}

/**
 * Run one connector sync. Never throws for the expected terminal states
 * (auth_required / forbidden / not_supported) — they are returned so callers
 * (CLI + minion handler) can surface them without a stack trace.
 */
export async function runConnectorSync(
  engine: BrainEngine,
  input: ConnectorSyncOpts,
): Promise<ConnectorSyncResult> {
  const deps = input.deps ?? {};
  const now = deps.now ?? Date.now;
  const runIngest = deps.runIngest ?? runTranscriptsIngest;
  const sourceId = input.sourceId ?? 'default';
  const log = deps.log ?? (() => {});
  const provider = getConnectorProvider(input.provider);
  const base = createBaseSyncResult(input.provider);

  if (!provider) {
    return { ...base, status: 'not_supported', hint: `no live connector for '${input.provider}'` };
  }

  const { repair, existed, repairStalled, opts, saveRepair } = await prepareRepair(engine, input, sourceId, now);
  if (repairStalled) base.repair_stalled = true;
  const effectiveFull = !!(opts.full || repair);
  const windowDays = opts.windowDays ?? DEFAULT_WINDOW_DAYS;
  base.repair_active = existed;
  let repairProgress = 0;
  const resolved = resolveCredential(opts.provider);
  if (!resolved) {
    return { ...base, status: 'auth_required', hint: provider.sessionInstructions() };
  }

  const client = buildClient(provider, resolved.cred, opts, deps);

  // Probe first: a dead credential must not burn a full list+fetch or persist a new repair.
  const probe = await provider.probe(client, opts.signal);
  if (!probe.ok) {
    const term = PROBE_TERMINAL[probe.kind];
    if (term === 'auth_required' && !opts.dryRun) await stampAuthError(engine, opts.provider, now);
    if (term) return { ...base, status: term, hint: probe.kind === 'invalid_credential' ? probe.detail : terminalHint(term, provider) };
    // drift / network → surface as forbidden-ish partial with the detail.
    return { ...base, status: 'partial', hint: `probe failed: ${probe.detail}` };
  }
  if (repair && !opts.dryRun) {
    base.repair_active = await saveRepair();
  }

  // Resolve the trailing-window since bound from this source's watermark.
  const watermark = (await readConnectorState(engine, opts.provider, sourceId, 'watermark_iso')) ?? '';
  const syncedKey = connectorSourceKey(opts.provider, sourceId, 'synced');
  const failedKey = connectorSourceKey(opts.provider, sourceId, 'failed');
  const synced = await readLedger<string>(engine, syncedKey);
  const failed = await readFailedLedger(engine, opts.provider, sourceId);
  const saveLedgers = async () => {
    await engine.setConfig(syncedKey, JSON.stringify(synced));
    await engine.setConfig(failedKey, JSON.stringify(failed));
    await saveRepair();
  };
  const stopBefore = !effectiveFull && watermark ? subtractDays(watermark, windowDays, now) : undefined;

  // LIST (metadata) — collect stubs newer than the window bound, newest-first.
  const { stubs, listErrored, error: e } = await listStubs(provider, client, opts, stopBefore);
  base.listed = stubs.length;
  base.listComplete = !listErrored;
  const maxUpdatedAt = stubs.reduce((max, s) => s.updatedAt && s.updatedAt > max ? s.updatedAt : max, watermark);
  if (listErrored) {
    if (e instanceof ConnectorRunLimitError) base.stopReason = e.reason;
    const term = classifyThrow(e);
    if (term) {
      if (term === 'auth_required' && !opts.dryRun) await stampAuthError(engine, opts.provider, now);
      return { ...base, status: term, hint: terminalHint(term, provider) };
    }
    log(`[connector] list error: ${e instanceof Error ? e.message : String(e)}`);
  }
  const bounded = opts.limit !== undefined || opts.maxRequests !== undefined || opts.deadlineSec !== undefined || opts.deadlineAt !== undefined;
  const plan = planConnectorFetch({
    stubs, synced, failed, full: effectiveFull, limit: opts.limit, bounded, nowMs: now(), routesByOrg: !!provider.routesByOrg,
    repairCompleted: repair?.completed ?? (effectiveFull ? {} : undefined), repairFailed: repair?.failedInRepair,
  });

  // A complete --full listing is the provider's whole history: a failed
  // conversation it no longer contains cannot be archived any more.
  if (effectiveFull && !listErrored && !opts.dryRun && !plan.capped && !opts.signal?.aborted) {
    const listedIds = new Set(stubs.map(s => s.id));
    for (const id of Object.keys(failed)) {
      if (listedIds.has(id)) continue;
      delete failed[id];
      base.gone.push(id);
    }
    if (base.gone.length) await saveLedgers();
  }

  if (stubs.length === 0 && !listErrored && !opts.signal?.aborted && Object.keys(failed).length === 0) {
    if (!opts.dryRun) await writeConnectorState(engine, opts.provider, sourceId, 'last_sync_at', new Date(now()).toISOString());
    await saveRepair(true);
    if (!opts.dryRun) base.repair_active = false;
    return { ...base, status: 'nothing_new' };
  }

  // Skip what this source already holds and what waits on its retry backoff,
  // BEFORE the cap, so a capped run reaches conversations earlier runs did
  // not; due retained failures get reserved slots under the cap (#6387).
  const quarantined = [...plan.waiting];
  base.skippedUnchanged = plan.skippedUnchanged;
  base.held = plan.held;
  const capped = plan.capped;
  base.capped = capped;
  const retryIds = new Set(plan.retries.map(s => s.id));
  const toFetch = [...plan.retries, ...plan.listed];

  if (opts.dryRun) {
    if (listErrored && base.stopReason) setResume(base, opts, sourceId, plan.remaining + toFetch.length, 0);
    const hint = unresolvedHint(base, opts.provider, sourceId, opts.brainId) ??
      (listErrored ? `the listing stopped early; ${toFetch.length} conversation(s) listed so far would be fetched` : `${toFetch.length} conversation(s) would be fetched`);
    return { ...base, status: listErrored ? 'partial' : 'dry_run', listed: stubs.length, unresolved: Object.keys(failed).length, listComplete: !listErrored, wouldFetch: toFetch.length, hint };
  }

  // FETCH details + spool + ingest, in batches (memory-bounded; banks progress).
  const spoolPaths: string[] = [];
  let fetched = 0;
  let fetchErrors = 0;
  let blockingFailures = 0;
  let importedTotal = 0;
  let skippedTotal = 0;
  let erroredTotal = 0;
  let redactionsTotal = 0;
  let partsDeletedTotal = 0;
  let allBatchesClean = true;
  let anyDrift = false;
  let aborted = false;
  let consecutiveFetchFailures = 0;

  const spoolFormat = provider.spoolFormat; // capture: nested closures lose narrowing
  const batches = chunk(toFetch, CONNECTOR_SPOOL_BATCH);
  for (let bi = 0; bi < batches.length && !aborted && !base.stopReason; bi++) {
    const batch = batches[bi];
    const convs: Array<Record<string, unknown>> = [];
    const convStubs: ConversationStub[] = [];
    for (const stub of batch) {
      if (opts.signal?.aborted) break;
      try {
        convs.push(await provider.fetchConversation(client, stub.id, { signal: opts.signal, orgId: stub.orgId }));
        convStubs.push(stub);
        fetched++;
        consecutiveFetchFailures = 0;
        opts.onProgress?.({ phase: 'fetch', listed: stubs.length, fetched, imported: importedTotal });
      } catch (e) {
        // A cancelled run, or one at its request ceiling or deadline, says nothing about the conversation: no strike.
        if (opts.signal?.aborted) { aborted = true; break; }
        if (e instanceof ConnectorRunLimitError) { base.stopReason = e.reason; break; }
        const term = classifyThrow(e);
        if (term) {
          if (term === 'auth_required') await stampAuthError(engine, opts.provider, now);
          // Ingest whatever we already collected this batch before returning.
          if (convs.length) await ingestBatch();
          await saveLedgers();
          return { ...base, status: term, listed: stubs.length, fetched, fetchErrors, spoolPaths, hint: terminalHint(term, provider) };
        }
        fetchErrors++;
        const attempts = recordFailure(stub, null);
        log(`[connector] fetch error for ${stub.id} (attempt ${attempts}): ${e instanceof Error ? e.message : String(e)}`);
        const providerWide = e instanceof ConnectorNetworkError || (e instanceof ConnectorHttpError && e.status >= 500);
        consecutiveFetchFailures = providerWide ? consecutiveFetchFailures + 1 : 0;
        if (consecutiveFetchFailures >= CONSECUTIVE_FETCH_FAILURE_LIMIT) {
          base.stopReason = 'consecutive_fetch_failures';
          break;
        }
      }
    }
    if (convs.length) await ingestBatch();
    await saveLedgers();

    /**
     * Count one failure; quarantined conversations stop blocking the
     * watermark, and a retry by id never blocked it (the watermark describes
     * listed history).
     */
    function recordFailure(stub: ConversationStub, code: string | null): number {
      if (repair) {
        const counts = repair.failedInRepair ??= {};
        counts[stub.id] = (failed[stub.id]?.updatedAt === (stub.updatedAt ?? '') ? counts[stub.id] ?? 0 : 0) + 1;
      }
      const { attempts } = recordFailedAttempt(failed, stub, now(), code);
      if (attempts >= QUARANTINE_ATTEMPTS) quarantined.push(stub.id);
      else if (!retryIds.has(stub.id)) blockingFailures++;
      return attempts;
    }

    async function ingestBatch(): Promise<void> {
      const stamp = `${new Date(now()).toISOString().replace(/[:.]/g, '-')}-b${bi}`;
      const spoolPath = writeSpool(opts.provider, convs, stamp);
      spoolPaths.push(spoolPath);
      try {
        const r: TranscriptsIngestResult = await runIngest(engine, {
          paths: [spoolPath],
          sourceId,
          format: spoolFormat,
          embed: opts.embed ?? false,
          context: opts.context,
        });
        importedTotal += r.pages.imported;
        skippedTotal += r.pages.skipped;
        erroredTotal += r.pages.errored;
        redactionsTotal += r.redactions;
        partsDeletedTotal += r.partsDeleted;
        if (!r.cleanScan) allBatchesClean = false;
        // A file-level problem (unreadable spool, drift, dropped lines) fails
        // the whole batch; otherwise each conversation stands on its own
        // session outcome. A conversation with no session had nothing to import.
        const fileFailed = r.files.some(f => f.error || f.drift || f.truncated || f.skippedLines > 0);
        const sessions = new Map(r.files.flatMap(f => f.sessions).map(s => [s.sessionId, s]));
        for (const stub of convStubs) {
          const session = sessions.get(stub.id);
          if (fileFailed || session?.error) {
            const attempts = recordFailure(stub, session?.code ?? null);
            log(`[connector] ingest error for ${stub.id} (attempt ${attempts}): ${session?.error ?? 'spool file failed to ingest'}`);
            continue;
          }
          // An accepted write still publishing is neither synced nor a failure: the next run waits on the same
          // request (transcripts ingest derives its id), and until then the conversation holds the watermark.
          if (session?.pending) {
            base.pending.push(stub.id);
            if (!retryIds.has(stub.id)) blockingFailures++;
            continue;
          }
          if (stub.updatedAt) synced[stub.id] = stub.updatedAt;
          if (repair) {
            repair.completed[stub.id] = stub.updatedAt ?? '';
            if (repair.failedInRepair) delete repair.failedInRepair[stub.id];
            repairProgress++;
          }
          delete failed[stub.id];
        }
        if (r.driftFiles > 0) anyDrift = true;
        opts.onProgress?.({ phase: 'ingest', listed: stubs.length, fetched, imported: importedTotal });
      } finally {
        removeSpool(spoolPath); // §3A: unredacted spool never lingers
      }
    }
  }

  base.fetched = fetched;
  base.fetchErrors = fetchErrors;
  base.spoolPaths = spoolPaths;
  base.ingest = {
    imported: importedTotal,
    skipped: skippedTotal,
    errored: erroredTotal,
    redactions: redactionsTotal,
    partsDeleted: partsDeletedTotal,
    cleanScan: allBatchesClean,
    drift: anyDrift,
  };

  base.quarantined = quarantined;
  // Quarantined conversations no longer hold the watermark back.
  const clean = !listErrored && blockingFailures === 0 && !capped && !opts.signal?.aborted && !base.stopReason;
  const repairDone = clean && allBatchesClean && base.pending.length === 0;
  if (!opts.signal?.aborted) setResume(base, opts, sourceId, Math.max(0, plan.remaining + toFetch.length - fetched - fetchErrors), repairProgress);
  if (base.pending.length > 0 && repairProgress === 0 && importedTotal === 0 && skippedTotal === 0) {
    base.no_progress = base.noProgress = true;
  }

  // Advance the watermark ONLY on a clean run.
  if (clean && maxUpdatedAt && maxUpdatedAt !== watermark) {
    await writeConnectorState(engine, opts.provider, sourceId, 'watermark_iso', maxUpdatedAt);
    base.watermarkAdvancedTo = maxUpdatedAt;
    // Synced conversations older than the next run's list window are never
    // listed again, so their entries are dead weight. Failed entries stay
    // until they import (#6387): they are the only record of the omission.
    const floor = subtractDays(maxUpdatedAt, windowDays, now);
    for (const [id, updatedAt] of Object.entries(synced)) if (updatedAt < floor) delete synced[id];
    await saveLedgers();
  }
  if (repair) {
    repair.consecutiveNoProgress = base.noProgress ? repair.consecutiveNoProgress + 1 : 0;
    const saved = await saveRepair(repairDone);
    base.repair_active = saved && !repairDone;
  }

  await writeReceipt(engine, base, sourceId, clean, now);
  base.embedKickoff = await maybeKickoffEmbed(engine, sourceId, importedTotal, opts, deps, log);
  pruneSpool(opts.provider, 0);

  base.unresolved = Object.keys(failed).length;
  base.hint = unresolvedHint(base, opts.provider, sourceId, opts.brainId);
  base.status =
    !clean || fetchErrors > 0 || !allBatchesClean || aborted || base.unresolved > 0 || base.pending.length > 0
      ? 'partial'
      : importedTotal === 0
        ? 'nothing_new'
        : 'success';
  return base;
}

function createBaseSyncResult(provider: ConnectorProviderName): ConnectorSyncResult {
  return {
    status: 'success',
    provider,
    listed: 0,
    fetched: 0,
    fetchErrors: 0,
    skippedUnchanged: 0,
    quarantined: [],
    pending: [],
    unresolved: 0,
    held: [],
    gone: [],
    spoolPaths: [],
    embedKickoff: 'none',
  };
}

async function writeReceipt(engine: BrainEngine, result: ConnectorSyncResult, sourceId: string, clean: boolean, now: () => number) {
  const { provider, listed, fetched, fetchErrors, spoolPaths, ingest } = result;
  await engine.logIngest({
    source_id: sourceId,
    source_type: 'connector',
    source_ref: `${provider}:${spoolPaths.length} batch(es)`,
    pages_updated: [], // slugs are per-batch; the receipt records counts in summary
    summary:
      `connector ${provider}: listed ${listed}, fetched ${fetched}, ` +
      `imported ${ingest?.imported}, skipped ${ingest?.skipped}, errors ${fetchErrors}` +
      (ingest?.drift ? ', DRIFT' : ''),
  });

  // Stamp last_sync_at (success + nothing_new both count as "we ran").
  await writeConnectorState(engine, provider, sourceId, 'last_sync_at', new Date(now()).toISOString());
  // Clear a stale auth_error stamp on a clean run.
  if (clean) await engine.setConfig(authErrorAtKey(provider), '');
}

/** What the run left unarchived (failed or still publishing) and the command that shows it. */
function unresolvedHint(base: ConnectorSyncResult, provider: ConnectorProviderName, sourceId: string, brainId?: string): string | undefined {
  const parts: string[] = [];
  const target = connectorTargetArgv(sourceId, brainId);
  if (base.stopReason === 'consecutive_fetch_failures') {
    parts.push(`Stopped after ${CONSECUTIVE_FETCH_FAILURE_LIMIT} conversation fetches failed in a row; the provider may be ` +
      'throttling or down. The next sync resumes from the same place.');
  } else if (base.resume_command) {
    const reason = base.stopReason === 'limit' ? '--limit' : base.stopReason;
    parts.push(`Stopped at ${reason}; ${base.remaining_listed} listed conversation(s) left${base.listComplete ? '' : ' (listing incomplete)'}. ` +
      (base.noProgress
        ? (base.pending.length > 0
            ? `No durable progress yet (${base.pending.length} write(s) still publishing); wait for publication before retrying \`${base.resume_command}\`.`
            : `No progress. Raise --max-requests or --deadline before retrying \`${base.resume_command}\`.`) +
          (base.repair_active ? ` To cancel: \`${shellQuote(['gbrain', 'connectors', 'sync', provider, ...target, '--cancel-repair'])}\`.` : '')
        : `Resume with \`${base.resume_command}\`.`));
  }
  if (base.unresolved > 0) {
    parts.push(
      `${base.unresolved} conversation(s) not archived yet; sync retries them automatically ` +
      `(\`${shellQuote(['gbrain', 'connectors', 'status', provider, ...target, '--json'])}\` lists them).` +
      (base.held.length
        ? ` ${base.held.length} recorded before their organization was tracked need one full re-sync, which ` +
          `re-downloads the whole history: ask the user, then run \`${shellQuote(fullSyncArgv(provider, sourceId, brainId))}\`.`
        : ''));
  }
  if (base.repair_stalled) {
    parts.push(`An active full repair made no progress on repeated runs; this scheduled sync ran incrementally. Raise --max-requests or --deadline when resuming, or run \`${shellQuote(['gbrain', 'connectors', 'sync', provider, ...target, '--cancel-repair'])}\`.`);
  }
  if (base.pending.length) {
    parts.push(`${base.pending.length} conversation(s) were accepted and are still publishing; the next sync `
      + `finishes them without a second write (\`${shellQuote(['gbrain', 'sources', 'writer', 'status', ...target, '--json'])}\` shows the queue).`);
  }
  return parts.length ? parts.join(' ') : undefined;
}

export async function maybeKickoffEmbed(
  engine: BrainEngine,
  sourceId: string,
  imported: number,
  opts: ConnectorSyncOpts,
  deps: ConnectorSyncDeps,
  log: (msg: string) => void,
): Promise<EmbedKickoffOutcome> {
  if (opts.embed) return 'none'; // already embedded during ingest
  const min = await readIntConfig(engine, `connectors.embed_kickoff_min_pages`, DEFAULT_EMBED_KICKOFF_MIN_PAGES);
  if (imported < min) return 'below_threshold';

  if (engine.kind === 'postgres') {
    const submit = deps.submitEmbedBackfill ?? submitEmbedBackfill;
    try {
      const r = await submit(engine, sourceId, { reason: 'connector-sync' });
      const status = (r as { status?: string }).status;
      if (status === 'submitted') return 'postgres_submitted';
      if (status === 'cooldown') return 'cooldown';
      if (status === 'spend_capped') return 'spend_capped';
      if (status === 'stalled') return 'stalled';
      if (status === 'no_worker_surface') return 'no_worker_surface';
      return 'none';
    } catch (e) {
      log(`[connector] embed kickoff (postgres) failed: ${e instanceof Error ? e.message : String(e)}`);
      return 'none';
    }
  }

  // PGLite: submitEmbedBackfill REFUSES (no_worker_surface) and a stuck waiting
  // row cooldown-blocks later submits — so drain inline instead (ER-1).
  const embed = deps.runEmbedCore ?? runEmbedCore;
  try {
    await embed(engine, { stale: true, sourceId });
    return 'pglite_inline';
  } catch (e) {
    log(`[connector] embed kickoff (pglite inline) failed: ${e instanceof Error ? e.message : String(e)}`);
    return 'none';
  }
}

async function readLedger<T>(engine: BrainEngine, key: string): Promise<Record<string, T>> {
  const raw = await engine.getConfig(key);
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, T> : {};
  } catch {
    return {};
  }
}

async function readIntConfig(engine: BrainEngine, key: string, fallback: number): Promise<number> {
  const v = await engine.getConfig(key);
  if (v === null) return fallback;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

async function stampAuthError(engine: BrainEngine, provider: ConnectorProviderName, now: () => number): Promise<void> {
  await engine.setConfig(authErrorAtKey(provider), new Date(now()).toISOString());
}

/** Map a thrown client error to a terminal sync status, or null if non-terminal. */
function classifyThrow(e: unknown): TerminalStatus | null {
  if (e instanceof ConnectorAuthError || e instanceof ConnectorCredentialFormatError) return 'auth_required';
  if (e instanceof ConnectorForbiddenError) return 'forbidden';
  if (e instanceof ConnectorRateLimitedError) return 'rate_limited';
  return null;
}

function chunk<T>(arr: T[], size: number): T[][] {
  if (arr.length === 0) return [];
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}
