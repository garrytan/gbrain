/**
 * Runs what POST /ingest queued, inside a `gbrain serve --http` that owns a PGLite brain (#13296). Postgres has a job
 * worker for `ingest_capture`; on PGLite nothing ran it while serve was up, so an accepted capture never became a page
 * and the 51st got 429 for good. A pass starts right after each accepted capture and once when serve starts, for the
 * captures an earlier process left; it runs one job at a time until the queue is empty. A capture that has to be
 * tried again gets its own pass when it is due. Captures for one page are written in the order they were accepted. One
 * that an earlier process left behind never replaces a page that was changed since: it becomes a page next to it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { isEngineDegraded } from '../degraded-marker.ts';
import { captureAcceptedAt, captureRetryDelayMs, earlierCaptureDueMs, freeSlug, pageSinceCapture, saveCaptureAs } from '../engine-sql/capture-queue.ts';
import type { BrainEngine } from '../engine.ts';
import { withEngineScope } from '../engine-scope.ts';
import { JobDeferredError } from './errors.ts';
import { makeIngestCaptureHandler } from './handlers/ingest-capture.ts';
import { runInlineJob, runsOwnJobs } from './inline-job.ts';
import { MinionQueue, resolveStallReclaimGraceMs } from './queue.ts';
import { runWithJobSpend } from './spend-authorization.ts';
import type { MinionJobContext } from './types.ts';

export const INGEST_CAPTURE_JOB = 'ingest_capture';
const STOP_SETTLE_MS = 5_000;

export interface CaptureDrain {
  /** Starts a pass, or has the running one look again. Returns at once and never throws. */
  kick(): void;
  /** Resolves when no pass is running (tests). */
  idle(): Promise<void>;
  /** Stops the job in flight, puts it back in the queue and waits a bounded time for that. */
  stop(): Promise<void>;
}

export function createCaptureDrain(engine: BrainEngine, log: (line: string) => void, passRetryMs = 30_000): CaptureDrain | null {
  if (!runsOwnJobs(engine)) return null;
  const abort = new AbortController();
  const queue = new MinionQueue(engine);
  // A pass must not inherit the scope or the caller of the request that started it.
  const asOwner = AsyncLocalStorage.snapshot();
  let running: Promise<void> | null = null;
  let again = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const startedAt = Date.now();
  const handler = makeIngestCaptureHandler(engine, {
    async choosePage(job, slug, sourceId) {
      const accepted = await captureAcceptedAt(engine, job.id);
      if (accepted === null || accepted > startedAt) return { slug };
      const { changed, revision } = await pageSinceCapture(engine, job.id, sourceId, slug);
      const day = new Date(accepted).toISOString().slice(0, 10);
      const own = changed ? await freeSlug(engine, sourceId, `${slug}-capture-${day}-${job.id}`) : slug;
      if (own !== (job.data.saved_as ?? slug)) await saveCaptureAs(engine, job.id, own);
      if (changed) log(`[ingest] ${slug} was changed after a capture for it was accepted on ${day}; that capture goes to ${own} instead.`);
      return { slug: own, revision: changed ? null : revision };
    },
  });
  const passIn = (ms: number) => {
    clearTimeout(retry);
    retry = setTimeout(kick, ms);
    retry.unref?.();
  };

  const inOrder = async (ctx: MinionJobContext): Promise<unknown> => {
    const { slug, sourceId } = ctx.data;
    if (typeof slug === 'string' && slug) {
      const dueIn = await earlierCaptureDueMs(engine, ctx.id, typeof sourceId === 'string' ? sourceId : 'default', slug, resolveStallReclaimGraceMs());
      if (dueIn !== null) throw new JobDeferredError('earlier_capture', `an earlier capture for ${slug} is written first`, dueIn + 1_000);
    }
    return handler(ctx);
  };

  const pass = async (): Promise<void> => {
    if (isEngineDegraded(engine)) return;
    await queue.promoteDelayed();
    await queue.handleStalled();
    while (!abort.signal.aborted) {
      const ran = await runInlineJob(engine, queue, {
        name: INGEST_CAPTURE_JOB, queueName: 'default', signal: abort.signal,
        handler: (ctx, job) => withEngineScope(engine, () => runWithJobSpend(engine, job, ctx, inOrder)),
      });
      if (ran.kind === 'empty') break;
      if (ran.kind === 'failed') log(`[ingest] capture job ${ran.job.id} ${ran.dead ? 'could not be written' : 'will be tried again'}: ${ran.message}`);
      await new Promise(resolve => setImmediate(resolve));
    }
    const dueIn = abort.signal.aborted ? null : await captureRetryDelayMs(engine, resolveStallReclaimGraceMs(), passRetryMs);
    if (dueIn !== null) passIn(Math.max(1_000, dueIn));
  };

  function kick(): void {
    if (abort.signal.aborted) return;
    if (running) { again = true; return; }
    running = asOwner(async () => {
      do {
        again = false;
        await pass().catch((e: unknown) => {
          log(`[ingest] writing queued captures stopped: ${e instanceof Error ? e.message : String(e)}. They stay queued and are tried again in ${passRetryMs / 1_000} seconds.`);
          if (!abort.signal.aborted) passIn(passRetryMs);
        });
      } while (again && !abort.signal.aborted);
      running = null;
    });
  }

  return {
    kick,
    idle: async () => { while (running) await running; },
    async stop() {
      abort.abort(new Error('shutdown'));
      clearTimeout(retry);
      if (!running) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([running, new Promise(resolve => { timer = setTimeout(resolve, STOP_SETTLE_MS); timer.unref?.(); })]);
      clearTimeout(timer);
    },
  };
}
