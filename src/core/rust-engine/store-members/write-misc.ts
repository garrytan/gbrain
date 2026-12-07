
import { storeCall, type StoreMember } from './common.ts';
import type { StoreBrain } from '../store.ts';
import { refuseUnseededFolderRules } from './private-provenance.ts';

/** The store's pack row of one source incarnation (gbrain-store `shared_skill_publication`, one pack per incarnation), or null. */
const packOf = (brain: StoreBrain, member: string, sourceId: string, incarnation: string) =>
  storeCall({ member, sourceId }, () => brain.readSharedSkillPack({ sourceId, incarnation })) as Promise<{ pack_id: string } | null>;

/** Whether the store keeps a pack row for the source incarnation. */
export const hasSharedSkillPack: StoreMember<[sourceId: string, incarnation: string], boolean> = async (brain, sourceId, incarnation) =>
  (await packOf(brain, 'hasSharedSkillPack', sourceId, incarnation)) !== null;

/**
 * Folder rules and pending prefixes are gbrain-store `access_rules` records (rust/docs/store/access_rules.md). A slug
 * under a rule of its source or a pending prefix is restricted; the store has no row-level security, so the unreadable
 * part is always false.
 */
export const isFolderRestricted: StoreMember<[sourceId: string, slug: string, opts?: { timeoutMs?: number }], boolean> = (brain, sourceId, slug) => {
  // A seeded store holds no folder rules or pending prefixes (the seed copies none): while the brain holds any it would answer false for a slug the primary restricts.
  refuseUnseededFolderRules('isFolderRestricted');
  return storeCall({ member: 'isFolderRestricted', sourceId }, () => brain.isFolderRestricted(sourceId, slug));
};
