/**
 * #13259: claims an automatic extraction must not save again, and why.
 *
 * Forgotten claims and purge tombstones are looked up in the withdrawal ledger (withdrawal.ts). Two cases sit beside it:
 * - the retention purge of a deleted page leaves tombstones no person asked for, so an extraction that repeats such a
 *   claim skips that claim alone, by name, where a tombstone an owner asked for refuses the whole group;
 * - a claim the user corrected (`remember` with `replaces`) has no ledger row: its fact is superseded by the correction.
 *   Reading its note again must not bring it back while the correction holds.
 */
import type { BrainEngine } from '../engine.ts';
import { isBoundFactWithdrawn } from './withdrawal.ts';

export type SettledClaimReason = 'fact_withdrawn' | 'purged_content' | 'claim_replaced';
/** A claim automatic extraction left out by name; `claim` is absent when a replay no longer holds the text. */
export interface SkippedClaim { entity_slug: string | null; claim?: string; reason: Exclude<SettledClaimReason, 'fact_withdrawn'> }

interface ExtractedClaim { fact: string; entity_slug: string | null; attributed_to?: string | null; valid_from?: Date | null }

const claimSubjects = (entitySlug: string | null, originalSubject?: string | null): string[] =>
  [...new Set([entitySlug, originalSubject].filter((slug): slug is string => !!slug))];

/**
 * The claim's purge tombstones for `entitySlug`: `owner` when a person's purge covers it at one of `visibilities` (that refuses the
 * group), `retention` when the automatic purge of deleted pages recorded it at any visibility.
 */
export async function readClaimPurges(engine: BrainEngine, sourceId: string, visibilities: readonly string[], claim: string, entitySlug: string | null): Promise<{ owner: boolean; retention: boolean }> {
  const rows = await engine.executeRaw<{ visibility: string; retention: boolean }>(`SELECT visibility, (request_id IS NULL AND reason='retention purge') AS retention
    FROM fact_purges WHERE source_id=$1 AND fact_hash=gbrain_fact_fingerprint($2) AND (subject='*' OR subject=$3::text)`, [sourceId, claim, entitySlug]);
  return { owner: rows.some(row => !row.retention && visibilities.includes(row.visibility)), retention: rows.some(row => row.retention) };
}

/**
 * The user replaced this claim, saved from the same page, and the end of that correction is still an active fact.
 *
 * False, so the claim is saved as usual, when: another page states it (its saved fact came from elsewhere); the
 * correction was forgotten, purged or ran out; the old claim is active again; an extraction, not a person, replaced it;
 * the page now dates the claim later than the correction (a new event, not the old line read again); or its figures
 * changed (the fingerprint folds the sign and separators of a number). A claim read without a person counts as the one
 * this page said of someone, unless it is active for anyone. With `addedAt`, the claim was read in text added to the page
 * then, so only a correction made afterwards counts.
 */
export async function isClaimReplaced(engine: BrainEngine, sourceId: string, claim: ExtractedClaim, originalSubject: string | null | undefined,
  originPages: readonly string[], addedAt?: string): Promise<boolean> {
  if (!originPages.length) return false;
  const rows = await engine.executeRaw<{ fact: string; active: string[] | null }>(`WITH RECURSIVE origin AS MATERIALIZED (
      SELECT CASE WHEN derived_id ~ '^[0-9]{1,18}$' THEN derived_id::bigint END AS id FROM derivation_inputs WHERE derived_table='facts' AND input_table='pages' AND input_id=ANY($5::text[])),
    chain AS (
      SELECT old.fact, old.valid_from, old.superseded_by AS next_id, 1 AS depth
      FROM facts old JOIN facts correction ON correction.id=old.superseded_by AND correction.source_id=old.source_id
      WHERE old.source_id=$1 AND old.expired_at IS NOT NULL AND ($7::timestamptz IS NULL OR old.expired_at>$7::timestamptz) AND old.id IN (SELECT id FROM origin)
        AND gbrain_fact_fingerprint(old.fact)=gbrain_fact_fingerprint($2)
        AND (cardinality($3::text[])=0 OR old.entity_slug=ANY($3::text[]) OR old.entity_slug IS NULL AND correction.entity_slug=ANY($3::text[]))
        AND ($4::text IS NULL OR old.attributed_to IS NULL OR old.attributed_to=$4)
        AND COALESCE(correction.write_origin->>'channel','') NOT LIKE 'derive:%'
        AND NOT EXISTS (SELECT 1 FROM derivation_inputs d WHERE d.derived_table='facts' AND d.derived_id=correction.id::text AND d.input_table='pages')
      UNION ALL
      SELECT chain.fact, chain.valid_from, f.superseded_by, chain.depth+1 FROM chain JOIN facts f ON f.id=chain.next_id
      WHERE f.superseded_by IS NOT NULL AND chain.depth<100)
    SELECT chain.fact, (SELECT jsonb_agg(again.fact) FROM facts again WHERE again.source_id=$1 AND again.id<>held.id
        AND again.superseded_by IS NULL AND again.expired_at IS NULL AND (again.valid_until IS NULL OR again.valid_until>now())
        AND gbrain_fact_fingerprint(again.fact)=gbrain_fact_fingerprint($2) AND (cardinality($3::text[])=0 OR again.entity_slug=ANY($3::text[]))) AS active
    FROM chain JOIN facts held ON held.id=chain.next_id AND held.source_id=$1
    WHERE held.superseded_by IS NULL AND held.expired_at IS NULL AND (held.valid_until IS NULL OR held.valid_until>now())
      AND gbrain_fact_fingerprint(held.fact)<>gbrain_fact_fingerprint($2)
      AND ($6::timestamptz IS NULL OR $6::timestamptz<=held.created_at OR $6::timestamptz IS NOT DISTINCT FROM chain.valid_from)`, [sourceId, claim.fact, claimSubjects(claim.entity_slug, originalSubject), claim.attributed_to ?? null, originPages, claim.valid_from?.toISOString() ?? null, addedAt ?? null]);
  const same = (fact: string) => figures(fact) === figures(claim.fact);
  return rows.some(row => same(row.fact) && !row.active?.some(same));
}

/** The numbers of a claim with their signs, separators and units, without the punctuation of the sentence around them. */
const figures = (claim: string): string => (claim.match(/[^\s\p{L}]*\d[^\s\p{L}]*/gu) ?? []).map(n => n.replace(/^["'\u2018\u201c([]+|["'\u2019\u201d)\].,;:!?]+$/g, '')).join(' ');

/** Why the unmanaged pipeline leaves a claim out, or null when it is saved. A forgotten or purged claim counts at any visibility. */
export async function settledClaim(engine: BrainEngine, sourceId: string, claim: ExtractedClaim, originalSubject: string | null, originPages: readonly string[], addedAt?: string): Promise<SettledClaimReason | null> {
  if (await isBoundFactWithdrawn(engine, sourceId, null, claim.fact, claim.entity_slug, originalSubject)) {
    for (const subject of [claim.entity_slug, originalSubject]) {
      const purges = await readClaimPurges(engine, sourceId, [], claim.fact, subject);
      if (purges.retention) return 'purged_content';
    }
    return 'fact_withdrawn';
  }
  return await isClaimReplaced(engine, sourceId, claim, originalSubject, originPages, addedAt) ? 'claim_replaced' : null;
}

/** Counts a claim left out of `counts`, naming it unless it was forgotten (those were only ever counted, #6506). */
export function countSettledClaim(counts: { withdrawn_skipped?: number; skipped_claims?: SkippedClaim[] }, reason: SettledClaimReason, entitySlug: string | null, claim: string): void {
  counts.withdrawn_skipped = (counts.withdrawn_skipped ?? 0) + 1;
  if (reason !== 'fact_withdrawn') (counts.skipped_claims ??= []).push({ entity_slug: entitySlug, claim, reason });
}

/** A result as a job row keeps it: a purged claim stays listed by entity and reason, without the text the purge removed. */
export function withoutPurgedText<R extends object>(result: R): R {
  const skipped = (result as { skipped_claims?: SkippedClaim[] }).skipped_claims;
  return skipped ? { ...result, skipped_claims: skipped.map(({ claim, ...rest }) => rest.reason === 'purged_content' ? rest : { ...rest, claim }) } : result;
}

/** The page ids `derivation_inputs` records for a page: its id, or `source:slug` where it had none. */
export function originPageKeys(sourceId: string, page: { id: number | string; slug: string }): string[] {
  return [...new Set([String(page.id), `${sourceId}:${page.slug}`])];
}
