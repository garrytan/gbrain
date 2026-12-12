import type {AccessMemberLinkRow,CredentialTarget,CredentialBindingRow,CredentialBinding} from '../../engine-sql/access-members.ts';
import {uuidText,withDates} from '../store-codec.ts';
import type {AccessMemberKind} from '../../engine-sql/access-members.ts';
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

export const readAccessTokenMemberGrant:StoreMember<[tokenId:string,opts?:{lock?:boolean}],MemberTokenGrant|undefined>=async(brain,tokenId)=>{const id=uuidText(tokenId);const row=await storeCall({member:'readAccessTokenMemberGrant'},()=>brain.readAccessToken(id)) as Record<string,unknown>|null;if(!row||row.revoked_at!=null)return undefined;return Object.fromEntries(TOKEN_GRANT_ROW_COLUMNS.map(c=>[c,row[c]])) as MemberTokenGrant;};

export const setAccessMemberDisabled: StoreMember<[id: string, disabled: boolean], void> = async (brain, id, disabled) => {
  await write('setAccessMemberDisabled', () => brain.setAccessMemberDisabled(id, disabled));
};

export const setAccessMemberEmail: StoreMember<[id: string, email: string | null], boolean> = async (brain, id, email) =>
  await write('setAccessMemberEmail', () => brain.setAccessMemberEmail(id, email)) === true;

export const setAccessMemberKind: StoreMember<[id: string, kind: AccessMemberKind], void> = async (brain, id, kind) => {
  await write('setAccessMemberKind', () => brain.setAccessMemberKind(id, kind));
};

export const tombstoneAccessMember: StoreMember<[id: string], void> = async (brain, id) => {
  await write('tombstoneAccessMember', () => brain.tombstoneAccessMember(id));
};

export const addAccessGroupMembers: StoreMember<[groupId: string, memberIds: readonly string[]], boolean> = async (brain, groupId, memberIds) =>
  await write('addAccessGroupMembers', () => brain.addAccessGroupMembers(groupId, [...memberIds])) === true;

export const removeAccessGroupMembers: StoreMember<[groupId: string, memberIds: readonly string[]], void> = async (brain, groupId, memberIds) => {
  await write('removeAccessGroupMembers', () => brain.removeAccessGroupMembers(groupId, [...memberIds]));
};

export const deleteAccessGroup: StoreMember<[id: string], void> = async (brain, id) => {
  await write('deleteAccessGroup', () => brain.deleteAccessGroup(id));
};

const asLink = (r: Record<string, unknown>): AccessMemberLinkRow => ({ system: String(r.system), external_id: String(r.external_id),
  member_id: String(r.member_id), created_at: new Date(String(r.created_at)) });

export const listAccessMemberLinks: StoreMember<[memberId: string | null], AccessMemberLinkRow[]> = async (brain, memberId) =>
  (await storeCall({ member: 'listAccessMemberLinks' }, () => brain.listAccessMemberLinks(memberId)) as Record<string, unknown>[]).map(asLink);

export const readCredentialBindingForUpdate: StoreMember<[target: CredentialTarget, opts: { readsUnscoped: boolean }], CredentialBindingRow | undefined> =
  async (brain, target, opts) => {
    const row = await storeCall({ member: 'readCredentialBindingForUpdate' }, () =>
      brain.readCredentialBinding(target.kind, target.id, opts.readsUnscoped)) as CredentialBindingRow | null;
    return row ? withDates(row, ['reads_unscoped']) as CredentialBindingRow : undefined;
  };

/** The member a write's credential is bound to now (engine-sql/access-credentials.ts `readWriteCredentialMember`), read through `brain.readCredentialBinding`; null when unbound or gone. */
export const readWriteCredentialMember: StoreMember<[kind: 'oauth_client' | 'legacy_token', id: string], string | null> = async (brain, kind, id) => {
  const row = await storeCall({ member: 'readWriteCredentialMember' }, () =>
    brain.readCredentialBinding(kind === 'legacy_token' ? 'token' : 'client', kind === 'legacy_token' ? uuidText(id) : id, false)) as { member_id?: unknown } | null;
  return typeof row?.member_id === 'string' ? row.member_id : null;
};

export const writeCredentialBinding: StoreMember<[target: CredentialTarget, binding: CredentialBinding], void> = async (brain, target, binding) => {
  await write('writeCredentialBinding', () => brain.writeCredentialBinding(target.kind, target.id, binding));
};

export const writeCredentialReadsUnscoped: StoreMember<[target: CredentialTarget, readsUnscoped: boolean], void> = async (brain, target, readsUnscoped) => {
  await write('writeCredentialReadsUnscoped', () => brain.writeCredentialReadsUnscoped(target.kind, target.id, readsUnscoped));
};

export const listAudienceAccessMembers: StoreMember<[],string[]> = async brain => {
 const rows=await storeCall({member:'listAudienceAccessMembers'},()=>brain.readAccessMembers({includeRemoved:false})) as Array<{id:string;kind:string;disabled_at:unknown;tombstoned_at:unknown}>;
 return rows.filter(r=>r.kind==='audience'&&r.disabled_at===null&&r.tombstoned_at===null).map(r=>r.id);
};
