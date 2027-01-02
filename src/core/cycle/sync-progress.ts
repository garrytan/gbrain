/**
 * #14386: how far the cycle's sync is on a managed brain, as ticks of the cycle's own `cycle.sync` phase. An unmanaged
 * import reports itself (`import.files`); a managed one only sends `SyncOpts.onProgress` events, which the cycle dropped,
 * so hours of a first import showed as `[cycle.sync] start` and nothing more.
 *
 * A cursor event carries its place in the whole run. A pass sends its files in batches, whose events count within the
 * batch: `round_admit` gives the round's size and `round_batch` where the batch starts in it.
 */
import type { SyncOpts } from '../../commands/sync.ts';
import type { ProgressReporter } from '../progress.ts';

export function cycleSyncProgress(progress: ProgressReporter): NonNullable<SyncOpts['onProgress']> {
  let done = 0, before = 0, batchBase = 0, inRound = false;
  const reach = (place: number) => { if (place > done) { progress.tick(place - done); done = place; } };
  return event => {
    if (event.phase === 'managed_sync.round_admit' && event.round) {
      inRound = true;
      before = done;
      batchBase = 0;
      progress.setTotal?.(before + (event.round.imports ?? 0) + (event.round.deletes ?? 0));
    } else if (event.phase === 'managed_sync.round_batch') {
      batchBase = event.round?.base ?? 0;
      reach(before + batchBase);
    } else if (event.phase === 'managed_sync.start' || event.phase === 'managed_sync.page_committed') {
      if (!inRound && typeof event.total === 'number') progress.setTotal?.(event.total);
      if (typeof event.bankedFiles === 'number') reach(inRound ? before + batchBase + event.bankedFiles : event.bankedFiles);
    } else if (event.phase === 'managed_sync.level_progress' || event.phase === 'managed_sync.legacy_swept') {
      progress.tick(0, 'comparing files');
    }
  };
}
