/**
 * #13297: a plain-folder or connector sync of a managed brain run inside the process that holds the brain, for the CLI
 * that asked (`writer_source_sync`, an administration extension). `writer_sync` drains Git sources in one-second slices;
 * these sources have no cursor to slice by, so the owner hosts the CLI's own `runSync` whole and the CLI polls it: the
 * lines, the JSON document, the exit code and the refusals are the ones the same command gives with no owner running.
 *
 * - `start` answers `{ hosted: false }` for every other source or mode, and the CLI keeps its `writer_sync` path.
 * - the first `poll` starts the work. Each `poll` returns the output after `after` (the entries before it are acknowledged and dropped), waiting briefly for some.
 * - `answer` replies to the cost question a run asks its CLI's terminal; `stop` cancels the run as Ctrl-C does.
 *
 * Every action needs a verified `cli` registration, re-verified on each call. A run whose CLI is gone or stops polling is
 * cancelled, as a CLI that dies takes its own sync with it, and the owner's disconnect cancels and awaits every run.
 */
import { AsyncResource } from 'node:async_hooks';
import type { BrainEngine } from '../engine.ts';
import type { SyncOpts, SyncResult } from '../../commands/sync.ts';
import { SyncRunExit, type SyncRunIo } from '../sync-run-io.ts';
import { redactConnectionInfo } from '../audit/redact-connection-info.ts';
import { isPidAlive } from '../autopilot-lock.ts';
import { installOutputCapture, OutputCapture, withOutputCapture } from '../cli-socket/output-capture.ts';
import { serializeOperationError } from '../cli-socket/protocol.ts';
import { withHumanLineSink } from '../console-prefix.ts';
import { LockUnavailableError } from '../db-lock.ts';
import { lastCommittedProgressAt, lastForwardProgressAt } from '../forward-progress.ts';
import { OperationError, opError, type OperationContext } from '../ops/contract.ts';
import { trustedCliRequired } from '../ops/op-fix.ts';
import { CALLER_ENV, withCallerShell, type CallerEnv } from '../session-cwd.ts';
import { resolveSourceForRepoPath, resolveSourceWithTier } from '../source-resolver.ts';
import { SYNC_FLAGS, type SyncFlagSpec } from '../sync-flags.ts';
import { SyncLockBusyError } from '../sync-lock.ts';
import { withAdmissionOrigin } from './admission-origin.ts';
import { submissionAuthority } from './authority.ts';
import { isConnectorSourceKind } from './connector-kinds.ts';
import { currentVerifiedLocalWriter } from './identity.ts';
import { readManagedMode } from './managed-mode.ts';
import { syncOutcome } from './sync-drain.ts';
import { isWriteRequestId } from './types.ts';

export type SourceSyncStream = 'stdout' | 'stderr' | 'json';
export type SourceSyncFailure =
  | { kind: 'operation'; error: Record<string, unknown> }
  | { kind: 'lock_busy'; message: string; lock_key: string }
  | { kind: 'error'; message: string };
export interface SourceSyncPoll {
  output: Array<[SourceSyncStream, string]>;
  next: number;
  /** Changes when the owner committed work or made progress since the last poll (the CLI's own deadline extends on it). */
  committed_at: number;
  progress_at: number;
  question?: string;
  done?: { exit_code: number | null; failure?: SourceSyncFailure };
}

const POLL_WAIT_MS = 1_000;
const POLL_BYTES = 1024 * 1024;
const TICK_MS = 1_000;
/** Test seam: ticks without a poll before a run is cancelled. Ticks, not wall clock: a busy event loop delays the polls and the ticks alike. */
export const sourceSyncAbandon = { ticks: 60, tickMs: TICK_MS };
/** Modes that are not one run of one source; the CLI keeps its own path for them. */
const NOT_HOSTED = ['--all', '--watch', '--acknowledge-managed', '--break-lock', '--force-break-lock', '--status', '--help', '-h'];

class HostedRun extends OutputCapture {
  /**
   * `owner`: the CLI registration that started the run; no other one may read, answer or stop it. `cli`: that CLI's process.
   */
  constructor(readonly owner: string, readonly brain: string, readonly cli: number) { super(); }
  /** The work, until the first poll starts it: a CLI that ended while its start was on the way never polls. */
  begin?: () => void;
  readonly controller = new AbortController();
  readonly entries: Array<[SourceSyncStream, string]> = [];
  dropped = 0;
  quietTicks = 0;
  question?: { text: string; answer: (yes: boolean) => void };
  done?: SourceSyncPoll['done'];
  settled: Promise<void> = Promise.resolve();
  private waiting = new Set<() => void>();

  override push(stream: SourceSyncStream, text: string): void {
    this.entries.push([stream, text]);
    this.wake();
  }
  /** A CLI that a signal ended may not have reached a busy owner with its stop; its process being gone says the same. */
  get orphaned(): boolean { return !isPidAlive(this.cli); }
  wake(): void {
    for (const settle of [...this.waiting]) settle();
  }
  async news(after: number): Promise<void> {
    if (this.done || this.question || this.dropped + this.entries.length > after) return;
    await new Promise<void>(resolve => {
      const settle = () => { clearTimeout(timer); this.waiting.delete(settle); resolve(); };
      const timer = setTimeout(settle, POLL_WAIT_MS);
      this.waiting.add(settle);
    });
  }
}

const runs = new Map<string, HostedRun>();
const invalid = () => opError('invalid_params', 'Invalid source sync request.',
  'Run gbrain sync --source <id> from the CLI; it builds the request this owner accepts. A CLI on another gbrain release sends the request of its own release: run one release on both sides.');

export async function runSourceSyncAdministration(engine: BrainEngine, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const writer = currentVerifiedLocalWriter();
  if (!writer || writer.remote || writer.principal.kind !== 'local_cli') throw trustedCliRequired('Sync requires a current trusted CLI registration.');
  if (!isWriteRequestId(params.run_id)) throw invalid();
  if (params.action === 'start') return startRun(engine, params.run_id, writer.principal.id, params);
  const run = runs.get(params.run_id);
  if (run?.owner !== writer.principal.id) throw opError('owner_unavailable', 'The running owner does not know this sync run.',
    'The process that holds this brain restarted, or the run ended and was already collected. Run the same gbrain sync command again: it resumes from what the earlier run saved.', { reason: 'source_sync_run_gone' });
  run.quietTicks = 0;
  switch (params.action) {
    case 'stop': run.controller.abort(new Error('SIGINT')); run.question?.answer(false); return {};
    case 'answer':
      if (typeof params.yes !== 'boolean') throw invalid();
      run.question?.answer(params.yes);
      return {};
    case 'poll': {
      const after = params.after;
      if (typeof after !== 'number' || !Number.isSafeInteger(after) || after < run.dropped) throw invalid();
      if (!run.orphaned) run.begin?.();
      run.entries.splice(0, after - run.dropped);
      run.dropped = after;
      await run.news(after);
      run.quietTicks = 0;
      const output: SourceSyncPoll['output'] = [];
      for (let bytes = 0; output.length < run.entries.length && bytes < POLL_BYTES;) {
        const entry = run.entries[output.length]!;
        output.push(entry);
        bytes += Buffer.byteLength(entry[1]);
      }
      const all = output.length === run.entries.length;
      return { output, next: after + output.length, committed_at: lastCommittedProgressAt(), progress_at: lastForwardProgressAt(),
        ...(all && run.question ? { question: run.question.text } : {}), ...(all && run.done ? { done: run.done } : {}) } satisfies SourceSyncPoll;
    }
    default: throw invalid();
  }
}

async function startRun(engine: BrainEngine, id: string, owner: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { args, cwd, env, brain, brain_id, interactive, pid } = params;
  if (!Array.isArray(args) || args.length > 1_000 || args.some(arg => typeof arg !== 'string' || arg.length > 32_768 || arg.includes('\0'))
    || typeof cwd !== 'string' || typeof interactive !== 'boolean' || brain !== null && typeof brain !== 'string' || typeof brain_id !== 'string' || !Number.isSafeInteger(pid)
    || typeof env !== 'object' || env === null || Object.entries(env).some(([key, value]) => !(CALLER_ENV as readonly string[]).includes(key) || typeof value !== 'string' || value.length > 4_096)
    || (params.dry_run === true) !== args.includes('--dry-run')) throw invalid();
  if (runs.has(id)) return { hosted: true };
  // A CLI whose process this one cannot see (another PID namespace) could end without a trace; it keeps its own path.
  if (!isPidAlive(pid as number)) return { hosted: false };
  return withCallerShell(cwd, env as CallerEnv, async () => {
    if (!await hostsSync(engine, args as string[])) return { hosted: false };
    if (!runs.has(id)) hostRun(engine, id, args as string[], { owner, brain: brain as string | null, brainId: brain_id, interactive, pid: pid as number });
    return { hosted: true };
  });
}

/** Whether this command syncs one managed plain-folder or connector source; a Git source, an unmanaged brain or another mode keeps the CLI's own path. */
async function hostsSync(engine: BrainEngine, args: string[]): Promise<boolean> {
  if (engine.kind !== 'pglite' || args[0] !== undefined && !args[0].startsWith('-') || NOT_HOSTED.some(flag => args.includes(flag))) return false;
  // A value flag without its value keeps the CLI's own refusal: dropped, it would sync another source or a whole folder.
  if (args.some((arg, i) => (SYNC_FLAGS as Record<string, SyncFlagSpec>)[arg]?.arity.match(/value|repeat/) && (!args[i + 1] || args[i + 1]!.startsWith('--')))) return false;
  if (!await readManagedMode(engine)) return false;
  const explicit = args.find((_, i) => args[i - 1] === '--source'), repoPath = args.find((_, i) => args[i - 1] === '--repo');
  // The source the run itself resolves (sync/run.ts resolveCliSyncSource), in the same caller's shell.
  const { source_id: sourceId } = !explicit && repoPath && await resolveSourceForRepoPath(engine, repoPath) || await resolveSourceWithTier(engine, explicit);
  // An unnamed sync that only falls back to `default` keeps the CLI's own refusals.
  if (!explicit && sourceId === 'default') return false;
  const source = await engine.getSource(sourceId);
  if (!source || (source as { archived?: boolean }).archived) return false;
  if (await (await import('../company-brain/profile.ts')).getCompanyBrainProfile(engine, sourceId)) return false;
  const config = typeof source.config === 'string' ? JSON.parse(source.config) : source.config ?? {};
  if (!isConnectorSourceKind(config.kind)) {
    const { plainDirectorySyncRoot } = await import('../../commands/sync/plain-directory.ts');
    const srcSubpath = args.find((_, i) => args[i - 1] === '--src-subpath');
    if (!await plainDirectorySyncRoot(engine, { sourceId, repoPath, srcSubpath }, true)) return false;
  }
  const [row] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', [sourceId]);
  await submissionAuthority({ engine, remote: false, sourceId } as OperationContext, 'submit_job', sourceId, row!.incarnation, '__managed_sync_checkpoint__');
  return true;
}

function hostRun(engine: BrainEngine, id: string, args: string[], client: { owner: string; brain: string | null; brainId: string; interactive: boolean; pid: number }): void {
  const run = new HostedRun(client.owner, client.brainId, client.pid);
  runs.set(id, run);
  let exitCode: number | null = null;
  const io: SyncRunIo = {
    stdout: { write: text => run.push('stdout', text) },
    json: text => run.push('json', text),
    verdict: code => { exitCode = code; },
    exit: code => { throw new SyncRunExit(code); },
    signal: run.controller.signal,
    ask: client.interactive ? text => new Promise<boolean>(resolve => {
      run.question = { text, answer: yes => { run.question = undefined; resolve(yes); } };
      run.wake();
      if (run.controller.signal.aborted) run.question.answer(false);
    }) : null,
    brain: client.brain,
  };
  const cancel = async () => { run.controller.abort(new Error('SIGINT')); run.question?.answer(false); await run.settled; };
  const unregister = engine.registerBeforeDisconnect(cancel);
  const ticker = setInterval(() => {
    if (++run.quietTicks < sourceSyncAbandon.ticks && !run.orphaned) return;
    if (!run.done && !run.begin) { void cancel(); return; }
    if (run.begin) unregister();
    clearInterval(ticker);
    runs.delete(id);
  }, sourceSyncAbandon.tickMs);
  ticker.unref?.();
  const work = async () => {
    let failure: SourceSyncFailure | undefined;
    installOutputCapture();
    try {
      // Stopped before it began: nothing ran.
      if (run.controller.signal.aborted) throw new SyncRunExit(130);
      const { runSync } = await import('../../commands/sync.ts');
      await withOutputCapture(run, () => withHumanLineSink((line, stream) => run.push(stream, `${line}\n`),
        () => withAdmissionOrigin('interactive', () => runSync(engine, args, { io }))));
    } catch (error) {
      if (error instanceof SyncRunExit) exitCode = error.code;
      else failure = failureOf(error);
    }
    unregister();
    run.done = { exit_code: exitCode, ...(failure ? { failure } : {}) };
    run.wake();
  };
  // The first poll runs in its own caller's shell; the work keeps the one its start named.
  run.begin = AsyncResource.bind(() => { run.begin = undefined; run.settled = work(); });
}

function failureOf(error: unknown): SourceSyncFailure {
  if (error instanceof OperationError) return { kind: 'operation', error: serializeOperationError(error) };
  if (error instanceof SyncLockBusyError) return { kind: 'lock_busy', message: error.message, lock_key: error.lockKey };
  return { kind: 'error', message: redactConnectionInfo(error instanceof Error ? error.message : String(error)) };
}

export type SourceSyncOutcome =
  /** `up_to_date`: the run finished and changed nothing. `stopped`: more to do; the next run resumes. */
  | { outcome: 'synced' | 'up_to_date' | 'stopped'; result: SyncResult | null }
  /** Another run holds the source. */
  | { outcome: 'busy'; code: 'drain_lease_held' }
  | { outcome: 'failed'; code: string; result?: SyncResult; error?: unknown };

/**
 * One sync of a source for a caller inside this process (#13296's upkeep), through the same `performSync` a hosted run
 * reaches, on either engine. It never throws: the outcome says what happened without reading text. `signal` cancels it
 * where it stands; `deadlineAtMs` ends its time slice while it can still save its position.
 */
export async function runOwnedSourceSync(engine: BrainEngine, run: {
  sourceId: string; options?: Pick<SyncOpts, 'noExtract' | 'noEmbed' | 'full' | 'dryRun'>;
  holder: NonNullable<SyncOpts['drainHolder']>; signal?: AbortSignal; deadlineAtMs?: number;
}): Promise<SourceSyncOutcome> {
  try {
    const { performSync } = await import('../../commands/sync.ts');
    const result = await performSync(engine, { ...run.options, sourceId: run.sourceId, drainHolder: run.holder,
      ...(run.signal ? { signal: run.signal } : {}), ...(run.deadlineAtMs !== undefined ? { deadlineAtMs: run.deadlineAtMs } : {}) });
    if (result.reason === 'drain_lease_held') return { outcome: 'busy', code: 'drain_lease_held' };
    if (syncOutcome(result) === 'blocked') return { outcome: 'failed', code: result.reason ?? result.status, result };
    if (result.status === 'partial') return { outcome: 'stopped', result };
    const changed = result.added + result.modified + result.deleted + result.renamed > 0;
    return { outcome: changed ? 'synced' : 'up_to_date', result };
  } catch (error) {
    if (error instanceof SyncLockBusyError || error instanceof LockUnavailableError) return { outcome: 'busy', code: 'drain_lease_held' };
    if (run.signal?.aborted) return { outcome: 'stopped', result: null };
    return { outcome: 'failed', code: error instanceof OperationError ? error.code : 'internal_error', error };
  }
}
