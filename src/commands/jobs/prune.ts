/** `gbrain jobs prune` (dispatched by runJobs in src/commands/jobs.ts). */
import { strictArgsRefusal } from '../../cli/strict-args.ts';
import { assertBulkPurgeSafe } from '../../core/persistence/bulk-purge-breaker.ts';
import { hasFlag, parseFlag, type JobsCommandContext } from './shared.ts';

export async function runJobsPrune({ args, queue }: JobsCommandContext): Promise<void> {
  // cli.ts refuses the same tokens before dispatch; this covers in-process callers.
  const refusal = strictArgsRefusal('jobs', ['prune', ...(args[0] === 'prune' ? args.slice(1) : args)]);
  if (refusal) throw refusal;
  // The table admits only `N` or `Nd`, so parseInt reads the whole value.
  const days = parseInt(parseFlag(args, '--older-than') ?? '30d', 10);

  try { await queue.ensureSchema(); }
  catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); }

  // #2712: --dry-run previews the count without deleting. It used to be
  // silently ignored (the destructive default ran anyway).
  const dryRun = hasFlag(args, '--dry-run');
  const allowBulkPurge = hasFlag(args, '--allow-bulk-purge');
  const olderThan = new Date(Date.now() - days * 86400000);
  if (!dryRun && !allowBulkPurge) {
    const [wouldDelete, stats] = await Promise.all([
      queue.prune({ olderThan, dryRun: true }),
      queue.getStats(),
    ]);
    const totalJobs = Object.values(stats.by_status).reduce((sum, n) => sum + n, 0);
    assertBulkPurgeSafe({
      storeName: 'minion_jobs',
      deleteCount: wouldDelete,
      totalCount: totalJobs,
      command: 'gbrain jobs prune',
      allowBulkPurge,
    });
  }
  const count = await queue.prune({ olderThan, dryRun });
  if (dryRun) {
    console.log(`[dry-run] Would prune ${count} jobs older than ${days} days. Nothing deleted.`);
  } else {
    console.log(`Pruned ${count} jobs older than ${days} days.`);
  }
}
