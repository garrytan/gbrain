/**
 * recorded-run.ts — one import of a chat service that runs inside gbrain and can be watched from outside it: the admin
 * page starts a preview, a sample or a whole import and reads how far it is; the daily sync leaves the same record.
 *
 * The record is one config key per sign-in and source, so it outlives the page that started the run and a restart. Whoever
 * runs it holds the sign-in's sync lock (the one every `connector-sync` job takes) and writes a beat; a record that says
 * `running` without a fresh beat was cut off. Stopping goes through a second key, because the run may be in another process.
 */
import { randomUUID } from 'node:crypto';
import { inspectLock, isLockHolderLive, LockStolenError, tryAcquireDbLock, type DbLockHandle } from '../db-lock.ts';
import type { BrainEngine } from '../engine.ts';
import { redactCredentialText } from '../creds/redact.ts';
import { backgroundContext } from '../persistence/background-context.ts';
import { authErrorAtKey, autoSyncKey, chosenSource, connectorRef, connectorSourceKey, DEFAULT_SYNC_FLOOR_MIN, isConnectorSyncStale, isTruthy, readConnectorState, sourceIdKey, syncFloorMinKey, type ConnectorRef } from './config-keys.ts';
import { listConnectorAccounts } from './credentials.ts';
import { fullSyncArgv, readFailedLedger, undecided } from './failed-ledger.ts';
import { connectorProviderNames, whenBlocked } from './registry.ts';
import { runConnectorSync, type ConnectorSyncDeps, type ConnectorSyncOpts, type ConnectorSyncResult } from './sync.ts';
import type { ConnectorProviderName } from './types.ts';

export const SERVICE_NAME: Record<ConnectorProviderName, string> = { chatgpt: 'ChatGPT', claude: 'Claude', perplexity: 'Perplexity' };
export const connectorSyncLockId = (ref: ConnectorRef): string => `gbrain-connector-sync:${ref}`;

export const RUN_KINDS = ['preview', 'sample', 'all', 'daily'] as const;
export type RunKind = typeof RUN_KINDS[number];
export type RunState = 'running' | 'done' | 'more' | 'stopped' | 'interrupted' | 'failed';
export interface RunRecord {
  id: string;
  kind: RunKind;
  state: RunState;
  step: 'listing' | 'fetching' | 'saving' | null;
  listed: number;
  fetched: number;
  saved: number;
  to_fetch: number | null;
  counts: { new: number; already_there: number; continued: number; unsure: number } | null;
  started_at: string;
  finished_at: string | null;
  message: string | null;
  /** What the service said about the sign-in, so the page can ask for a new one. */
  sign_in_problem: 'expired' | 'blocked' | null;
  /** The run's last sign of life. */
  beat_at: string;
}

const CUT_OFF = { state: 'interrupted', message: 'This run was cut off. What was saved stays; start it again and it goes on from there.' } as const;
const SAMPLE = 5;
const BEAT_MS = 2_000;
/** Written at least this often while nothing changes. */
const QUIET_BEAT_MS = 20_000;
const CUT_OFF_MS = 90_000;
/** Renewed while the run lives, so a crash frees the service within minutes. */
export const CONNECTOR_SYNC_LOCK_MIN = 5;
const LOCK_RENEW_MS = 60_000, LOCK_ANSWER_MS = 30_000;

/** The source that imports started without naming one go into. */
export const importSource = async (engine: BrainEngine): Promise<string> => (await engine.getConfig(sourceIdKey())) || 'default';

export async function readRun(engine: BrainEngine, ref: ConnectorRef, sourceId: string, nowMs = Date.now()): Promise<RunRecord | null> {
  const raw = await engine.getConfig(connectorSourceKey(ref, sourceId, 'run'));
  if (!raw) return null;
  let run: RunRecord;
  try { run = JSON.parse(raw) as RunRecord; } catch { return null; }
  if (run.state !== 'running' || nowMs - Date.parse(run.beat_at) < CUT_OFF_MS) return run;
  return { ...run, state: 'interrupted', step: null, finished_at: run.beat_at, message: 'GBrain was restarted during this run. What was saved stays; start it again and it goes on from there.' };
}

/** False when a sync is running that keeps no record, such as one in a terminal: only who started it can stop it. */
export async function stopRun(engine: BrainEngine, ref: ConnectorRef, sourceId: string): Promise<boolean> {
  const run = await readRun(engine, ref, sourceId);
  if (run?.state === 'running') await engine.setConfig(connectorSourceKey(ref, sourceId, 'stop_run'), run.id);
  else if (await syncsElsewhere(engine, ref)) return false;
  return true;
}

async function syncsElsewhere(engine: BrainEngine, ref: ConnectorRef): Promise<boolean> {
  const held = await inspectLock(engine, connectorSyncLockId(ref));
  return held !== null && isLockHolderLive(held, CONNECTOR_SYNC_LOCK_MIN);
}

export interface StartRunOpts {
  provider: ConnectorProviderName;
  /** The name of the sign-in, for one that has a name of its own. */
  account?: string;
  sourceId: string;
  kind: RunKind;
  deps?: ConnectorSyncDeps;
  /** More options for the sync. */
  sync?: Partial<ConnectorSyncOpts>;
  /** The caller's own lock, which it also gives back. */
  lock?: DbLockHandle;
  log?: (line: string) => void;
  beatMs?: number;
  renewMs?: number;
  /** How long the lock holds without a renewal. */
  lockMs?: number;
}

/** Starts a run and returns as soon as it is recorded; `finished` rejects only for a caller with a lock of its own, which has a queue to tell. Null while another sync of that sign-in runs. */
export async function startRun(engine: BrainEngine, opts: StartRunOpts): Promise<{ run: RunRecord; finished: Promise<{ run: RunRecord; result: ConnectorSyncResult | null }> } | null> {
  const { provider, account, sourceId, kind } = opts, ref = connectorRef(provider, account);
  const lock = opts.lock ?? await tryAcquireDbLock(engine, connectorSyncLockId(ref), CONNECTOR_SYNC_LOCK_MIN);
  if (!lock) return null;
  const at = () => new Date().toISOString();
  const run: RunRecord = { id: randomUUID(), kind, state: 'running', step: 'listing', listed: 0, fetched: 0, saved: 0, to_fetch: null, counts: null, started_at: at(), finished_at: null, message: null, sign_in_problem: null, beat_at: at() };
  const runKey = connectorSourceKey(ref, sourceId, 'run'), stopKey = connectorSourceKey(ref, sourceId, 'stop_run');
  let written = '';
  const write = async () => {
    const { beat_at: _beat, ...rest } = run, now = JSON.stringify(rest);
    if (now === written && Date.now() - Date.parse(run.beat_at) < QUIET_BEAT_MS) return;
    run.beat_at = at();
    await engine.setConfig(runKey, JSON.stringify(run));
    written = now;
  };
  try {
    if (kind === 'daily') await engine.setConfig(connectorSourceKey(ref, sourceId, 'daily_tried_at'), run.started_at);
    await write();
  } catch (error) { if (!opts.lock) await lock.release(); throw error; }

  const stop = new AbortController();
  let stopped = false, lockLost = false, renewedAt = Date.now(), beating: Promise<void> | null = null;
  const loseLock = () => { lockLost = true; stop.abort(new LockStolenError(lock.id)); };
  /** A lock that couldn't be renewed in its time may be somebody else's already. */
  const holdsLock = () => {
    if (!lockLost && Date.now() - renewedAt >= (opts.lockMs ?? CONNECTOR_SYNC_LOCK_MIN * 60_000)) loseLock();
    return !lockLost;
  };
  /** False once somebody else has the lock: the record is theirs then, like everything else the run would write. */
  const isOurs = async (renewMs: number) => {
    if (!holdsLock() || Date.now() - renewedAt < renewMs) return !lockLost;
    const asked = Date.now();
    if (await lock.refresh({ signal: AbortSignal.timeout(LOCK_ANSWER_MS) })) renewedAt = asked;
    else loseLock();
    return !lockLost;
  };
  const beat = async () => {
    if (!await isOurs(opts.renewMs ?? LOCK_RENEW_MS)) return;
    await write();
    if (await engine.getConfig(stopKey) === run.id) { stopped = true; stop.abort(); }
  };
  const timer = setInterval(() => { beating ??= beat().catch(() => { /* the next beat tries again */ }).finally(() => { beating = null; }); }, opts.beatMs ?? BEAT_MS);
  (timer as { unref?: () => void }).unref?.();

  const work = async () => {
    let result: ConnectorSyncResult | null = null;
    try {
      const signals = [stop.signal, ...(opts.sync?.signal ? [opts.sync.signal] : [])];
      result = await runConnectorSync(engine, {
        ...opts.sync, provider, account, sourceId,
        ...(kind === 'preview' ? { dryRun: true } : { context: backgroundContext(engine, sourceId) }), ...(kind === 'sample' ? { limit: SAMPLE } : {}),
        signal: AbortSignal.any(signals), holdsLock, deps: opts.deps,
        onProgress: p => {
          run.step = p.phase === 'list' ? 'listing' : p.phase === 'fetch' ? 'fetching' : 'saving';
          Object.assign(run, { listed: p.listed, fetched: p.fetched, saved: p.saved ?? 0, to_fetch: p.toFetch ?? null });
          opts.sync?.onProgress?.(p);
        },
      });
      Object.assign(run, ending(SERVICE_NAME[provider], kind, result, fullSyncArgv(ref, sourceId).join(' ')), { listed: result.listed, fetched: Math.max(run.fetched, result.fetched), saved: result.saved });
      run.counts = result.preview
        ? { new: result.preview.new, already_there: result.preview.already_there, continued: result.preview.continued, unsure: result.preview.unsure }
        : { new: Math.max(0, result.saved - result.continued - result.wentOn), already_there: result.alreadyThere + result.skippedUnchanged, continued: result.continued + result.wentOn, unsure: undecided(await readFailedLedger(engine, ref, sourceId)).length };
      if (run.state === 'failed' && result.listed === 0) run.counts = null;
      if (lockLost || opts.sync?.signal?.aborted) Object.assign(run, CUT_OFF);
      else if (stopped && run.state !== 'failed') Object.assign(run, { state: 'stopped', message: kind === 'preview' ? 'Stopped. Nothing was saved.' : 'Stopped. What was saved stays; start the import again and it goes on from there.' });
    } catch (error) {
      if (lockLost) { Object.assign(run, CUT_OFF); return { run, result }; }
      opts.log?.(`[conversations] ${ref} ${kind} failed: ${redactCredentialText(error instanceof Error ? error.message : String(error), [])}`);
      Object.assign(run, { state: 'failed', message: `GBrain made a mistake during this run and stopped it.${kind === 'preview' ? '' : ' What was saved stays.'} Its log names the reason.` });
      if (opts.lock) throw error;
    } finally {
      clearInterval(timer);
      await beating;
      Object.assign(run, { step: null, finished_at: at() });
      await isOurs(0).then(ours => ours ? write() : undefined).catch(() => { /* without a fresh beat it reads as cut off */ });
      if (!opts.lock) await lock.release().catch(() => { /* it runs out within minutes */ });
    }
    return { run, result };
  };
  const finished = work();
  if (!opts.lock) finished.catch(() => { /* said in the record */ });
  return { run: { ...run }, finished };
}

const some = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** How a run ended, in words for its owner. */
function ending(service: string, kind: RunKind, r: ConnectorSyncResult, fullSync: string): Pick<RunRecord, 'state' | 'message' | 'sign_in_problem'> {
  const again = kind === 'preview' ? 'Try the preview again later.' : 'What was saved stays. Start the import again later; it goes on from there.';
  if (r.status === 'auth_required') return { state: 'failed', sign_in_problem: 'expired', message: `${service} no longer accepts the saved sign-in. Connect it again.` };
  if (r.status === 'forbidden') return { state: 'failed', sign_in_problem: 'blocked', message: `${service} refuses requests from this server. Instead, ${whenBlocked(r.provider).replaceAll('`', '')}.` };
  if (r.status === 'not_supported') return { state: 'failed', sign_in_problem: null, message: `GBrain can't import from ${service}.` };
  if (r.status === 'rate_limited') return { state: 'more', sign_in_problem: null, message: `${service} asked GBrain to slow down, so it stopped. ${again}` };
  if (r.listError && r.listed === 0) return { state: 'failed', sign_in_problem: null, message: `${service} didn't give its list of conversations. Nothing was changed. Try again later.` };
  if (r.listError) return { state: 'more', sign_in_problem: null, message: `${service}'s list of conversations broke off, so older ones are missing here. ${again}` };
  if (r.stopReason) return { state: 'more', sign_in_problem: null, message: r.stopReason === 'consecutive_fetch_failures' ? `${service} stopped answering. ${again}` : 'This run reached its limit. Start the import again; it goes on from there.' };
  const notes = kind === 'preview' ? [] : [
    ...(r.unresolved ? [`${some(r.unresolved, 'conversation', 'conversations')} couldn't be saved yet. GBrain tries again with the next run.`] : []),
    ...(r.pending.length ? [`${some(r.pending.length, 'conversation is', 'conversations are')} still being written.`] : []),
    ...(r.olderGone ? [`${some(r.olderGone, 'conversation was', 'conversations were')} in part or whole only on older pages of a source that is archived or removed now. To save them again, with everything else: ${fullSync}`] : []),
  ];
  return { state: 'done', sign_in_problem: null, message: notes.length ? notes.join(' ') : null };
}

/** A daily run that failed isn't tried again before this. */
const DAILY_RETRY_MS = 6 * 3_600_000;

/**
 * The daily sync of a running server, for every sign-in of a service whose owner turned it on; one with a name of its own
 * goes along once its source is named. Autopilot queues the same sync where it runs; both go by the time of the last one,
 * and the lock lets one through.
 */
export async function syncWhatIsDue(engine: BrainEngine, opts: { deps?: ConnectorSyncDeps; nowMs?: number; log?: (line: string) => void } = {}): Promise<ConnectorRef[]> {
  const nowMs = opts.nowMs ?? Date.now(), floor = Number.parseInt((await engine.getConfig(syncFloorMinKey())) ?? '', 10), ran: ConnectorRef[] = [];
  for (const provider of connectorProviderNames()) {
    if (!isTruthy(await engine.getConfig(autoSyncKey(provider)))) continue;
    for (const { account, savedAt } of listConnectorAccounts(provider)) {
      const ref = connectorRef(provider, account), chosen = await chosenSource(engine, ref), refused = await engine.getConfig(authErrorAtKey(ref));
      if (!chosen || (refused && refused > savedAt)) continue;
      const tried = await engine.getConfig(connectorSourceKey(ref, chosen.sourceId, 'daily_tried_at'));
      if (tried && nowMs - Date.parse(tried) < DAILY_RETRY_MS) continue;
      if (!isConnectorSyncStale(await readConnectorState(engine, ref, chosen.sourceId, 'last_sync_at'), nowMs, floor >= 1 ? floor : DEFAULT_SYNC_FLOOR_MIN)) continue;
      const started = await startRun(engine, { provider, account, sourceId: chosen.sourceId, kind: 'daily', deps: opts.deps, log: opts.log, sync: { signIn: chosen.signIn } });
      if (!started) continue;
      await started.finished;
      ran.push(ref);
    }
  }
  return ran;
}

const LOOK_EVERY_MS = 10 * 60_000;
export function startDailyConversations(engine: BrainEngine, { log, everyMs = LOOK_EVERY_MS }: { log: (line: string) => void; everyMs?: number }): { stop(): void } {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    syncWhatIsDue(engine, { log }).catch(() => { log('[conversations] The daily sync couldn\'t be started.'); }).finally(() => { busy = false; });
  }, everyMs);
  (timer as { unref?: () => void }).unref?.();
  return { stop: () => clearInterval(timer) };
}
