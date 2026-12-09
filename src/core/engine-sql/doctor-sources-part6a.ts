import type { EngineRawRead } from './doctor-reads.ts';

/** A checkout root of the coordination-lock check: a source's path with its id, or a host-bound path with none. */
export interface CheckoutRootRow { root: string; source_id: string | null }

/** Live sources' roots, and the roots this host's worktree bindings hold (`hostId` is the local host's uuid). */
export async function listCheckoutRoots(raw: EngineRawRead, hostId: string | null): Promise<CheckoutRootRow[]> {
  return raw<CheckoutRootRow>(`
      SELECT DISTINCT local_path AS root,id AS source_id FROM sources WHERE local_path IS NOT NULL AND NOT COALESCE(archived,false)
      UNION SELECT DISTINCT h.local_path,NULL FROM persistence_host_bindings h WHERE h.host_id=$1::uuid`, [hostId]);
}

/** A guest source with its guest_sources writers and trust ceiling (null without a guest_sources row). */
export interface GuestSourceRow { id: string; local_path: string | null; config: unknown; writers: string[] | null; ceiling: string | null }

/**
 * Sources whose config says guest or that have a guest_sources row, by id. Throws the missing-table error on a schema
 * behind the guest-notes migration; the caller falls back to `readDoctorSources('guest_marked_ids')`.
 */
export async function listGuestSourceRows(raw: EngineRawRead): Promise<GuestSourceRow[]> {
  return raw<GuestSourceRow>(
    'SELECT s.id, s.local_path, s.config, g.writers, g.trust_ceiling AS ceiling FROM sources s LEFT JOIN guest_sources g ON g.source_id = s.id '
    + "WHERE (COALESCE(s.config->>'guest' = 'true', false) OR EXISTS (SELECT 1 FROM guest_sources gs WHERE gs.source_id = s.id)) ORDER BY s.id COLLATE \"C\"");
}

/** A source of the sync roster: its last synced commit, whether a worktree binding manages it, and the root this host reads it at. */
export interface PendingRosterRow { id: string; last_commit: string | null; config: unknown; managed: unknown; root: string | null }

/** Live sources that are bound to a worktree or have a path, by id; `sourceIds` null reads every source. */
export async function listPendingRoster(raw: EngineRawRead, sourceIds: readonly string[] | null, hostId: string | null): Promise<PendingRosterRow[]> {
  return raw<PendingRosterRow>(
    `SELECT s.id, s.last_commit, s.config, (b.source_id IS NOT NULL) AS managed, COALESCE(h.local_path, s.local_path) AS root
       FROM sources s
       LEFT JOIN persistence_source_bindings b ON b.source_id = s.id AND b.source_incarnation = s.incarnation
       LEFT JOIN persistence_host_bindings h ON h.worktree_id = b.worktree_id AND h.host_id::text = $2
      WHERE s.archived IS NOT TRUE AND (b.source_id IS NOT NULL OR s.local_path IS NOT NULL)
        AND ($1::text[] IS NULL OR s.id = ANY($1::text[]))
      ORDER BY s.id COLLATE "C"`, [sourceIds ?? null, hostId]);
}

/** Live pages of the `default` source and how many record a source path. */
export interface DefaultSourceFiles { live: number; file_backed: number }

/** Live pages of the `default` source, and those backed by a file. */
export async function countDefaultSourceFiles(raw: EngineRawRead): Promise<DefaultSourceFiles> {
  const [row] = await raw<{ live: number | string; file_backed: number | string }>(
    `SELECT COUNT(*)::int AS live,
              COUNT(*) FILTER (WHERE source_path IS NOT NULL)::int AS file_backed
         FROM pages
        WHERE source_id = 'default' AND deleted_at IS NULL`);
  return { live: Number(row?.live ?? 0), file_backed: Number(row?.file_backed ?? 0) };
}

/**
 * Non-default sources holding an adopted skill pack (src/core/shared-skills/adopted-packs.ts): a `shared_skill_packs`
 * row for the source's current incarnation with at least one live (`NOT deleted`) `shared_skill_heads` row, unordered.
 * Throws the missing-table or missing-column error on a schema without the shared-skills tables or
 * `sources.incarnation`; the caller reads that as no adopted packs.
 */
export async function listAdoptedSkillPackSourceIds(raw: EngineRawRead): Promise<string[]> {
  const rows = await raw<{ id: string }>(
    `SELECT s.id FROM sources s
        WHERE s.id <> 'default' AND EXISTS (
          SELECT 1 FROM shared_skill_packs p
            JOIN shared_skill_heads h ON h.source_id = p.source_id AND h.source_incarnation = p.source_incarnation
                                     AND h.pack_id = p.pack_id AND NOT h.deleted
           WHERE p.source_id = s.id AND p.source_incarnation = s.incarnation)`,
  );
  return rows.map((r) => r.id);
}
