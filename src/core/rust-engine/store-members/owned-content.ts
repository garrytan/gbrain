/**
 * The owned-content reads (listOwnedContentRows, readContentReceiptBinding, the statements of
 * engine-sql/owned-content.ts) on the Rust engine. A Rust brain can be managed and holds writer bindings: the store keeps
 * the persistence brain mode, worktrees, host bindings, source bindings and write requests
 * (rust/docs/store/repair-bookkeeping.md, "Owned content"). readContentReceiptBinding evaluates the binding joins;
 * listOwnedContentRows preserves proven-empty reads and otherwise refuses until recovery presence and a coherent
 * composite snapshot can be read exactly. No missing count binding is called, and populated content is never empty.
 */
import type { ContentReceiptBinding } from '../../engine-sql/owned-content.ts';
import type { OwnedContentRow } from '../../engine-sql/doctor-sources.ts';
import type { StoredWorktreeManifest } from '../../persistence/worktree-manifest.ts';
import type { StoreBrain } from '../store.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { readPersistenceBrainId } from './persistence-identity.ts';
import { readBrainMode } from './writer-release.ts';

/** A source's binding at its live incarnation, with its worktree's owner record and the owner host's binding. */
interface OwnerBinding {
  relative_path: string; state: string; owner_host_id: string; manifest: StoredWorktreeManifest | null; local_path: string;
}

/** `JOIN persistence_source_bindings ... JOIN persistence_worktrees ... JOIN persistence_host_bindings` for one source incarnation, or null when any join finds no row. */
async function ownerBinding(brain: StoreBrain, member: string, sourceId: string, incarnation: string): Promise<OwnerBinding | null> {
  const bound: { source_incarnation: string; worktree_id: string; relative_path: string } | null =
    await storeCall({ member, sourceId }, () => brain.getWorktreeBinding(sourceId, null));
  if (!bound || String(bound.source_incarnation).toLowerCase() !== incarnation.toLowerCase()) return null;
  const worktree: { owner_host_id: string | null; state: string; manifest: StoredWorktreeManifest | null } | null =
    await storeCall({ member }, () => brain.readWorktreeOwner(bound.worktree_id));
  if (!worktree?.owner_host_id) return null;
  const host: { local_path: string } | null = await storeCall({ member }, () => brain.readHostBinding(bound.worktree_id, worktree.owner_host_id!));
  if (!host) return null;
  return { relative_path: bound.relative_path, state: worktree.state, owner_host_id: String(worktree.owner_host_id), manifest: worktree.manifest ?? null, local_path: host.local_path };
}

const receiptKey = (sourceId: string, incarnation: string) => `shared_skills.content.v1.${sourceId}.${incarnation}`;

/**
 * Empty only when a store read proves the SQL cannot have a row: no persistence identity, unmanaged without
 * inheritance, or no selected active source with a local path. Any potential row refuses: recovery presence loses
 * SQL NULL versus JSON null, and separate source/receipt/owner reads cannot reproduce one SQL statement's snapshot.
 */
export const listOwnedContentRows: StoreMember<[sourceIds: readonly string[] | null, inheritsPersistence: boolean], OwnedContentRow[]> =
  async (brain, sourceIds, inheritsPersistence) => {
    const member = 'listOwnedContentRows';
    const brainId = await readPersistenceBrainId(brain);
    if (brainId === null || (!inheritsPersistence && !(await readBrainMode(brain, member)).enabled)) return [];
    const records: Array<{ id: string; local_path: string | null; archived: boolean }> =
      await storeCall({ member }, () => brain.listSourceRecords());
    if (!records.some(record => !record.archived && record.local_path !== null
      && (sourceIds === null || sourceIds.includes(record.id)))) return [];
    return refuseMember(member, 'exact recovery presence and a coherent source/receipt/owner/work snapshot are unsupported');
  };

/** The source's content receipt and owner binding (the worktree in any state), or null when it has none. */
export const readContentReceiptBinding: StoreMember<[sourceId: string], ContentReceiptBinding | null> = async (brain, sourceId) => {
  const member = 'readContentReceiptBinding';
  const live: { incarnation: unknown } | null = await storeCall({ member, sourceId }, () => brain.readSourceIncarnation(sourceId));
  const brainId = live ? await readPersistenceBrainId(brain) : null;
  if (!live || brainId === null) return null;
  const incarnation = String(live.incarnation);
  const key = receiptKey(sourceId, incarnation);
  const value: string | null = await storeCall({ member }, () => brain.getConfig(key));
  if (value === null || value === undefined) return null;
  const owner = await ownerBinding(brain, member, sourceId, incarnation);
  if (!owner) return null;
  return { incarnation, brain_id: brainId, key, value, owner_host_id: owner.owner_host_id, manifest: owner.manifest, worktree_root: owner.local_path, relative_path: owner.relative_path };
};
