/**
 * `jobs.executor`: which executor adapter runs this brain's background work.
 *
 * Resolution: the DB-plane config key `jobs.executor`, then `minions` (the
 * default, upstream behaviour). A config read that fails is an error, not a
 * fallback. A value
 * that names no registered adapter is a configuration error, never a silent
 * fallback: falling back to minions when the operator chose another executor
 * would run the same work twice.
 */
import type { BrainEngine } from '../engine.ts';
import type { ExecutorKind } from './types.ts';

export const JOBS_EXECUTOR_KEY = 'jobs.executor';
export const DEFAULT_EXECUTOR_KIND: ExecutorKind = 'minions';

export class ExecutorConfigError extends Error {
  readonly code = 'executor_config_invalid';
  constructor(readonly value: string, readonly known: readonly string[]) {
    super(`jobs.executor is "${value}", which names no executor this build knows (${known.join(', ')}).`);
    this.name = 'ExecutorConfigError';
  }
}

/** Normalizes a raw setting: trimmed, lowercased; empty means unset. */
export function normalizeExecutorValue(raw: string | null | undefined): string | null {
  const v = (raw ?? '').trim().toLowerCase();
  return v.length ? v : null;
}

/**
 * The configured kind, unvalidated (DB config > default). A config read error
 * propagates: defaulting to minions when the read fails could start a worker on
 * a brain whose work runs elsewhere. A caller with no engine, or an engine stub
 * with no config surface, gets the default.
 */
export async function readConfiguredExecutorKind(engine: Partial<Pick<BrainEngine, 'getConfig'>> | null): Promise<ExecutorKind> {
  if (!engine || typeof engine.getConfig !== 'function') return DEFAULT_EXECUTOR_KIND;
  return normalizeExecutorValue(await engine.getConfig(JOBS_EXECUTOR_KEY)) ?? DEFAULT_EXECUTOR_KIND;
}
