/**
 * #7130: a managed sync deletion is a machine's inference that a file is gone, not a person's decision, so its
 * tombstone must not turn into a hard delete without review. Each `managed_sync_delete` apply records the tombstone it
 * made, in the same transaction: one `op_checkpoints` row per page (op `sync-delete-tombstone`, fingerprint = the page
 * id), `completed_keys[0]` holding the record. A record is open while its page is still soft-deleted at the recorded
 * `deleted_at`; a restore, a purge or a later delete of the restored page closes it, and only then may the checkpoint
 * sweep (purgeStaleCheckpoints) drop it.
 *
 * The automatic purges (the cycle purge phase and the `purge` job) leave such a tombstone alone unless another live
 * page of its source holds the same content (a live twin); the consented `gbrain pages purge-deleted` purges it and
 * says how many of its set these are. A tombstone made before records existed is recognized by its uncompacted
 * committed `managed_sync_delete` receipt; once that receipt is compacted it is no longer recognized.
 *
 * #13375: a classic sync under a folder claim no record explains keeps its deletions the same way (`keepingDeletions`).
 * An older gbrain left no trace when a person claimed a folder a save had already claimed, so that person may never have
 * agreed to this sync; its deletions must not become permanent after 72 hours without a review, a live twin or not
 * (`unexplained_claim`).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { BrainEngine } from '../engine.ts';
import { requireLegacyPart5Sql } from '../legacy-part5-surface.ts';
import { markBeliefCommits } from '../belief/append.ts';
import { opError } from '../ops/contract.ts';
import { maintenanceTransaction } from './attribution.ts';
import { markMovedOn } from './moved-on.ts';
import { withTrustKeep } from './context.ts';

export const SYNC_DELETE_TOMBSTONE_OP = 'sync-delete-tombstone';

const keeping = new AsyncLocalStorage<boolean>();
/** Runs a classic sync whose soft deletes the automatic purge keeps when `keep` is set. */
export const keepingDeletions = <T>(keep: boolean, fn: () => Promise<T>): Promise<T> => keeping.run(keep, fn);
/** Records the soft deletes of `slugs` this transaction made, inside `keepingDeletions(true, …)`; nothing otherwise. */
export async function recordKeptDeletions(tx: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slugs: string[]): Promise<void> {
  if (keeping.getStore() && slugs.length) await recordSyncDeleteTombstone(tx, { source_id: sourceId, slug: slugs }, { unexplainedClaim: true });
}
/**
 * Hides the pages of an unmanaged connector (GitHub, Google, API) whose items are gone upstream; managed ones go through
 * ManagedConnectorSync. What the owner added on the brain stays with the hidden page: an item that comes back has it
 * again, and otherwise the purge keeps it in its copy (kept-pages.ts), as for every deleted page. Hiding writes no text, so
 * the page still says who wrote it. `movedTo`: the item's page has this name now, and what these pages hold goes there (#13087).
 */
export async function hideGonePages(engine: BrainEngine, sourceId: string, slugs: string[], movedTo?: string, fence?: (tx: Pick<BrainEngine, 'executeRaw'>) => Promise<void>): Promise<void> {
  const publications = await maintenanceTransaction(engine, async tx => {
    await fence?.(tx);
    const moved = [];
    // Loaded here: at the top they would load the page modules before the SQL those share is ready.
    const { canHandOver } = await import('../connectors/fence-carry.ts'), { carryPageRecords } = await import('../page-state/carry-records.ts');
    if (movedTo) await tx.lockPageKeys([...slugs, movedTo].map(slug => ({ sourceId, slug })));
    if (movedTo && !await tx.getPage(movedTo, { sourceId })) throw opError('revision_conflict', 'The page that replaced this one is gone.', `Page ${movedTo} in ${sourceId} was deleted before ${slugs.join(', ')} could hand its records over, so that page stays; the next sync tries again.`);
    if (movedTo) for (const slug of slugs) {
      if (!await canHandOver(tx, sourceId, slug, movedTo)) throw opError('revision_conflict', 'Two pages of one item hold different records.', `${slug} and ${movedTo} in ${sourceId} each hold notes, facts, takes or tags the other lacks, so ${slug} stays.`);
      moved.push(await carryPageRecords(tx, sourceId, slug, movedTo));
    }
    await recordKeptDeletions(tx, sourceId, await withTrustKeep(tx, ['pages'], () => tx.softDeletePages(slugs, { sourceId })));
    for (const page of moved) if (page) await markMovedOn(tx, page.from, page.to);
    return moved.flatMap(page => page?.publication ?? []);
  });
  if (publications.length) await markBeliefCommits(engine, publications).catch(() => undefined);
}

/**
 * Records the tombstones this transaction's soft delete made (`deleted_at = now()`, so it equals the page row's), after
 * `softDeletePage(s)`. A page not soft-deleted by this transaction records nothing.
 */
export async function recordSyncDeleteTombstone(tx: Pick<BrainEngine, 'executeRaw'>,
  row: { source_id: string; source_incarnation?: string; slug: string | string[]; request_id?: string },
  p: { passId?: string; runId?: string; unexplainedClaim?: boolean; keepWithTwin?: boolean }): Promise<void> {
  const extra: Record<string, true> = {};
  if (p.unexplainedClaim) extra.unexplained_claim = true;
  if (p.keepWithTwin) extra.keep_with_twin = true;
  await tx.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
    SELECT $1, p.id::text, jsonb_build_array(jsonb_build_object('source_id', p.source_id, 'incarnation', COALESCE($2::text, (SELECT s.incarnation::text FROM sources s WHERE s.id = p.source_id)), 'page_id', p.id, 'slug', p.slug,
      'source_path', p.source_path, 'pass_id', $3::text, 'run_id', $4::text, 'request_id', $5::text, 'deleted_at', p.deleted_at) || $8::text::jsonb), now()
    FROM pages p WHERE p.source_id = $6 AND p.slug = ANY($7::text[]) AND p.deleted_at = now()
    ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = now()`,
  [SYNC_DELETE_TOMBSTONE_OP, row.source_incarnation ?? null, p.passId ?? null, p.runId ?? null, row.request_id ?? null, row.source_id, [row.slug].flat(), JSON.stringify(extra)]);
}

/** Which of these pages went with their records still on them, past the automatic purge. */
export async function keptWithTwin(engine: Pick<BrainEngine, 'executeRaw'>, pageIds: number[]): Promise<Set<number>> {
  const rows = await engine.executeRaw<{ id: string }>("SELECT fingerprint AS id FROM op_checkpoints WHERE op = $1 AND fingerprint = ANY($2::text[]) AND completed_keys->0->>'keep_with_twin' = 'true'",
    [SYNC_DELETE_TOMBSTONE_OP, pageIds.map(String)]);
  return new Set(rows.map(row => Number(row.id)));
}

/**
 * SQL: the tombstone `alias` (a soft-deleted `pages` row) was made by a managed sync deletion: its open record, or the
 * uncompacted committed `managed_sync_delete` receipt that deleted it (completed at or after its `deleted_at`).
 */
export const syncDeleteOrigin = (alias: string): string => `(EXISTS (SELECT 1 FROM op_checkpoints sdt WHERE sdt.op = '${SYNC_DELETE_TOMBSTONE_OP}'
      AND sdt.fingerprint = ${alias}.id::text AND ${alias}.deleted_at = (sdt.completed_keys->0->>'deleted_at')::timestamptz)
    OR EXISTS (SELECT 1 FROM persistence_requests sdr WHERE sdr.source_id = ${alias}.source_id AND sdr.slug = ${alias}.slug AND sdr.page_id = ${alias}.id
      AND sdr.intent IS NOT NULL AND NOT sdr.compacted AND sdr.state = 'committed' AND sdr.intent->>'kind' = 'managed_sync_delete'
      AND sdr.completed_at >= ${alias}.deleted_at))`;

const HELD_RETURN = (alias: string) => `sdh.op = '${SYNC_DELETE_TOMBSTONE_OP}' AND sdh.fingerprint = ${alias}.id::text
      AND ${alias}.deleted_at = (sdh.completed_keys->0->>'deleted_at')::timestamptz AND sdh.completed_keys->0->'older_folder' IS NOT NULL`;
/** `syncDeleteOrigin`, while a file at the page's path is a later wish to have the page back, not what an older folder brought along (`holdReturnedFiles`). */
export const syncDeleteReturns = (alias: string): string => `(${syncDeleteOrigin(alias)} AND NOT EXISTS (SELECT 1 FROM op_checkpoints sdh WHERE ${HELD_RETURN(alias)}))`;

/**
 * #7671: the files of these pages, which a sync deleted, came with an older folder the owner named, so sync holds them
 * instead of bringing the pages back, until the folder has caught up with the deletion (`releaseReturnedFiles`).
 */
export async function holdReturnedFiles(tx: Pick<BrainEngine, 'executeRaw'>, pages: Array<{ source_id: string; slug: string; head: string | null }>): Promise<void> {
  if (!pages.length) return;
  await tx.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
    SELECT $1, p.id::text, jsonb_build_array(jsonb_build_object('source_id', p.source_id, 'incarnation', s.incarnation::text, 'page_id', p.id, 'slug', p.slug,
      'source_path', p.source_path, 'deleted_at', p.deleted_at, 'older_folder', jsonb_build_object('head', g.head))), now()
    FROM pages p JOIN sources s ON s.id = p.source_id JOIN unnest($2::text[], $3::text[], $4::text[]) AS g(source_id, slug, head) ON g.source_id = p.source_id AND g.slug = p.slug
    WHERE p.deleted_at IS NOT NULL AND ${syncDeleteOrigin('p')}
    ON CONFLICT (op, fingerprint) DO UPDATE SET updated_at = now(), completed_keys = CASE WHEN (op_checkpoints.completed_keys->0->>'deleted_at')::timestamptz = (EXCLUDED.completed_keys->0->>'deleted_at')::timestamptz
      THEN jsonb_build_array((op_checkpoints.completed_keys->0) || jsonb_build_object('older_folder', EXCLUDED.completed_keys->0->'older_folder')) ELSE EXCLUDED.completed_keys END`,
  [SYNC_DELETE_TOMBSTONE_OP, pages.map(page => page.source_id), pages.map(page => page.slug), pages.map(page => page.head)]);
}
export interface HeldReturn { source_id: string; slug: string; id: string; path: string; head: string | null }
/** The files `holdReturnedFiles` still holds for a source, with the commit the older folder was at. */
export async function heldReturnedFiles(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string): Promise<HeldReturn[]> {
  return engine.executeRaw<HeldReturn>(`SELECT p.source_id, p.slug, p.id::text AS id, COALESCE(p.source_path, p.slug || '.md') AS path, sdh.completed_keys->0->'older_folder'->>'head' AS head
    FROM op_checkpoints sdh JOIN pages p ON p.source_id = $1 AND p.deleted_at IS NOT NULL AND ${HELD_RETURN('p')} WHERE sdh.op = '${SYNC_DELETE_TOMBSTONE_OP}'`, [sourceId]);
}
export async function releaseReturnedFiles(engine: Pick<BrainEngine, 'executeRaw'>, pages: HeldReturn[]): Promise<void> {
  if (pages.length) await engine.executeRaw("UPDATE op_checkpoints SET completed_keys = jsonb_build_array((completed_keys->0) - 'older_folder') WHERE op = $1 AND fingerprint = ANY($2::text[])", [SYNC_DELETE_TOMBSTONE_OP, pages.map(page => page.id)]);
}

/**
 * Every tombstone a managed sync made whose content no live page of its source holds (`expired`: older than the cutoff),
 * whatever its age, so a purge that excludes them cannot race a tombstone across its cutoff. One made under a claim no
 * record explains is listed even with a live twin: the twin has its text, not its saved versions.
 */
const syncDeleteKeepWithTwin = (alias: string): string => `(EXISTS (SELECT 1 FROM op_checkpoints sdt WHERE sdt.op = '${SYNC_DELETE_TOMBSTONE_OP}'
      AND sdt.fingerprint = ${alias}.id::text AND ${alias}.deleted_at = (sdt.completed_keys->0->>'deleted_at')::timestamptz
      AND sdt.completed_keys->0->>'keep_with_twin' = 'true')
    OR EXISTS (SELECT 1 FROM persistence_requests sdr WHERE sdr.source_id = ${alias}.source_id AND sdr.slug = ${alias}.slug AND sdr.page_id = ${alias}.id
      AND sdr.intent IS NOT NULL AND NOT sdr.compacted AND sdr.state = 'committed' AND sdr.intent->>'kind' = 'managed_sync_delete'
      AND sdr.completed_at >= ${alias}.deleted_at AND sdr.intent->>'keepWithTwin' = 'true')
    OR EXISTS (SELECT 1 FROM raw_data rd WHERE rd.page_id = ${alias}.id)
    OR EXISTS (SELECT 1 FROM takes tk WHERE tk.page_id = ${alias}.id)
    OR EXISTS (SELECT 1 FROM timeline_entries te WHERE te.page_id = ${alias}.id OR te.event_page_id = ${alias}.id)
    OR EXISTS (SELECT 1 FROM files fl WHERE fl.page_id = ${alias}.id)
    OR EXISTS (SELECT 1 FROM page_versions pv WHERE pv.page_id = ${alias}.id
      AND (CASE WHEN pv.content_hash IS NOT NULL AND ${alias}.content_hash IS NOT NULL
        THEN pv.content_hash <> ${alias}.content_hash
        WHEN pv.body_storage = 'segmented' OR ${alias}.body_storage = 'segmented'
        THEN true
        ELSE pv.compiled_truth IS DISTINCT FROM ${alias}.compiled_truth
          OR COALESCE(pv.timeline, '') <> COALESCE(${alias}.timeline, '')
          OR COALESCE(pv.title, '') <> COALESCE(${alias}.title, '')
          OR COALESCE(pv.type, '') <> COALESCE(${alias}.type, '')
          OR COALESCE(pv.frontmatter, '{}'::jsonb) <> COALESCE(${alias}.frontmatter, '{}'::jsonb)
      END OR (jsonb_typeof(pv.tags) = 'array'
        AND COALESCE((SELECT array_agg(DISTINCT vt ORDER BY vt) FROM jsonb_array_elements_text(pv.tags) AS vt), ARRAY[]::text[])
         <> COALESCE((SELECT array_agg(DISTINCT pt.tag ORDER BY pt.tag) FROM tags pt WHERE pt.page_id = ${alias}.id), ARRAY[]::text[])))))`;

const hasLiveTwin = (alias: string): string =>
  `EXISTS (SELECT 1 FROM pages tw WHERE tw.source_id = ${alias}.source_id AND tw.deleted_at IS NULL AND tw.content_hash = ${alias}.content_hash)`;

const syncDeleteUnexplainedClaim = (alias: string): string =>
  `EXISTS (SELECT 1 FROM op_checkpoints kept WHERE kept.op = '${SYNC_DELETE_TOMBSTONE_OP}' AND kept.fingerprint = ${alias}.id::text AND ${alias}.deleted_at = (kept.completed_keys->0->>'deleted_at')::timestamptz AND kept.completed_keys->0->>'unexplained_claim' = 'true')`;

export async function readUnreviewedSyncTombstones(engine: Pick<BrainEngine, 'executeRaw'>, olderThanHours: number):
  Promise<Array<{ id: number; source_id: string; slug: string; expired: boolean; has_live_twin: boolean; unexplained_claim: boolean }>> {
  requireLegacyPart5Sql(engine, 'listUnreviewedSyncTombstones');
  const rows = await engine.executeRaw<{ id: number | string; source_id: string; slug: string; expired: boolean; has_live_twin: boolean; unexplained_claim: boolean }>(
    `SELECT p.id, p.source_id, p.slug, p.deleted_at < now() - ($1 || ' hours')::interval AS expired,
            ${hasLiveTwin('p')} AS has_live_twin, ${syncDeleteUnexplainedClaim('p')} AS unexplained_claim
       FROM pages p
      WHERE p.deleted_at IS NOT NULL AND ${syncDeleteOrigin('p')}
        AND (NOT ${hasLiveTwin('p')} OR ${syncDeleteKeepWithTwin('p')} OR ${syncDeleteUnexplainedClaim('p')})
      ORDER BY p.deleted_at ASC, p.source_id ASC, p.slug ASC`, [String(Math.max(0, Math.floor(olderThanHours)))]);
  return rows.map(row => ({ ...row, id: Number(row.id) }));
}

/** The `blocked` entry of a tombstone an automatic purge keeps. */
export const syncDeleteHeld = (row: { source_id: string; slug: string; has_live_twin?: boolean; unexplained_claim?: boolean }, olderThanHours: number) => ({ source_id: row.source_id, slug: row.slug,
  code: 'sync_delete_unreviewed', reason: (row.unexplained_claim
    ? 'A sync deleted this page and nobody has reviewed that, so the automatic purge keeps it. '
    : row.has_live_twin
      ? `A managed sync deleted this page and it still holds records or history not on its live twin in ${row.source_id}, so the automatic purge keeps it. `
      : `A managed sync deleted this page and no live page of ${row.source_id} has its content, so the automatic purge keeps it. `)
    + `Restore it with gbrain restore ${row.slug} --source-id ${row.source_id} --force, or review the set with gbrain pages purge-deleted --older-than ${olderThanHours}h --dry-run `
    + 'and purge it with --yes; a purged page can only come back from a backup.' });
