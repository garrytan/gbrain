/**
 * Life Chronicle state follows a renamed page (#13022). The chronicle files a page's events under its slug
 * (`derived_generations` owner key `depth:<slug>`, `chronicle_page_state.slug`) but decides by page id and content
 * hash, so a rename that left the slug behind read as a deletion: the events retired, and the page was not extracted
 * again until its text changed.
 *
 * - An event belongs to the page whose live generation lists it (`eventHeldElsewhereSql`), whatever slug the event names
 *   and whatever other pages once recorded.
 * - The event pages keep their `event.depth`. Rewriting them here would need their page locks and would version them;
 *   readers resolve the old slug through `slug_aliases` and `slug_rename_history` instead.
 * - Ledger timestamps stay as they are: `updated_at` orders a page's revisions and dates its spend.
 * - A generation still filed under the new slug belongs to a page that is gone. It moves to a key no page can hold
 *   (`~` is outside the slug grammar), where the chronicle's orphan sweep retires its events.
 * - A held result of the moved page is dropped: it is pinned to the page revision the rename replaced.
 */
import type { BrainEngine } from '../engine.ts';

type Savepoint = Pick<BrainEngine, 'executeRaw'>;

/** The ledger rows of the page now at `newSlug` name it by that slug. */
export async function moveChronicleLedgerSlug(tx: Savepoint, sourceId: string, newSlug: string): Promise<void> {
  await tx.executeRaw(
    `UPDATE chronicle_page_state c SET slug = $2 FROM pages p
      WHERE c.source_id = $1 AND p.source_id = $1 AND p.slug = $2 AND c.page_id = p.id AND c.slug <> $2`,
    [sourceId, newSlug]);
}

/** SQL: the event at `slug` is a current output of another page's live generation than `ownerKey` (all three are SQL expressions). */
export function eventHeldElsewhereSql(sourceId: string, ownerKey: string, slug: string): string {
  return `EXISTS (SELECT 1 FROM derived_generation_items held_item JOIN derived_generations held_by ON held_by.id = held_item.generation_id
      WHERE held_item.item_key = ${slug} AND held_item.action <> 'retired' AND held_by.source_id = ${sourceId}
        AND held_by.kind = 'chronicle_event' AND held_by.state = 'live' AND held_by.owner_key <> ${ownerKey})`;
}

/**
 * The live events among `slugs`, each with whether it is another page's than `page`'s: that page's live generation lists
 * it, or (an event from before generations) only that page's ledger does.
 */
export async function liveEventsHeldElsewhere(tx: Savepoint, page: { sourceId: string; pageId: number; ownerKey: string }, slugs: string[]): Promise<Map<string, boolean>> {
  const rows = await tx.executeRaw<{ slug: string; elsewhere: boolean }>(
    `SELECT p.slug, NOT held.own AND (held.other OR (ledger.other AND NOT ledger.own)) AS elsewhere
       FROM pages p
       CROSS JOIN LATERAL (SELECT COALESCE(bool_or(g.owner_key = $3), false) AS own, COALESCE(bool_or(g.owner_key <> $3), false) AS other
         FROM derived_generation_items i JOIN derived_generations g ON g.id = i.generation_id
        WHERE i.item_key = p.slug AND i.action <> 'retired' AND g.source_id = $1 AND g.kind = 'chronicle_event' AND g.state = 'live') held
       CROSS JOIN LATERAL (SELECT COALESCE(bool_or(c.page_id = $4), false) AS own, COALESCE(bool_or(c.page_id <> $4), false) AS other
         FROM chronicle_page_state c WHERE c.source_id = $1 AND p.slug = ANY(c.event_slugs)) ledger
      WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND p.type = 'event' AND p.deleted_at IS NULL`,
    [page.sourceId, slugs, page.ownerKey, page.pageId]);
  return new Map(rows.map(row => [row.slug, row.elsewhere]));
}

/**
 * Moves the event generations of `oldSlug` to `newSlug`, after the page (or, for a fallback rename, its new row) holds
 * `newSlug`. While a page row still holds `oldSlug`, both pages exist, and a destination with live events of its own
 * keeps them (the old row's retire with it); `preferMoved` keeps the moved page's live events instead.
 * What had `newSlug` before leaves for a key no page can hold: `~outdated-` when the moved events replace it, else
 * `~displaced-`, where `chronicle-rename-takeover.ts` still finds events whose page an older release renamed.
 */
export async function moveChronicleGenerations(tx: Savepoint, sourceId: string, oldSlug: string, newSlug: string, opts: { preferMoved?: boolean } = {}): Promise<void> {
  const from = `depth:${oldSlug}`, to = `depth:${newSlug}`;
  const live = await tx.executeRaw<{ id: number | string; owner_key: string; has_events: boolean }>(
    `SELECT g.id, g.owner_key, EXISTS (SELECT 1 FROM derived_generation_items i JOIN pages e ON e.source_id = g.source_id AND e.slug = i.item_key AND e.deleted_at IS NULL
          WHERE i.generation_id = g.id AND i.action <> 'retired') AS has_events
      FROM derived_generations g WHERE g.source_id = $1 AND g.kind = 'chronicle_event' AND g.owner_key IN ($2, $3) AND g.state = 'live'`,
    [sourceId, from, to]);
  const moving = live.find(row => row.owner_key === from), there = live.find(row => row.owner_key === to);
  const bothExist = (await tx.executeRaw('SELECT 1 FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, oldSlug])).length > 0;
  if (bothExist && (!moving || (there?.has_events && !(opts.preferMoved && moving.has_events)))) return;
  await tx.executeRaw(`DELETE FROM derived_generations WHERE source_id = $1 AND kind = 'chronicle_event' AND owner_key = ANY($2::text[]) AND state = 'held'`,
    [sourceId, bothExist ? [from] : [from, to]]);
  const move = (key: string, onto: string) => tx.executeRaw(
    `UPDATE derived_generations SET owner_key = $3 WHERE source_id = $1 AND kind = 'chronicle_event' AND owner_key = $2 AND state <> 'held'`, [sourceId, key, onto]);
  if (there) await move(to, `${to}~${bothExist ? 'outdated' : 'displaced'}-${there.id}`);
  if (moving) await move(from, to);
}
