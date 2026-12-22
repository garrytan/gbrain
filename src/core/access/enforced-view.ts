/**
 * What an enforced member (GBRAIN_ENFORCED_MEMBER, src/cli/enforced-member.ts) may read, for the checks that run before
 * a write is submitted and again when an add_link or remove_link is prepared and published
 * (persistence/manual-links.ts): the stored write is a trusted local one, so nothing else there knows the member.
 */
import type { BrainEngine } from '../engine.ts';
import type { CallerAccess } from '../search/private-visibility.ts';
import { withEngineScope } from '../engine-scope.ts';
import { OperationError } from '../ops/contract.ts';
import { normalizeSlug } from '../utils.ts';
import { ACCESS_ID_RE } from './principals.ts';

export interface EnforcedAccess {
  member: string;
  access: Partial<CallerAccess> & { identity: string[]; satisfiedRuleIds: string[] };
  /** Other members' personal sources: outside this member's reads and writes. */
  hiddenSources: Set<string>;
}

/** The member's live read record; null when `member` names no enabled member or names the owner (config access.owner_member). */
export async function enforcedAccessFor(engine: BrainEngine, member: string): Promise<EnforcedAccess | null> {
  if (!ACCESS_ID_RE.test(member)) return null;
  const [{ memberIdentity }, { ownerMemberId }, { remoteCallerAccess }, { hiddenPersonalSources }] = await Promise.all([
    import('./members.ts'), import('./owner.ts'), import('./caller.ts'), import('./member-sources.ts')]);
  const { member: id } = await memberIdentity(engine, member);
  if (id !== member || await ownerMemberId(engine) === member) return null;
  const base = await remoteCallerAccess(engine, undefined, [], 'stdio', null, member);
  const sources = await engine.executeRaw<{ id: string }>('SELECT id FROM sources');
  return {
    member,
    access: { ...base, identity: [...base.identity ?? []], satisfiedRuleIds: [...base.satisfiedRuleIds ?? []], hidePrivate: true, owner: false, privateReadableSources: [], applyRemoteReadPolicy: false },
    hiddenSources: await hiddenPersonalSources(engine, sources.map(s => s.id), member, false),
  };
}

type PageView = 'readable' | 'hidden' | 'missing';

/**
 * Whether the member reads a page: an existing row under the member's full read policy, a new slug under the folder rules it
 * would sit under. GBRA-108 design 1: a labelled-only member reads an existing row only when it names the member, and a
 * new slug only under a rule that lists it (the mode refuses label changes, so a rule is the only way a create names it).
 */
export async function memberPageView(engine: BrainEngine, ea: EnforcedAccess, sourceId: string, slug: string): Promise<PageView> {
  if (ea.hiddenSources.has(sourceId)) return 'hidden';
  const { withCallerAccess, readPolicyFragment, folderRulesAllowedSql, labelledOnlyForSql } = await import('../search/private-visibility.ts');
  const { access } = ea;
  const labelled = access.labelledOnly ? ' AND ' + labelledOnlyForSql('p', [access.identity], access.satisfiedRuleIds) : '';
  let view: PageView = 'missing';
  for (const candidate of [...new Set([slug, slug.toLowerCase(), normalizeSlug(slug)])]) { // the op writes normalizeSlug(slug)
    const policy = withCallerAccess(access, () => readPolicyFragment('p', access.identity, true, access.satisfiedRuleIds)) + labelled;
    const [row] = await engine.executeRaw<{ ok: boolean }>('SELECT (' + policy + ') AS ok FROM pages p WHERE p.source_id = $1 AND p.slug = $2 LIMIT 1', [sourceId, candidate]);
    if (row) { if (!row.ok) return 'hidden'; view = 'readable'; continue; }
    const folder = withCallerAccess(access, () => folderRulesAllowedSql('p', access.satisfiedRuleIds))
      + (access.labelledOnly ? ' AND ' + labelledOnlyForSql('p', [access.identity], access.satisfiedRuleIds, false) : '');
    const [rule] = await engine.executeRaw<{ ok: boolean }>('SELECT (' + folder + ') AS ok FROM (SELECT $1::text AS source_id, $2::text AS slug, gbrain_access_folder_rules($1, $2) AS folder_rule_ids) p', [sourceId, candidate]);
    if (!rule?.ok) return 'hidden';
  }
  return view;
}

/**
 * Whether the member reads one end of an add_link or remove_link. Both operations follow an old slug (slug_aliases) to
 * the page it names now, so the slug as given and every page it leads to must be readable. A missing page is not, which
 * keeps its refusal identical to a hidden one's.
 */
export async function linkEndReadable(engine: BrainEngine, ea: EnforcedAccess, sourceId: string, slug: string): Promise<boolean> {
  if (await memberPageView(engine, ea, sourceId, slug) === 'hidden') return false;
  const { resolveLinksFenceTargets } = await import('../engine-sql/links-fence-targets.ts');
  const resolved = await resolveLinksFenceTargets(engine, sourceId, [slug, slug.toLowerCase(), normalizeSlug(slug)]);
  for (const target of new Set([...resolved.values()].map(t => t.slug))) {
    if (await memberPageView(engine, ea, sourceId, target) !== 'readable') return false;
  }
  return resolved.size > 0;
}

/**
 * The same check for a stored add_link or remove_link: whether `member`, looked up now, reads every one of `ends`. False
 * when the member can no longer be used; a failed lookup throws, so the write is retried or refused, never let through.
 */
export async function enforcedMemberReadsEnds(engine: BrainEngine, member: string, sourceId: string, ends: readonly string[]): Promise<boolean> {
  const { recordSchemaVersionIfKnown, schemaVersionSeen } = await import('../migrate-pending.ts');
  if (schemaVersionSeen(engine) === undefined) await recordSchemaVersionIfKnown(engine);
  return withEngineScope(engine, async () => {
    const ea = await enforcedAccessFor(engine, member).catch((error: unknown) => {
      if (error instanceof OperationError && error.code !== 'access_identity_unavailable') return null;
      throw error;
    });
    if (!ea) return false;
    for (const end of ends) if (!await linkEndReadable(engine, ea, sourceId, end)) return false;
    return true;
  });
}
