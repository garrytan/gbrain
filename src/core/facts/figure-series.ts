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
  valid_from?: Date | string | null; created_at?: Date | string | null; id?: number | string | null; row_num?: number | string | null; source_markdown_slug?: string | null }

/** A reading worked out once. `figure` is its metric, unit and period ($50K a month and $600K a year are two figures), null when it states none. */
interface Point { figure: string | null; value: number | null; at: number; dated: boolean; page: string; row: number | null; id: number | null }

function pointOf(r: Reading): Point {
  const claim = storedClaim(r);
  return { figure: claim && JSON.stringify([metricKey(claim.claim_metric), claim.claim_unit, claim.claim_period && periodKey(claim.claim_period)]), value: claim && claim.claim_value,
    at: new Date(r.valid_from ?? r.created_at ?? Date.now()).getTime(), dated: !!r.valid_from, page: r.source_markdown_slug ?? '', row: r.row_num == null ? null : Number(r.row_num), id: r.id == null ? null : Number(r.id) };
}

/** Whether `a` comes before `b`: by their dates; rows of one facts table of which one has no date, by their place in it, because rows are added at its end; rows saved at one moment, in the order they were saved. A claim told now without a date comes last (`id` Infinity). */
const before = (a: Point, b: Point): boolean => {
  if (!(a.dated && b.dated) && a.row !== null && b.row !== null && a.page === b.page) return a.row < b.row;
  return a.at < b.at || a.at === b.at && a.id !== null && b.id !== null && a.id < b.id;
};

/**
 * Readings to ask whether the figure both `saved` and `next` state held another value between the two. Each one is worked out
 * once, and the ones listed just before `next` are asked first: a table of years of readings is asked about every pair.
 */
export class ReadingSeries {
  private readonly points = new Map<Reading, Point>();
  private readonly figures = new Map<string, Point[]>();
  private readonly places = new Map<Point, number>();
  constructor(readings: readonly Reading[]) { for (const r of readings) this.add(r); }

  add(r: Reading): void {
    const point = this.point(r);
    if (point.figure === null) return;
    const figure = this.figures.get(point.figure) ?? [];
    this.places.set(point, figure.length);
    figure.push(point);
    this.figures.set(point.figure, figure);
  }

  private point(r: Reading): Point {
    const point = this.points.get(r) ?? pointOf(r);
    this.points.set(r, point);
    return point;
  }

  movedBetween(saved: Reading, next: Reading): boolean {
    const a = this.point(saved), b = this.point(next);
    if (a.figure === null || a.figure !== b.figure || a.value !== b.value) return false;
    const [from, to] = before(b, a) ? [b, a] : [a, b];
    const figure = this.figures.get(a.figure) ?? [], start = this.places.get(b) ?? figure.length;
    for (let n = 1; n <= figure.length; n++) {
      const r = figure[(start - n + figure.length) % figure.length]!;
      if (r.value !== a.value && before(from, r) && before(r, to)) return true;
    }
    return false;
  }
}

/**
 * `copies` without the earlier readings of a figure that held another value since. Only what the writer may see counts as
 * that other value: for one who reads no private pages (`excludePrivate`), a private reading never decides. A `next` without a date is no later
 * reading: nobody knows when an undated note was written, and it may be read again. `undated`: the words of a claim saved without a date;
 * the same words with another value are then another reading of one moment, not a later one.
 */
export async function withoutEarlierReadings<T extends Reading>(engine: BrainEngine, where: { sourceId: string; entity: string | null; excludePrivate: boolean; page?: string; seen?: string; undated?: string },
  next: Reading | null | undefined, copies: readonly T[]): Promise<T[]> {
  if (!next?.valid_from || next.claim_value == null || !copies.some(copy => pointOf(copy).figure === pointOf(next).figure)) return [...copies];
  const readings = await engine.executeRaw<Reading>(`SELECT claim_metric,claim_value,claim_unit,claim_period,valid_from,created_at,id,row_num,source_markdown_slug FROM facts
    WHERE source_id=$1 AND entity_slug IS NOT DISTINCT FROM $2 AND visibility=ANY($3::text[]) AND claim_value IS NOT NULL AND expired_at IS NULL AND ($5::text IS NULL OR fact<>$5)
      AND ${where.page ? 'source_markdown_slug=$4' : `($4::text IS NULL AND NOT ${onOwnedMemoryPageSql('facts')})`}
      AND ${projectionEligibleSql('facts', 'facts', undefined)}${where.seen ?? ''}`,
    [where.sourceId, where.entity, where.excludePrivate ? ['world'] : ['world', 'private'], where.page ?? null, where.undated ?? null]);
  const series = new ReadingSeries(readings);
  return copies.filter(copy => !series.movedBetween(copy, next));
}

/**
 * Rows of `slug`'s facts table that were left out of the index as repeats and are saved now (`ids`) get a save time that fits their
 * place in the table, not the moment of this run: an old figure would be the latest one otherwise. Each goes behind the rows above
 * it that state the same figure as of the same moment. Nothing below it says that it is older, and then it is as old as the
 * page text it stands in: the stored page's, or that of the text a write replaces (`stood`, with the rows that text held). Rows saved at one moment are a microsecond apart afterwards.
 */
export async function placeReturnedReadings(tx: BrainEngine, sourceId: string, slug: string, ids: readonly number[], stood?: { rows: readonly number[]; at: Date }): Promise<void> {
  if (!ids.length) return;
  const figure = 'entity_slug, metric, valid_from';
  await tx.executeRaw(`WITH stored AS MATERIALIZED (
      SELECT id, row_num, entity_slug, lower(claim_metric) AS metric, valid_from, created_at,
        id = ANY($3::bigint[]) AND ($5::int[] IS NULL OR row_num = ANY($5::int[])) AND row_number() OVER (PARTITION BY entity_slug, fact ORDER BY row_num) > 1 AS returned
      FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND row_num IS NOT NULL AND expired_at IS NULL AND claim_metric IS NOT NULL AND claim_value IS NOT NULL),
    around AS (SELECT *, max(created_at) FILTER (WHERE NOT returned) OVER (PARTITION BY ${figure} ORDER BY row_num) AS above,
        min(created_at) FILTER (WHERE NOT returned) OVER (PARTITION BY ${figure} ORDER BY row_num DESC) AS below FROM stored),
    placed AS (SELECT *, CASE WHEN NOT returned THEN created_at WHEN below IS NOT NULL THEN COALESCE(above, below)
        ELSE GREATEST(above, LEAST(created_at, COALESCE($4::timestamptz, (SELECT p.updated_at FROM pages p WHERE p.source_id=$1 AND p.slug=$2)))) END AS at FROM around),
    apart AS (SELECT id, at + (row_number() OVER (PARTITION BY ${figure}, at ORDER BY row_num) - 1) * interval '1 microsecond' AS at,
        bool_or(returned AND at<>created_at) OVER (PARTITION BY ${figure}, at) AS touched FROM placed)
    UPDATE facts f SET created_at=a.at FROM apart a WHERE f.id=a.id AND a.touched AND f.created_at IS DISTINCT FROM a.at`, [sourceId, slug, [...ids], stood?.at.toISOString() ?? null, stood ? [...stood.rows] : null]);
}
