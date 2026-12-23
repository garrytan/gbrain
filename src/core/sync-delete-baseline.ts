/**
 * #13107: which pages a source had before new files came in, for the delete limits of a brain without managed writes.
 *
 * A sync that finds many files gone keeps their pages and still imports the new files. Counted together, the new pages would
 * make the missing ones look few, in the same sync or the next. So the newest page id and the number of pages are remembered
 * from before the first import until a sync finds the missing files few enough or back, also when the sync in between was
 * stopped. A managed sync keeps its own record (`sync-deletes-withheld` in persistence/sync-pass-apply.ts).
 *
 * The row shares that op under a longer fingerprint, so the checkpoint GC keeps it while the source lives and sync status,
 * which reads the managed row, does not see it.
 */
import type { BrainEngine } from './engine.ts';
import { MASS_RECONCILE_MIN_PAGES } from './sync-reconcile.ts';
import { SYNC_DELETES_WITHHELD_OP, passFingerprint } from './persistence/sync-pass-row.ts';

export interface DeleteBaseline {
  /** The source's file-backed pages before the new files. */
  pages: number;
  /** Pages up to this id were there before the new files. */
  newestPage: number;
  /** Pages up to that id that were deleted when this sync began: one that is live again came in with it. */
  wereDeleted: ReadonlySet<number>;
  /** Remembers the pages for the next sync; `withheld` once this sync kept pages back. */
  keep(withheld?: boolean): Promise<void>;
  /** Forgets them: nothing is withheld any more. */
  clear(): Promise<void>;
}

/**
 * `scope` is the part of the source a sync looks at. Every row of the source counts, whichever sync wrote it: a page id means the
 * same to all of them, and deletions one of them withheld are still missing files to the next. A working-tree sync sees only
 * what isn't committed, so it forgets its own row; a full sync reads every file and forgets both. A sync that excludes files
 * (`narrowed`) may not see the missing ones, so it forgets nothing.
 */
export async function readDeleteBaseline(engine: BrainEngine, sourceId: string, mode: 'full' | 'working-tree', scope: string, narrowed: boolean): Promise<DeleteBaseline> {
  const [source] = await engine.executeRaw<{ incarnation: string; anchor: string | null; newest: number | string; pages: number; deleted: Array<number | string> | null }>(`SELECT incarnation::text AS incarnation, last_commit AS anchor,
      (SELECT COALESCE(max(id), 0) FROM pages) AS newest, (SELECT count(*) FROM pages WHERE source_id = $1 AND source_path IS NOT NULL AND deleted_at IS NULL)::int AS pages,
      (SELECT array_agg(id) FROM pages WHERE source_id = $1 AND deleted_at IS NOT NULL) AS deleted FROM sources WHERE id = $1`, [sourceId]);
  if (!source) return { pages: Number.MAX_SAFE_INTEGER, newestPage: Number.MAX_SAFE_INTEGER, wereDeleted: new Set(), keep: async () => {}, clear: async () => {} };
  const prefix = `${passFingerprint(sourceId, source.incarnation)}:`, own = `${prefix}${mode}:${scope}`;
  const rows = (await engine.executeRaw<{ value: { newest_page: number; pages: number; withheld: boolean; anchor: string | null } }>(
    'SELECT completed_keys->0 AS value FROM op_checkpoints WHERE op = $1 AND starts_with(fingerprint, $2)', [SYNC_DELETES_WITHHELD_OP, prefix])).map(row => row.value);
  // A sync that was stopped leaves a row too. It counts for the next try only: not once another sync has finished, nor when the
  // source was too small for the 50% valve.
  const useful = rows.filter(row => row.withheld || (row.anchor === source.anchor && row.pages > MASS_RECONCILE_MIN_PAGES));
  const newestPage = Math.min(Number(source.newest), ...useful.map(row => row.newest_page)), pages = Math.min(Number(source.pages), ...useful.map(row => row.pages));
  return {
    pages, newestPage, wereDeleted: new Set((source.deleted ?? []).map(Number)),
    keep: async (withheld = false) => {
      const value = { source_id: sourceId, incarnation: source.incarnation, newest_page: newestPage, pages, withheld: withheld || useful.some(row => row.withheld), anchor: source.anchor };
      await engine.executeRaw(`INSERT INTO op_checkpoints(op, fingerprint, completed_keys, updated_at) VALUES($1, $2, jsonb_build_array($3::text::jsonb), now())
        ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = now()`, [SYNC_DELETES_WITHHELD_OP, own, JSON.stringify(value)]);
    },
    clear: async () => {
      if (narrowed) return;
      await engine.executeRaw('DELETE FROM op_checkpoints WHERE op = $1 AND fingerprint = ANY($2::text[])',
        [SYNC_DELETES_WITHHELD_OP, mode === 'full' ? [own, `${prefix}working-tree:${scope}`] : [own]]);
    },
  };
}

/**
 * How many of `gone` moved: a page that came in since has the same text, or is the only new one with the title only this
 * missing page had (a file renamed and edited). One new page for each.
 */
export async function countMovedPages(engine: BrainEngine, sourceId: string, gone: readonly string[], baseline: Pick<DeleteBaseline, 'newestPage' | 'wereDeleted'>): Promise<number> {
  if (gone.length === 0) return 0;
  const rows = await engine.executeRaw<{ gone: boolean; hash: string; title: string }>(`WITH live AS (
      SELECT slug = ANY($2::text[]) AS gone, id > $3 OR id = ANY($4::bigint[]) AS arrived, md5(btrim(compiled_truth)) AS hash, lower(btrim(title)) AS title
      FROM pages WHERE source_id = $1 AND deleted_at IS NULL)
    SELECT gone, hash, title FROM live WHERE gone OR (arrived AND (hash IN (SELECT hash FROM live WHERE gone) OR title IN (SELECT title FROM live WHERE gone)))`,
  [sourceId, [...gone], baseline.newestPage, [...baseline.wereDeleted]]);
  const by = (gone: boolean, key: (row: (typeof rows)[number]) => string | null) => {
    const groups = new Map<string, typeof rows>();
    for (const row of rows) { const value = row.gone === gone ? key(row) : null; if (value) { const group = groups.get(value); if (group) group.push(row); else groups.set(value, [row]); } }
    return groups;
  };
  const arrivedByHash = by(false, row => row.hash), arrivedByTitle = by(false, row => row.title), goneByTitle = by(true, row => row.title);
  const taken = new Set<(typeof rows)[number]>(), edited: typeof rows = [];
  for (const row of rows) {
    if (!row.gone) continue;
    const page = row.hash ? arrivedByHash.get(row.hash)?.pop() : undefined;
    if (page) taken.add(page); else edited.push(row);
  }
  const titled = edited.filter(row => {
    const pages = arrivedByTitle.get(row.title);
    return pages?.length === 1 && !taken.has(pages[0]) && goneByTitle.get(row.title)?.length === 1;
  });
  return taken.size + titled.length;
}
