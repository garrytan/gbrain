import type { AccessGroupRow, AccessMemberLookup, AccessMemberRow } from '../../engine-sql/access-control.ts';
import { withDates } from '../store-codec.ts';
import type { StoreBrain } from '../store.ts';
import { storeCall, type StoreMember } from './common.ts';

const MEMBER_DATES = ['disabled_at', 'tombstoned_at', 'created_at'];

async function memberRows(brain: StoreBrain, member: string, lookup: AccessMemberLookup): Promise<AccessMemberRow[]> {
  const rows = await storeCall({ member }, () => brain.readAccessMembers(lookup)) as AccessMemberRow[];
  return rows.map(row => withDates(row, MEMBER_DATES));
}

/**
 * The member with this id (any status); the members that declare this email (removed members declare none), by id; or
 * every member by id (removed ones only when asked). Each carries its groups.
 */
export const readAccessMembers: StoreMember<[by: AccessMemberLookup], AccessMemberRow[]> = async (brain, by) => {
  if ('id' in by) return memberRows(brain, 'readAccessMembers', { id: by.id });
  if ('email' in by) return memberRows(brain, 'readAccessMembers', { email: by.email });
  return memberRows(brain, 'readAccessMembers', { includeRemoved: by.includeRemoved });
};

/** Every access group with its member ids, by id; or the one group with exactly this id. A group with no members carries none. */
export const readAccessGroups: StoreMember<[id: string | null], AccessGroupRow[]> = async (brain, id) =>
  await storeCall({ member: 'readAccessGroups' }, () => brain.readAccessGroups(id)) as AccessGroupRow[];
