/**
 * #13297: a plain-folder or connector sync of a managed brain run inside the process that holds the brain, for the CLI
 * that asked (`writer_source_sync`, an administration extension). `writer_sync` drains Git sources in one-second slices;
 * these sources have no cursor to slice by, so the owner hosts the CLI's own `runSync` whole and the CLI polls it: the
 * lines, the JSON document, the exit code and the refusals are the ones the same command gives with no owner running.
 * `start` answers `{ hosted: false }` for every other source or mode, and the CLI keeps its `writer_sync` path; hosted-run.ts
 * has the rest of the conversation.
 */
import type { BrainEngine } from '../engine.ts';
import type { SyncOpts, SyncResult } from '../../commands/sync.ts';
import { SyncRunExit, type SyncRunIo } from '../sync-run-io.ts';
import { withHumanLineSink } from '../console-prefix.ts';
import { LockUnavailableError } from '../db-lock.ts';
import { lacksRawSql } from '../engine-capabilities.ts';
import { OperationError, opError, type OperationContext } from '../ops/contract.ts';
import { withCallerShell } from '../session-cwd.ts';
import { resolveSourceForRepoPath, resolveSourceWithTier } from '../source-resolver.ts';
import { SYNC_FLAGS, type SyncFlagSpec } from '../sync-flags.ts';
import { SyncLockBusyError } from '../sync-lock.ts';
import { withAdmissionOrigin } from './admission-origin.ts';
import { submissionAuthority } from './authority.ts';
import { isConnectorSourceKind } from './connector-kinds.ts';
import { controlHostedRun, hasHostedRun, hostedCaller, hostedClientVisible, hostedRunAbandon, hostRun, readHostedStart, type HostedPoll } from './hosted-run.ts';
import { readManagedMode } from './managed-mode.ts';
import { syncOutcome } from './sync-drain.ts';
import { isWriteRequestId } from './types.ts';

export const sourceSyncAbandon = hostedRunAbandon;
export type SourceSyncPoll = HostedPoll;
/** Modes that are not one run of one source; the CLI keeps its own path for them. */
const NOT_HOSTED = ['--all', '--watch', '--acknowledge-managed', '--break-lock', '--force-break-lock', '--status', '--help', '-h'];

const invalid = () => opError('invalid_params', 'Invalid source sync request.',
  'Run gbrain sync with --source from the CLI; it builds the request this owner accepts. A CLI on another gbrain release sends the request of its own release: run one release on both sides.');
const gone = () => opError('owner_unavailable', 'The running owner does not know this sync run.',
  'The process that holds this brain restarted, or the run ended and was already collected. Run the same gbrain sync command again: it resumes from what the earlier run saved.', { reason: 'source_sync_run_gone' });

export async function runSourceSyncAdministration(engine: BrainEngine, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const owner = hostedCaller('Sync').principal.id;
  if (params.action !== 'start') return controlHostedRun(params, owner, { invalid, gone });
  const id = params.run_id, start = readHostedStart(params);
  if (!isWriteRequestId(id) || !start) throw invalid();
  if (hasHostedRun(id)) return { hosted: true };
  if (!hostedClientVisible(start.pid)) return { hosted: false };
  return withCallerShell(start.cwd, start.env, async () => {
    if (!await hostsSync(engine, start.args)) return { hosted: false };
    if (!hasHostedRun(id)) hostSync(engine, id, owner, start);
    return { hosted: true };
  });
}

/** Whether this command syncs one managed plain-folder or connector source; a Git source, an unmanaged brain or another mode keeps the CLI's own path. */
async function hostsSync(engine: BrainEngine, args: string[]): Promise<boolean> {
  if (lacksRawSql(engine) || args[0] !== undefined && !args[0].startsWith('-') || NOT_HOSTED.some(flag => args.includes(flag))) return false;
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
  const row = await engine.readSourceIncarnation(sourceId);
  await submissionAuthority({ engine, remote: false, sourceId } as OperationContext, 'submit_job', sourceId, row!.incarnation, '__managed_sync_checkpoint__');
  return true;
}

function hostSync(engine: BrainEngine, id: string, owner: string, start: NonNullable<ReturnType<typeof readHostedStart>>): void {
  hostRun(engine, id, { owner, brain: start.brainId, pid: start.pid }, async run => {
    let exitCode: number | null = null;
    const io: SyncRunIo = {
      stdout: { write: text => run.push('stdout', text) },
      json: text => run.push('json', text),
      verdict: code => { exitCode = code; },
      exit: code => { throw new SyncRunExit(code); },
      signal: run.controller.signal,
      ask: start.interactive ? async text => await run.ask(text) === 'y' : null,
      brain: start.brain,
    };
    try {
      const { runSync } = await import('../../commands/sync.ts');
      await withHumanLineSink((line, stream) => run.push(stream, `${line}\n`), () => withAdmissionOrigin('interactive', () => runSync(engine, start.args, { io })));
    } catch (error) {
      if (!(error instanceof SyncRunExit)) throw error;
      exitCode = error.code;
    }
    return exitCode;
  });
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
