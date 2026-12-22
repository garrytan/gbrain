/**
 * Life Chronicle state follows a renamed page (#13022). The chronicle files a page's events under its slug
 * (`derived_generations` owner key `depth:<slug>`, `chronicle_page_state.slug`) but decides by page id and content
 * hash, so a rename that left the slug behind read as a deletion: the events retired and were never extracted again.
 *
 * - The event pages keep their `event.depth`. Rewriting them here would need their page locks and would version them;
 *   readers resolve the old slug through `slug_aliases` and `slug_rename_history` instead.
 * - Ledger timestamps stay as they are: `updated_at` orders a page's revisions and dates its spend.
 * - A generation still filed under the new slug belongs to a page that is gone. It moves to a key no page can hold
 *   (`~` is outside the slug grammar), where the chronicle's orphan sweep retires its events.
 * - A held result is dropped: it is pinned to the page revision the rename replaced, so it could not be released.
 * - Moved generations are renumbered past every activation the new key ever had, so a later managed activation never
 *   repeats the request id of an earlier one.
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

/** Moves the event generations of `oldSlug` to `newSlug`, after the page (or, for a fallback rename, its new row) holds `newSlug`. */
export async function moveChronicleGenerations(tx: Savepoint, sourceId: string, oldSlug: string, newSlug: string): Promise<void> {
  const from = `depth:${oldSlug}`, to = `depth:${newSlug}`;
  const [at] = await tx.executeRaw<{ moving: boolean; occupant: number | string | null; held: boolean; fallback: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM derived_generations WHERE source_id = $1 AND kind = 'chronicle_event' AND owner_key = $2 AND state = 'live') AS moving,
        (SELECT id FROM derived_generations WHERE source_id = $1 AND kind = 'chronicle_event' AND owner_key = $3 AND state = 'live') AS occupant,
        EXISTS (SELECT 1 FROM derived_generations WHERE source_id = $1 AND kind = 'chronicle_event' AND owner_key IN ($2, $3) AND state = 'held') AS held,
        EXISTS (SELECT 1 FROM pages WHERE source_id = $1 AND slug = $4) AS fallback`,
    [sourceId, from, to, oldSlug]);
  if (!at || (!at.moving && at.occupant === null && !at.held)) return;
  // A fallback rename keeps both rows until the old one is deleted: a destination with events of its own keeps them, and the old row's retire with it.
  if (at.fallback && at.occupant !== null) return;
  if (at.held) {
    await tx.executeRaw(`DELETE FROM derived_generations WHERE source_id = $1 AND kind = 'chronicle_event' AND owner_key = ANY($2::text[]) AND state = 'held'`,
      [sourceId, at.fallback ? [from] : [from, to]]);
  }
  if (at.occupant !== null) {
    await tx.executeRaw(`UPDATE derived_generations SET owner_key = $3 WHERE source_id = $1 AND kind = 'chronicle_event' AND owner_key = $2`,
      [sourceId, to, `${to}~displaced-${at.occupant}`]);
  }
  if (at.moving) {
    await tx.executeRaw(
      `UPDATE derived_generations SET owner_key = $3, generation = generation + (SELECT COALESCE(MAX(a.expected_generation) + 1, 0)
          FROM derived_generation_activations a WHERE a.source_id = $1 AND a.kind = 'chronicle_event' AND a.owner_key = $3)
        WHERE source_id = $1 AND kind = 'chronicle_event' AND owner_key = $2`,
      [sourceId, from, to]);
  }
}
