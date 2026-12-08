/**
 * Access reads the store answers from its member, token and OAuth client records (rust/docs/store/access-members.md,
 * access-tokens.md, oauth-clients.md). `hasNonOwnerAccessHolder` is whoami's `shared` (access/serves.ts brainShared),
 * the statement of engine-sql/write-misc.ts answered from one read snapshot.
 */
import { storeCall, type StoreMember } from './common.ts';

export const hasNonOwnerAccessHolder: StoreMember<[ownerMemberId: string], boolean> = (brain, ownerMemberId) =>
  storeCall({ member: 'hasNonOwnerAccessHolder' }, () => brain.hasNonOwnerAccessHolder(ownerMemberId));

export const readAccessStoreConfig: StoreMember<[sourceId: string], { store: string | null } | null> = (brain, sourceId) =>
  storeCall({ member: 'readAccessStoreConfig', sourceId }, () => brain.readAccessStoreConfig(sourceId));
