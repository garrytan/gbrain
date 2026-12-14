/**
 * The Rust store adapters for the persistence journal a C1 write reaches: the write request rows (claim, renew,
 * complete, read and lock by id), the publication effects and counters, the effect row completion and guard, the
 * persistence declaration and write context, the publication journal store, and the capacity forecast inputs. The
 * native store and N-API members were already here; these adapters expose them. Carried by hand from the store
 * members of the earlier part 8 branch (914f9cfd1b).
 *
 * Export only BrainEngine members from this file, each named after the member it serves: index.ts spreads the whole
 * module into STORE_MEMBERS, so every export is served. Helpers stay unexported.
 */
import type { BrainEngine } from '../../engine.ts';
import type { PublicationJournalStore, WorktreeOwnerRow } from '../../engine-sql/publication-journal.ts';
import { WRITE_CONTEXT_SETTINGS, type WriteContextInput, type WriteContextResult } from '../../engine-sql/transaction-settings.ts';
import type { WriteRequest } from '../../persistence/model.ts';
import type { RustEngine } from '../../rust-engine.ts';
import { TRUST_TIER_RANK } from '../../trust/tier.ts';
import type { StoreBrain } from '../store.ts';
import { requestRow } from '../store-codec.ts';
import { mapStoreError } from '../store-errors.ts';
import { settleEffect, storeCall, type StoreMember } from './common.ts';
import { managedServed } from './managed-hold.ts';
import { readPersistenceBrainId } from './persistence-identity.ts';
import { applyTransactionSettings, readTransactionSettings } from './transactions.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
/** A member that reads the engine it was called on (its transaction scope or its capabilities). */
type EngineMember<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R>
  ? (this: RustEngine, brain: StoreBrain, ...args: A) => Promise<R> : never;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The completion; this engine keeps no persistence effects, so the queued effect size is 0. */
export const completeWriteRow: Member<'completeWriteRow'> = async (brain, completion) =>
  requestRow(await storeCall({ member: 'completeWriteRow' }, () => brain.completeWriteRow(completion)));

/**
 * Stores a publication's effects (rust/docs/store/persistence.md, "Publication effects"): every kind is stored, a
 * gated kind is left out while `auto_link` or `mcp.remote_auto_links` is off, and a kind already queued for the
 * request is kept. Returns the kinds inserted, in queue order.
 */
export const insertPublicationEffects: Member<'insertPublicationEffects'> = async (brain, spec) =>
  await storeCall({ member: 'insertPublicationEffects' }, () => brain.insertPublicationEffects(spec)) as string[];

/** The named counter rows, created at zero, in key order (bytewise, as COLLATE "C"). */
export const lockPersistenceCounters: Member<'lockPersistenceCounters'> = (brain, keys) =>
  storeCall({ member: 'lockPersistenceCounters' }, () => brain.lockPersistenceCounters([...keys]));

/** Request `id`, or null. FOR UPDATE changes nothing: the store runs one write transaction at a time. */
export const lockWriteRequest: Member<'lockWriteRequest'> = async (brain, id) =>
  requestRow(await storeCall({ member: 'lockWriteRequest' }, () => brain.readWriteRequestById(id)));

/** Extends a claim's lease; true while request `id` is running under `token`. */
export const renewWriteClaim: Member<'renewWriteClaim'> = (brain, renewal) =>
  storeCall({ member: 'renewWriteClaim' }, () => brain.renewWriteClaim(renewal));

/**
 * The claim stamp. A brain that does not serve managed mode (a user's, while the managed_persistence hold is on) has
 * no worktree to sync, so `passed_sync` is false and the refresh barrier never refuses.
 */
export const stampWriteClaim: EngineMember<'stampWriteClaim'> = async function stampWriteClaim(this: RustEngine, brain, id, token, leaseMs, phaseJson) {
  const claimed = requestRow<NonNullable<Awaited<ReturnType<BrainEngine['stampWriteClaim']>>>>(
    await storeCall({ member: 'stampWriteClaim' }, () => brain.stampWriteClaim({ id, token, leaseMs, phaseJson })));
  return claimed && !managedServed(this) ? { ...claimed, passed_sync: false } : claimed;
};

/** The request with journal id `id`, or null. `signal` changes nothing: the read does not wait on anything. */
export const readWriteRequestById: Member<'readWriteRequestById'> = async (brain, id) =>
  requestRow(await storeCall({ member: 'readWriteRequestById' }, () => brain.readWriteRequestById(id)));

/** Settles a claimed effect row as complete (the store's effect settle, `Settle::Complete`). */
export const completeEffectRow: Member<'completeEffectRow'> = async (brain, claim) => { await settleEffect(brain, 'completeEffectRow', claim); };

/**
 * The effect guard's locks: the store runs one write at a time, so the share locks have nothing to wait for. The
 * worktree's owner and state come from its binding record (`readWorktreeOwner`), null when the effect has no worktree
 * or the row is gone. A worktree id that is not a uuid refuses as `::uuid` does. While the managed_persistence hold is
 * on, no worktree effect is admitted, and the guard answers as it did before managed mode was served (no owner row).
 */
export const lockEffectGuard: EngineMember<'lockEffectGuard'> = async function lockEffectGuard(this: RustEngine, brain, worktreeId) {
  if (worktreeId !== null && !UUID.test(worktreeId)) throw new Error(`invalid input syntax for type uuid: "${worktreeId}"`);
  if (worktreeId === null || !managedServed(this)) return null;
  const owner = await storeCall({ member: 'lockEffectGuard' }, () => brain.readWorktreeOwner(worktreeId)) as { owner_host_id: string | null; state: string } | null;
  return owner ? { owner_host_id: owner.owner_host_id as string, state: owner.state } : null;
};

/**
 * The names set on the engine's connection so far (transactions.ts `seen`): Postgres keeps a placeholder for a
 * setting once any statement on the connection set it, so an unset name then reads '' instead of null.
 */
function seenSettings(engine: RustEngine): Set<string> {
  return (engine._txScope?.root ?? engine)._seenSettings;
}

/**
 * The persistence protocol declaration: protocol 2 for the rest of the transaction, then the brain id. The store
 * commits every transaction durably through its one writer and has no lock or statement timeouts, so the durable
 * settings change nothing here. The id is the one `readPersistenceBrainId` reads (null for a store without one).
 * Outside a transaction nothing is kept, as on PGLite, where the setting ends with its statement.
 */
export const declarePersistence: EngineMember<'declarePersistence'> = async function declarePersistence(this: RustEngine, brain) {
  const scope = this._txScope;
  if (scope) {
    if (scope.ended) throw mapStoreError({ code: 'store_closed' }, { member: 'declarePersistence' });
    scope.settings.set('gbrain.persistence_protocol', '2');
  }
  seenSettings(this).add('gbrain.persistence_protocol');
  return readPersistenceBrainId(brain);
};

/**
 * Synchronous commit for the current transaction: nothing to set. A store commit makes every write durable before it
 * returns (gbrain-store kv.rs `commit`), so each commit already waits for the flush.
 */
export const requireSynchronousCommit: StoreMember<[], void> = async () => undefined;

/** engine-sql `trustRankSql`: a tier's rank, 0 for anything that is not a tier (including ''). */
const rank = (tier: string): number => (Object.hasOwn(TRUST_TIER_RANK, tier) ? TRUST_TIER_RANK[tier as keyof typeof TRUST_TIER_RANK] : 0);

/**
 * engine-sql/transaction-settings.ts `SET_WRITE_CONTEXT_SQL`, step for step: read the enclosing values ('' where unset)
 * and the persistence identity; with no identity set nothing. Otherwise set the source scope and the git protocol, keep
 * an enclosing actor (one with a principal kind), and when a tier is declared nest it as min(outer, inner) (an enclosing
 * tier with a lower nonzero rank stays) and take the declared origin, or keep the enclosing one when none is declared.
 */
export const setWriteContext = async function setWriteContext(this: RustEngine, brain: StoreBrain, input: WriteContextInput): Promise<WriteContextResult> {
  const previous = (await readTransactionSettings.call(this, brain, WRITE_CONTEXT_SETTINGS)).map((value) => value ?? '');
  const brainId = await readPersistenceBrainId(brain);
  if (!brainId) return { brainId: null, previous };
  const [, prevRequest, prevKind, prevId, prevTier, prevOrigin] = previous as [string, string, string, string, string, string, string];
  const keepActor = prevKind !== '';
  const names: string[] = ['gbrain.write_sources', 'gbrain.git_protocol', 'gbrain.write_request', 'gbrain.write_principal_kind', 'gbrain.write_principal_id'];
  const values: string[] = [JSON.stringify(input.sourceIds), '1',
    keepActor ? prevRequest : input.requestId ?? '', keepActor ? prevKind : input.principalKind, keepActor ? prevId : input.principalId];
  if (input.tier !== '') {
    names.push('gbrain.write_trust_tier', 'gbrain.write_origin');
    values.push(rank(prevTier) > 0 && rank(prevTier) < rank(input.tier) ? prevTier : input.tier, input.origin !== '' ? input.origin : prevOrigin);
  }
  await applyTransactionSettings.call(this, brain, names, values);
  return { brainId, previous };
};

/**
 * The request-row work of a bound (worktree) publication, served from the store's request, effect, counter, worktree,
 * host-binding and source records. Each read is one `publicationJournalRows({ kind, ... })` call and each write one
 * `publicationJournalWrite({ kind, ... })` call (gbrain-store `persistence::PublicationRead` / `PublicationWrite`),
 * with the answers of the SQL they replace. `lockSource`, `shareWorktree` and `stagingDurability` change nothing: the
 * store commits durably and runs one write transaction at a time. A counter release below zero refuses as the CHECK
 * (>= 0) does; a missing counter row changes nothing (rust/docs/store/persistence.md, "Publication journal").
 */
function rustPublicationJournalStore(brain: StoreBrain): PublicationJournalStore {
  const member = 'publicationJournalStore';
  const call = <T>(run: () => Promise<T>): Promise<T> => storeCall({ member }, run);
  const rows = <T>(kind: string, args: Record<string, unknown>): Promise<T> => call<T>(() => brain.publicationJournalRows({ kind, ...args }));
  const write = <T>(kind: string, args: Record<string, unknown>): Promise<T> => call<T>(() => brain.publicationJournalWrite({ kind, ...args }));
  const none = async () => {};
  return {
    heldBehindImport: (sourceId, slug, sequence) => rows('held_behind_import', { sourceId, slug, sequence: String(sequence) }),
    recoveryBlocker: (worktreeId, excludeId) => rows('recovery_blocker', { worktreeId, excludeId }),
    ownerPath: worktreeId => rows('owner_path', { worktreeId }),
    async shareWorktreeOwner(worktreeId) {
      const owner = await call<WorktreeOwnerRow | null>(() => brain.readWorktreeOwner(worktreeId));
      return owner ? { owner_host_id: owner.owner_host_id, owner_epoch: owner.owner_epoch, state: owner.state } : null;
    },
    shareWorktree: none,
    lockSource: none,
    recordRecovery: ({ id, executionToken, recovery, bytes, keys }, checked) =>
      write('record_recovery', { id, executionToken, recovery, bytes, keys, checked }),
    clearKnownRecovery: (id, keys, recovery) => write('clear_known_recovery', { id, keys, recovery }),
    async clearRecovery(id, keys, bytes) { await write('clear_recovery', { id, keys, bytes }); },
    async markRecovering(id, executionToken, reason, failure) {
      await write('mark_recovering', { id, executionToken, reason, errorCode: failure?.code ?? null,
        errorMessage: failure?.message ?? null, errorDetail: failure?.detail ? failure.detail : null });
    },
    markPublicationStarted: id => write<WriteRequest | null>('publication_started', { id }),
    blockCapacity: id => write<WriteRequest | null>('block_capacity', { id }),
    blockRecovery: (id, reason) => write<WriteRequest | null>('block_recovery', { id, reason }),
    requeueRecovered: (id, kept, clearError) => write<WriteRequest | null>('requeue_recovered', { id, kept, clearError }),
    stagingDurability: none,
    recoveryStaging: (table, id) => rows('recovery_staging', { table, id }),
    async growRecoveryStaging(table, id, recovery, extra) { await write('grow_recovery_staging', { table, id, recovery, extra }); },
  };
}

/** `publicationJournalStore()`: the store over this engine's store handle; called on a transaction, every call runs in it. */
export const publicationJournalStore: Member<'publicationJournalStore'> = async (brain) => rustPublicationJournalStore(brain);

/** Principal rows, then the topology-change rows; no relation size, so `tableBytes` is null. */
export const readCapacityForecastInputs: Member<'readCapacityForecastInputs'> = (brain, opts) =>
  storeCall({ member: 'readCapacityForecastInputs' }, () => brain.readCapacityForecastInputs(opts?.light === true));
