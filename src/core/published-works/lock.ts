import type { BrainEngine } from '../engine.ts';
import type { EngineCapabilities } from '../engine-capabilities.ts';
import { LockStolenError, syncLockId, withRefreshingLock, type DbLockHandle } from '../db-lock.ts';
import type { SyncOpts } from '../../commands/sync.ts';
import { isSqlEngineKind } from '../sql-engine-kind.ts';
import { opError } from '../ops/contract.ts';
import { readManagedMode } from '../persistence/managed-mode.ts';
import { withConnectorSync, type ManagedConnectorSync } from '../persistence/connector-sync.ts';
import { digest } from '../persistence/digest.ts';
import { worksEngineCapabilityMissing, worksSourceMissing } from './errors.ts';
import { parsePublishedWorksSourceConfig } from './source-config.ts';
import { PUBLISHED_WORKS_KIND, type PublishedWorksSourceConfig } from './types.ts';

const LEASE_SQL = `SELECT 1 FROM gbrain_cycle_locks
  WHERE id = $1 AND acquisition_token = $2::uuid AND ttl_expires_at > now()`;

export interface PublishedWorksSourceMeta {
  id: string;
  incarnation: string;
  local_path: string | null;
  config: Record<string, unknown>;
}

/**
 * Pre-work native-only Rust guard (Plan §3.4 & Gate 7):
 * refuses BEFORE any network fetch, lock acquisition, or filesystem write when
 * the active engine does not support SQL cursors (raw_sql).
 */
export function assertPublishedWorksSqlCapability(engine: Pick<BrainEngine, 'kind'> & { capabilities?: EngineCapabilities; executeRaw?: unknown }): void {
  if (!isSqlEngineKind(engine.kind) || (engine.capabilities && !engine.capabilities.has('raw_sql')) || typeof engine.executeRaw !== 'function') {
    throw worksEngineCapabilityMissing(String(engine.kind ?? 'unknown'));
  }
}

export async function loadActivePublishedWorksSource(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
): Promise<PublishedWorksSourceMeta> {
  const [row] = await engine.executeRaw<{
    id: string;
    incarnation: string;
    archived: boolean | null;
    local_path: string | null;
    config: Record<string, unknown> | string | null;
  }>(
    `SELECT id, incarnation::text AS incarnation, archived, local_path, config
       FROM sources
      WHERE id = $1
      LIMIT 1`,
    [sourceId],
  );
  if (!row || row.archived === true) throw worksSourceMissing(sourceId);
  const config = typeof row.config === 'string' ? JSON.parse(row.config) as Record<string, unknown> : (row.config ?? {});
  if (config.kind !== PUBLISHED_WORKS_KIND) throw worksSourceMissing(sourceId);
  return {
    id: row.id,
    incarnation: row.incarnation,
    local_path: row.local_path,
    config,
  };
}

export interface PublishedWorksLeaseContext {
  source: PublishedWorksSourceMeta;
  signal: AbortSignal;
  handle: DbLockHandle;
  assertHeld(): Promise<void>;
}

/**
 * Incarnation-verified per-source DB lease (Plan §3.4 & Gate 6):
 * Serializes concurrent manual and scheduled mutations on unmanaged brains,
 * and verifies BOTH the DB lock token AND the source incarnation before every
 * critical write (cursor update, config update, staged Git commit).
 */
export async function withPublishedWorksLease<T>(
  engine: BrainEngine,
  sourceId: string,
  opts: { signal?: AbortSignal; deadlineAtMs?: number },
  fn: (ctx: PublishedWorksLeaseContext) => Promise<T>,
): Promise<T> {
  assertPublishedWorksSqlCapability(engine);
  opts.signal?.throwIfAborted();
  return withRefreshingLock(engine, syncLockId(sourceId), async (lockSignal, handle) => {
    const held = opts.signal ? AbortSignal.any([opts.signal, lockSignal]) : lockSignal;
    const deadline = opts.deadlineAtMs !== undefined
      ? AbortSignal.timeout(Math.max(0, opts.deadlineAtMs - Date.now()))
      : null;
    const combined = deadline ? AbortSignal.any([held, deadline]) : held;
    const source = await loadActivePublishedWorksSource(engine, sourceId);

    const assertHeld = async (): Promise<void> => {
      held.throwIfAborted();
      const [owned] = await engine.executeRaw(LEASE_SQL, [handle.id, handle.acquisitionToken]);
      if (!owned) throw new LockStolenError(handle.id);
      const [current] = await engine.executeRaw<{ incarnation: string; archived: boolean | null }>(
        'SELECT incarnation::text AS incarnation, archived FROM sources WHERE id = $1 LIMIT 1',
        [sourceId],
      );
      if (!current || current.archived === true || current.incarnation !== source.incarnation) {
        throw opError(
          'source_changed',
          `Published-works source "${sourceId}" was modified or replaced while its sync lease was held; mutation aborted.`,
          `Inspect gbrain sources status ${sourceId} before retrying.`,
        );
      }
      held.throwIfAborted();
    };

    return fn({ source, signal: combined, handle, assertHeld });
  });
}

/**
 * Atomically update sources.config for a published-works source while verifying incarnation.
 */
export async function updatePublishedWorksSourceConfig(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  incarnation: string,
  nextConfig: Record<string, unknown>,
): Promise<void> {
  const updated = await engine.executeRaw<{ id: string }>(
    `UPDATE sources
        SET config = $2::text::jsonb
      WHERE id = $1 AND incarnation = $3::uuid AND archived IS NOT TRUE
      RETURNING id`,
    [sourceId, JSON.stringify(nextConfig), incarnation],
  );
  if (updated.length === 0) {
    throw opError(
      'source_changed',
      `Published-works source "${sourceId}" changed before its configuration update could commit.`,
      `Re-read gbrain works feeds list --source ${sourceId} and retry.`,
    );
  }
}


/**
 * Refuses `source_changed` when the source registered now is not the one the caller read before its lease: archived,
 * re-created (a new incarnation) or reconfigured. `config` is the configuration the work is about to run (its feeds,
 * directory, owner and record mode) and `bound` the source row the caller read, when it kept one. Called inside the
 * sync lease, so work that read its configuration, checkpoint and cursor key before acquiring the lease never runs
 * them against a different source: a feed removed in between is not fetched, a moved directory is not written.
 */
export async function assertPublishedWorksSourceUnchanged(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  bound: PublishedWorksSourceMeta | null,
  config?: PublishedWorksSourceConfig,
): Promise<void> {
  let current: PublishedWorksSourceMeta | null = null;
  try {
    current = await loadActivePublishedWorksSource(engine, sourceId);
  } catch (error) {
    if ((error as { code?: string }).code !== 'works_source_missing') throw error;
  }
  const live = current ? parsePublishedWorksSourceConfig(current.config, current.local_path ?? '') : null;
  // A git source with no directory of its own syncs into the default clone directory the caller resolved.
  const sameConfig = !config || (live !== null
    && digest({ ...live, dir: live.dir ?? (live.record === 'git' ? config.dir : null) }) === digest(config));
  const sameRow = !bound || (current !== null && current.incarnation === bound.incarnation && current.local_path === bound.local_path
    && JSON.stringify(current.config) === JSON.stringify(bound.config));
  if (!current || !sameConfig || !sameRow) {
    throw opError(
      'source_changed',
      `Published-works source "${sourceId}" was modified or replaced before its sync lease was acquired; nothing was written.`,
      `Inspect gbrain sources status ${sourceId}, then run the command again.`,
    );
  }
}

/**
 * Published-works sync wrapper: executes managed runs through `withConnectorSync`
 * and unmanaged runs under the incarnation-verified per-source DB lease `withPublishedWorksLease`.
 * `config` is the configuration the caller read before the lease, and `bound` the source row it read when the work
 * also uses that row; the work runs only while the registered source still matches both (checked inside the lease).
 */
export async function withPublishedWorksSync<T>(
  engine: BrainEngine,
  sourceId: string,
  config: PublishedWorksSourceConfig,
  opts: SyncOpts & { resetCheckpoint?: boolean },
  work: (session: ManagedConnectorSync | null, opts: SyncOpts, assertLease?: () => Promise<void>) => Promise<T>,
  onPending?: (result: T | null, session: ManagedConnectorSync) => T,
  bound?: PublishedWorksSourceMeta,
): Promise<T> {
  // Zero-AI & keyless-default invariant: force noEmbed + noExtract on every published-works connector session.
  const zeroAiOpts: SyncOpts & { resetCheckpoint?: boolean } = { ...opts, noEmbed: true, noExtract: true };
  const leased = async (session: ManagedConnectorSync | null, runOpts: SyncOpts, assertLease?: () => Promise<void>): Promise<T> => {
    await assertPublishedWorksSourceUnchanged(engine, sourceId, bound ?? null, config);
    return work(session, runOpts, assertLease);
  };
  if (!await readManagedMode(engine)) {
    if (opts.dryRun) {
      return withConnectorSync(engine, sourceId, PUBLISHED_WORKS_KIND, config, zeroAiOpts, (s, o) => work(s, o, undefined), onPending);
    }
    return withPublishedWorksLease(engine, sourceId, { signal: opts.signal, deadlineAtMs: opts.deadlineAtMs }, async (lease) =>
      withConnectorSync(engine, sourceId, PUBLISHED_WORKS_KIND, config, { ...zeroAiOpts, signal: lease.signal }, (s, o) => leased(s, o, lease.assertHeld), onPending));
  }
  return withConnectorSync(engine, sourceId, PUBLISHED_WORKS_KIND, config, zeroAiOpts, (s, o) => leased(s, o, undefined), onPending);
}
