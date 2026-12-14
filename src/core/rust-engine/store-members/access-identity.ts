/**
 * The access-control identity reads a caller is resolved through (src/core/access/caller.ts, actor.ts,
 * labelled-only.ts, members.ts): the live member a credential or the stdio config names, the folder rules and
 * coverage of a caller's record, the may_act_for list that bounds an asserted audience, the audience principals a
 * shared agent asserts, and the member rows the access CLI lists. The store answers each from its member, group,
 * token, client, rule and config records (rust/docs/store/access-members.md, access_rules.md,
 * access-tokens.md, oauth-clients.md).
 *
 * The three handover reads answer here without the store: it keeps no handover records and no member-source
 * bindings (rust/docs/store/handover-reads.md), and no write of either can run on this engine (every handover write
 * is raw SQL, which the Rust engine refuses before any read or write), so the empty answers below are exact, not
 * approximations of rows another engine would hold.
 */
import type {
  AccessMemberLookup,
  AccessMemberRow,
  AudiencePrincipalRows,
  FolderAccessRows,
  LiveMemberRow,
  MayActForVia,
  MemberBindingVia,
} from '../../engine-sql/access-control.ts';
import type { MemberSourceRow } from '../../engine-sql/handover-reads.ts';
import type { LinkedMemberRow } from '../../engine-sql/access-members.ts';
import type { StoreBrain } from '../store.ts';
import { withDates } from '../store-codec.ts';
import { refuseMember, storeCall, takeOptions, type StoreMember } from './common.ts';
import { storeNativeCached } from './private-provenance.ts';

/** A seeded copy holds no folder rules or stamps (the swap seed copies neither), so its answers would show a caller a page the primary hides. */
const refuseSeededFolderRules = async (member: string, brain: StoreBrain): Promise<void> => {
  if (await storeNativeCached(brain)) return;
  refuseMember(member, 'the folder rules of a seeded copy: the seed copies no rules or stamps', 'folder_rules_unseeded');
};

/** Whether a page sits under a folder rule or a pending prefix; `timeoutMs` is not read (the store has no statement deadline). */
export const isFolderRestricted: StoreMember<[sourceId: string, slug: string, opts?: { timeoutMs?: number }], boolean> = async (brain, sourceId, slug, opts) => {
  takeOptions('isFolderRestricted', opts, [], ['timeoutMs']);
  await refuseSeededFolderRules('isFolderRestricted', brain);
  return await storeCall({ member: 'isFolderRestricted', sourceId }, () => brain.isFolderRestricted(sourceId, slug)) === true;
};

/** The live member `key` names through `via`, with its groups, or null when there is none. */
export const readLiveMember: StoreMember<[via: MemberBindingVia, key: string], LiveMemberRow | null> = (brain, via, key) =>
  storeCall({ member: 'readLiveMember' }, () => brain.readLiveMember(via, key)) as Promise<LiveMemberRow | null>;

/** The applied folder rules any of `readers` meets, and every prefix that reads as nobody. */
export const readFolderAccess: StoreMember<[readers: readonly string[]], FolderAccessRows> = async (brain, readers) => {
  await refuseSeededFolderRules('readFolderAccess', brain);
  return await storeCall({ member: 'readFolderAccess' }, () => brain.readFolderAccess([...readers])) as FolderAccessRows;
};

/**
 * The ids of the members neither disabled nor removed, by id (access/serves.ts brainServes: one or several people).
 * A seeded copy refuses: the seed copies no access members, so its list could miss a member the primary holds and
 * read a several-people brain as a one-person brain.
 */
export const listActiveAccessMembers: StoreMember<[], string[]> = async brain => {
  if (!(await storeNativeCached(brain))) refuseMember('listActiveAccessMembers', 'the access members of a seeded copy: the seed copies no access members');
  return await storeCall({ member: 'listActiveAccessMembers' }, () => brain.listActiveAccessMembers()) as string[];
};

/** Whether any member carries the labelled-only grant, removed members included. */
export const hasLabelledOnlyMember: StoreMember<[], boolean> = async brain =>
  await storeCall({ member: 'hasLabelledOnlyMember' }, () => brain.hasLabelledOnlyMember()) === true;

/** The stored may_act_for of one caller, or the stdio config text as stored. */
export const readMayActFor: StoreMember<[via: MayActForVia, key: string], string[] | string | null> = (brain, via, key) =>
  storeCall({ member: 'readMayActFor' }, () => brain.readMayActFor(via, key)) as Promise<string[] | string | null>;

/** The enabled members among `memberIds` (with their groups) and the existing groups among `groupIds`. */
export const readAudiencePrincipals: StoreMember<[memberIds: readonly string[], groupIds: readonly string[]], AudiencePrincipalRows> = (brain, memberIds, groupIds) =>
  storeCall({ member: 'readAudiencePrincipals' }, () => brain.readAudiencePrincipals([...memberIds], [...groupIds])) as Promise<AudiencePrincipalRows>;

/** Member rows with their groups: by exact id, by declared email, or all, removed ones only when asked. */
export const readAccessMembers: StoreMember<[by: AccessMemberLookup], AccessMemberRow[]> = async (brain, by) =>
  ((await storeCall({ member: 'readAccessMembers' }, () => brain.readAccessMembers(by))) as AccessMemberRow[])
    .map(row => withDates(row, ['disabled_at', 'tombstoned_at', 'created_at']));

/** The enabled member a trusted system's link names, with its groups, or null. */
export const readLinkedMember: StoreMember<[system: string, externalId: string], LinkedMemberRow | null> = (brain, system, externalId) =>
  storeCall({ member: 'readLinkedMember' }, () => brain.readLinkedMember(system, externalId)) as Promise<LinkedMemberRow | null>;

/** `[]`: the store keeps no member-source bindings, and no write can create one on this engine. */
export const listMemberSourceRows: StoreMember<[memberId: string | null], MemberSourceRow[]> = () => Promise.resolve([]);

/** `null`: the store keeps no handover records, and no write can create one on this engine. */
export const readLastUndoneHandoverId: StoreMember<[memberId: string], string | null> = () => Promise.resolve(null);

/** `null`, for the same reason, so a handover status read answers `not_found` as an empty SQL brain does. */
export const readHandoverRow: StoreMember<[by: 'id' | 'plan_hash', value: string], Record<string, unknown> | null> = () => Promise.resolve(null);
