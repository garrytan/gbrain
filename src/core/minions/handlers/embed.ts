/**
 * `embed` Minion job handler (built-in; registered by registerBuiltinHandlers in src/commands/jobs.ts).
 */
import type { BrainEngine } from '../../engine.ts';
import type { MinionHandler } from '../types.ts';
import { UnrecoverableError } from '../errors.ts';
import { EmbedAllRefused, embedAllContinueArgs, embedAllLeftMessage } from '../../embed-all-run.ts';
import { embedAllJobAskedAt } from '../../engine-sql/embed-all-run.ts';
import { rethrowIfAborted } from '../../abort-check.ts';
import { assertEmbedNotStalled } from '../../embed-stall.ts';
import { embedJobTimeLimit, embedJobTimeLimitError } from '../../embed-cost-cap.ts';
import type { PaceKeyOverrides } from '../../pace-mode.ts';

export function makeEmbedHandler(engine: BrainEngine): MinionHandler {
  return async (job) => {
    rethrowIfAborted(job.signal, 'embed aborted');
    const { runEmbedCore } = await import('../../../commands/embed.ts');
    // #13396: a job for one run (startOver, continueRun) leaves `all` false, so a worker from before runs were saved finds no
    // target and refuses it, instead of paying for finished pages.
    const everyPage = !!job.data.all || job.data.startOver === true || typeof job.data.continueRun === 'string';
    // Primary Minion progress channel is job.updateProgress (DB-backed,
    // readable via `gbrain jobs get <id>`). Stderr from the worker daemon
    // only emits coarse job-start / job-done lines; per-page detail lives
    // in the DB. Per Codex review #20.
    const limit = embedJobTimeLimit(everyPage ? null : job.deadlineAtMs, job.signal);
    const embedResult = await runEmbedCore(engine, {
      slug: typeof job.data.slug === 'string' ? job.data.slug : undefined,
      slugs: Array.isArray(job.data.slugs) ? (job.data.slugs as string[]) : undefined,
      all: everyPage,
      stale: everyPage ? false : (job.data.stale !== false),
      // #13396: a repeat of this job goes on with the run it began, or finds it finished.
      ...(everyPage && { allAsk: { askedAt: await embedAllJobAskedAt(engine, job.id, job.data.allAskedAt), startOver: job.data.startOver === true,
        ...(typeof job.data.continueRun === 'string' && { continueRun: job.data.continueRun }),
        // A job stopped at its cost cap is resumed by the command on its authorization; from here on that names this run.
        onRun: (startedAt: string) => {
          const argv = job.spend?.record.argv;
          if (argv) job.spend!.record.argv = ['gbrain', 'embed', ...embedAllContinueArgs(argv[1] === 'embed' ? argv.slice(2)
            : ['--all', '--background', ...(typeof job.data.sourceId === 'string' && job.data.sourceId ? ['--source', job.data.sourceId] : [])], startedAt)];
        } } }),
      // `embed --background` serializes dryRun into the payload (embed.ts's
      // job-args builder). Not reading it back here meant a backgrounded
      // preview embedded for real: API spend and NULL->vector writes from an
      // invocation whose whole point was to do neither.
      dryRun: !!job.data.dryRun,
      sourceId: typeof job.data.sourceId === 'string' ? job.data.sourceId : undefined,
      // Background parity (D7): the doc-recommended recovery
      // `embed --stale --catch-up --include-null-signature --background`
      // used to silently DEGRADE — the payload dropped these four, so the
      // job ran as a plain 30-min-budget stale pass with the grandfather
      // clause intact. Serialize + read them like every other embed knob.
      catchUp: !!job.data.catchUp,
      includeNullSignature: !!job.data.includeNullSignature,
      batchSize: typeof job.data.batchSize === 'number' ? job.data.batchSize : undefined,
      priority: job.data.priority === 'recent' ? 'recent' : undefined,
      // CX1+CX5: pace overrides ride in the job payload as explicit overrides
      // only; runEmbedCore re-resolves env > config > bundle at execution so
      // GBRAIN_PACE_* still wins during an incident.
      ...(job.data.pace && typeof job.data.pace === 'object'
        ? {
            pace: job.data.pace as { perCallMode?: string; perCall?: PaceKeyOverrides },
            // Serialized from the queued payload → config tier so GBRAIN_PACE_*
            // on the worker still wins at execution (Codex P2 escape hatch).
            paceFromBackground: true,
          }
        : {}),
      waiting: 'leave',
      signal: limit.signal,
      onProgress: (done, total, embedded) => {
        // Fire-and-forget: progress updates are best-effort and must not
        // block the worker loop.
        job.updateProgress({ done, total, embedded, phase: 'embed.pages' }).catch(() => {});
      },
    }).catch((e: unknown) => { throw e instanceof EmbedAllRefused ? new UnrecoverableError(e.message) : e; }).finally(limit.dispose);
    rethrowIfAborted(job.signal, 'embed aborted');
    // #4599 (X6): a stall-watchdog abort is an error RESULT from core; the
    // handler layer converts it to a FAILED JOB (throw) — never process.exit.
    assertEmbedNotStalled(embedResult);
    if (limit.signal.aborted) throw embedJobTimeLimitError('embed', embedResult.embedded);
    // #13396: a job that met another run was not paid for, so the queue may try it again. One that left pages behind fails for
    // good: whatever refused those pages would be paid again by every automatic retry. The next --all goes on with them.
    if (everyPage && embedResult.lock_skipped) throw new Error(embedResult.failure_samples[0]);
    if (embedResult.all_run?.pages_left) throw new UnrecoverableError(`${embedAllLeftMessage(embedResult.all_run)} First error: ${embedResult.failure_samples[0] ?? 'none'}`);
    // A job for named pages that left text without an embedding fails for good, for the same reason.
    if (!everyPage && embedResult.failures > 0 && (typeof job.data.slug === 'string' || Array.isArray(job.data.slugs))) {
      throw new UnrecoverableError(`${embedResult.failures} chunk(s) or page(s) were not embedded. First error: ${embedResult.failure_samples[0]}. Fix the cause, then run gbrain embed for the page again.`);
    }
    // Report what happened, not a constant. `embedded: true` claimed a dry run
    // had embedded, which is the same lie in miniature: `gbrain jobs get`
    // showed it. `embedded` stays the key it always was and stays truthy on a
    // real run (it is now the count, 0 on a dry run).
    return {
      embedded: embedResult.embedded,
      dry_run: !!embedResult.dryRun,
      would_embed: embedResult.would_embed,
      failures: embedResult.failures,
      ...(embedResult.content_drift && { content_drift: embedResult.content_drift }),
    };
  };
}
