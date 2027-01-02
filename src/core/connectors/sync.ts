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
 * (new updatedAt) or `--full` retries it at once; a `--full` listing that no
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
import type { OperationContext } from '../ops/contract.ts';
import { onOlderPagesElsewhere, runTranscriptsIngest } from '../transcripts/ingest.ts';
import { ownerDecides, previewConversations, readKnownConversations, type KnownConversations, type PageRef, type PreviewState } from '../transcripts/known-conversations.ts';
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
import { mayHaveLibrary } from '../engine-sql/libraries.ts';
import { connectorSignInWorked, resolveCredential, signInAccount, takeOverSignIn } from './credentials.ts';
import { LockStolenError } from '../db-lock.ts';
import { CONNECTOR_SPOOL_BATCH, CONNECTOR_SPOOL_BYTES, pruneSpool, removeSpool, writeSpool } from './spool.ts';
import type { FailedLedger, OlderIn } from './failed-ledger.ts';
import type { ChatHistoryProvider, ConnectorProviderName, ConversationStub, ProbeResult } from './types.ts';
import { chooseAsNew, chosenAsNew, QUARANTINE_ATTEMPTS, TOOL_RESULTS_MISSING, fullSyncArgv, planConnectorFetch, readFailedLedger, recordFailedAttempt, recordUndecided, olderGone, rememberOlder, toolResultsNote, undecided } from './failed-ledger.ts';
import {
  authErrorAtKey,
  connectorRef,
  connectorRefArgs,
  connectorSourceKey,
  listErrorKey,
  DEFAULT_EMBED_KICKOFF_MIN_PAGES,
  DEFAULT_WINDOW_DAYS,
  readConnectorState,
  signInMark,
  sourceNotChosen,
  writeConnectorState,
  type ConnectorRef,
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
  /** The name of the sign-in, when it isn't the default one. */
  account?: string;
  listed: number;
  fetched: number;
  fetchErrors: number;
  ingest?: {
    imported: number;
    skipped: number;
    errored: number;
    redactions: number;
    partsDeleted: number;
    /** Conversations left out because their owner purged a page of theirs. A count: this result is also a job's, which others can read. */
    purged?: number;
    /** Conversations a first sync left out because their page was deleted here. A count, as above. */
    deleted?: number;
    cleanScan: boolean;
    drift: boolean;
  };
  watermarkAdvancedTo?: string;
  /** Listed conversations skipped because this source already ingested that updatedAt. */
  skippedUnchanged: number;
  /** Conversations an older page from another program already holds whole: nothing was written for them. */
  alreadyThere: number;
  /** Conversations of which such an older page lacks messages: those are on a page of their own. */
  continued: number;
  /** How many of both have their older page in another source, which a search has to read to find them. A count, as above. */
  olderElsewhere: number;
  /** Conversations of which an older page went away with its source, which was archived or removed since. */
  olderGone: number;
  /** Conversations written this run: new ones, and ones that went on. */
  saved: number;
  /** Those of `saved` that went on and have a page gbrain wrote. */
  wentOn: number;
  /** Conversations not saved until their owner decides about an older page that may be the same one (`--same`, `--as-new`). */
  undecided: number;
  /** Dry run: what the brain has of the listed conversations. Only the sync, which fetches each once, compares the texts. */
  preview?: ConnectorPreview;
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
   * request ceiling or deadline (#7515: MAX_CONNECTOR_REQUESTS_PER_RUN, --max-requests, --deadline).
   */
  stopReason?: 'consecutive_fetch_failures' | 'max_requests' | 'deadline';
  /** Why the probe or the conversation list failed: what the run did not reach is unknown, not "nothing new". */
  listError?: string;
  /** Dry run: whether the listing reached its end; a listing that stopped early makes the preview `partial`. */
  listComplete?: boolean;
  /** Dry run: conversations a real run would fetch from what was listed. */
  wouldFetch?: number;
  hint?: string;
}

export interface ConnectorPreview {
  new: number;
  already_there: number;
  continued: number;
  unsure: number;
  /** The unsure ones, with the older page that looks like each. */
  maybe_same: Array<{ id: string; title?: string; page?: PageRef }>;
}

/**
 * #7482: this many conversation fetches failing in a row on a provider-wide error (a 5xx or no response, each after
 * its own bounded retries) stop the run. An item error such as a 404 says the provider is answering, so it resets the run.
 */
export const CONSECUTIVE_FETCH_FAILURE_LIMIT = 5;

type TerminalStatus = 'auth_required' | 'forbidden' | 'rate_limited';

/**
 * True when the provider refused the run or did not answer it, so a scheduler must see a failure (#13596). A run that
 * stopped at its own `--limit`, request ceiling or deadline, or left conversations in the retry ledger, continues by itself.
 */
export function isFailedConnectorSync(r: Pick<ConnectorSyncResult, 'status' | 'listError' | 'stopReason'>): boolean {
  return ['auth_required', 'forbidden', 'rate_limited', 'not_supported'].includes(r.status)
    || r.listError !== undefined || r.stopReason === 'consecutive_fetch_failures';
}

/** Probe failures that end the run before listing; drift and network fall through to `partial`. */
const PROBE_TERMINAL: Partial<Record<Exclude<ProbeResult, { ok: true }>['kind'], TerminalStatus>> = {
  unauthorized: 'auth_required',
  invalid_credential: 'auth_required',
  forbidden_fingerprint: 'forbidden',
  rate_limited: 'rate_limited',
};

/** What the user does about a run that ended on a terminal status. */
function terminalHint(term: TerminalStatus, provider: ChatHistoryProvider, account?: string): string {
  if (term === 'rate_limited') {
    return 'The provider is rate limiting this account; the sync stopped instead of retrying. Wait before the next ' +
      'sync (an automatic schedule picks up where this run stopped).';
  }
  if (term === 'forbidden') {
    return 'The provider blocked this request (bot/challenge). Use the cookie-capture lane or ' +
      'the official export + `gbrain transcripts ingest`.';
  }
  return provider.sessionInstructions(account);
}

export interface ConnectorSyncDeps {
  /** Pre-built client (tests). When absent, one is built from the credential. */
  client?: ConnectorClient;
  requestTimeoutMs?: number;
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
  /** Which of several sign-ins; each has its own progress. */
  account?: string;
  /** Target source; default 'default'. */
  sourceId?: string;
  /** The sign-in that source was named for (`chosenSource`), null when none was saved then. The sync refuses another one. Absent: the caller didn't look. */
  signIn?: string | null;
  /** Ignore the watermark (first backfill / repair). */
  full?: boolean;
  /** List-only preview: no detail fetches, no writes, no watermark change. */
  dryRun?: boolean;
  /** Max conversations fetched this run; a cap ⇒ NOT a clean run. */
  limit?: number;
  /** Conversations whose older page is the same one: leave them on it. */
  same?: readonly string[];
  /** Conversations to save on a page of their own although an older page looks like them. */
  asNew?: readonly string[];
  /** Gap-heal trailing window behind the watermark (days). Default 7. */
  windowDays?: number;
  /** Embed during ingest (default OFF — the kickoff catches up post-run). */
  embed?: boolean;
  /** Request ceiling for this run, capped at MAX_CONNECTOR_REQUESTS_PER_RUN (#7515). */
  maxRequests?: number;
  /** Epoch ms after which the run starts no request (#7515). */
  deadlineAt?: number;
  signal?: AbortSignal;
  /** False once this run's lock has run out or is somebody else's; `signal` may have been used for something else by then. */
  holdsLock?: () => boolean;
  /** The CLI's trusted-local operation context, handed to the transcripts ingest: a writer-claimed brain refuses the direct import without it. */
  context?: OperationContext;
  onProgress?: (p: { phase: 'list' | 'fetch' | 'ingest'; listed: number; fetched: number; imported: number; saved?: number; toFetch?: number }) => void;
  deps?: ConnectorSyncDeps;
}

/** Subtract `days` from an ISO timestamp, returning a Z-form ISO string. */
export function subtractDays(iso: string, days: number, now: () => number): string {
  const base = iso ? Date.parse(iso) : now();
  const ms = (Number.isFinite(base) ? base : now()) - days * 86_400_000;
  return new Date(ms).toISOString();
}

/** A service that stops answering in the middle would hold the run, and its lock, for good. */
const REQUEST_TIMEOUT_MS = 180_000;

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
    refresh: provider.refreshAccessToken ? (client, signal) => provider.refreshAccessToken!(cred, client, signal) : undefined,
    maxRequests: opts.maxRequests,
    deadlineAt: opts.deadlineAt,
    requestTimeoutMs: deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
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
  opts: ConnectorSyncOpts,
): Promise<ConnectorSyncResult> {
  const deps = opts.deps ?? {};
  const now = deps.now ?? Date.now;
  const runIngest = deps.runIngest ?? runTranscriptsIngest;
  const sourceId = opts.sourceId ?? 'default';
  const windowDays = opts.windowDays ?? DEFAULT_WINDOW_DAYS;
  const log = deps.log ?? (() => {});
  const provider = getConnectorProvider(opts.provider);
  const account = signInAccount(opts.account), ref = connectorRef(opts.provider, account);
  const base: ConnectorSyncResult = {
    status: 'success',
    provider: opts.provider,
    ...(ref === opts.provider ? {} : { account }),
    listed: 0,
    fetched: 0,
    fetchErrors: 0,
    skippedUnchanged: 0,
    alreadyThere: 0,
    continued: 0,
    saved: 0,
    wentOn: 0, olderElsewhere: 0, olderGone: 0,
    undecided: 0,
    quarantined: [],
    pending: [],
    unresolved: 0,
    held: [],
    gone: [],
    spoolPaths: [],
    embedKickoff: 'none',
  };

  if (!provider) {
    return { ...base, status: 'not_supported', hint: `no live connector for '${opts.provider}'` };
  }

  if (!opts.dryRun) await takeOverSignIn(opts.provider);
  const resolved = resolveCredential(opts.provider, account);
  if (!resolved) {
    return { ...base, status: 'auth_required', hint: provider.sessionInstructions(account) };
  }

  if (!opts.dryRun && opts.signIn !== undefined && opts.signIn !== signInMark(resolved.cred)) {
    throw new Error(`Nothing was synced: ${ref} was signed in again meanwhile, and ${sourceNotChosen(ref)}`);
  }

  // Batches are removed inline; this clears what an interrupted sync left behind.
  if (!opts.dryRun) pruneSpool(opts.provider);

  const client = buildClient(provider, resolved.cred, opts, deps);

  // Probe first: a dead credential must not burn a full list+fetch.
  const probe = await provider.probe(client, opts.signal);
  if (!probe.ok) {
    const term = PROBE_TERMINAL[probe.kind];
    if (term === 'auth_required' && !opts.dryRun) await stampAuthError(engine, ref, now);
    if (term) return { ...base, status: term, hint: probe.kind === 'invalid_credential' ? probe.detail : terminalHint(term, provider, account) };
    // drift / network → surface as forbidden-ish partial with the detail.
    if (opts.signal?.aborted) return { ...base, status: 'partial' };
    return { ...base, status: 'partial', listError: probe.detail, hint: `probe failed: ${probe.detail}` };
  }
  if (!opts.dryRun) await connectorSignInWorked(opts.provider, account);

  // Resolve the trailing-window since bound from this source's watermark.
  const watermark = opts.full ? '' : (await readConnectorState(engine, ref, sourceId, 'watermark_iso')) ?? '';
  const syncedKey = connectorSourceKey(ref, sourceId, 'synced');
  const failedKey = connectorSourceKey(ref, sourceId, 'failed');
  const synced = await readLedger<string>(engine, syncedKey);
  const failed = await readFailedLedger(engine, ref, sourceId);
  const olderKey = connectorSourceKey(ref, sourceId, 'older_in'), olderIn: OlderIn = await readLedger(engine, olderKey);
  let olderWas = JSON.stringify(olderIn);
  /** Whoever took the lock over reads the same progress and writes it from then on. */
  const stillOurs = () => {
    if (opts.signal?.reason instanceof LockStolenError) throw opts.signal.reason;
    if (opts.holdsLock?.() === false) throw new LockStolenError(ref);
  };
  const saveLedgers = async () => {
    stillOurs();
    await engine.setConfig(syncedKey, JSON.stringify(synced));
    await engine.setConfig(failedKey, JSON.stringify(failed));
    if (JSON.stringify(olderIn) !== olderWas) await engine.setConfig(olderKey, olderWas = JSON.stringify(olderIn));
  };
  applyChoices(failed, synced, olderIn, sourceId, opts.same ?? [], opts.asNew ?? []);
  if ((opts.same?.length || opts.asNew?.length) && !opts.dryRun) await saveLedgers();
  base.olderGone = await olderGone(engine, olderIn);
  const stopBefore = watermark ? subtractDays(watermark, windowDays, now) : undefined;

  // LIST (metadata) — collect stubs newer than the window bound, newest-first.
  const stubs: ConversationStub[] = [];
  let maxUpdatedAt = watermark;
  let listErrored = false;
  try {
    for await (const stub of provider.listConversations(client, { signal: opts.signal, stopBefore })) {
      stubs.push(stub);
      if (stub.updatedAt && stub.updatedAt > maxUpdatedAt) maxUpdatedAt = stub.updatedAt;
      opts.onProgress?.({ phase: 'list', listed: stubs.length, fetched: 0, imported: 0 });
    }
  } catch (e) {
    listErrored = true;
    if (e instanceof ConnectorRunLimitError) base.stopReason = e.reason;
    const term = classifyThrow(e);
    if (term) {
      if (term === 'auth_required' && !opts.dryRun) await stampAuthError(engine, ref, now);
      return { ...base, status: term, hint: terminalHint(term, provider, account) };
    }
    const message = e instanceof Error ? e.message : String(e);
    log(`[connector] list error: ${message}`);
    if (!base.stopReason && !opts.signal?.aborted) base.listError = message;
  }
  base.listed = stubs.length;
  // `last_sync_at` below only says that a sync ran; doctor reads this to tell a complete listing from a failed one.
  if (!opts.dryRun && (base.listError || !listErrored)) await engine.setConfig(listErrorKey(ref, sourceId), base.listError ?? '');

  // A complete --full listing is the provider's whole history: a failed
  // conversation it no longer contains cannot be archived any more.
  if (opts.full && !listErrored && !opts.dryRun) {
    base.gone = dropUnlisted(failed, stubs);
    const listed = new Set(stubs.map(({ id }) => id));
    for (const id of new Set(Object.values(olderIn).flat())) if (!listed.has(id)) rememberOlder(olderIn, id, []);
    await saveLedgers();
  }

  if (stubs.length === 0 && !listErrored && Object.keys(failed).length === 0) {
    if (!opts.dryRun) await writeConnectorState(engine, ref, sourceId, 'last_sync_at', new Date(now()).toISOString());
    return { ...base, status: 'nothing_new' };
  }

  // What other programs' pages already hold.
  const unseen = stubs.filter(s => !failed[s.id] && synced[s.id] !== s.updatedAt && !opts.asNew?.includes(s.id));
  const wanted = [...unseen, ...Object.entries(failed).map(([id, e]) => ({ id, updatedAt: e.updatedAt, createdAt: undefined }))];
  const harness = provider.spoolFormat;
  let known: KnownConversations | undefined;
  const preview = new Map<string, { state: PreviewState; page?: PageRef }>();
  if (wanted.length) {
    const starts = wanted.map(s => s.createdAt);
    known = await readKnownConversations(engine, starts.every(s => !!s) ? (starts as string[]).reduce((a, b) => (a < b ? a : b)) : undefined);
    for (const [id, found] of await previewConversations(engine, known, harness, sourceId, unseen)) preview.set(id, found);
  }

  // Skip what this source already holds and what waits on its retry backoff,
  // BEFORE the cap, so a capped run reaches conversations earlier runs did
  // not; due retained failures get reserved slots under the cap (#6387).
  const plan = planConnectorFetch({
    stubs, synced, failed, full: !!opts.full, limit: opts.limit, nowMs: now(), routesByOrg: !!provider.routesByOrg,
  });
  const quarantined = [...plan.waiting];
  base.skippedUnchanged = plan.skippedUnchanged;
  base.held = plan.held;
  const capped = plan.capped;
  const retryIds = new Set(plan.retries.map(s => s.id));
  const toFetch = [...plan.retries, ...plan.listed];
  const progress = (phase: 'fetch' | 'ingest') => opts.onProgress?.({ phase, listed: stubs.length, fetched, imported: importedTotal, saved: base.saved, toFetch: toFetch.length });

  if (opts.dryRun) {
    const hint = listErrored ? `the listing stopped early; ${toFetch.length} conversation(s) listed so far would be fetched${base.listError ? ` (${base.listError})` : ''}` : `${toFetch.length} conversation(s) would be fetched`;
    const waiting = undecided(failed);
    base.undecided = waiting.length;
    return { ...base, preview: previewCounts(stubs, preview, failed, synced), status: listErrored ? 'partial' : 'dry_run', listed: stubs.length, unresolved: Object.keys(failed).length - waiting.length, listComplete: !listErrored, wouldFetch: toFetch.length, hint };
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
  let purgedTotal = 0;
  let deletedTotal = 0;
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
    let convBytes = 0;
    let spools = 0;
    for (const stub of batch) {
      if (opts.signal?.aborted) { aborted = true; break; }
      let conv: Record<string, unknown>;
      try {
        conv = await fetchReadable(engine, provider, client, stub, opts.signal);
        fetched++;
        consecutiveFetchFailures = 0;
        progress('fetch');
      } catch (e) {
        // A cancelled run, or one at its request ceiling or deadline, says nothing about the conversation: no strike.
        if (opts.signal?.aborted) { aborted = true; break; }
        if (e instanceof ConnectorRunLimitError) { base.stopReason = e.reason; break; }
        const term = classifyThrow(e);
        if (term) {
          if (term === 'auth_required') await stampAuthError(engine, ref, now);
          // Ingest whatever we already collected this batch before returning.
          if (convs.length) await ingestBatch();
          await saveLedgers();
          return { ...base, status: term, listed: stubs.length, fetched, fetchErrors, spoolPaths, hint: terminalHint(term, provider, account) };
        }
        fetchErrors++;
        const attempts = recordFailure(stub, (e as { code?: unknown } | null)?.code === TOOL_RESULTS_MISSING ? TOOL_RESULTS_MISSING : null);
        log(`[connector] fetch error for ${stub.id} (attempt ${attempts}): ${e instanceof Error ? e.message : String(e)}`);
        const providerWide = e instanceof ConnectorNetworkError || (e instanceof ConnectorHttpError && e.status >= 500);
        consecutiveFetchFailures = providerWide ? consecutiveFetchFailures + 1 : 0;
        if (consecutiveFetchFailures >= CONSECUTIVE_FETCH_FAILURE_LIMIT) {
          base.stopReason = 'consecutive_fetch_failures';
          break;
        }
        continue;
      }
      const bytes = Buffer.byteLength(JSON.stringify(conv));
      if (convs.length && convBytes + bytes > CONNECTOR_SPOOL_BYTES) await ingestBatch();
      convs.push(conv);
      convStubs.push(stub);
      convBytes += bytes;
    }
    if (convs.length) await ingestBatch();
    await saveLedgers();

    /**
     * Count one failure; quarantined conversations stop blocking the
     * watermark, and a retry by id never blocked it (the watermark describes
     * listed history).
     */
    function recordFailure(stub: ConversationStub, code: string | null): number {
      const { attempts } = recordFailedAttempt(failed, stub, now(), code);
      if (attempts >= QUARANTINE_ATTEMPTS) quarantined.push(stub.id);
      else if (!retryIds.has(stub.id)) blockingFailures++;
      return attempts;
    }

    async function ingestBatch(): Promise<void> {
      stillOurs();
      const stamp = `${new Date(now()).toISOString().replace(/[:.]/g, '-')}-b${bi}${spools++ ? `-${spools}` : ''}`;
      const spoolPath = writeSpool(opts.provider, convs, stamp);
      spoolPaths.push(spoolPath);
      progress('ingest');
      try {
        const r: TranscriptsIngestResult = await runIngest(engine, {
          paths: [spoolPath],
          sourceId,
          format: spoolFormat,
          embed: opts.embed ?? false,
          context: opts.context,
          onSession: stillOurs,
          known,
          asNew: [...opts.asNew ?? [], ...chosenAsNew(failed)],
          // A sign-in without progress lists everything, also what was deleted here after another one had brought it in.
          leaveOutDeleted: !opts.full && !watermark,
        });
        base.alreadyThere += r.sessionsAlreadyThere ?? 0;
        base.continued += r.sessionsContinued ?? 0;
        base.olderElsewhere += onOlderPagesElsewhere(r, sourceId).length;
        importedTotal += r.pages.imported;
        skippedTotal += r.pages.skipped;
        erroredTotal += r.pages.errored;
        redactionsTotal += r.redactions;
        partsDeletedTotal += r.partsDeleted;
        purgedTotal += r.sessionsSkippedPurged ?? 0;
        deletedTotal += r.sessionsSkippedDeleted ?? 0;
        if (!r.cleanScan) allBatchesClean = false;
        // A file-level problem (unreadable spool, drift, dropped lines) fails
        // the whole batch; otherwise each conversation stands on its own
        // session outcome. A conversation with no session had nothing to import,
        // unless it failed before: coming back without its messages doesn't settle that.
        const fileFailed = r.files.some(f => f.error || f.drift || f.truncated || f.skippedLines > 0);
        const sessions = new Map(r.files.flatMap(f => f.sessions).map(s => [s.sessionId, s]));
        for (const stub of convStubs) {
          const session = sessions.get(stub.id);
          const emptied = !session && !!failed[stub.id];
          if (fileFailed || emptied || session?.error) {
            const attempts = recordFailure(stub, session?.code ?? null);
            log(`[connector] ingest error for ${stub.id} (attempt ${attempts}): ${session?.error ?? (fileFailed ? 'spool file failed to ingest' : 'the conversation came back without its messages')}`);
            continue;
          }
          if (session?.skipped && ownerDecides(session.skipped)) {
            recordUndecided(failed, stub, now(), session.skipped, { title: session.title, page: session.olderPage });
            continue;
          }
          // An accepted write still publishing is neither synced nor a failure: the next run waits on the same
          // request (transcripts ingest derives its id), and until then the conversation holds the watermark.
          if (session?.pending) {
            base.pending.push(stub.id);
            if (!retryIds.has(stub.id)) blockingFailures++;
            continue;
          }
          if (session?.statuses?.includes('imported')) {
            base.saved++;
            if (!session.olderPage && preview.get(stub.id)?.state === 'continued') base.wentOn++;
          }
          if (stub.updatedAt) synced[stub.id] = stub.updatedAt;
          rememberOlder(olderIn, stub.id, (session?.olderSources ?? []).filter(source => source !== sourceId));
          delete failed[stub.id];
        }
        if (r.driftFiles > 0) anyDrift = true;
        progress('ingest');
      } finally {
        removeSpool(spoolPath); // §3A: unredacted spool never lingers
      }
      convs.length = 0;
      convStubs.length = 0;
      convBytes = 0;
    }
  }

  stillOurs();
  base.fetched = fetched;
  base.fetchErrors = fetchErrors;
  base.spoolPaths = spoolPaths;
  base.ingest = {
    imported: importedTotal,
    skipped: skippedTotal,
    errored: erroredTotal,
    redactions: redactionsTotal,
    partsDeleted: partsDeletedTotal,
    ...(purgedTotal ? { purged: purgedTotal } : {}),
    ...(deletedTotal ? { deleted: deletedTotal } : {}),
    cleanScan: allBatchesClean,
    drift: anyDrift,
  };

  base.quarantined = quarantined.filter(id => !ownerDecides(failed[id]?.code));
  // Quarantined conversations no longer hold the watermark back.
  const clean = !listErrored && blockingFailures === 0 && !capped && !opts.signal?.aborted && !base.stopReason;

  // Advance the watermark ONLY on a clean run.
  if (clean && maxUpdatedAt && maxUpdatedAt !== watermark) {
    await writeConnectorState(engine, ref, sourceId, 'watermark_iso', maxUpdatedAt);
    base.watermarkAdvancedTo = maxUpdatedAt;
    // Synced conversations older than the next run's list window are never
    // listed again, so their entries are dead weight. Failed entries stay
    // until they import (#6387): they are the only record of the omission.
    const floor = subtractDays(maxUpdatedAt, windowDays, now);
    for (const [id, updatedAt] of Object.entries(synced)) if (updatedAt < floor) delete synced[id];
    await saveLedgers();
  }

  base.olderGone = await olderGone(engine, olderIn);

  // Receipt (written by the orchestrator, NOT runTranscriptsIngest).
  await logReceipt(engine, sourceId, base);

  // Stamp last_sync_at (success + nothing_new both count as "we ran").
  await writeConnectorState(engine, ref, sourceId, 'last_sync_at', new Date(now()).toISOString());
  // Clear a stale auth_error stamp on a clean run.
  if (clean) await engine.setConfig(authErrorAtKey(ref), '');

  // Embed kickoff (engine-branched; below-threshold is a no-op).
  base.embedKickoff = await maybeKickoffEmbed(engine, sourceId, importedTotal, opts, deps, log);

  base.undecided = undecided(failed).length;
  base.unresolved = Object.keys(failed).length - base.undecided;
  base.hint = unresolvedHint(base, ref, sourceId, toolResultsNote(Object.values(failed))) ?? base.hint;
  base.status =
    fetchErrors > 0 || capped || !allBatchesClean || listErrored || aborted || base.stopReason || base.unresolved > 0 || base.pending.length > 0
      ? 'partial'
      : importedTotal === 0
        ? 'nothing_new'
        : 'success';
  return base;
}

function applyChoices(failed: FailedLedger, synced: Record<string, string>, olderIn: OlderIn, sourceId: string, same: readonly string[], asNew: readonly string[]): void {
  for (const id of same) {
    if (!ownerDecides(failed[id]?.code)) continue;
    const { page } = failed[id];
    if (page && page.source_id !== sourceId) rememberOlder(olderIn, id, [page.source_id]);
    synced[id] = failed[id].updatedAt;
    delete failed[id];
  }
  for (const id of asNew) chooseAsNew(failed, id, synced[id]);
}

/** Keeps the owner's answer about conversations that wait for it; the next sync acts on it. The caller holds the sign-in's sync lock. */
export async function keepChoices(engine: BrainEngine, ref: ConnectorRef, sourceId: string, same: readonly string[], asNew: readonly string[]): Promise<void> {
  const syncedKey = connectorSourceKey(ref, sourceId, 'synced');
  const synced = await readLedger<string>(engine, syncedKey), failed = await readFailedLedger(engine, ref, sourceId);
  const waits = (id: string) => ownerDecides(failed[id]?.code);
  const olderKey = connectorSourceKey(ref, sourceId, 'older_in'), olderIn: OlderIn = await readLedger(engine, olderKey);
  applyChoices(failed, synced, olderIn, sourceId, same, asNew.filter(waits));
  if (same.length) await engine.setConfig(olderKey, JSON.stringify(olderIn));
  await engine.setConfig(syncedKey, JSON.stringify(synced));
  await engine.setConfig(connectorSourceKey(ref, sourceId, 'failed'), JSON.stringify(failed));
}

/** Names the service only: readers of the source get this, and a sign-in's own name can be an email address. */
async function logReceipt(engine: BrainEngine, sourceId: string, r: ConnectorSyncResult): Promise<void> {
  await engine.logIngest({
    source_id: sourceId,
    source_type: 'connector',
    source_ref: `${r.provider}:${r.spoolPaths.length} batch(es)`,
    pages_updated: [], // slugs are per-batch; the receipt records counts in summary
    summary:
      `connector ${r.provider}: listed ${r.listed}, fetched ${r.fetched}, ` +
      `imported ${r.ingest?.imported ?? 0}, skipped ${r.ingest?.skipped ?? 0}, errors ${r.fetchErrors}` +
      (r.ingest?.drift ? ', DRIFT' : ''),
  });
}

function previewCounts(stubs: readonly ConversationStub[], found: ReadonlyMap<string, { state: PreviewState; page?: PageRef }>, failed: FailedLedger, synced: Record<string, string>): ConnectorPreview {
  const counts: ConnectorPreview = { new: 0, already_there: 0, continued: 0, unsure: 0, maybe_same: [] };
  for (const stub of stubs) {
    const entry = failed[stub.id];
    const waits = ownerDecides(entry?.code);
    const seen = found.get(stub.id) ?? { state: waits ? 'unsure' as const : !entry && synced[stub.id] === stub.updatedAt ? 'already_there' as const : 'new' as const, page: entry?.page };
    counts[seen.state]++;
    if (seen.state === 'unsure') counts.maybe_same.push({ id: stub.id, ...(stub.title ? { title: stub.title } : {}), ...(seen.page ? { page: { slug: seen.page.slug, source_id: seen.page.source_id } } : {}) });
  }
  return counts;
}

/** Forget the failed conversations a complete listing no longer contains; returns their ids. */
function dropUnlisted(failed: Record<string, unknown>, stubs: readonly ConversationStub[]): string[] {
  const listed = new Set(stubs.map(s => s.id));
  const gone = Object.keys(failed).filter(id => !listed.has(id));
  for (const id of gone) delete failed[id];
  return gone;
}

/** One conversation with its tool steps; a failure when they are hidden and this brain may hold a library. */
async function fetchReadable(engine: BrainEngine, provider: ChatHistoryProvider, client: ConnectorClient, stub: ConversationStub, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const conv = await provider.fetchConversation(client, stub.id, { signal, orgId: stub.orgId });
  if (provider.hidesToolResults?.(conv) && await mayHaveLibrary(engine)) {
    throw Object.assign(new Error(`${provider.name}: the response leaves out what a tool returned, so the conversation can't be checked for library text and was not saved`), { code: TOOL_RESULTS_MISSING });
  }
  return conv;
}

/** What the run left unarchived (failed or still publishing) and the command that shows it. */
function unresolvedHint(base: ConnectorSyncResult, ref: ConnectorRef, sourceId: string, toolResults: string): string | undefined {
  const parts: string[] = [];
  if (base.listError) {
    parts.push(`The conversation list stopped early (${base.listError}); conversations past that point were not seen. ` +
      'The next sync lists them again; if this persists, use the official export + `gbrain transcripts ingest`.');
  }
  if (base.stopReason === 'consecutive_fetch_failures') {
    parts.push(`Stopped after ${CONSECUTIVE_FETCH_FAILURE_LIMIT} conversation fetches failed in a row; the provider may be ` +
      'throttling or down. The next sync resumes from the same place.');
  } else if (base.stopReason) {
    parts.push(`Stopped at the run's ${base.stopReason === 'deadline' ? 'deadline' : 'request limit'} before every ` +
      `conversation was fetched. Run \`gbrain connectors sync ${connectorRefArgs(ref).join(' ')}\` again (without --full) to continue: conversations ` +
      'already imported are skipped.');
  }
  if (base.unresolved > 0) {
    parts.push(
      `${base.unresolved} conversation(s) not archived yet; sync retries them automatically ` +
      `(\`gbrain connectors status ${connectorRefArgs(ref).join(' ')} --json\` lists them).` +
      (toolResults ? ` ${toolResults}.` : '') +
      (base.held.length
        ? ` ${base.held.length} recorded before their organization was tracked need one full re-sync, which ` +
          `re-downloads the whole history: ask the user, then run \`${fullSyncArgv(ref, sourceId).join(' ')}\`.`
        : ''));
  }
  if (base.undecided > 0) {
    parts.push(`${base.undecided} conversation(s) wait for your decision, because an older page may be the same one: ` +
      `\`gbrain connectors status ${connectorRefArgs(ref).join(' ')} --json\` shows each with its page. Then run \`gbrain connectors sync ${connectorRefArgs(ref).join(' ')} --source ${sourceId}\` ` +
      'with `--same <id>` to leave it on the older page, or `--as-new <id>` to save it on a page of its own as well.');
  }
  if (base.pending.length) {
    parts.push(`${base.pending.length} conversation(s) were accepted and are still publishing; the next sync `
      + `finishes them without a second write (\`gbrain sources writer status --source ${sourceId} --json\` shows the queue).`);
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
  if (opts.signal?.aborted) return 'none';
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

async function stampAuthError(engine: BrainEngine, ref: ConnectorRef, now: () => number): Promise<void> {
  await engine.setConfig(authErrorAtKey(ref), new Date(now()).toISOString());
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
