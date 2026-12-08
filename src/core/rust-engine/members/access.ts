/** The access control members. Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const ACCESS_MEMBERS = {
  approveAccessPolicyRevision: 'access_control',
  markAccessRevisionsApplied: 'access_control',
  insertAccessPolicyRevision: 'access_control',
  lockAccessPolicy: 'access_control',
  ensureAccessPolicyState: 'access_control',
  writeAccessStoreConfig: 'access_control',
  readAccessPolicyMarks: 'access_control',
  hasAccessPolicyState: 'access_control',
  readAccessStateUnreadable: 'access_control',
  listAccessCoverage: 'access_control',
  readAccessPolicyRevisions: 'access_control',
  listAccessRules: 'access_control',
  countPeopleFolderPages: 'access_control',
  filterUnarchivedSourceIds: 'access_control',
  listUnboundTokenNames: 'access_control',
  listAccessPrefixSlugs: 'access_control',
  listMemberSourceRows: 'access_control',
  listHandoverReaderPages: 'pages',
  readAccessGroups: 'access_control',
  insertAccessMember: 'access_control',
  readAccessStoreConfig: 'access_control',
  readLiveMember: 'access_control',
  readFolderAccess: 'access_control',
  hasLabelledOnlyMember: 'access_control',
  // Served by the store (store-members/access.ts); whoami's `shared`.
  hasNonOwnerAccessHolder: 'access_control',
  readMayActFor: 'access_control',
  readAudiencePrincipals: 'access_control',
  readAccessMembers: 'access_control',
  listAccessTokens: 'minion_queue',
  readLinkedMember: 'access_control',
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
