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
 * single-flight DB lock (already_in_progress on contention; a job from the command line waits its turn instead),
 * signal threading, progress → job.updateProgress, terminal auth/forbidden
 * returned (NOT thrown — a retry can't fix a dead cookie), lock released in
 * finally. Registered via registerBuiltinJob (in GATEWAY_REFRESH_JOB_NAMES):
 * the fetch+ingest itself needs no LLM, but the PGLite embed kickoff calls
 * runEmbedCore inline (the embedding gateway), so the pre-handler gateway
 * refresh matters on a worker booted before `config set`.
 */

import { JobDeferredError } from '../errors.ts';
import { tryAcquireDbLock } from '../../db-lock.ts';
import type { BrainEngine } from '../../engine.ts';
import type { MinionJobContext } from '../types.ts';
import { runConnectorSync } from '../../connectors/sync.ts';
import type { ConnectorSyncDeps, ConnectorSyncOpts } from '../../connectors/sync.ts';
import { connectorSyncLockId, startRun } from '../../connectors/recorded-run.ts';
import { backgroundContext } from '../../persistence/background-context.ts';
import { connectorProviderNames, isConnectorProviderName } from '../../connectors/registry.ts';
import { savedSignIn, signInAccount } from '../../connectors/credentials.ts';
import { autoSyncKey, chosenSource, connectorRef, isTruthy } from '../../connectors/config-keys.ts';
import type { ConnectorProviderName } from '../../connectors/types.ts';

/** 35-minute lock TTL (a shade over the 30-min handler wall budget). */
export const CONNECTOR_SYNC_LOCK_TTL_MIN = 35;

export { connectorSyncLockId };

interface ConnectorSyncJobParams {
  provider: ConnectorProviderName;
  account?: string;
  sourceId: string;
  full?: boolean;
  limit?: number;
  windowDays?: number;
  embed: boolean;
  maxRequests?: number;
  deadlineSec?: number;
  same?: string[];
  asNew?: string[];
  /** Queued by an explicit `connectors sync <provider> --background`: runs even with auto_sync off. */
  explicit: boolean;
  /** Queued from the command line, `--all` included: waits for a sync that is running. Autopilot's comes round again. */
  requested: boolean;
}

const positive = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);
const ids = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((id): id is string => typeof id === 'string') : undefined);

function parseParams(data: Record<string, unknown>): ConnectorSyncJobParams {
  const provider = typeof data.provider === 'string' ? data.provider : '';
  if (!isConnectorProviderName(provider)) {
    throw new Error(`connector-sync: invalid provider '${String(data.provider)}' (expected ${connectorProviderNames().join('|')})`);
  }
  const sourceId = typeof data.sourceId === 'string' && data.sourceId ? data.sourceId : 'default';
  return {
    provider,
    ...(typeof data.account === 'string' ? { account: signInAccount(data.account) } : {}),
    sourceId,
    full: data.full === true,
    limit: typeof data.limit === 'number' ? data.limit : undefined,
    windowDays: typeof data.windowDays === 'number' ? data.windowDays : undefined,
    embed: data.embed === true,
    maxRequests: positive(data.maxRequests),
    deadlineSec: positive(data.deadlineSec),
    same: ids(data.same),
    asNew: ids(data.asNew),
    explicit: data.explicit === true,
    requested: data.explicit === true || data.requested === true,
  };
}

export function makeConnectorSyncHandler(engine: BrainEngine, deps: ConnectorSyncDeps = {}) {
  return async function connectorSyncHandler(job: MinionJobContext): Promise<unknown> {
    const params = parseParams(job.data);
    const ref = connectorRef(params.provider, params.account), named = ref === params.provider ? {} : { account: params.account };
    const lock = await tryAcquireDbLock(engine, connectorSyncLockId(ref), CONNECTOR_SYNC_LOCK_TTL_MIN);
    if (!lock) {
      // A sync someone asked for keeps its own options (all chats, embeddings), which the running one may not have.
      if (params.requested) throw new JobDeferredError('connector_sync_running', `Another ${ref} sync is running; this one starts after it.`, 60_000);
      return { status: 'already_in_progress', provider: params.provider, ...named };
    }
    try {
      if (!params.explicit && !isTruthy(await engine.getConfig(autoSyncKey(params.provider)))) {
        return { status: 'skipped', reason: 'auto_sync_off', provider: params.provider, ...named };
      }
      // Its owner may have named another source, or signed in again, since it was queued.
      const chosen = ref === params.provider ? { sourceId: params.sourceId } : await chosenSource(engine, ref);
      if (chosen === null && savedSignIn(params.provider, params.account)) return { status: 'skipped', reason: 'no_source_yet', provider: params.provider, ...named };
      const sync: ConnectorSyncOpts = {
        provider: params.provider,
        account: params.account,
        ...(chosen ?? { sourceId: params.sourceId, signIn: null }), // nobody is signed in under that name, and the sync says so
        full: params.full,
        limit: params.limit,
        windowDays: params.windowDays,
        embed: params.embed,
        maxRequests: params.maxRequests,
        deadlineAt: params.deadlineSec !== undefined ? (deps.now ?? Date.now)() + params.deadlineSec * 1000 : undefined,
        same: params.same,
        asNew: params.asNew,
        signal: job.signal,
        context: backgroundContext(engine, chosen?.sourceId ?? params.sourceId),
        onProgress: (p) => {
          void job.updateProgress({
            phase: `connector.${p.phase}`,
            listed: p.listed,
            fetched: p.fetched,
            imported: p.imported,
          });
        },
        deps,
      };
      // The admin page shows the daily one as the service's last run.
      const result = params.explicit ? await runConnectorSync(engine, sync)
        : (await (await startRun(engine, { provider: params.provider, account: params.account, sourceId: chosen?.sourceId ?? params.sourceId, kind: 'daily', lock, deps, sync }))!.finished).result;
      // auth_required / forbidden are TERMINAL — returned, not thrown; a retry
      // can't fix a dead cookie, and the stamped auth_error_at + doctor surface it.
      return result;
    } finally {
      await lock.release();
    }
  };
}
