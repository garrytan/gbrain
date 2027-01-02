/** `gbrain sync --source <id>` and autopilot for a source that a collector fills (`kind: 'collector'`). */
import type { SyncOpts, SyncResult } from '../../commands/sync.ts';
import type { BrainEngine } from '../engine.ts';
import { LockStolenError } from '../db-lock.ts';
import { withConnectorSync } from '../persistence/connector-sync.ts';
import { formatLockBusyMessage, SyncLockBusyError } from '../sync-lock.ts';
import { connectorDryRunResult } from './api-source.ts';
import { COLLECTOR_KIND, parseCollectorSourceConfig } from './collector-config.ts';
import { COLLECTORS, type ListedCollector } from './collectors.ts';
import { OperationError } from '../ops/contract.ts';
import { BrainCollectorStore, collectorLockId } from './saving-brain.ts';

export async function runCollectorSync(engine: BrainEngine, sourceId: string, config: Record<string, unknown>, opts: SyncOpts, collectors: Readonly<Record<string, ListedCollector>> = COLLECTORS): Promise<SyncResult> {
  const { service, accountId } = parseCollectorSourceConfig(config);
  if (opts.dryRun) return withConnectorSync(engine, sourceId, COLLECTOR_KIND, parseCollectorSourceConfig(config), opts, async () => connectorDryRunResult(service, sourceId));
  const listed = Object.hasOwn(collectors, service) ? collectors[service] : undefined;
  if (!listed) throw new OperationError('invalid_params', `This version of gbrain has no collector for ${service}, so the source ${sourceId} was not read. Its pages stay.`,
    'Run gbrain upgrade, then gbrain sync --source ' + sourceId + '.');
  const collector = await listed.load();
  const { signal: cancel, deadlineAtMs, ...options } = opts;
  const signals = [...(cancel ? [cancel] : []), ...(deadlineAtMs === undefined ? [] : [AbortSignal.timeout(Math.max(0, deadlineAtMs - Date.now()))])];
  const signal = signals.length ? AbortSignal.any(signals) : undefined;
  const { result, summary, failure, deferred } = await new BrainCollectorStore(engine, options).run(sourceId, run => collector.collect(run), signal);
  const lockId = collectorLockId({ service, id: accountId });
  if (result.stopped?.reason === 'busy') throw new SyncLockBusyError(await formatLockBusyMessage(engine, lockId), lockId);
  if (result.stopped?.reason === 'lock_lost') throw new LockStolenError(lockId);
  if (failure !== undefined) {
    const code = result.stopped?.reason === 'signed_out' ? 'connector_auth_required' : result.stopped?.reason === 'permission_missing' ? 'connector_access_denied' : null;
    if (code === null || failure instanceof OperationError) throw failure;
    throw Object.assign(new OperationError(code, result.stopped!.message, `Once the sign-in for ${service} works again: gbrain sync --source ${sourceId}. The pages already saved stay.`), { cause: failure });
  }
  if (result.stopped) process.stderr.write(`[collector] ${sourceId}: the run ended early: ${result.stopped.message}\n`);
  if (result.aside) process.stderr.write(`[collector] ${sourceId}: ${result.aside} item(s) of ${service} couldn't be saved and are tried again later; the rest of the sync continues.\n`);
  // The owner's limit or the service's own: another run now changes nothing.
  const isLimit = result.stopped?.reason === 'rate_limited' || (result.stopped?.reason === 'run_limit' && result.stopped.retryAt !== undefined);
  const waiting = deferred || result.pending > 0;
  const partial = !!result.stopped || waiting || result.refused > 0;
  const { added, modified, deleted, chunksCreated, embedded, pagesAffected } = summary;
  return { status: partial ? 'partial' : added + modified + deleted ? 'synced' : 'up_to_date', fromCommit: null, toCommit: '', added, modified, deleted, renamed: 0, chunksCreated, embedded, pagesAffected,
    ...(result.refused ? { failedFiles: result.refused } : {}), ...(isLimit ? { stopped_on: 'usage_limit' as const } : {}),
    ...(waiting ? { reason: 'writer_pending' as const } : !isLimit && result.stopped?.reason === 'run_limit' ? { reason: 'timeout' as const } : {}) };
}
