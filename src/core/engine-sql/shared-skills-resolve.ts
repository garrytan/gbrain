import type { RawQuery } from './executor.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';
import type { SharedSkillPolicy, SkillMetadata, StoredSkillFile } from '../shared-skills/model.ts';
import { deletedPageProjectionHiddenSql, rederiveHiddenSql } from '../eligibility/sql.ts';
import { quarantineFilterFragment, quarantinedProvenanceFilterFragment } from '../quarantine.ts';
import { privatePagesFilterForCaller, privateProvenanceFilterUnderPolicy } from '../search/private-visibility.ts';

export interface ResolveSharedSkillRow {
  source_id: string;
  source_incarnation: string;
  pack_id: string;
  name: string;
  revision: string;
  metadata: SkillMetadata;
  current_policy: SharedSkillPolicy | null;
  current_epoch: string | null;
  main_file: StoredSkillFile | null;
}

export interface ScopedSkillTargetRow {
  brain_id: string;
  source_id: string;
  source_incarnation: string;
  pack_id: string;
  name: string;
  revision: string;
  metadata: SkillMetadata;
  current_policy: SharedSkillPolicy | null;
  current_epoch: string | null;
}

export interface ScopedEntityCandidateRow {
  source_id: string;
  slug: string;
  type: string;
  frontmatter: unknown;
}

/**
 * Single batched read for v2 resolve_skills: joins active shared_skill_heads with their
 * live revision's SKILL.md entry only (never loading multi-MiB binary assets or scripts).
 */
export async function readSharedSkillsForResolve(
  exec: RawQuery,
  params: { sourceIds: readonly string[] | null; sourceFilter: string | null; remote: boolean; limit: number },
): Promise<ResolveSharedSkillRow[]> {
  return exec.executeRaw<ResolveSharedSkillRow>(
    `SELECT h.source_id, h.source_incarnation, h.pack_id, h.name, h.revision,
            h.metadata, p.policy AS current_policy, p.epoch AS current_epoch,
            main_file.elem AS main_file
       FROM shared_skill_heads h
       JOIN sources s ON s.id = h.source_id AND s.incarnation = h.source_incarnation
       JOIN shared_skill_revisions r ON r.source_id = h.source_id
        AND r.source_incarnation = h.source_incarnation
        AND r.pack_id = h.pack_id AND r.name = h.name AND r.revision = h.revision
       LEFT JOIN shared_skill_policies p ON p.source_id = h.source_id AND p.source_incarnation = h.source_incarnation
       LEFT JOIN LATERAL (
         SELECT elem FROM jsonb_array_elements(r.files) AS elem
          WHERE elem->>'path' = 'skills/' || h.name || '/SKILL.md'
          LIMIT 1
       ) AS main_file ON true
      WHERE NOT h.deleted AND NOT r.deleted AND NOT s.archived
        AND ($1::text[] IS NULL OR h.source_id = ANY($1::text[]))
        AND ($3::text IS NULL OR h.source_id = $3)
        AND ($4::boolean = false OR COALESCE((h.metadata->>'private')::boolean, false) = false)
      ORDER BY h.source_id, h.source_incarnation, h.pack_id, h.name
      LIMIT $2`,
    [params.sourceIds, params.limit, params.sourceFilter, params.remote],
  );
}

/**
 * DB-first Step 4 lookup for v2 shared-skill targets (get_skill / get_skill_asset)
 * strictly within the caller's live non-archived, non-owner-only sources.
 */
export async function readScopedSkillTargets(
  exec: RawQuery,
  params: {
    sourceIds: readonly string[];
    sourceId: string | null;
    sourceIncarnation: string | null;
    packId: string | null;
    name: string | null;
  },
): Promise<ScopedSkillTargetRow[]> {
  return exec.executeRaw<ScopedSkillTargetRow>(
    `SELECT b.brain_id, h.source_id, h.source_incarnation, h.pack_id, h.name, h.revision,
            h.metadata, p.policy AS current_policy, p.epoch AS current_epoch
       FROM shared_skill_heads h
       CROSS JOIN persistence_brain b
       JOIN sources s ON s.id = h.source_id AND s.incarnation = h.source_incarnation
       LEFT JOIN shared_skill_policies p ON p.source_id = h.source_id AND p.source_incarnation = h.source_incarnation
      WHERE b.singleton = 1
        AND NOT h.deleted
        AND NOT s.archived
        AND h.source_id = ANY($1::text[])
        AND ($2::text IS NULL OR h.source_id = $2)
        AND ($3::text IS NULL OR h.source_incarnation::text = $3)
        AND ($4::text IS NULL OR h.pack_id = $4)
        AND ($5::text IS NULL OR h.name = $5)
        AND COALESCE((h.metadata->>'private')::boolean, false) = false
      LIMIT 10`,
    [params.sourceIds, params.sourceId, params.sourceIncarnation, params.packId, params.name],
  );
}

export interface ScopedSkillRevisionRow {
  revision: string;
  deleted: boolean;
  metadata: SkillMetadata;
  files: StoredSkillFile[];
}

/**
 * Load an exact v2 skill revision (including metadata and file manifest) so Step 4 can verify
 * deleted state, privacy metadata, SKILL.md privacy frontmatter, audience, and asset path/class.
 */
export async function readScopedSkillRevision(
  exec: RawQuery,
  params: { sourceId: string; sourceIncarnation: string; packId: string; name: string; revision: string },
): Promise<ScopedSkillRevisionRow | null> {
  const rows = await exec.executeRaw<ScopedSkillRevisionRow>(
    `SELECT revision, deleted, metadata, files
       FROM shared_skill_revisions
      WHERE source_id = $1
        AND source_incarnation = $2::uuid
        AND pack_id = $3
        AND name = $4
        AND revision = $5::uuid
      LIMIT 1`,
    [params.sourceId, params.sourceIncarnation, params.packId, params.name, params.revision],
  );
  return rows[0] ?? null;
}

/**
 * DB-first Step 4 candidate lookup for entity / recall target refs strictly within live sources.
 * Enforces the same page/fact visibility, provenance, deletion, re-derivation, and quarantine
 * predicates as entity/recall so private, restricted, deleted, or quarantined entities never pass Step 4.
 */
export async function readScopedEntityCandidates(
  exec: RawQuery,
  params: { sourceIds: readonly string[]; ref: string; includeWorldFacts: boolean },
): Promise<{ pages: ScopedEntityCandidateRow[]; hasWorldFact: boolean }> {
  const pageQuery = renderFragment(sqlFragment`
    SELECT p.source_id, p.slug, p.type, p.frontmatter
      FROM pages p
      JOIN sources s ON s.id = p.source_id
     WHERE p.source_id = ANY(${params.sourceIds}::text[])
       AND NOT s.archived
       AND p.deleted_at IS NULL
       AND ${trustedSql(rederiveHiddenSql('pages', 'p'))}
       AND ${trustedSql(quarantineFilterFragment('p'))}
       AND ${trustedSql(privatePagesFilterForCaller('p'))}
       AND (
         lower(p.slug) = lower(${params.ref})
         OR lower(p.title) = lower(${params.ref})
         OR lower(split_part(p.slug, '/', array_length(string_to_array(p.slug, '/'), 1))) = lower(${params.ref})
       )
     LIMIT 25
  `);
  const pages = await exec.executeRaw<ScopedEntityCandidateRow>(pageQuery.text, pageQuery.params);
  if (!params.includeWorldFacts || pages.length > 0) {
    return { pages, hasWorldFact: false };
  }
  const factQuery = renderFragment(sqlFragment`
    SELECT 1 AS found
      FROM facts f
      JOIN sources s ON s.id = f.source_id
     WHERE f.source_id = ANY(${params.sourceIds}::text[])
       AND NOT s.archived
       AND f.visibility = 'world'
       AND f.expired_at IS NULL
       AND lower(f.entity_slug) = lower(${params.ref})
       AND ${trustedSql(deletedPageProjectionHiddenSql('facts', 'f'))}
       AND ${trustedSql(rederiveHiddenSql('facts', 'f'))}
       AND ${trustedSql(quarantinedProvenanceFilterFragment('f'))}
       AND ${trustedSql(privateProvenanceFilterUnderPolicy('f'))}
       AND NOT EXISTS (
         SELECT 1 FROM pages ep
          WHERE ep.source_id = f.source_id
            AND lower(ep.slug) = lower(f.entity_slug)
            AND (
              ep.deleted_at IS NOT NULL
              OR NOT (${trustedSql(privatePagesFilterForCaller('ep'))})
              OR NOT (${trustedSql(rederiveHiddenSql('pages', 'ep'))})
              OR NOT (${trustedSql(quarantineFilterFragment('ep'))})
            )
       )
     LIMIT 1
  `);
  const factRows = await exec.executeRaw<{ found: number }>(factQuery.text, factQuery.params);
  return { pages, hasWorldFact: factRows.length > 0 };
}
