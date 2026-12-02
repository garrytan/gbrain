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
import { PROMOTE_NOTE, RELINKED_DERIVED_ROW } from '../engine-sql/facts-conversation.ts';
import { SPEAKER_UNKNOWN_NOTE } from './conversation-owner-guard.ts';

/** The SQL predicate (on alias `f`) of a derived row the free conversation relink or a people promote linked (defined with the statements that read it, engine-sql/facts-conversation.ts). */
export { RELINKED_DERIVED_ROW, PROMOTE_NOTE };
const NOTE = /entity relinked from ([a-z]+)/;
const PROMOTED = new RegExp(`${PROMOTE_NOTE} [0-9a-f]+`);

/** `rows` with the entity a cleared relinked row of page `slug` carried for the same claim, when that entity page is still live. */
export async function inheritRelinkedEntities<T extends { fact: string; entity_slug?: string | null; context?: string | null }>(
  db: BrainEngine, sourceId: string, slug: string, rows: T[]): Promise<T[]> {
  if (!rows.some(row => !row.entity_slug)) return rows;
  // #10443: expired rows are kept as history, so only each claim's newest prior row decides; an older relink never overrides a later entity.
  const prior = await db.listClearedRelinkedFacts(sourceId, slug);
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
