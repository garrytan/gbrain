/**
 * Life Chronicle events of a page an older release renamed (follow-up to #13022). Releases before #13456 moved the
 * page and left its event generation filed under the old slug, where the orphan sweep reads it as a deleted page's and
 * retires the events, and another page taking that slug would retire them as its own. This runs before both, moves such
 * a generation to the slug its page has now, and is a no-op on a brain whose renames this release made.
 *
 * - The page an event belongs to is the one whose timeline carries its projection row (a page id, so renames keep it),
 *   whatever a ledger once recorded, or, for an event without one, the page whose ledger recorded it. Such an event stays
 *   when the page now at the generation's slug recorded it too.
 * - A rename made after the upgrade but before this ran displaces such a generation (`~displaced-`), so those are read
 *   too, also for the page that has that very slug again because the rename was undone.
 * - Every generation that moves is parked first, so chains and swaps (`a` became `b` while `c` became `a`) settle.
 * - Under its new slug the page may have events already. The ledger says which of the two results is newer. When that one
 *   is partial both stay live; when it is complete it replaced the other, which goes to a key no page can hold
 *   (`~replaced-`), where the orphan sweep retires it.
 * - Only generation and ledger rows change: no event page, timeline row, fact or date.
 */
import type { BrainEngine } from '../engine.ts';
import { lockGenerationKey } from './fence-holds.ts';
import { CHRONICLE_EVENT_KIND, chronicleOwnerKey } from '../generations/adapters/chronicle-events.ts';
import { generationKeyLock, itemSetHash } from '../generations/publish.ts';

/** A live event filed under `held_slug` that belongs to the page now at `owner_slug` */
interface StrayEvent { generation_id: number; held_key: string; held_slug: string; item_key: string; identity_hash: string; live_items: number; owner_slug: string }

const STRAY_EVENTS_SQL = `WITH live AS (
    SELECT g.id AS generation_id, g.owner_key AS held_key, split_part(substr(g.owner_key, 7), '~', 1) AS held_slug, strpos(g.owner_key, '~displaced-') > 0 AS displaced, i.item_key, i.identity_hash, e.id AS event_id,
           count(*) OVER (PARTITION BY g.id)::int AS live_items
      FROM derived_generations g
      JOIN derived_generation_items i ON i.generation_id = g.id AND i.action <> 'retired'
      JOIN pages e ON e.source_id = g.source_id AND e.slug = i.item_key AND e.deleted_at IS NULL
     WHERE g.source_id = $1 AND g.kind = 'chronicle_event' AND g.state = 'live' AND strpos(g.owner_key, '~replaced-') = 0),
  recorded AS (SELECT DISTINCT c.page_id, unnest(c.event_slugs) AS item_key FROM chronicle_page_state c WHERE c.source_id = $1),
  owners AS (
    SELECT l.generation_id, l.item_key, t.page_id FROM live l JOIN timeline_entries t ON t.event_page_id = l.event_id
    UNION
    SELECT l.generation_id, l.item_key, r.page_id FROM live l JOIN recorded r ON r.item_key = l.item_key
     WHERE NOT EXISTS (SELECT 1 FROM timeline_entries t WHERE t.event_page_id = l.event_id)
       AND NOT EXISTS (SELECT 1 FROM pages k JOIN recorded own ON own.page_id = k.id AND own.item_key = l.item_key
             WHERE NOT l.displaced AND k.source_id = $1 AND k.slug = l.held_slug AND k.deleted_at IS NULL))
  SELECT DISTINCT ON (l.generation_id, l.item_key) l.generation_id, l.held_key, l.held_slug, l.item_key, l.identity_hash, l.live_items, p.slug AS owner_slug
    FROM live l
    JOIN owners o ON o.generation_id = l.generation_id AND o.item_key = l.item_key
    JOIN pages p ON p.id = o.page_id AND p.source_id = $1 AND p.deleted_at IS NULL AND (l.displaced OR p.slug <> l.held_slug)
   ORDER BY l.generation_id, l.item_key, p.id`;

const MOVE_KEY_SQL = `UPDATE derived_generations SET owner_key = $3 WHERE source_id = $1 AND kind = 'chronicle_event' AND owner_key = $2 AND state <> 'held'`;

async function strayEvents(db: BrainEngine, sourceId: string): Promise<StrayEvent[]> {
  const rows = await db.executeRaw<StrayEvent>(STRAY_EVENTS_SQL, [sourceId]);
  return rows.map(row => ({ ...row, generation_id: Number(row.generation_id) }));
}

const slugsOf = (events: readonly StrayEvent[]) => [...new Set(events.flatMap(event => [event.held_slug, event.owner_slug]))].sort();

/** `complete`: the whole result of a complete generation, so it replaces an older one. */
interface Parcel { id: number; key: string; ownerSlug: string; complete: boolean; events: StrayEvent[] }

/** Files the event generations of `sourceId` whose page was renamed without them under that page's slug; returns how many moved. */
export async function takeOverRenamedChronicle(engine: BrainEngine, sourceId: string): Promise<number> {
  let moved = 0;
  for (let strays = await strayEvents(engine, sourceId), attempt = 0; strays.length; attempt++) {
    if (attempt === 5) throw new Error('pages kept being renamed while their events were moved');
    const slugs = slugsOf(strays);
    const settled = await engine.transaction(async tx => {
      await tx.lockPageKeys(slugs.map(slug => ({ sourceId, slug })));
      for (const slug of slugs) await lockGenerationKey(tx.executeRaw.bind(tx), generationKeyLock({ kind: CHRONICLE_EVENT_KIND, sourceId, ownerKey: chronicleOwnerKey(slug) }));
      const current = await strayEvents(tx, sourceId);
      if (slugsOf(current).some(slug => !slugs.includes(slug))) return null;
      const parcels = await park(tx, sourceId, current);
      for (const parcel of parcels.sort((a, b) => b.id - a.id)) await settle(tx, sourceId, parcel);
      return parcels.length;
    });
    if (settled !== null) { moved = settled; break; }
    strays = await strayEvents(engine, sourceId);
  }
  await engine.executeRaw(
    `UPDATE chronicle_page_state c SET slug = p.slug FROM pages p
      WHERE c.source_id = $1 AND p.id = c.page_id AND p.source_id = $1 AND p.deleted_at IS NULL AND c.slug <> p.slug`, [sourceId]);
  return moved;
}

/** Takes each page's events out of the key they are filed under: the whole key when all of them are that page's, else a generation of their own. */
async function park(tx: BrainEngine, sourceId: string, strays: readonly StrayEvent[]): Promise<Parcel[]> {
  const groups = new Map<string, StrayEvent[]>();
  for (const event of strays) {
    const group = `${event.generation_id}\u0000${event.owner_slug}`;
    groups.set(group, [...groups.get(group) ?? [], event]);
  }
  const parcels: Parcel[] = [];
  for (const events of groups.values()) {
    const { generation_id: from, held_key: heldKey, held_slug: heldSlug, owner_slug: ownerSlug, live_items: liveItems } = events[0]!;
    if (events.length === liveItems) {
      const key = `${chronicleOwnerKey(heldSlug)}~moving-${from}`;
      await tx.executeRaw(MOVE_KEY_SQL, [sourceId, heldKey, key]);
      await tx.executeRaw(`DELETE FROM derived_generations g WHERE g.source_id = $1 AND g.kind = 'chronicle_event' AND g.owner_key = $2 AND g.state = 'held'
        AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = $1 AND p.slug = $3 AND p.deleted_at IS NULL)`, [sourceId, heldKey, heldSlug]);
      const [whole] = await tx.executeRaw<{ complete: boolean }>("SELECT COALESCE((completeness->>'complete')::boolean, true) AS complete FROM derived_generations WHERE id = $1", [from]);
      parcels.push({ id: from, key, ownerSlug, complete: whole!.complete, events });
      continue;
    }
    const itemKeys = events.map(event => event.item_key);
    const key = `${chronicleOwnerKey(heldSlug)}~moving-${from}-${parcels.length}`;
    const [part] = await tx.executeRaw<{ id: number }>(
      `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, run_id, operation_id, input_pin, completeness, item_set_hash)
       SELECT source_id, kind, $2, 1, 'live', run_id, operation_id, input_pin, '{"complete": false}'::jsonb, $3 FROM derived_generations WHERE id = $1 RETURNING id`,
      [from, key, itemSetHash(events.map(event => ({ key: event.item_key, identityHash: event.identity_hash })))]);
    await copyItems(tx, from, Number(part!.id), itemKeys);
    await tx.executeRaw('DELETE FROM derived_generation_items WHERE generation_id = $1 AND item_key = ANY($2::text[])', [from, itemKeys]);
    parcels.push({ id: Number(part!.id), key, ownerSlug, complete: false, events });
  }
  return parcels;
}

async function copyItems(tx: BrainEngine, from: number, to: number, itemKeys: readonly string[]): Promise<void> {
  await tx.executeRaw(`INSERT INTO derived_generation_items (generation_id, item_key, identity_hash, action)
    SELECT $2, item_key, identity_hash, 'kept' FROM derived_generation_items WHERE generation_id = $1 AND item_key = ANY($3::text[])
    ON CONFLICT (generation_id, item_key) DO NOTHING`, [from, to, [...itemKeys]]);
}

/** Files a parked generation under its page's slug, next to what that key holds already. */
async function settle(tx: BrainEngine, sourceId: string, parcel: Parcel): Promise<void> {
  const target = chronicleOwnerKey(parcel.ownerSlug);
  const eventSlugs = parcel.events.map(event => event.item_key);
  const [there] = await tx.executeRaw<{ id: number; complete: boolean; replaced: boolean; own: boolean }>(
    `SELECT g.id, COALESCE((g.completeness->>'complete')::boolean, true) AS complete,
        COALESCE((SELECT max(c.updated_at) FROM chronicle_page_state c WHERE c.source_id = $1 AND c.event_slugs && $4::text[])
          > (SELECT max(c.updated_at) FROM chronicle_page_state c JOIN derived_generation_items i ON i.generation_id = g.id AND i.action <> 'retired' AND i.item_key = ANY(c.event_slugs)
              WHERE c.source_id = $1), false) AS replaced, EXISTS (
        SELECT 1 FROM derived_generation_items i
          JOIN pages e ON e.source_id = $1 AND e.slug = i.item_key AND e.deleted_at IS NULL
          JOIN pages p ON p.source_id = $1 AND p.slug = $3 AND p.deleted_at IS NULL
         WHERE i.generation_id = g.id AND i.action <> 'retired'
           AND (EXISTS (SELECT 1 FROM timeline_entries t WHERE t.event_page_id = e.id AND t.page_id = p.id)
             OR EXISTS (SELECT 1 FROM chronicle_page_state c WHERE c.source_id = $1 AND c.page_id = p.id AND e.slug = ANY(c.event_slugs)))) AS own
       FROM derived_generations g WHERE g.source_id = $1 AND g.kind = 'chronicle_event' AND g.owner_key = $2 AND g.state = 'live'`,
    [sourceId, target, parcel.ownerSlug, eventSlugs]);
  if (there && !there.own) await tx.executeRaw(MOVE_KEY_SQL, [sourceId, target, `${target}~displaced-${there.id}`]);
  if (!there || !there.own) {
    await tx.executeRaw(MOVE_KEY_SQL, [sourceId, parcel.key, target]);
    return;
  }
  const replace = (key: string, id: number) => tx.executeRaw(MOVE_KEY_SQL, [sourceId, key, `${key.split('~')[0]}~replaced-${id}`]);
  if (there.replaced && parcel.complete) {
    await replace(target, there.id);
    await tx.executeRaw(MOVE_KEY_SQL, [sourceId, parcel.key, target]);
    return;
  }
  if (there.complete && !there.replaced) {
    await replace(parcel.key, parcel.id);
    return;
  }
  await copyItems(tx, parcel.id, Number(there.id), eventSlugs);
  await tx.executeRaw(`UPDATE derived_generations SET completeness = '{"complete": false}'::jsonb WHERE id = $1`, [there.id]);
  await tx.executeRaw(`UPDATE derived_generations SET state = 'superseded' WHERE id = $1`, [parcel.id]);
  await tx.executeRaw(MOVE_KEY_SQL, [sourceId, parcel.key, target]);
}
