import type { BrainEngine } from '../core/engine.ts';
import { isOwnerOnlySourceConfig } from '../core/access/owner-only.ts';
import { decodeDeepResearchId } from '../core/deep-research-id.ts';
import { inspectSlugLineAnchor } from '../core/line-anchors.ts';
import { isPrivatePage } from '../core/search/private-visibility.ts';
import { parseSkillPrivacyFrontmatter } from '../core/shared-skills/manifest.ts';
import { approvedFiles, isSharedSkillAudienceAllowed, type SharedSkillAudienceFilter } from '../core/shared-skills/model.ts';
import {
  readScopedEntityCandidates,
  readScopedSkillRevision,
  readScopedSkillTargets,
} from '../core/engine-sql/shared-skills-resolve.ts';

export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ENTITY_NAMES_MAX = 50;

export const PAGE_SLUG_TARGET_OPS: ReadonlySet<string> = new Set([
  'get_tags',
  'get_links',
  'get_backlinks',
  'traverse_graph',
  'get_timeline',
  'entity_timeline',
  'find_conflicts',
  'get_versions',
  'get_chunks',
]);

export interface ParsedQualifiedSkill {
  brainId: string;
  sourceId: string;
  sourceIncarnation: string;
  packId: string;
  name: string;
}

export interface ScopedDbResourceState {
  exists: boolean;
  namespace_id?: string;
  source_id?: string;
  owner_only?: boolean;
  participants?: readonly string[];
  qualified_id?: string;
  skill_id?: string;
  revision?: string;
  sha256?: string;
  lock_sha256?: string;
}

export function parseQualifiedSkillStrict(qualifiedId: string): ParsedQualifiedSkill | null {
  const parts = qualifiedId.split(':');
  if (parts.length !== 6 || parts[0] !== 'skill') return null;
  try {
    const brainId = decodeURIComponent(parts[1]!);
    const sourceId = decodeURIComponent(parts[2]!);
    const sourceIncarnation = decodeURIComponent(parts[3]!);
    const packId = decodeURIComponent(parts[4]!);
    const name = decodeURIComponent(parts[5]!);
    if (!brainId || !sourceId || !sourceIncarnation || !SKILL_NAME_RE.test(packId) || !SKILL_NAME_RE.test(name)) {
      return null;
    }
    return { brainId, sourceId, sourceIncarnation, packId, name };
  } catch {
    return null;
  }
}

export function formatQualifiedSkillId(row: {
  brain_id: string;
  source_id: string;
  source_incarnation: string;
  pack_id: string;
  name: string;
}): string {
  return `skill:${[row.brain_id, row.source_id, row.source_incarnation, row.pack_id, row.name].map(encodeURIComponent).join(':')}`;
}

/**
 * Namespace-strict v2 shared-skill allowlist match.
 *
 * - Non-v2 candidates (e.g. `host:deploy`) NEVER match any entry.
 * - `host:` entries in `allowedSkillIds` NEVER match any skill.
 * - `skill:...` entries require exact verbatim `qualified_id` match when present,
 *   or exact `source_id` + `pack_id` + `name` when `qualified_id` is omitted.
 * - `pack_id/name` entries require exact `pack_id` + `name`.
 * - Bare `name` entries match v2 skills by exact `name` (when `pack_id` or valid `skill:` id is present).
 */
export function matchesScopedSkillId(
  skill: { qualified_id?: string; source_id?: string; pack_id?: string; name: string },
  allowedSkillIds: Iterable<string>,
): boolean {
  const allowed = allowedSkillIds instanceof Set ? allowedSkillIds : new Set(allowedSkillIds);
  if (allowed.size === 0) return false;
  let parsedSkill: ParsedQualifiedSkill | null = null;
  if (skill.qualified_id !== undefined) {
    parsedSkill = parseQualifiedSkillStrict(skill.qualified_id);
    if (!parsedSkill) return false;
    if (parsedSkill.name !== skill.name) return false;
    if (skill.source_id !== undefined && parsedSkill.sourceId !== skill.source_id) return false;
    if (skill.pack_id !== undefined && parsedSkill.packId !== skill.pack_id) return false;
  }
  const effectiveSource = parsedSkill?.sourceId ?? skill.source_id;
  const effectivePack = parsedSkill?.packId ?? skill.pack_id;

  for (const entry of allowed) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.startsWith('host:')) continue;
    if (entry.startsWith('skill:')) {
      const parsedEntry = parseQualifiedSkillStrict(entry);
      if (!parsedEntry) continue;
      if (skill.qualified_id !== undefined) {
        if (skill.qualified_id === entry) return true;
        continue;
      }
      if (
        effectiveSource !== undefined && effectiveSource === parsedEntry.sourceId &&
        effectivePack !== undefined && effectivePack === parsedEntry.packId &&
        skill.name === parsedEntry.name
      ) {
        return true;
      }
      continue;
    }
    if (entry.includes('/')) {
      const slash = entry.indexOf('/');
      const entryPack = entry.slice(0, slash);
      const entryName = entry.slice(slash + 1);
      if (
        SKILL_NAME_RE.test(entryPack) && SKILL_NAME_RE.test(entryName) &&
        effectivePack === entryPack && skill.name === entryName
      ) {
        return true;
      }
      continue;
    }
    if (SKILL_NAME_RE.test(entry) && skill.name === entry && (parsedSkill !== null || effectivePack !== undefined)) {
      return true;
    }
  }
  return false;
}

/** Resolve active non-archived DB sources for a scoped grant, enforcing isOwnerOnlySourceConfig unless allowOwnerOnly. */
export async function filterScopedEngineSources(
  engine: BrainEngine,
  sources: ReadonlySet<string>,
  allowOwnerOnly: boolean,
): Promise<string[]> {
  const list = [...sources];
  if (list.length === 0) return [];
  const rows = await engine.listActiveSourceConfigs();
  const active = new Map<string, boolean>();
  for (const row of rows) {
    if (row.archived) continue;
    active.set(row.id, isOwnerOnlySourceConfig(row.config));
  }
  return list.filter(id => active.has(id) && (allowOwnerOnly || active.get(id) === false));
}

function explicitTargetSources(params: Record<string, unknown>, liveSources: readonly string[]): string[] {
  if (typeof params.source_id === 'string') return [params.source_id];
  if (Array.isArray(params.source_ids)) {
    return params.source_ids.filter((s): s is string => typeof s === 'string');
  }
  return [...liveSources];
}

async function isPublishSkillsEnabled(engine: BrainEngine, config?: { mcp?: { publish_skills?: boolean } }): Promise<boolean> {
  const val = await engine.getConfig('mcp.publish_skills');
  return val == null ? config?.mcp?.publish_skills === true : val === 'true';
}

async function resolveScopedDbSkillTarget(
  engine: BrainEngine,
  toolName: 'get_skill' | 'get_skill_asset',
  params: Record<string, unknown>,
  grant: { namespace_id: string; agent_id: string; skill_audience?: SharedSkillAudienceFilter },
  liveSources: readonly string[],
  allowedSkillIds: ReadonlySet<string> | null,
  publishEnabled: boolean,
): Promise<ScopedDbResourceState | null> {
  if (!publishEnabled) return null;
  if (toolName === 'get_skill_asset') {
    if (typeof params.revision !== 'string' || !UUID_RE.test(params.revision)) return null;
    if (typeof params.path !== 'string' || params.path.length === 0) return null;
  }
  const parsedQid = typeof params.qualified_id === 'string' ? parseQualifiedSkillStrict(params.qualified_id) : null;
  if (params.qualified_id !== undefined && !parsedQid) return null;
  const selectorSource = parsedQid?.sourceId ?? (typeof params.source_id === 'string' ? params.source_id : null);
  const selectorInc = parsedQid?.sourceIncarnation ?? (typeof params.source_incarnation === 'string' ? params.source_incarnation : null);
  const selectorPack = parsedQid?.packId ?? (typeof params.pack_id === 'string' ? params.pack_id : null);
  const selectorName = parsedQid?.name ?? (typeof params.name === 'string' ? params.name : null);
  if (!selectorName) return null;

  const rows = await readScopedSkillTargets(engine, {
    sourceIds: liveSources,
    sourceId: selectorSource,
    sourceIncarnation: selectorInc,
    packId: selectorPack,
    name: selectorName,
  });
  const principal = `scoped:${grant.namespace_id}:${grant.agent_id}`;
  const audienceFilter: SharedSkillAudienceFilter = grant.skill_audience ?? 'all';
  const legacyPol = { version: 1 as const, enabled: publishEnabled, classes: ['prose' as const], audiences: ['readers'], requirements: [], allow_follow: false };
  const matches = rows.filter(row => {
    const policy = row.current_policy ?? legacyPol;
    if (!policy.enabled || row.metadata.private) return false;
    if (!row.metadata.audience.some(a => isSharedSkillAudienceAllowed(a, policy, principal, audienceFilter))) return false;
    if (typeof params.expected_brain_id === 'string' && row.brain_id !== params.expected_brain_id) return false;
    const qid = formatQualifiedSkillId(row);
    if (parsedQid && qid !== params.qualified_id) return false;
    if (allowedSkillIds !== null && !matchesScopedSkillId(
      { qualified_id: qid, source_id: row.source_id, pack_id: row.pack_id, name: row.name },
      allowedSkillIds,
    )) {
      return false;
    }
    return true;
  });
  if (matches.length !== 1) return null;
  const target = matches[0]!;
  const policy = target.current_policy ?? legacyPol;
  const requestedRev = typeof params.revision === 'string' && params.revision.length > 0 ? params.revision : null;
  if (requestedRev !== null && !UUID_RE.test(requestedRev)) {
    return toolName === 'get_skill_asset' ? null : {
      exists: true,
      namespace_id: grant.namespace_id,
      source_id: target.source_id,
      qualified_id: formatQualifiedSkillId(target),
      revision: `__unavailable__:${target.revision}`,
    };
  }
  const revToLoad = requestedRev ?? target.revision;
  const revRow = await readScopedSkillRevision(engine, {
    sourceId: target.source_id,
    sourceIncarnation: target.source_incarnation,
    packId: target.pack_id,
    name: target.name,
    revision: revToLoad,
  });
  if (!revRow || revRow.deleted) {
    if (toolName === 'get_skill_asset' || requestedRev === null) return null;
    return {
      exists: true,
      namespace_id: grant.namespace_id,
      source_id: target.source_id,
      qualified_id: formatQualifiedSkillId(target),
      revision: `__unavailable__:${target.revision}`,
    };
  }
  if (revRow.metadata.private) return null;
  if (!revRow.metadata.audience.some(a => isSharedSkillAudienceAllowed(a, policy, principal, audienceFilter))) return null;
  const approved = approvedFiles(revRow.files, policy, principal, audienceFilter);
  const main = approved.find(f => f.path === `skills/${target.name}/SKILL.md`);
  if (!main) return null;
  const mainBody = Buffer.from(main.content, 'base64').toString('utf8');
  if (parseSkillPrivacyFrontmatter(mainBody).private) return null;
  if (toolName === 'get_skill_asset') {
    const asset = approved.find(f => f.path === params.path);
    if (!asset) return null;
  }
  return {
    exists: true,
    namespace_id: grant.namespace_id,
    source_id: target.source_id,
    qualified_id: formatQualifiedSkillId(target),
    revision: revRow.revision,
  };
}

/**
 * DB-first Step 4 live target verification BEFORE Step 5 and BEFORE budget.consumeRead.
 * Returns null when the target does not exist in live authorized non-private DB state (403 DENIED).
 */
export async function resolveScopedDbTarget(
  engine: BrainEngine,
  toolName: string,
  params: Record<string, unknown>,
  grant: { namespace_id: string; agent_id: string; skill_audience?: SharedSkillAudienceFilter },
  liveSources: readonly string[],
  liveSet: ReadonlySet<string>,
  allowedSkillIds: ReadonlySet<string> | null,
  config?: { mcp?: { publish_skills?: boolean } },
): Promise<{ checked: boolean; resource: ScopedDbResourceState | null }> {
  if (toolName === 'get_page') {
    if (typeof params.slug !== 'string' || params.slug.trim().length === 0) return { checked: true, resource: null };
    const anchor = inspectSlugLineAnchor(params.slug);
    if (anchor.kind === 'invalid') return { checked: true, resource: null };
    const baseSlug = anchor.kind === 'anchor' ? anchor.anchor.baseSlug : params.slug;
    const targetSources = explicitTargetSources(params, liveSources);
    const includeDeleted = params.include_deleted === true;
    const snap = await engine.readPageSnapshot(baseSlug, { sourceIds: targetSources, excludePrivate: true, resolveAlias: true, includeDeleted });
    if (snap && !isPrivatePage(snap.page)) {
      return { checked: true, resource: { exists: true, namespace_id: grant.namespace_id, source_id: snap.page.source_id, revision: snap.revision } };
    }
    if (!snap && params.fuzzy === true) {
      const candidates = await engine.resolveSlugs(baseSlug, { sourceIds: targetSources, excludePrivate: true });
      for (const candidate of candidates) {
        const cSnap = await engine.readPageSnapshot(candidate, { sourceIds: targetSources, excludePrivate: true, includeDeleted });
        if (cSnap && !isPrivatePage(cSnap.page)) {
          return { checked: true, resource: { exists: true, namespace_id: grant.namespace_id, source_id: cSnap.page.source_id, revision: cSnap.revision } };
        }
      }
    }
    return { checked: true, resource: null };
  }

  if (toolName === 'fetch') {
    if (typeof params.id !== 'string' || params.id.trim().length === 0) return { checked: true, resource: null };
    let decoded: ReturnType<typeof decodeDeepResearchId>;
    try {
      decoded = decodeDeepResearchId(params.id);
    } catch {
      return { checked: true, resource: null };
    }
    let snap = null;
    try {
      if (decoded) {
        if (!liveSet.has(decoded.sourceId)) return { checked: true, resource: null };
        snap = await engine.readPageSnapshot(decoded.slug, {
          sourceId: decoded.sourceId, excludePrivate: true, resolveAlias: true, requireLiveSource: true, preserveExactIdentity: true,
        });
      } else {
        snap = await engine.readPageSnapshot(params.id.trim(), {
          sourceIds: [...liveSources], excludePrivate: true, resolveAlias: true, requireUnambiguous: true, requireLiveSource: true, preserveExactIdentity: true,
        });
      }
    } catch {
      return { checked: true, resource: null };
    }
    if (!snap || isPrivatePage(snap.page)) return { checked: true, resource: null };
    return { checked: true, resource: { exists: true, namespace_id: grant.namespace_id, source_id: snap.page.source_id, revision: snap.revision } };
  }

  if (PAGE_SLUG_TARGET_OPS.has(toolName)) {
    if (typeof params.slug !== 'string' || params.slug.trim().length === 0) return { checked: true, resource: null };
    const targetSources = explicitTargetSources(params, liveSources);
    const snap = await engine.readPageSnapshot(params.slug, { sourceIds: targetSources, excludePrivate: true, resolveAlias: true });
    if (!snap || isPrivatePage(snap.page)) return { checked: true, resource: null };
    return { checked: true, resource: { exists: true, namespace_id: grant.namespace_id, source_id: snap.page.source_id, revision: snap.revision } };
  }

  if (toolName === 'entity') {
    const targetSources = explicitTargetSources(params, liveSources);
    const refs: string[] = [];
    if (Array.isArray(params.names) && params.names.length > 0 && params.name === undefined) {
      if (params.names.length > ENTITY_NAMES_MAX) return { checked: true, resource: null };
      const seen = new Set<string>();
      for (const n of params.names) {
        if (typeof n !== 'string' || n.trim().length === 0) return { checked: true, resource: null };
        const trimmed = n.trim();
        const key = trimmed.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          refs.push(trimmed);
        }
      }
    } else if (typeof params.name === 'string' && params.name.trim().length > 0) {
      refs.push(params.name.trim());
    } else {
      return { checked: true, resource: null };
    }
    let firstSource = targetSources[0];
    for (const ref of refs) {
      const snap = await engine.readPageSnapshot(ref, { sourceIds: targetSources, excludePrivate: true, resolveAlias: true });
      if (snap && !isPrivatePage(snap.page)) {
        firstSource = snap.page.source_id;
        continue;
      }
      const candidates = await readScopedEntityCandidates(engine, { sourceIds: targetSources, ref, includeWorldFacts: false });
      const visible = candidates.pages.find(row => !isPrivatePage(row));
      if (!visible) return { checked: true, resource: null };
      firstSource = visible.source_id;
    }
    return { checked: true, resource: { exists: true, namespace_id: grant.namespace_id, source_id: firstSource } };
  }

  if (toolName === 'recall' && params.entity !== undefined) {
    if (typeof params.entity !== 'string' || params.entity.trim().length === 0) return { checked: true, resource: null };
    const targetSources = explicitTargetSources(params, liveSources);
    const ref = params.entity.trim();
    const snap = await engine.readPageSnapshot(ref, { sourceIds: targetSources, excludePrivate: true, resolveAlias: true });
    if (snap && !isPrivatePage(snap.page)) {
      return { checked: true, resource: { exists: true, namespace_id: grant.namespace_id, source_id: snap.page.source_id } };
    }
    const candidates = await readScopedEntityCandidates(engine, { sourceIds: targetSources, ref, includeWorldFacts: true });
    const visible = candidates.pages.find(row => !isPrivatePage(row));
    if (!visible && !candidates.hasWorldFact) return { checked: true, resource: null };
    return { checked: true, resource: { exists: true, namespace_id: grant.namespace_id, source_id: visible?.source_id ?? targetSources[0] } };
  }

  if (toolName === 'list_skills' || toolName === 'resolve_skills') {
    const enabled = await isPublishSkillsEnabled(engine, config);
    return enabled ? { checked: false, resource: null } : { checked: true, resource: null };
  }

  if (toolName === 'get_skill' || toolName === 'get_skill_asset') {
    const enabled = await isPublishSkillsEnabled(engine, config);
    const skillRes = await resolveScopedDbSkillTarget(engine, toolName, params, grant, liveSources, allowedSkillIds, enabled);
    return { checked: true, resource: skillRes };
  }

  return { checked: false, resource: null };
}
