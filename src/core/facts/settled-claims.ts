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
import { shellQuote } from '../shell-quote.ts';
import { assertFactNotPurged, isBoundFactWithdrawn } from './withdrawal.ts';

export type SettledClaimReason = 'fact_withdrawn' | 'purged_content' | 'claim_replaced';
/** A claim automatic extraction left out by name; `claim` is absent when a replay no longer holds the text. */
export interface SkippedClaim { entity_slug: string | null; claim?: string; reason: Exclude<SettledClaimReason, 'fact_withdrawn'>; /** The corrected fact a `claim_replaced` claim repeats. */ fact_id?: number }

/** Why a claim is left out; `fact_id` is the corrected fact a `claim_replaced` one repeats. */
export interface SettledClaim { reason: SettledClaimReason; fact_id?: number }

interface ExtractedClaim { fact: string; entity_slug: string | null; visibility?: string; attributed_to?: string | null; valid_from?: Date | null }

const claimSubjects = (entitySlug: string | null, originalSubject?: string | null): string[] =>
  [...new Set([entitySlug, originalSubject].filter((slug): slug is string => !!slug))];

/** The claim's purge tombstones for `entitySlug`: the visibilities a person's purge covers, and whether the automatic purge of deleted pages recorded it at any. */
export async function readClaimPurges(engine: BrainEngine, sourceId: string, claim: string, entitySlug: string | null): Promise<{ owner: string[]; retention: boolean }> {
  const rows = await engine.executeRaw<{ visibility: string; retention: boolean }>(`SELECT visibility, (request_id IS NULL AND reason='retention purge') AS retention
    FROM fact_purges WHERE source_id=$1 AND fact_hash=gbrain_fact_fingerprint($2) AND (subject='*' OR subject=$3::text)`, [sourceId, claim, entitySlug]);
  return { owner: rows.filter(row => !row.retention).map(row => row.visibility), retention: rows.some(row => row.retention) };
}

/** Refuses a stored group with `purged_content` when any of its claims was purged at any visibility, so the journal drops the group's text. */
export async function assertGroupNotPurged(engine: BrainEngine, sourceId: string, group: ReadonlyArray<{ fact: { fact: string; entity_slug: string | null }; originalSubject: string | null }>): Promise<void> {
  for (const { fact: { fact, entity_slug }, originalSubject } of group) for (const subject of new Set([entity_slug, originalSubject || entity_slug])) {
    const { owner, retention } = await readClaimPurges(engine, sourceId, fact, subject);
    if (retention || owner.length) for (const visibility of ['private', 'world']) await assertFactNotPurged(engine, sourceId, { visibility, fact, entity_slug: subject });
  }
}

/** Whether the automatic purge of deleted pages left any tombstone in the source. */
export async function hasRetentionPurge(engine: BrainEngine, sourceId: string): Promise<boolean> {
  return (await engine.executeRaw(`SELECT 1 FROM fact_purges WHERE source_id=$1 AND request_id IS NULL AND reason='retention purge' LIMIT 1`, [sourceId])).length > 0;
}

/**
 * The fact the user replaced that this claim repeats: it was saved from the same page, and the end of its correction is
 * still an active fact.
 *
 * Null, so the claim is handled as usual, when: another page states it (its saved fact came from elsewhere); this very
 * claim is an active fact already, which the duplicate check counts; the correction was forgotten, purged or ran out, or
 * led back to this claim; an extraction, not a person, replaced it; the page now dates the claim later than the
 * correction (a new event, not the old line read again); or its figures changed (the fingerprint folds the sign and
 * separators of a number). The old words added to the page again without a later date read like the old line, so they
 * stay out too. A claim read without a person counts as the one this page said of someone.
 */
export async function findReplacedClaim(engine: BrainEngine, sourceId: string, claim: ExtractedClaim, originalSubject: string | null | undefined,
  originPages: readonly string[]): Promise<number | null> {
  if (!originPages.length) return null;
  const rows = await engine.executeRaw<{ id: number | string; fact: string; held: string; repeats: boolean }>(`WITH RECURSIVE origin AS MATERIALIZED (
      SELECT CASE WHEN derived_id ~ '^[0-9]{1,18}$' THEN derived_id::bigint END AS id FROM derivation_inputs WHERE derived_table='facts' AND input_table='pages' AND input_id=ANY($5::text[])),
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
    SELECT chain.id, chain.fact, held.fact AS held, gbrain_fact_fingerprint(held.fact)=gbrain_fact_fingerprint($2) AS repeats
    FROM chain JOIN facts held ON held.id=chain.next_id AND held.source_id=$1
    WHERE held.superseded_by IS NULL AND held.expired_at IS NULL AND (held.valid_until IS NULL OR held.valid_until>now())
      AND ($6::timestamptz IS NULL OR $6::timestamptz<=held.created_at OR $6::timestamptz IS NOT DISTINCT FROM chain.valid_from)
      AND NOT EXISTS (SELECT 1 FROM facts again WHERE again.source_id=$1 AND again.fact=$2 AND again.visibility=$7::text AND again.entity_slug=$8::text
        AND again.attributed_to IS NOT DISTINCT FROM $4::text AND again.expired_at IS NULL AND again.superseded_by IS NULL AND (again.valid_until IS NULL OR again.valid_until>now()))`, [sourceId, claim.fact, claimSubjects(claim.entity_slug, originalSubject), claim.attributed_to ?? null, originPages, claim.valid_from?.toISOString() ?? null, claim.visibility ?? null, claim.entity_slug]);
  const same = (fact: string) => figures(fact) === figures(claim.fact);
  const replaced = rows.find(row => same(row.fact) && !(row.repeats && same(row.held)));
  return replaced ? Number(replaced.id) : null;
}

/** The numbers of a claim with their signs, separators and units, without the punctuation of the sentence around them. */
const figures = (claim: string): string => (claim.match(/(?:[-+\u2010-\u2015\u2212]\s+)?[^\s\p{L}]*\d[^\s\p{L}]*/gu) ?? []).map(n => n.replace(/\s+/g, '').replace(/^["'\u2018\u201c([]+|["'\u2019\u201d)\].,;:!?]+$/g, '')).join(' ');

/** Why the unmanaged pipeline leaves a claim out, or null when it is saved. A forgotten or purged claim counts at any visibility. */
export async function settledClaim(engine: BrainEngine, sourceId: string, claim: ExtractedClaim, originalSubject: string | null, originPages: readonly string[]): Promise<SettledClaim | null> {
  if (await isBoundFactWithdrawn(engine, sourceId, null, claim.fact, claim.entity_slug, originalSubject)) {
    for (const subject of [claim.entity_slug, originalSubject]) {
      if ((await readClaimPurges(engine, sourceId, claim.fact, subject)).retention) return { reason: 'purged_content' };
    }
    return { reason: 'fact_withdrawn' };
  }
  const replaced = await findReplacedClaim(engine, sourceId, claim, originalSubject, originPages);
  return replaced === null ? null : { reason: 'claim_replaced', fact_id: replaced };
}

/** Counts a claim left out of `counts`, naming it unless it was forgotten (those were only ever counted, #6506). */
export function countSettledClaim(counts: { withdrawn_skipped?: number; skipped_claims?: SkippedClaim[] }, { reason, fact_id }: SettledClaim, entitySlug: string | null, claim: string): void {
  counts.withdrawn_skipped = (counts.withdrawn_skipped ?? 0) + 1;
  if (reason !== 'fact_withdrawn') (counts.skipped_claims ??= []).push({ entity_slug: entitySlug, claim, reason, ...(fact_id ? { fact_id } : {}) });
}

/** The ingest log's row type for a note whose reading left corrected claims out; its summary holds fact ids, never a claim. */
export const LEFT_OUT_SOURCE_TYPE = 'facts:left_out';

/** Records which corrected claims a reading of `note` left out, so `gbrain doctor` can name them when nobody saw the result. */
export async function recordLeftOutClaims(engine: BrainEngine, sourceId: string, note: string, skipped: readonly SkippedClaim[] | undefined): Promise<void> {
  const ids = [...new Set((skipped ?? []).flatMap(claim => claim.reason === 'claim_replaced' && claim.fact_id ? [claim.fact_id] : []))];
  if (!ids.length) return;
  try {
    await engine.logIngest({ source_id: sourceId, source_type: LEFT_OUT_SOURCE_TYPE, source_ref: note, pages_updated: [], summary: `claim_replaced: fact ${ids.join(', ')}` });
  } catch (e) {
    console.warn(`[facts] ${note}: ${ids.length} corrected claim(s) were not saved again, and recording that failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

const LEFT_OUT_SHOWN = 5;

/**
 * What doctor says about corrected claims left out in the last 30 days: `text` names each claim, its note and the command that saves it after all;
 * `count` holds no claim, for a remote caller and for doctor's stored results. Null when there are none.
 */
export async function describeLeftOutClaims(engine: BrainEngine, sourceIds: readonly string[] | null): Promise<{ count: string; text: string } | null> {
  const rows = await engine.executeRaw<{ fact: string; entity_slug: string | null; source_id: string; visibility: string; correction: number | string | null; note: string; active: string[] | null }>(`SELECT f.fact, f.entity_slug, f.source_id, f.visibility,
      CASE WHEN c.expired_at IS NULL THEN c.id END AS correction, max(l.source_ref) AS note,
      (SELECT jsonb_agg(a.fact) FROM facts a WHERE a.source_id=f.source_id AND a.expired_at IS NULL AND a.superseded_by IS NULL
        AND a.entity_slug IS NOT DISTINCT FROM f.entity_slug AND gbrain_fact_fingerprint(a.fact)=gbrain_fact_fingerprint(f.fact)) AS active
    FROM ingest_log l CROSS JOIN LATERAL regexp_split_to_table(substring(l.summary from '^claim_replaced: fact ([0-9, ]+)$'), ', ') AS left_out(id)
    JOIN facts f ON f.id=left_out.id::bigint AND f.source_id=l.source_id JOIN facts c ON c.id=f.superseded_by AND (c.expired_at IS NULL OR c.superseded_by IS NOT NULL)
    WHERE l.source_type=$1 AND l.created_at>=now()-INTERVAL '30 days' AND ($2::text[] IS NULL OR l.source_id=ANY($2::text[]))
      AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id=f.source_id AND w.fact_hash=gbrain_fact_fingerprint(f.fact) AND (w.subject='*' OR w.subject=f.entity_slug))
      AND NOT EXISTS (SELECT 1 FROM fact_purges p WHERE p.source_id=f.source_id AND p.fact_hash=gbrain_fact_fingerprint(f.fact) AND (p.subject='*' OR p.subject=f.entity_slug))
    GROUP BY f.id, c.id ORDER BY max(l.created_at) DESC, f.id DESC`, [LEFT_OUT_SOURCE_TYPE, sourceIds ? [...sourceIds] : null]);
  const left = rows.filter(row => !row.active?.some(fact => figures(fact) === figures(row.fact)));
  if (!left.length) return null;
  const count = `${left.length} corrected claim${left.length === 1 ? ' was' : 's were'} not saved again from old notes in the last 30 days.`;
  const command = (row: typeof rows[number]) => ['gbrain', 'remember', row.fact, ...(row.entity_slug ? ['--entity', row.entity_slug] : []), ...(row.correction ? ['--replaces', String(row.correction)] : []),
    ...(row.visibility === 'private' ? ['--visibility', 'private'] : []), '--source-id', row.source_id, '--content-origin', 'user_said', '--provenance', `confirmed by the user, from ${row.note}`].map(shellQuote).join(' ');
  const shown = left.slice(0, LEFT_OUT_SHOWN).map(row => `"${row.fact}" in ${row.note}. If it is true after all, ask the user, then run: ${command(row)}`);
  return { count, text: `${count} ${shown.join(' | ')}${left.length > shown.length ? ` | and ${left.length - shown.length} more` : ''}` };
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
