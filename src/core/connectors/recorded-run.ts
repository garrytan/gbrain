/**
 * recorded-run.ts — one import of a chat service that runs inside gbrain and can be watched from outside it: the admin
 * page starts a preview, a sample or a whole import and reads how far it is; the daily sync leaves the same record.
 *
 * The record is one config key per service and source, so it outlives the page that started the run and a restart. Whoever
 * runs it holds the service's sync lock (the one every `connector-sync` job takes) and writes a beat; a record that says
 * `running` without a fresh beat was cut off. Stopping goes through a second key, because the run may be in another process.
 */
import { randomUUID } from 'node:crypto';
import { tryAcquireDbLock, type DbLockHandle } from '../db-lock.ts';
import type { BrainEngine } from '../engine.ts';
import { redactCredentialText } from '../creds/redact.ts';
import { backgroundContext } from '../persistence/background-context.ts';
import { authErrorAtKey, autoSyncKey, connectorSourceKey, DEFAULT_SYNC_FLOOR_MIN, isConnectorSyncStale, isTruthy, readConnectorState, sourceIdKey, syncFloorMinKey } from './config-keys.ts';
import { loadCredential } from './credentials.ts';
import { readFailedLedger, undecided } from './failed-ledger.ts';
import { connectorProviderNames } from './registry.ts';
import { runConnectorSync, type ConnectorSyncDeps, type ConnectorSyncOpts, type ConnectorSyncResult } from './sync.ts';
import type { ConnectorProviderName } from './types.ts';

export const SERVICE_NAME: Record<ConnectorProviderName, string> = { chatgpt: 'ChatGPT', claude: 'Claude' };
export const connectorSyncLockId = (provider: string): string => `gbrain-connector-sync:${provider}`;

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

const SAMPLE = 5;
const BEAT_MS = 2_000;
/** Written at least this often while nothing changes. */
const QUIET_BEAT_MS = 20_000;
const CUT_OFF_MS = 90_000;
/** Renewed while the run lives, so a crash frees the service within minutes. */
const LOCK_TTL_MIN = 5;
const LOCK_RENEW_MS = 60_000;

/** The source that imports started without naming one go into. */
export const importSource = async (engine: BrainEngine): Promise<string> => (await engine.getConfig(sourceIdKey())) || 'default';

export async function readRun(engine: BrainEngine, provider: ConnectorProviderName, sourceId: string, nowMs = Date.now()): Promise<RunRecord | null> {
  const raw = await engine.getConfig(connectorSourceKey(provider, sourceId, 'run'));
  if (!raw) return null;
  let run: RunRecord;
  try { run = JSON.parse(raw) as RunRecord; } catch { return null; }
  if (run.state !== 'running' || nowMs - Date.parse(run.beat_at) < CUT_OFF_MS) return run;
  return { ...run, state: 'interrupted', step: null, finished_at: run.beat_at, message: 'GBrain was restarted during this run. What was saved stays; start it again and it goes on from there.' };
}

export async function stopRun(engine: BrainEngine, provider: ConnectorProviderName, sourceId: string): Promise<void> {
  const run = await readRun(engine, provider, sourceId);
  if (run?.state === 'running') await engine.setConfig(connectorSourceKey(provider, sourceId, 'stop_run'), run.id);
}

export interface StartRunOpts {
  provider: ConnectorProviderName;
  sourceId: string;
  kind: RunKind;
  deps?: ConnectorSyncDeps;
  /** More options for the sync, from a job. */
  sync?: Partial<ConnectorSyncOpts>;
  /** The caller's own lock, which it also gives back. */
  lock?: DbLockHandle;
  log?: (line: string) => void;
  beatMs?: number;
}

/** Starts a run and returns as soon as it is recorded; `finished` never rejects. Null while another sync of the service runs. */
export async function startRun(engine: BrainEngine, opts: StartRunOpts): Promise<{ run: RunRecord; finished: Promise<{ run: RunRecord; result: ConnectorSyncResult | null }> } | null> {
  const { provider, sourceId, kind } = opts;
  const lock = opts.lock ?? await tryAcquireDbLock(engine, connectorSyncLockId(provider), LOCK_TTL_MIN);
  if (!lock) return null;
  const at = () => new Date().toISOString();
  const run: RunRecord = { id: randomUUID(), kind, state: 'running', step: 'listing', listed: 0, fetched: 0, saved: 0, to_fetch: null, counts: null, started_at: at(), finished_at: null, message: null, sign_in_problem: null, beat_at: at() };
  const runKey = connectorSourceKey(provider, sourceId, 'run'), stopKey = connectorSourceKey(provider, sourceId, 'stop_run');
  let written = '';
  const write = async () => {
    const { beat_at: _beat, ...rest } = run, now = JSON.stringify(rest);
    if (now === written && Date.now() - Date.parse(run.beat_at) < QUIET_BEAT_MS) return;
    run.beat_at = at();
    await engine.setConfig(runKey, JSON.stringify(run));
    written = now;
  };
  try { await write(); } catch (error) { if (!opts.lock) await lock.release(); throw error; }

  const stop = new AbortController();
  let stopped = false, lockLost = false, renewedAt = Date.now(), beating: Promise<void> | null = null;
  const beat = async () => {
    await write();
    if (await engine.getConfig(stopKey) === run.id) { stopped = true; stop.abort(); }
    if (opts.lock || Date.now() - renewedAt < LOCK_RENEW_MS) return;
    renewedAt = Date.now();
    if (!await lock.refresh()) { lockLost = true; stop.abort(); }
  };
  const timer = setInterval(() => { beating ??= beat().catch(() => { /* the next beat tries again */ }).finally(() => { beating = null; }); }, opts.beatMs ?? BEAT_MS);
  (timer as { unref?: () => void }).unref?.();

  const work = async () => {
    let result: ConnectorSyncResult | null = null;
    try {
      const signals = [stop.signal, ...(opts.sync?.signal ? [opts.sync.signal] : [])];
      result = await runConnectorSync(engine, {
        ...opts.sync, provider, sourceId,
        ...(kind === 'preview' ? { dryRun: true } : { context: backgroundContext(engine, sourceId) }), ...(kind === 'sample' ? { limit: SAMPLE } : {}),
        signal: AbortSignal.any(signals), deps: opts.deps,
        onProgress: p => {
          run.step = p.phase === 'list' ? 'listing' : p.phase === 'fetch' ? 'fetching' : 'saving';
          Object.assign(run, { listed: p.listed, fetched: p.fetched, saved: p.saved ?? 0, to_fetch: p.toFetch ?? null });
          opts.sync?.onProgress?.(p);
        },
      });
      Object.assign(run, ending(SERVICE_NAME[provider], kind, result), { listed: result.listed, fetched: Math.max(run.fetched, result.fetched), saved: result.saved });
      run.counts = result.preview
        ? { new: result.preview.new, already_there: result.preview.already_there, continued: result.preview.continued, unsure: result.preview.unsure }
        : { new: result.saved - result.continued - result.wentOn, already_there: result.alreadyThere + result.skippedUnchanged, continued: result.continued + result.wentOn, unsure: undecided(await readFailedLedger(engine, provider, sourceId)).length };
      if (run.state === 'failed' && result.listed === 0) run.counts = null;
      if (stopped && run.state !== 'failed') Object.assign(run, { state: 'stopped', message: kind === 'preview' ? 'Stopped. Nothing was saved.' : 'Stopped. What was saved stays; start the import again and it goes on from there.' });
      else if (lockLost || opts.sync?.signal?.aborted) Object.assign(run, { state: 'interrupted', message: 'This run was cut off. What was saved stays; start it again and it goes on from there.' });
    } catch (error) {
      opts.log?.(`[conversations] ${provider} ${kind} failed: ${redactCredentialText(error instanceof Error ? error.message : String(error), [])}`);
      Object.assign(run, { state: 'failed', message: `GBrain made a mistake during this run and stopped it.${kind === 'preview' ? '' : ' What was saved stays.'} Its log names the reason.` });
      if (opts.sync) throw error;
    } finally {
      clearInterval(timer);
      await beating;
      Object.assign(run, { step: null, finished_at: at() });
      await write().catch(() => { /* without a fresh beat it reads as cut off */ });
      if (!opts.lock) await lock.release().catch(() => { /* it runs out within minutes */ });
    }
    return { run, result };
  };
  const finished = work();
  if (!opts.sync) finished.catch(() => { /* said in the record */ });
  return { run: { ...run }, finished };
}

const some = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** How a run ended, in words for its owner. */
function ending(service: string, kind: RunKind, r: ConnectorSyncResult): Pick<RunRecord, 'state' | 'message' | 'sign_in_problem'> {
  const again = kind === 'preview' ? 'Try the preview again later.' : 'What was saved stays. Start the import again later; it goes on from there.';
  if (r.status === 'auth_required') return { state: 'failed', sign_in_problem: 'expired', message: `${service} no longer accepts the saved sign-in. Connect it again.` };
  if (r.status === 'forbidden') return { state: 'failed', sign_in_problem: 'blocked', message: `${service} refuses requests from this server. Import its official export file instead: gbrain transcripts ingest <file>.` };
  if (r.status === 'not_supported') return { state: 'failed', sign_in_problem: null, message: `GBrain can't import from ${service}.` };
  if (r.status === 'rate_limited') return { state: 'more', sign_in_problem: null, message: `${service} asked GBrain to slow down, so it stopped. ${again}` };
  if (r.listError && r.listed === 0) return { state: 'failed', sign_in_problem: null, message: `${service} didn't give its list of conversations. Nothing was changed. Try again later.` };
  if (r.listError) return { state: 'more', sign_in_problem: null, message: `${service}'s list of conversations broke off, so older ones are missing here. ${again}` };
  if (r.stopReason) return { state: 'more', sign_in_problem: null, message: r.stopReason === 'consecutive_fetch_failures' ? `${service} stopped answering. ${again}` : 'This run reached its limit. Start the import again; it goes on from there.' };
  const notes = kind === 'preview' ? [] : [
    ...(r.unresolved ? [`${some(r.unresolved, 'conversation', 'conversations')} couldn't be saved yet. GBrain tries again with the next run.`] : []),
    ...(r.pending.length ? [`${some(r.pending.length, 'conversation is', 'conversations are')} still being written.`] : []),
    ...(r.unmatched.length ? [`${some(r.unmatched.length, 'old page lacks', 'old pages lack')} messages from the middle of the conversation. Nothing was added there.`] : []),
  ];
  return { state: 'done', sign_in_problem: null, message: notes.length ? notes.join(' ') : null };
}

/** A daily run that failed isn't tried again before this. */
const DAILY_RETRY_MS = 6 * 3_600_000;

/**
 * The daily sync of a running server, for every service whose owner turned it on. Autopilot queues the same sync where it
 * runs; both go by the time of the last one, and the lock lets one through.
 */
export async function syncWhatIsDue(engine: BrainEngine, opts: { deps?: ConnectorSyncDeps; nowMs?: number; log?: (line: string) => void } = {}): Promise<ConnectorProviderName[]> {
  const nowMs = opts.nowMs ?? Date.now(), floor = Number.parseInt((await engine.getConfig(syncFloorMinKey())) ?? '', 10), sourceId = await importSource(engine), ran: ConnectorProviderName[] = [];
  const due = async (provider: ConnectorProviderName) => {
    if (!isTruthy(await engine.getConfig(autoSyncKey(provider)))) return false;
    const cred = loadCredential(provider), refused = await engine.getConfig(authErrorAtKey(provider)), run = await readRun(engine, provider, sourceId, nowMs);
    if (!cred || (refused && refused > cred.savedAt)) return false;
    if (run?.kind === 'daily' && nowMs - Date.parse(run.started_at) < DAILY_RETRY_MS) return false;
    return isConnectorSyncStale(await readConnectorState(engine, provider, sourceId, 'last_sync_at'), nowMs, floor >= 1 ? floor : DEFAULT_SYNC_FLOOR_MIN);
  };
  for (const provider of connectorProviderNames()) {
    if (!await due(provider)) continue;
    const started = await startRun(engine, { provider, sourceId, kind: 'daily', deps: opts.deps, log: opts.log });
    if (!started) continue;
    await started.finished;
    ran.push(provider);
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
