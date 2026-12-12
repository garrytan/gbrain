/**
 * handlers/connector-sync.ts — the `connector-sync` minion handler.
 *
 * #7515: a job runs only while `connectors.<p>.auto_sync` is on, rechecked
 * when the job starts (autopilot checks it at enqueue time, but the owner may
 * turn it off while the job waits); a job `connectors sync <provider>
 * --background` queued (`explicit: true`) overrides it. Remote callers cannot
 * submit this job.
 *
 * Copies the embed-backfill skeleton: strict param parse, per-provider
 * single-flight DB lock (defer on contention),
 * signal threading, progress → job.updateProgress, terminal auth/forbidden
 * returned (NOT thrown — a retry can't fix a dead cookie), lock released in
 * finally. Registered via registerBuiltinJob (in GATEWAY_REFRESH_JOB_NAMES):
 * the fetch+ingest itself needs no LLM, but the PGLite embed kickoff calls
 * runEmbedCore inline (the embedding gateway), so the pre-handler gateway
 * refresh matters on a worker booted before `config set`.
 */

import { tryAcquireDbLock } from '../../db-lock.ts';
import type { BrainEngine } from '../../engine.ts';
import type { MinionJobContext } from '../types.ts';
import { JobDeferredError } from '../errors.ts';
import { runConnectorSync } from '../../connectors/sync.ts';
import type { ConnectorSyncDeps } from '../../connectors/sync.ts';
import { isConnectorProviderName } from '../../connectors/registry.ts';
import { autoSyncKey, isTruthy } from '../../connectors/config-keys.ts';
import type { ConnectorProviderName } from '../../connectors/types.ts';

/** 35-minute lock TTL (a shade over the 30-min handler wall budget). */
export const CONNECTOR_SYNC_LOCK_TTL_MIN = 35;

export function connectorSyncLockId(provider: string): string {
  return `gbrain-connector-sync:${provider}`;
}

interface ConnectorSyncJobParams {
  provider: ConnectorProviderName;
  sourceId: string;
  brainId?: string;
  full?: boolean;
  embed: boolean;
  windowDays?: number;
  limit?: number;
  maxRequests?: number;
  deadlineSec?: number;
  /** Queued by an explicit `connectors sync <provider> --background`: runs even with auto_sync off. */
  explicit: boolean;
}

const positive = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);
const nonNegative = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

function parseParams(data: Record<string, unknown>): ConnectorSyncJobParams {
  const provider = typeof data.provider === 'string' ? data.provider : '';
  if (!isConnectorProviderName(provider)) {
    throw new Error(`connector-sync: invalid provider '${String(data.provider)}' (expected chatgpt|claude)`);
  }
  const sourceId = typeof data.sourceId === 'string' && data.sourceId ? data.sourceId : 'default';
  const brainId = typeof data.brainId === 'string' && data.brainId ? data.brainId : undefined;
  return {
    provider,
    sourceId,
    brainId,
    full: data.full === true,
    limit: positive(data.limit),
    embed: data.embed === true,
    windowDays: nonNegative(data.windowDays),
    maxRequests: positive(data.maxRequests),
    deadlineSec: positive(data.deadlineSec),
    explicit: data.explicit === true,
  };
}

export function makeConnectorSyncHandler(engine: BrainEngine, deps: ConnectorSyncDeps & { lockContentionRetryMs?: number | (() => number) } = {}) {
  return async function connectorSyncHandler(job: MinionJobContext): Promise<unknown> {
    const params = parseParams(job.data);
    if (!params.explicit && !isTruthy(await engine.getConfig(autoSyncKey(params.provider)))) {
      return { status: 'skipped', reason: 'auto_sync_off', provider: params.provider };
    }
    const lock = await tryAcquireDbLock(engine, connectorSyncLockId(params.provider), CONNECTOR_SYNC_LOCK_TTL_MIN);
    if (!lock) {
      const retry = deps.lockContentionRetryMs;
      const retryInMs = typeof retry === 'function' ? retry() : retry ?? 5_000 + Math.floor(Math.random() * 10_000);
      throw new JobDeferredError('provider_sync_in_progress', `Another ${params.provider} sync is running.`, retryInMs);
    }
    try {
      const result = await runConnectorSync(engine, {
        provider: params.provider,
        sourceId: params.sourceId,
        brainId: params.brainId,
        full: params.full,
        explicit: params.explicit,
        windowDays: params.windowDays,
        embed: params.embed,
        limit: params.limit,
        maxRequests: params.maxRequests,
        deadlineSec: params.deadlineSec,
        signal: job.signal,
        onProgress: (p) => {
          void job.updateProgress({
            phase: `connector.${p.phase}`,
            listed: p.listed,
            fetched: p.fetched,
            imported: p.imported,
          });
        },
        deps,
      });
      // auth_required / forbidden are TERMINAL — returned, not thrown; a retry
      // can't fix a dead cookie, and the stamped auth_error_at + doctor surface it.
      return result;
    } finally {
      await lock.release();
    }
  };
}
