/** `gbrain jobs prune` (dispatched by runJobs in src/commands/jobs.ts). */
import { assertBulkPurgeSafe } from '../../core/persistence/bulk-purge-breaker.ts';
import { strictArgsRefusal } from '../../cli/strict-args.ts';
import { exitCliError, usageError } from '../../cli/cli-error.ts';
import { hasFlag, parseFlag, type JobsCommandContext } from './shared.ts';

export async function runJobsPrune({ args, queue }: JobsCommandContext): Promise<void> {
  const strictArgs = args[0] === 'prune' ? args : ['prune', ...args];
  const json = hasFlag(args, '--json');
  const refusal = strictArgsRefusal('jobs', strictArgs);
  if (refusal) exitCliError(refusal, 'jobs', { json });

  const olderThanStr = parseFlag(args, '--older-than') ?? '30d';
  const rawDays = olderThanStr.endsWith('d') ? olderThanStr.slice(0, -1) : olderThanStr;
  const days = Number(rawDays);
  if (!/^0*[1-9]\d{0,4}$/.test(rawDays) || !Number.isSafeInteger(days) || days <= 0) {
    exitCliError(
      usageError(`--older-than must be a positive whole number of days (30 or 30d), got "${olderThanStr}".`, 'Example: gbrain jobs prune --older-than 30d'),
      'jobs',
      { json },
    );
  }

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
