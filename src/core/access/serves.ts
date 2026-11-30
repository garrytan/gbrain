/**
 * GST-363: whether a brain serves several people. A brain does when config
 * access.serves says `several`, or when it is unset and the brain has two or
 * more enabled members; an explicit `one` or `several` wins over the member
 * count. The member count is the flag a trigger on access_members keeps in
 * config access.serves_derived (migration v309), which a remote request reads
 * from its config snapshot (servesPolicyFrom); `since` is when the brain first
 * served several people, which starts the unscoped-read grace.
 * `gbrain setup <harness> --serves several` writes the explicit value; the
 * doctor checks and setup's refusal read it here. Everything lives in the
 * database, so a repo-less brain gets it unchanged.
 */
import type { BrainEngine } from '../engine.ts';
import { appliedRules } from './policy.ts';
import { OWNER_MEMBER_KEY, SERVES_DERIVED_KEY, SERVES_KEY, SERVES_SINCE_KEY, servesPolicyFrom } from '../search/private-visibility.ts';

export { SERVES_KEY };

export interface ServesView {
  serves: 'one' | 'several';
  /** `config` when access.serves decided it, `members` when the enabled-member count did. */
  from: 'config' | 'members';
  enabled_members: string[];
  /** When the brain first served several people (config access.serves_since), or null. */
  since: string | null;
}

export async function brainServes(engine: Pick<BrainEngine, 'getConfig' | 'listActiveAccessMembers'>): Promise<ServesView> {
  const members = await engine.listActiveAccessMembers();
  const [explicit, derived, since] = await Promise.all([engine.getConfig(SERVES_KEY), engine.getConfig(SERVES_DERIVED_KEY), engine.getConfig(SERVES_SINCE_KEY)]);
  const policy = servesPolicyFrom({ [SERVES_KEY]: explicit ?? undefined, [SERVES_DERIVED_KEY]: derived ?? undefined });
  return { serves: policy.several ? 'several' : 'one', from: policy.from, enabled_members: members, since: since?.trim() || null };
}

/**
 * whoami's `shared`: true when anyone besides the owner can hold a credential here, that is an enabled member other than
 * the owner member, or a live token or OAuth client bound to one (GBRA-108 ruling d). Read-only; a brain that names no
 * owner member counts every enabled member. Read through the typed member, token and OAuth client lists, so every
 * engine, the Rust store included, answers it rather than refusing a raw read.
 */
export async function brainShared(engine: Pick<BrainEngine, 'getConfig' | 'listActiveAccessMembers' | 'listAccessTokens' | 'listOauthClients'>): Promise<boolean> {
  const owner = (await engine.getConfig(OWNER_MEMBER_KEY))?.trim() || '';
  const other = (member: string | null | undefined) => member != null && member !== owner;
  if ((await engine.listActiveAccessMembers()).some(other)) return true;
  if ((await engine.listAccessTokens()).some(t => t.revoked_at == null && other(t.member_id))) return true;
  return (await engine.listOauthClients()).some(c => c.deleted_at == null && other(c.member_id));
}

export interface PeopleFolder { source: string; prefix: string; pages: number }

/** Top-level people/<x>/ folders holding pages that no applied rule covers (a rule on people/<x>/ or on people/). */
export async function unlabeledPeopleFolders(engine: BrainEngine): Promise<PeopleFolder[]> {
  const folders = await engine.countPeopleFolderPages();
  const rulesBySource = new Map<string, string[]>();
  const unlabeled: PeopleFolder[] = [];
  for (const f of folders) {
    if (!rulesBySource.has(f.source_id)) rulesBySource.set(f.source_id, (await appliedRules(engine, f.source_id)).map(r => r.prefix));
    const prefix = `people/${f.folder}/`;
    if (!rulesBySource.get(f.source_id)!.some(p => p === prefix || p === 'people/')) unlabeled.push({ source: f.source_id, prefix, pages: Number(f.pages) });
  }
  return unlabeled;
}
