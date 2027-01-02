/**
 * #13259: a claim automatic extraction must not save again. Forgotten and purged claims are looked up in the withdrawal
 * ledger (withdrawal.ts). A claim the user corrected (`remember` with `replaces`) has no row there: its fact is superseded
 * by the correction, and reading its note again must not bring it back while the correction holds.
 */
import type { BrainEngine } from '../engine.ts';
import { RESTATING_PAGES } from '../engine-sql/restating-tables.ts';
import { isBoundFactWithdrawn } from './withdrawal.ts';

interface ExtractedClaim { fact: string; entity_slug: string | null; visibility?: string; attributed_to?: string | null; valid_from?: Date | null }

const claimSubjects = (entitySlug: string | null, originalSubject?: string | null): string[] =>
  [...new Set([entitySlug, originalSubject].filter((slug): slug is string => !!slug))];

/**
 * Whether the user replaced the fact this claim repeats: the same page stated it then, and the end of its correction is
 * still an active fact.
 *
 * False, so the claim is handled as usual, when: another page states it, which said nothing of it while the fact was active; this very
 * claim is an active fact already, which the duplicate check counts; the correction was forgotten, purged or ran out, or
 * led back to this claim; an extraction, not a person, replaced it; the page now dates the claim later than the
 * correction (a new event, not the old line read again); or its figures changed (the fingerprint folds the sign and
 * separators of a number). The old words added to the page again without a later date read like the old line, so they
 * stay out too. A claim read without a person counts as the one this page said of someone.
 */
export async function isReplacedClaim(engine: BrainEngine, sourceId: string, claim: ExtractedClaim, originalSubject: string | null | undefined,
  originPages: readonly string[]): Promise<boolean> {
  if (!originPages.length) return false;
  const rows = await engine.executeRaw<{ fact: string; held: string; repeats: boolean }>(`WITH RECURSIVE origin AS MATERIALIZED (
      SELECT CASE WHEN derived_id ~ '^[0-9]{1,18}$' THEN derived_id::bigint END AS id FROM derivation_inputs WHERE derived_table='facts' AND input_table IN ('pages','${RESTATING_PAGES}') AND input_id=ANY($5::text[])),
    chain AS (
      SELECT old.id, old.fact, old.valid_from, old.superseded_by AS next_id, 1 AS depth
      FROM facts old JOIN facts correction ON correction.id=old.superseded_by AND correction.source_id=old.source_id
      WHERE old.source_id=$1 AND old.expired_at IS NOT NULL AND old.id IN (SELECT id FROM origin)
        AND gbrain_fact_fingerprint(old.fact)=gbrain_fact_fingerprint($2)
        AND (cardinality($3::text[])=0 OR old.entity_slug=ANY($3::text[]) OR old.entity_slug IS NULL AND (correction.entity_slug IS NULL OR correction.entity_slug=ANY($3::text[])))
        AND ($4::text IS NULL OR old.attributed_to IS NULL OR old.attributed_to=$4)
        AND COALESCE(correction.write_origin->>'channel','') NOT LIKE 'derive:%'
        AND NOT EXISTS (SELECT 1 FROM derivation_inputs d WHERE d.derived_table='facts' AND d.derived_id=correction.id::text AND d.input_table='pages')
      UNION ALL
      SELECT chain.id, chain.fact, chain.valid_from, f.superseded_by, chain.depth+1 FROM chain JOIN facts f ON f.id=chain.next_id
      WHERE f.superseded_by IS NOT NULL AND chain.depth<100)
    SELECT chain.fact, held.fact AS held, gbrain_fact_fingerprint(held.fact)=gbrain_fact_fingerprint($2) AS repeats
    FROM chain JOIN facts held ON held.id=chain.next_id AND held.source_id=$1
    WHERE held.superseded_by IS NULL AND held.expired_at IS NULL AND (held.valid_until IS NULL OR held.valid_until>now())
      AND ($6::timestamptz IS NULL OR $6::timestamptz<=held.created_at OR $6::timestamptz IS NOT DISTINCT FROM chain.valid_from)
      AND NOT EXISTS (SELECT 1 FROM facts again WHERE again.source_id=$1 AND again.fact=$2 AND again.visibility=$7::text AND again.entity_slug=$8::text
        AND again.attributed_to IS NOT DISTINCT FROM $4::text AND again.expired_at IS NULL AND again.superseded_by IS NULL AND (again.valid_until IS NULL OR again.valid_until>now()))`, [sourceId, claim.fact, claimSubjects(claim.entity_slug, originalSubject), claim.attributed_to ?? null, originPages, claim.valid_from?.toISOString() ?? null, claim.visibility ?? null, claim.entity_slug]);
  const same = (fact: string) => figures(fact) === figures(claim.fact);
  return rows.some(row => same(row.fact) && !(row.repeats && same(row.held)));
}

/** The numbers of a claim with their signs, separators and units, without the punctuation of the sentence around them. */
const figures = (claim: string): string => (claim.match(/(?:[-+\u2010-\u2015\u2212]\s+)?[^\s\p{L}]*\d[^\s\p{L}]*/gu) ?? []).map(n => n.replace(/\s+/g, '').replace(/^["'\u2018\u201c([]+|["'\u2019\u201d)\].,;:!?]+$/g, '')).join(' ');

/** Whether automatic extraction leaves this claim out: forgotten or purged at any visibility, or replaced by the user. */
export async function isSettledClaim(engine: BrainEngine, sourceId: string, claim: ExtractedClaim, originalSubject: string | null, originPages: readonly string[]): Promise<boolean> {
  return await isBoundFactWithdrawn(engine, sourceId, null, claim.fact, claim.entity_slug, originalSubject)
    || await isReplacedClaim(engine, sourceId, claim, originalSubject, originPages);
}

/** The page ids `derivation_inputs` records for a page: its id, or `source:slug` where it had none. */
export const originPageKeys = (sourceId: string, page: { id: number | string | null; slug: string }): string[] =>
  [...(page.id === null ? [] : [String(page.id)]), `${sourceId}:${page.slug}`];
