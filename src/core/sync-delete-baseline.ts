/**
 * #13107: which pages a source had before new files came in, for the delete limits of a brain without managed writes.
 *
 * A sync that finds many files gone keeps their pages and still imports the new files. Counted together, the new pages would
 * make the missing ones look few, in the same sync or the next. So the newest page id is remembered from before the first
 * import until a sync finds the missing files few enough or back, also when the sync in between was stopped. A managed sync
 * keeps its own count (`sync-deletes-withheld` in persistence/sync-pass-apply.ts).
 *
 * The row shares that op under a longer fingerprint, so the checkpoint GC keeps it while the source lives and sync status,
 * which reads the managed row, does not see it.
 */
import type { BrainEngine } from './engine.ts';
import { MASS_RECONCILE_MIN_PAGES } from './sync-reconcile.ts';
import { SYNC_DELETES_WITHHELD_OP, passFingerprint } from './persistence/sync-pass-row.ts';

export interface DeleteBaseline {
  /** Pages up to this id were there before the new files. */
  newestPage: number;
  /** Remembers `newestPage` for the next sync. */
  keep(): Promise<void>;
  /** Forgets it: nothing is withheld any more. */
  clear(): Promise<void>;
}

/** `scope` tells apart syncs that look at different pages of one source. */
export async function readDeleteBaseline(engine: BrainEngine, sourceId: string, scope: string): Promise<DeleteBaseline> {
  const [source] = await engine.executeRaw<{ incarnation: string; newest: number | string }>(
    'SELECT incarnation::text AS incarnation, (SELECT COALESCE(max(id), 0) FROM pages) AS newest FROM sources WHERE id = $1', [sourceId]);
  if (!source) return { newestPage: Number.MAX_SAFE_INTEGER, keep: async () => {}, clear: async () => {} };
  const fingerprint = `${passFingerprint(sourceId, source.incarnation)}:${scope}`;
  // A row left from when the source was too small for the 50% valve (a first sync that was stopped) says nothing about it now.
  const [row] = await engine.executeRaw<{ newest: number | string; pages: number }>(`SELECT c.newest, (SELECT count(*) FROM pages WHERE source_id = $3 AND source_path IS NOT NULL AND deleted_at IS NULL AND id <= c.newest)::int AS pages
    FROM (SELECT (completed_keys->0->>'newest_page')::bigint AS newest FROM op_checkpoints WHERE op = $1 AND fingerprint = $2) c`, [SYNC_DELETES_WITHHELD_OP, fingerprint, sourceId]);
  const useful = row !== undefined && Number(row.pages) > MASS_RECONCILE_MIN_PAGES;
  const newestPage = useful ? Math.min(Number(source.newest), Number(row.newest)) : Number(source.newest);
  let kept = useful, stored = row !== undefined;
  return {
    newestPage,
    keep: async () => {
      if (kept) return;
      await engine.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint, completed_keys, updated_at) VALUES($1, $2, jsonb_build_array($3::text::jsonb), now())
        ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = now()`,
      [SYNC_DELETES_WITHHELD_OP, fingerprint, JSON.stringify({ source_id: sourceId, incarnation: source.incarnation, newest_page: newestPage })]);
      kept = stored = true;
    },
    clear: async () => {
      if (stored) await engine.executeRaw('DELETE FROM op_checkpoints WHERE op = $1 AND fingerprint = $2', [SYNC_DELETES_WITHHELD_OP, fingerprint]);
      kept = stored = false;
    },
  };
}

/** How many of `gone` moved: the same content is on a page that came in after `newestPage`, one new page for each. */
export async function countMovedPages(engine: BrainEngine, sourceId: string, gone: readonly string[], newestPage: number): Promise<number> {
  const rows = await engine.executeRaw<{ moved: number }>(`WITH hashes AS (
      SELECT content_hash, count(*) FILTER (WHERE slug = ANY($2::text[])) AS gone, count(*) FILTER (WHERE id > $3 AND NOT slug = ANY($2::text[])) AS arrived
      FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND content_hash IS NOT NULL GROUP BY content_hash)
    SELECT COALESCE(sum(LEAST(gone, arrived)), 0)::int AS moved FROM hashes`, [sourceId, [...gone], newestPage]);
  return Number(rows[0]?.moved ?? 0);
}
