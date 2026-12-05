/**
 * #6764: how a free conversation relink survives re-extraction.
 *
 * `gbrain facts relink --conversation` links a derived conversation row in
 * place (entity_slug set, `entity relinked from <tier>` appended to its
 * context; the row stays the page's derived row, so it has no fence to lose
 * and fence projection never touches it). A replacement of the page's batch
 * (`extract-conversation-facts --force`, a newer extractor version) clears
 * the page first: `clearConversationFacts` expires those relinked rows, like
 * every other prior row of the batch, and
 * each inserted row with no entity whose claim matches one of them inherits
 * its entity and note. The relink holds, and the page never carries two active
 * copies of the claim. A row `gbrain people promote` linked (#9906) is carried the
 * same way and keeps its promote note. A row the GST-3216 owner guard left speaker-unknown inherits nothing: the guard
 * found no proof of its subject, and an earlier link must not restore one.
 */
import type { BrainEngine } from '../engine.ts';
import { appendContextNote } from './subject-infer.ts';
import { OWNER_MOVE_NOTE, OWNER_RELINK_NOTE, SPEAKER_UNKNOWN_NOTE } from './conversation-owner-guard.ts';

/** The context note `gbrain people promote` puts on each row it links, followed by the candidate id (#9906). */
export const PROMOTE_NOTE = 'entity promoted from candidate';

/** The SQL predicate (on alias `f`) of a derived row the free conversation relink or a people promote linked (never owner relink/move). */
export const RELINKED_DERIVED_ROW = `f.entity_slug IS NOT NULL AND (COALESCE(f.context, '') LIKE '%entity relinked from %'
  OR COALESCE(f.context, '') LIKE '%${PROMOTE_NOTE} %')
  AND COALESCE(f.context, '') NOT LIKE '%${OWNER_RELINK_NOTE}%'
  AND COALESCE(f.context, '') NOT LIKE '%${OWNER_MOVE_NOTE}%'`;
const NOTE = /entity relinked from ([a-z]+)/;
const PROMOTED = new RegExp(`${PROMOTE_NOTE} [0-9a-f]+`);

/** Claims on `slug` whose newest derived row carries a live free relink or promote entity, so fallback binding leaves them null for `inheritRelinkedEntities`. */
export async function carriedRelinkedClaims(db: BrainEngine, sourceId: string, slug: string): Promise<Set<string>> {
  const prior = await db.executeRaw<{ fact: string; carried: boolean }>(
    `SELECT f.fact, (${RELINKED_DERIVED_ROW}
        AND EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL)) AS carried
      FROM facts f
      WHERE f.source_id = $1 AND f.source_markdown_slug = $2 AND f.source LIKE 'cli:extract-conversation-facts%'
      ORDER BY f.id DESC`, [sourceId, slug]);
  const seen = new Set<string>();
  const carried = new Set<string>();
  for (const row of prior) {
    if (seen.has(row.fact)) continue;
    seen.add(row.fact);
    if (row.carried) carried.add(row.fact);
  }
  return carried;
}

/** `rows` with the entity a cleared relinked row of page `slug` carried for the same claim, when that entity page is still live. */
export async function inheritRelinkedEntities<T extends { fact: string; entity_slug?: string | null; context?: string | null }>(
  db: BrainEngine, sourceId: string, slug: string, rows: T[]): Promise<T[]> {
  if (!rows.some(row => !row.entity_slug)) return rows;
  // #10443: expired rows are kept as history, so only each claim's newest prior row decides; an older relink never overrides a later entity.
  const prior = await db.executeRaw<{ fact: string; entity_slug: string; context: string; carried: boolean }>(
    `SELECT f.fact, f.entity_slug, f.context, (${RELINKED_DERIVED_ROW}
        AND EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL)) AS carried
      FROM facts f
      WHERE f.source_id = $1 AND f.source_markdown_slug = $2 AND f.source LIKE 'cli:extract-conversation-facts%' AND f.expired_at IS NOT NULL
      ORDER BY f.id DESC`, [sourceId, slug]);
  if (!prior.length) return rows;
  const byClaim = new Map<string, { entity_slug: string; context: string; carried: boolean }>();
  for (const p of prior) if (!byClaim.has(p.fact)) byClaim.set(p.fact, p);
  return rows.map(row => {
    const p = row.entity_slug || row.context?.includes(SPEAKER_UNKNOWN_NOTE) ? undefined : byClaim.get(row.fact);
    if (!p?.carried) return row;
    const note = PROMOTED.exec(p.context)?.[0] ?? `entity relinked from ${NOTE.exec(p.context)?.[1] ?? 'mention'}`;
    return { ...row, entity_slug: p.entity_slug, context: appendContextNote(row.context ?? null, note) };
  });
}
