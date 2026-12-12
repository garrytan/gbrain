/** Part 5/6 members that the 8.7 callers call (carried from the part 5/6 donor), declared here so 8.7 stands on its own. */
import type * as AccessGrantsSql from '../engine-sql/access-grants.ts';
import type * as SharedSkillMembersSql from '../engine-sql/shared-skill-members.ts';
import type { StoredSkillRevision } from '../shared-skills/model.ts';

export interface Part56Carried87Members {
  /** Every OAuth token and code expires (`expires_at = 0`), so a restored brain honors no grant the archive carried (shared-skills/restore.ts). */
  expireAllOauthCredentials(): Promise<void>;
  /** The local writer's grant ceiling and `revoked_at`, `FOR SHARE`, revoked or not (the caller refuses a revoked one); undefined for no row. */
  readLocalWriterMemberGrant(id: string): Promise<AccessGrantsSql.MemberLocalWriterGrant | undefined>;
  /** A live (not deleted) OAuth client's membership grant, `FOR SHARE` unless `lock` is false; undefined for a missing or deleted client. */
  readOAuthClientMemberGrant(clientId: string, opts?: { lock?: boolean }): Promise<AccessGrantsSql.MemberClientGrant | undefined>;
  /** One stored shared-skill revision that is not deleted, or undefined. */
  readSharedSkillRevision(key: SharedSkillMembersSql.SharedSkillRevisionKey): Promise<StoredSkillRevision | undefined>;
}
