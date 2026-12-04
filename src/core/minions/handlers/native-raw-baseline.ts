import type { BrainEngine } from '../../engine.ts';
import type { MinionHandler } from '../types.ts';
import { MinionQueue } from '../queue.ts';
import { captureNativeSourceBaseline, NATIVE_BASELINE_SOURCES } from '../../persistence/native-raw-baseline-runner.ts';
import { withRefreshingLock } from '../../db-lock.ts';

export function makeNativeRawBaselineHandler(engine: BrainEngine, fetchImpl?: typeof fetch): MinionHandler {
  return async job => {
    const ids = job.data.sourceIds;
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !(NATIVE_BASELINE_SOURCES as readonly string[]).includes(id)) || new Set(ids).size !== ids.length) {
      throw new Error('Native baseline job requires a unique list of approved native sourceIds.');
    }
    const captured = job.data.sourceIncarnations;
    if (!captured || typeof captured !== 'object' || Array.isArray(captured)) throw new Error('Native baseline requires admission-bound source incarnations.');
    const sourceIncarnations: Record<string, string> = {};
    for (const [sourceId, incarnation] of Object.entries(captured)) {
      if (!(NATIVE_BASELINE_SOURCES as readonly string[]).includes(sourceId) || typeof incarnation !== 'string' ||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(incarnation)) throw new Error('Invalid native baseline source incarnation.');
      sourceIncarnations[sourceId] = incarnation;
    }
    // Preflight the entire selected scope BEFORE acquiring any lease or writing
    // a checkpoint; a delayed job can never capture a replacement source.
    for (const sourceId of ids) {
      const [live] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1 AND archived=false', [sourceId]);
      if (!live || live.incarnation !== sourceIncarnations[sourceId]) throw new Error('Native baseline admission source incarnation changed.');
    }
    return withRefreshingLock(engine, 'gbrain-native-raw-baseline', async lockSignal => {
    const signals = [lockSignal, job.signal, job.shutdownSignal].filter((signal): signal is AbortSignal => !!signal);
    const signal = signals.length ? AbortSignal.any(signals) : undefined;
    const results = [];
    // A continuation contains this source and the untouched suffix. Never run
    // sources in parallel or advance past an incomplete provider retry.
    for (let index = 0; index < ids.length; index++) {
      signal?.throwIfAborted();
      const result = await captureNativeSourceBaseline(engine, ids[index], { signal, maxPages: 100, fetchImpl, expectedIncarnation: sourceIncarnations[ids[index]] });
      results.push({ source_id: result.source_id, total: result.total, scanned: result.scanned,
        anchored: result.anchored, held: result.held, retry_at: result.retry_at ?? null,
        blocked: result.blocked ?? null, completion_sha256: result.completion_sha256 ?? null });
      await job.updateProgress({ sources: results, model_calls: 0, embedding_calls: 0 });
      if (!result.completed_at && (result.retry_at || !result.blocked)) {
        signal?.throwIfAborted();
        const continuation = await new MinionQueue(engine).add('native-raw-baseline', { sourceIds: ids.slice(index), sourceIncarnations },
          { queue: 'default', delay: result.retry_at ? Math.max(1000, Date.parse(result.retry_at) - Date.now()) : 1000,
            timeout_ms: 15 * 60_000, max_attempts: 3,
            idempotency_key: `native-baseline:${result.source_id}:${result.incarnation}:${result.attempts}:${result.after_page_id}` },
          { allowProtectedSubmit: true });
        return { sources: results, continuation_job_id: continuation.id, model_calls: 0, embedding_calls: 0 };
      }
      // An authorization or unresolved-identity hold stops this account only;
      // the remaining approved accounts still get their independent baseline.
    }
    return { sources: results, model_calls: 0, embedding_calls: 0 };
    });
  };
}
