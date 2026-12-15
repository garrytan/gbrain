import type { RawQuery } from './executor.ts';
import type { SharedSkillPolicy, SkillMetadata, StoredSkillFile } from '../shared-skills/model.ts';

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

export interface ScopedSkillRevisionRow {
  revision: string;
  deleted: boolean;
  metadata: SkillMetadata;
  files: StoredSkillFile[];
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
        AND ($4::boolean = false OR (COALESCE((h.metadata->>'private')::boolean, false) = false AND COALESCE((r.metadata->>'private')::boolean, false) = false))
      ORDER BY h.source_id, h.source_incarnation, h.pack_id, h.name
      LIMIT $2`,
    [params.sourceIds, params.limit, params.sourceFilter, params.remote],
  );
}

/**
 * DB-first Step 4 lookup for v2 shared-skill head targets (get_skill / get_skill_asset)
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
    limit?: number;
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
      ORDER BY h.source_id, h.source_incarnation, h.pack_id, h.name
      LIMIT $6`,
    [params.sourceIds, params.sourceId, params.sourceIncarnation, params.packId, params.name, params.limit ?? 10_001],
  );
}

/**
 * Load an exact v2 skill head revision (including metadata and file manifest) so Step 4 can verify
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
