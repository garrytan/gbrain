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
import { appendContextNote, CONTEXT_NOTE_SEPARATOR } from './subject-infer.ts';
import { OWNER_FALLBACK_NOTE, OWNER_MOVE_NOTE, OWNER_RELINK_NOTE, SPEAKER_UNKNOWN_NOTE } from './conversation-owner-guard.ts';

/** The context note `gbrain people promote` puts on each row it links, followed by the candidate id (#9906). */
export const PROMOTE_NOTE = 'entity promoted from candidate';

/** The SQL predicate (on alias `f`) of a derived row the free conversation relink or a people promote linked (never owner relink/move). */
export const RELINKED_DERIVED_ROW = `f.entity_slug IS NOT NULL AND (COALESCE(f.context, '') LIKE '%entity relinked from %'
  OR COALESCE(f.context, '') LIKE '%${PROMOTE_NOTE} %')
  AND COALESCE(f.context, '') NOT LIKE '%${OWNER_RELINK_NOTE}%'
  AND COALESCE(f.context, '') NOT LIKE '%${OWNER_MOVE_NOTE}%'`;
const NOTE = /entity relinked from ([a-z]+)/;
const PROMOTED = new RegExp(`${PROMOTE_NOTE} [0-9a-f]+`);

function stripOwnerFallbackNote(context: string | null | undefined): string | null {
  if (!context) return null;
  const parts = context.split(CONTEXT_NOTE_SEPARATOR).filter(part => part.trim() !== OWNER_FALLBACK_NOTE);
  return parts.length ? parts.join(CONTEXT_NOTE_SEPARATOR) : null;
}

const WINDOW_KEY_SQL = `(f.source_window->>'occurrence_id') || ':' || (f.source_window->>'window_ordinal') || ':' || (f.source_window->>'window_text_sha')`;

/**
 * Which active rows of the page are being retired by the enclosing publication (and may therefore transfer their free
 * relink onto replacement rows). Retained active rows never transfer relinks to newly appended windows, while newer
 * retained active non-relinked rows still veto stale older expired relinks when no active row is being retired.
 */
export type RelinkCarryActiveScope =
  | { kind: 'none' }
  | { kind: 'all' }
  | { kind: 'windows'; replace: readonly string[]; live: readonly string[] | null };

const isRelinkCandidate = (row: { entity_slug?: string | null; context?: string | null }): boolean =>
  !row.context?.includes(SPEAKER_UNKNOWN_NOTE)
  && (!row.entity_slug || !!row.context?.includes(OWNER_FALLBACK_NOTE));

/**
 * `rows` with the entity a prior relinked/promoted row of page `slug` carried for the same claim, when that entity
 * page is still live. Covers null-entity rows and `OWNER_FALLBACK_NOTE` rows so a prior free relink or promote wins
 * over owner fallback inside the locked publication transaction (and before duplicate detection).
 */
export async function inheritRelinkedEntities<T extends { fact: string; entity_slug?: string | null; context?: string | null; dimension?: string | null; value?: string | null }>(
  db: BrainEngine, sourceId: string, slug: string, rows: T[], opts: { activeScope?: RelinkCarryActiveScope } = {}): Promise<T[]> {
  const candidates = [...new Set(rows.filter(isRelinkCandidate).map(row => row.fact))];
  if (!candidates.length) return rows;
  // #10443: expired rows are kept as history, so only each claim's newest prior row decides; an older relink never overrides a later entity.
  const params: unknown[] = [sourceId, slug, candidates];
  let expiryFilter = ' AND f.expired_at IS NOT NULL';
  let retiringActiveSql = 'FALSE';
  let carryEligibleSql = 'TRUE';
  if (opts.activeScope) {
    expiryFilter = '';
    if (opts.activeScope.kind === 'all') {
      retiringActiveSql = 'f.expired_at IS NULL';
      carryEligibleSql = 'TRUE';
    } else if (opts.activeScope.kind === 'none') {
      retiringActiveSql = 'FALSE';
      carryEligibleSql = 'f.expired_at IS NOT NULL';
    } else {
      const activeParts: string[] = [];
      if (opts.activeScope.replace.length > 0) {
        params.push([...opts.activeScope.replace]);
        activeParts.push(`(f.source_window IS NOT NULL AND ${WINDOW_KEY_SQL} = ANY($${params.length}::text[]))`);
      }
      if (opts.activeScope.live !== null) {
        params.push([...opts.activeScope.live]);
        activeParts.push(`(f.source_window IS NULL OR NOT (${WINDOW_KEY_SQL} = ANY($${params.length}::text[])))`);
      }
      retiringActiveSql = activeParts.length > 0
        ? `(f.expired_at IS NULL AND (${activeParts.join(' OR ')}))`
        : 'FALSE';
      carryEligibleSql = `(f.expired_at IS NOT NULL OR ${retiringActiveSql})`;
    }
  }
  const prior = await db.executeRaw<{ fact: string; entity_slug: string; context: string; carried: boolean }>(
    `SELECT f.fact, f.entity_slug, f.context, (${carryEligibleSql} AND ${RELINKED_DERIVED_ROW}
        AND (EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL)
          OR EXISTS (SELECT 1 FROM people_promotion_receipts r JOIN pages p
              ON p.source_id = COALESCE(r.plan->>'target_source_id', r.source_id) AND p.slug = r.target_slug AND p.deleted_at IS NULL
             WHERE r.source_id = f.source_id AND r.target_slug = f.entity_slug AND r.state = 'committed'))) AS carried
      FROM facts f
      WHERE f.source_id = $1 AND f.source_markdown_slug = $2 AND f.fact = ANY($3::text[])
        AND f.source LIKE 'cli:extract-conversation-facts%'${expiryFilter}
      ORDER BY (CASE WHEN ${retiringActiveSql} THEN 0 ELSE 1 END), f.id DESC`, params);
  if (!prior.length) return rows;
  const byClaim = new Map<string, { entity_slug: string; context: string; carried: boolean }>();
  for (const p of prior) if (!byClaim.has(p.fact)) byClaim.set(p.fact, p);
  return rows.map(row => {
    if (!isRelinkCandidate(row)) return row;
    const p = byClaim.get(row.fact);
    if (!p?.carried) return row;
    const note = PROMOTED.exec(p.context)?.[0] ?? `entity relinked from ${NOTE.exec(p.context)?.[1] ?? 'mention'}`;
    const baseContext = row.context?.includes(OWNER_FALLBACK_NOTE) ? stripOwnerFallbackNote(row.context) : (row.context ?? null);
    const entityChanged = !!row.entity_slug && row.entity_slug !== p.entity_slug;
    return {
      ...row,
      entity_slug: p.entity_slug,
      context: appendContextNote(baseContext, note),
      ...(entityChanged && (row.dimension !== undefined || row.value !== undefined) ? { dimension: null, value: null } : {}),
    };
  });
}
