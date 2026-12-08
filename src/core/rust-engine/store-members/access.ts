import type {MemberTokenGrant} from '../../engine-sql/access-grants.ts';
import {TOKEN_GRANT_ROW_COLUMNS} from '../../grants/model.ts';
import type {ReadSharedSourceRow} from '../../engine-sql/read-shared-sources.ts';
import type {AccessGroupRow} from '../../engine-sql/access-control.ts';
import type { AccessMemberInsert } from '../../engine-sql/access-members.ts';
import { storeErrorCode } from '../store-errors.ts';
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

const PG_CODE: ReadonlyArray<[RegExp, string]> = [[/_(pkey|key)$/, '23505'], [/_check$/, '23514'], [/_fkey$/, '23503']];

function asPostgresError(error: unknown): unknown {
  if (storeErrorCode(error) !== 'constraint_violation' || !(error instanceof Error)) return error;
  const constraint = /\(constraint ([a-z0-9_]+)\)$/.exec(error.message)?.[1];
  const code = constraint ? PG_CODE.find(([re]) => re.test(constraint))?.[1] : undefined;
  if (!constraint || !code) return error;
  return Object.assign(new Error(error.message.replace(/ \(constraint [a-z0-9_]+\)$/, '')), { code, constraint_name: constraint });
}

async function write<T>(member: string, run: () => Promise<T>): Promise<T> {
  try {
    return await storeCall({ member }, run);
  } catch (error) {
    throw asPostgresError(error);
  }
}

export const insertAccessMember: StoreMember<[spec: AccessMemberInsert], { groupsCreated: string[] }> = async (brain, spec) => {
  const out = await write('insertAccessMember', () => brain.insertAccessMember({
    id: spec.id, displayName: spec.displayName, email: spec.email, kind: spec.kind, groups: [...spec.groups], bindTokenId: spec.bindTokenId,
  })) as { groupsCreated: string[] };
  return { groupsCreated: out.groupsCreated };
};

export const readAccessGroups: StoreMember<[id: string | null], AccessGroupRow[]> = async (brain, id) =>
  await storeCall({ member: 'readAccessGroups' }, () => brain.readAccessGroups(id)) as AccessGroupRow[];

export const readSharedSourceRows: StoreMember<[], ReadSharedSourceRow[]> = async (brain) =>
  storeCall({ member: 'readSharedSourceRows' }, () => brain.readSharedSourceRows());

export const listAccessPrefixSlugs: StoreMember<[sourceId: string, prefixes: string | readonly string[]], string[]> = (brain, sourceId, prefixes) =>
  storeCall({ member: 'listAccessPrefixSlugs', sourceId }, () => brain.listAccessPrefixSlugs(sourceId, typeof prefixes === 'string' ? [prefixes] : [...prefixes]));

export const listUnboundTokenNames: StoreMember<[], string[]> = (brain) =>
  storeCall({ member: 'listUnboundTokenNames' }, () => brain.listUnboundTokenNames()) as Promise<string[]>;

export const readAccessTokenMemberGrant:StoreMember<[tokenId:string,opts?:{lock?:boolean}],MemberTokenGrant|undefined>=async(brain,tokenId)=>{const row=await storeCall({member:'readAccessTokenMemberGrant'},()=>brain.readAccessToken(tokenId)) as Record<string,unknown>|null;if(!row||row.revoked_at!=null)return undefined;return Object.fromEntries(TOKEN_GRANT_ROW_COLUMNS.map(c=>[c,row[c]])) as MemberTokenGrant;};
