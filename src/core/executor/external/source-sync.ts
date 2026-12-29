/**
 * The `sync` phase of `run_maintenance`: syncs the source the call names.
 *
 * The cycle's sync phase works on one checkout (`sync.repo_path`), whatever
 * source it is asked for. An executor works source by source, so this runs the
 * same performSync the Minions `sync` job runs: a connector source (Slack,
 * GitHub, ...) materializes its items, any other source imports its own
 * checkout at local HEAD. It takes no cycle lease, like that job; performSync
 * holds the source's own lock, and a held one is `maintenance_busy`.
 */
import type { BrainEngine } from '../../engine.ts';
import type { SyncResult } from '../../../commands/sync.ts';
import { isSyncDisabledConfig } from '../../sync-policy.ts';

export interface SourceSyncSlice {
  done: boolean;
  stats: { processed: number; written: number; skipped: number; errors: number };
  spent_usd: number;
  status: string;
  summary: string;
}

/** The sync found the source's lock held; the caller answers `maintenance_busy`. */
export class SourceSyncBusy extends Error {}

const nothing = (status: string, summary: string, done = true): SourceSyncSlice =>
  ({ done, stats: { processed: 0, written: 0, skipped: 0, errors: 0 }, spent_usd: 0, status, summary });

export function sliceFromSync(sourceId: string, result: SyncResult): SourceSyncSlice {
  const written = result.added + result.modified + result.deleted;
  const errors = (result.failedFiles ?? 0) + (result.status === 'blocked_by_failures' && !result.failedFiles ? 1 : 0);
  const partial = result.status === 'partial';
  return {
    // Only a spent slice asks for another one: item failures, a provider's rate limit and a
    // connector's request cap resume at the next scheduled run, not at once.
    done: !(partial && result.reason === 'timeout'),
    stats: { processed: written, written, skipped: 0, errors },
    spent_usd: 0,
    status: errors > 0 || partial ? 'warn' : 'ok',
    summary: `${sourceId}: ${result.status}${result.reason ? ` (${result.reason})` : ''}, +${result.added} added, ~${result.modified} modified, -${result.deleted} deleted`,
  };
}

export async function runSourceSyncSlice(engine: BrainEngine, sourceId: string, opts: { dryRun: boolean; signal: AbortSignal }): Promise<SourceSyncSlice> {
  const source = await engine.getSource(sourceId);
  if (!source) return nothing('skipped', `source ${sourceId} does not exist`);
  if (isSyncDisabledConfig(source.config)) return nothing('skipped', `automatic sync is off for source ${sourceId} (config.syncEnabled=false)`);
  const { performSync, SyncLockBusyError } = await import('../../../commands/sync.ts');
  try {
    const result = await performSync(engine, {
      sourceId, dryRun: opts.dryRun, signal: opts.signal,
      noPull: true,   // `gbrain sources refresh` moves a checkout; sync imports its HEAD
      noEmbed: true,  // embed is a phase of its own
    });
    if (result.leaseHeld) throw new SourceSyncBusy(sourceId);
    return sliceFromSync(sourceId, result);
  } catch (e) {
    if (e instanceof SyncLockBusyError) throw new SourceSyncBusy(sourceId);
    if ((e as { code?: unknown } | null)?.code === 'sync_not_applicable') return nothing('skipped', `sync does not apply to source ${sourceId} (no Git checkout)`);
    if (opts.signal.aborted) return nothing('partial', `${sourceId}: the slice ended before the sync finished`, false);
    throw e;
  }
}
