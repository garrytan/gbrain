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
 * same way and keeps its promote note, also when the model now keys the row by the promoted name (`user-s-sister`) or
 * words the claim differently (#14227). A row the GST-3216 owner guard left speaker-unknown inherits nothing: the guard
 * found no proof of its subject, and an earlier link must not restore one.
 */
import type { BrainEngine, FactAttribution } from '../engine.ts';
import { unbackedEntitySql } from './withdrawal-schema.ts';
import { entityLinkable } from './attribution.ts';
import { candidatesOfFact } from '../people/names.ts';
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
  && (!row.entity_slug || !row.entity_slug.includes('/') || !!row.context?.includes(OWNER_FALLBACK_NOTE));

interface PriorLink { entity_slug: string; context: string; carried: boolean; /** The person's page is private. */ hidden: boolean }

const promotedFrom = (context: string | null | undefined): string | undefined => PROMOTED.exec(context ?? '')?.[0].split(' ').pop();
const PRIVATE_PAGE = "COALESCE(lower(p.frontmatter->>'visibility') = 'private', false)";

/**
 * #14227: per people candidate, the person every live fact of that name in conversation `slug` was promoted to. None for a
 * name of which only some facts were promoted or that is held as two people's.
 */
async function promotedPeople(db: BrainEngine, sourceId: string, slug: string): Promise<Map<string, PriorLink>> {
  const people = new Map<string, PriorLink>();
  const live = `f.source_id = $1 AND f.source_markdown_slug = $2 AND f.source LIKE 'cli:extract-conversation-facts%' AND f.expired_at IS NULL`;
  const promoted = await db.executeRaw<{ entity_slug: string | null; context: string; live: boolean; hidden: boolean }>(
    `SELECT f.entity_slug, f.context, p.id IS NOT NULL AS live, ${PRIVATE_PAGE} AS hidden
      FROM facts f LEFT JOIN pages p ON p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL
      WHERE ${live} AND f.context LIKE '%${PROMOTE_NOTE} %'`, [sourceId, slug]);
  if (!promoted.length) return people;
  const split = new Set<string>();
  for (const row of promoted) {
    const candidate = promotedFrom(row.context);
    if (!candidate) continue;
    if (!row.entity_slug || !row.live || (people.get(candidate)?.entity_slug ?? row.entity_slug) !== row.entity_slug) split.add(candidate);
    else people.set(candidate, { entity_slug: row.entity_slug, context: row.context, carried: true, hidden: row.hidden });
  }
  const nameless = await db.executeRaw<{ fact: string; entity_slug: string | null }>(
    `SELECT f.fact, f.entity_slug FROM facts f WHERE ${live} AND COALESCE(f.context, '') NOT LIKE '%${PROMOTE_NOTE} %' AND (f.entity_slug IS NULL OR ${unbackedEntitySql('f')})`, [sourceId, slug]);
  for (const row of nameless) for (const id of candidatesOfFact(sourceId, row)) split.add(id);
  for (const id of split) people.delete(id);
  if (!people.size) return people;
  const { peopleVerdicts } = await import('../people/candidates.ts');
  const verdicts = await peopleVerdicts(db, sourceId);
  for (const id of [...people.keys()]) if (verdicts.get(id) === 'mixed_name') people.delete(id);
  return people;
}

/** Of these promotes (candidate and person), the undone ones. */
async function undonePromotes(db: BrainEngine, sourceId: string, links: Iterable<PriorLink>): Promise<(link: PriorLink) => boolean> {
  const ids = [...new Set([...links].flatMap(link => promotedFrom(link.context) ?? []))];
  const rows = ids.length ? await db.executeRaw<{ link: string }>(`SELECT r.candidate_id || ' ' || r.target_slug AS link FROM people_promotion_receipts r WHERE r.source_id = $1 AND r.candidate_id = ANY($2::text[])
    GROUP BY r.candidate_id, r.target_slug HAVING bool_and(r.state = 'undone')`, [sourceId, ids]) : [];
  const undone = new Set(rows.map(r => r.link));
  return link => undone.has(`${promotedFrom(link.context)} ${link.entity_slug}`);
}

/**
 * `rows` with the entity a prior relinked/promoted row of page `slug` carried for the same claim, when that entity
 * page is still live. Covers null-entity rows and `OWNER_FALLBACK_NOTE` rows so a prior free relink or promote wins
 * over owner fallback inside the locked publication transaction (and before duplicate detection). A row on a name no page
 * has follows a promote of that name only, and a fact for every agent never follows one to a private page.
 * An undone promote carries nothing.
 */
export async function inheritRelinkedEntities<T extends { fact: string; entity_slug?: string | null; context?: string | null; dimension?: string | null; value?: string | null; attributed_to?: FactAttribution | null; visibility?: string | null }>(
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
  const prior = await db.executeRaw<PriorLink & { fact: string }>(
    `SELECT f.fact, f.entity_slug, f.context, (${carryEligibleSql} AND ${RELINKED_DERIVED_ROW}
        AND p.id IS NOT NULL) AS carried, ${PRIVATE_PAGE} AS hidden
      FROM facts f LEFT JOIN pages p ON p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL
      WHERE f.source_id = $1 AND f.source_markdown_slug = $2 AND f.fact = ANY($3::text[])
        AND f.visibility IN ('private', 'world') AND gbrain_fact_fingerprint(f.fact) IN (SELECT gbrain_fact_fingerprint(claim) FROM unnest($3::text[]) AS claim)
        AND f.source LIKE 'cli:extract-conversation-facts%'${expiryFilter}
      ORDER BY (CASE WHEN ${retiringActiveSql} THEN 0 ELSE 1 END), f.id DESC`, params);
  const promoted = opts.activeScope && opts.activeScope.kind !== 'none' ? await promotedPeople(db, sourceId, slug) : new Map<string, PriorLink>();
  if (!prior.length && !promoted.size) return rows;
  const byClaim = new Map<string, PriorLink>();
  for (const p of prior) if (!byClaim.has(p.fact)) byClaim.set(p.fact, p);
  const undone = await undonePromotes(db, sourceId, [...[...byClaim.values()].filter(p => p.carried), ...promoted.values()]);
  const priorLink = (row: T): PriorLink | undefined => {
    const same = byClaim.get(row.fact);
    const named = !!row.entity_slug && !row.entity_slug.includes('/');
    if (same && !named) return same;
    if (!entityLinkable(row.attributed_to)) return undefined;
    // It is on the owner's page already, and what the owner says about themselves may mention the person too.
    if (!same && row.context?.includes(OWNER_FALLBACK_NOTE)) return undefined;
    const names = candidatesOfFact(sourceId, { fact: row.fact, entity_slug: named ? row.entity_slug : null });
    const people = same ? (names.includes(promotedFrom(same.context) ?? '') ? [same] : []) : names.flatMap(id => promoted.get(id) ?? []);
    return people.length === 1 && !(people[0]!.hidden && row.visibility === 'world') ? people[0] : undefined;
  };
  return rows.map(row => {
    if (!isRelinkCandidate(row)) return row;
    const p = priorLink(row);
    if (!p?.carried || undone(p)) return row;
    const note = PROMOTED.exec(p.context)?.[0] ?? `entity relinked from ${NOTE.exec(p.context)?.[1] ?? 'mention'}`;
    const baseContext = row.context?.includes(OWNER_FALLBACK_NOTE) ? stripOwnerFallbackNote(row.context) : (row.context ?? null);
    const entityChanged = !!row.entity_slug?.includes('/') && row.entity_slug !== p.entity_slug;
    return {
      ...row,
      entity_slug: p.entity_slug,
      context: appendContextNote(baseContext, note),
      ...(entityChanged && (row.dimension !== undefined || row.value !== undefined) ? { dimension: null, value: null } : {}),
    };
  });
}
