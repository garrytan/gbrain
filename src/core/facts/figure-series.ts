/**
 * #13840: a figure that returns to an earlier value is told in the same words: $50K in January, $40K in February, $50K in
 * March. The March reading is a new point of the series, not a copy of the January one, because the figure held another
 * value in between. A figure only repeated, with no other value between the two, stays one fact however often it is said.
 */
import type { BrainEngine } from '../engine.ts';
import { onOwnedMemoryPageSql } from '../access/member-facts.ts';
import { projectionEligibleSql } from '../eligibility/sql.ts';
import { metricKey, periodKey, storedClaim } from './typed-claim.ts';

/** A fact that may state a figure, and the moment it is as of: its date, else when it was saved, else now. */
export interface Reading { claim_metric?: string | null; claim_value?: number | string | null; claim_unit?: string | null; claim_period?: string | null;
  valid_from?: Date | string | null; created_at?: Date | string | null; id?: number | string | null; row_num?: number | string | null; source_markdown_slug?: string | null; source_session?: string | null }

const asOf = (r: Reading): number => new Date(r.valid_from ?? r.created_at ?? Date.now()).getTime();

/** The value of the figure `r` states when it is the one `of` states (same metric, unit and period), else null: $50K a month and $600K a year are two figures. */
function valueOf(of: Reading, r: Reading): number | null {
  const a = storedClaim(of), b = storedClaim(r);
  return a && b && metricKey(a.claim_metric) === metricKey(b.claim_metric) && a.claim_unit === b.claim_unit
    && (a.claim_period && periodKey(a.claim_period)) === (b.claim_period && periodKey(b.claim_period)) ? b.claim_value : null;
}

/** Whether `next` states another value of the figure `saved` states. */
const otherValue = (saved: Reading, next: Reading): boolean => {
  const value = valueOf(saved, next), was = valueOf(saved, saved);
  return value !== null && was !== null && value !== was;
};

/** Whether `a` comes before `b`: by their dates; rows of one facts table of which one has no date, by their place in it, because rows are added at its end; rows saved at one moment, in the order they were saved. A claim told now without a date comes last (`id` Infinity). */
const before = (a: Reading, b: Reading): boolean => {
  if (!(a.valid_from && b.valid_from) && a.row_num != null && b.row_num != null && (a.source_markdown_slug ?? '') === (b.source_markdown_slug ?? '')) return Number(a.row_num) < Number(b.row_num);
  return asOf(a) < asOf(b) || asOf(a) === asOf(b) && a.id != null && b.id != null && Number(a.id) < Number(b.id);
};

/** Whether the figure both `saved` and `next` state held another value between the two, in `readings`. */
export function movedBetween(saved: Reading, next: Reading, readings: readonly Reading[]): boolean {
  if (valueOf(saved, next) === null || otherValue(saved, next)) return false;
  const [from, to] = before(next, saved) ? [next, saved] : [saved, next];
  return readings.some(r => before(from, r) && before(r, to) && otherValue(saved, r));
}

/**
 * `copies` without the earlier readings of a figure that held another value since. Only what the writer may see counts as
 * that other value: for one who reads no private pages (`excludePrivate`), a private reading never decides. A `next` without a date is as of now, but no later
 * reading than a copy from the same note or chat, which is being read again. `undated`: the words of a claim saved without a date;
 * the same words with another value are then another reading of one moment, not a later one.
 */
export async function withoutEarlierReadings<T extends Reading>(engine: BrainEngine, where: { sourceId: string; entity: string | null; excludePrivate: boolean; page?: string; seen?: string; undated?: string },
  next: Reading | null | undefined, copies: readonly T[]): Promise<T[]> {
  if (!next || next.claim_value == null || !copies.some(copy => valueOf(copy, next) !== null)) return [...copies];
  const readings = await engine.executeRaw<Reading>(`SELECT claim_metric,claim_value,claim_unit,claim_period,valid_from,created_at,id,row_num,source_markdown_slug FROM facts
    WHERE source_id=$1 AND entity_slug IS NOT DISTINCT FROM $2 AND visibility=ANY($3::text[]) AND claim_value IS NOT NULL AND expired_at IS NULL AND ($5::text IS NULL OR fact<>$5)
      AND ${where.page ? 'source_markdown_slug=$4' : `($4::text IS NULL AND NOT ${onOwnedMemoryPageSql('facts')})`}
      AND ${projectionEligibleSql('facts', 'facts', undefined)}${where.seen ?? ''}`,
    [where.sourceId, where.entity, where.excludePrivate ? ['world'] : ['world', 'private'], where.page ?? null, where.undated ?? null]);
  const readAgain = (copy: Reading) => !next.valid_from && copy.source_session != null && copy.source_session === next.source_session;
  return copies.filter(copy => readAgain(copy) || !movedBetween(copy, next, readings));
}
