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

/**
 * Single batched read for resolve_skills: joins active shared_skill_heads with their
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
