/**
 * The Rust store adapters for the per-source sync anchor (src/core/sync-anchor.ts: readSyncAnchor, the directory read
 * of the two anchor guards, and writeSyncAnchor's 'repo_path' write). engine-sql/sync-anchor.ts holds the SQL the other
 * engines send. The native store and N-API members were already here; these adapters expose them.
 *
 * Export only BrainEngine members from this file, each a `StoreMember` named after the member it serves: index.ts
 * spreads the whole module into STORE_MEMBERS, so every export is served. Helpers stay unexported.
 */
import type { BrainEngine, SourceDetailRow } from '../../engine.ts';
import type { RustEngine } from '../../rust-engine.ts';
import type { StoreBrain } from '../store.ts';
import { refusing } from './constraint-errors.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

/**
 * Postgres (and PGLite) binds every text parameter before it runs a statement and refuses a NUL byte with 22021, so a
 * NUL in the source id refuses there before any row is read. The store would answer null instead, so refuse first.
 */
function refuseNul(...values: unknown[]): void {
  if (values.some(v => typeof v === 'string' && v.includes('\0'))) {
    throw Object.assign(new Error('invalid byte sequence for encoding "UTF8": 0x00'), { code: '22021' });
  }
}

/** The source record, archived or not (gbrain-store sources.rs `get_source`); null for an unknown source. */
function sourceDetail(brain: StoreBrain, member: string, sourceId: string): Promise<SourceDetailRow | null> {
  return storeCall({ member, sourceId }, () => brain.getSource(sourceId)) as Promise<SourceDetailRow | null>;
}

/** The source's `local_path` or `last_commit` from its store record, archived or not; null when unset or unknown. */
export const readSourceSyncAnchor: Member<'readSourceSyncAnchor'> = async (brain, sourceId, which) => {
  refuseNul(sourceId);
  const row = await sourceDetail(brain, 'readSourceSyncAnchor', sourceId);
  return (which === 'repo_path' ? row?.local_path : row?.last_commit) ?? null;
};

/** The source's stored `local_path` ('' stays ''), archived or not; null when unset or unknown. */
export const readSourceAnchorPath: Member<'readSourceAnchorPath'> = async (brain, sourceId) => {
  refuseNul(sourceId);
  return (await sourceDetail(brain, 'readSourceAnchorPath', sourceId))?.local_path ?? null;
};

/**
 * The directory anchor write through the store's source upsert (sources.rs `upsert_source`: only `local_path` is
 * given, so the name and config stay and the owner-only trigger does not fire; the guest-source path guard holds as
 * the `UPDATE OF local_path` trigger does). The existence read and the upsert run in one engine transaction (the
 * caller's, or one opened here), as the UPDATE is one statement: a source removed meanwhile is not created again, and
 * an unknown source changes nothing, as the UPDATE matches no row.
 */
export const setSourceAnchorPath = async function setSourceAnchorPath(this: RustEngine, brain: StoreBrain, sourceId: string, localPath: string): Promise<void> {
  // Inside a caller's transaction the read and the write run on it; a nested transaction here would wait for this call
  // to settle (clone-calls.ts) and never open.
  if (this._txScope) return setAnchorPathIn(brain, sourceId, localPath);
  return this.transaction(async (tx) => setAnchorPathIn((await (tx as unknown as RustEngine).storeFor('setSourceAnchorPath')).brain, sourceId, localPath));
};

async function setAnchorPathIn(brain: StoreBrain, sourceId: string, localPath: string): Promise<void> {
  // The UPDATE refuses before it reads a row: a NUL byte in either bind with 22021, and inside a read-only transaction
  // with 25006, present row or not. The store's write-path check answers both the same way.
  await storeCall({ member: 'setSourceAnchorPath', sourceId }, () => brain.pingStoreWith([sourceId, localPath], true)).catch((error: unknown) => {
    if ((error as { code?: unknown } | null)?.code === '25006') throw Object.assign(new Error('cannot execute UPDATE in a read-only transaction'), { code: '25006' });
    throw error;
  });
  if (!(await sourceDetail(brain, 'setSourceAnchorPath', sourceId))) return;
  await refusing('setSourceAnchorPath', () => storeCall({ member: 'setSourceAnchorPath', sourceId },
    () => brain.upsertSource({ id: sourceId, local_path: localPath })));
}
