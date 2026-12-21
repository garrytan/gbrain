/** `gbrain jobs retry` (dispatched by runJobs in src/commands/jobs.ts). */
import { retryMinionJobWithGuard } from '../../core/minions/queue.ts';
import { requireJobId, type JobsCommandContext } from './shared.ts';

export async function runJobsRetry({ args, engine, queue }: JobsCommandContext): Promise<void> {
  const id = requireJobId(args, 'retry');

  try { await queue.ensureSchema(); }
  catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); }

  const retried = await retryMinionJobWithGuard(engine, id, undefined, { resetHeldCoverage: true });
  if (retried) {
    console.log(`Job #${id} re-queued for retry.`);
  } else {
    console.error(`Could not retry job #${id} (must be failed or dead).`);
    process.exit(1);
  }
}
