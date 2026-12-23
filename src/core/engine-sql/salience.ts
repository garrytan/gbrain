/**
 * Salience, anomaly detection and enrich candidates: one SQL implementation
 * for both engines (refactor wave 1, W1-core C10). The statement text is
 * PostgresEngine's master text (SQL-text golden `sql-text/salience.json`);
 * PGLite runs the same statements. Every read was unscoped on master
 * (EO4 inventory), so reads take `LegacyUnscopedRead`.
 */
import { pageHasMarkedTakeSql, rederiveHiddenSql } from '../eligibility/sql.ts';
import { pageReadFilter } from '../search/read-policy-sql.ts';
import { clampSearchLimit } from '../engine.ts';
import type {
  SalienceOpts, SalienceResult, AnomaliesOpts, AnomalyResult,
  EmotionalWeightInputRow, EmotionalWeightWriteRow,
  EnrichCandidatesOpts, EnrichCandidate,
} from '../types.ts';
import { ENRICH_ORDER_SQL } from '../types.ts';
import {
  resolveRecencyDecayMap,
  DEFAULT_FALLBACK,
} from '../search/recency-decay.ts';
import { buildRecencyComponentSql } from '../search/sql-ranking.ts';
import { computeAnomaliesFromBuckets } from '../cycle/anomaly.ts';
import type { SqlExecutor } from './executor.ts';
import type { LegacyUnscopedRead } from './brands.ts';
import { sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
import { rankingLinkSql } from '../link-ranking-policy.ts';

export async function batchLoadEmotionalInputs(exec: LegacyUnscopedRead, slugs?: string[]): Promise<EmotionalWeightInputRow[]> {
    // Two CTEs avoid the N×M cartesian product (codex C4#4): a page with N tags
    // and M takes joined directly would emit N×M rows and corrupt aggregates.
    // Per-table aggregation keeps each table's grouping correct.
    const rows = slugs
      ? (await exec.run(sqlFragment`
          WITH page_tags AS (
            SELECT page_id, array_agg(DISTINCT tag) AS tags
              FROM tags GROUP BY page_id
          ),
          page_takes AS (
            SELECT t.page_id, json_agg(json_build_object(
                     'holder', t.holder, 'weight', t.weight, 'kind', t.kind, 'active', t.active
                   )) AS takes
              FROM takes t WHERE t.active = TRUE AND ${trustedSql(rederiveHiddenSql('takes', 't'))} GROUP BY t.page_id
          )
          SELECT p.slug, p.source_id,
                 COALESCE(pt.tags, ARRAY[]::text[]) AS tags,
                 COALESCE(pk.takes, '[]'::json) AS takes
            FROM pages p
            LEFT JOIN page_tags pt  ON pt.page_id = p.id
            LEFT JOIN page_takes pk ON pk.page_id = p.id
           WHERE p.slug = ANY(${slugs}::text[])
        `)).rows
      : (await exec.run(sqlFragment`
          WITH page_tags AS (
            SELECT page_id, array_agg(DISTINCT tag) AS tags
              FROM tags GROUP BY page_id
          ),
          page_takes AS (
            SELECT t.page_id, json_agg(json_build_object(
                     'holder', t.holder, 'weight', t.weight, 'kind', t.kind, 'active', t.active
                   )) AS takes
              FROM takes t WHERE t.active = TRUE AND ${trustedSql(rederiveHiddenSql('takes', 't'))} GROUP BY t.page_id
          )
          SELECT p.slug, p.source_id,
                 COALESCE(pt.tags, ARRAY[]::text[]) AS tags,
                 COALESCE(pk.takes, '[]'::json) AS takes
            FROM pages p
            LEFT JOIN page_tags pt  ON pt.page_id = p.id
            LEFT JOIN page_takes pk ON pk.page_id = p.id
        `)).rows;
    return rows.map((r: Record<string, unknown>) => ({
      slug: String(r.slug),
      source_id: String(r.source_id),
      tags: (r.tags as string[]) ?? [],
      takes: (r.takes as EmotionalWeightInputRow['takes']) ?? [],
    }));
  }

export async function setEmotionalWeightBatch(exec: SqlExecutor, rows: EmotionalWeightWriteRow[]): Promise<number> {
    if (rows.length === 0) return 0;
    const slugs = rows.map(r => r.slug);
    const sourceIds = rows.map(r => r.source_id);
    const weights = rows.map(r => r.weight);
    // Composite-keyed UPDATE FROM unnest (codex C4#3): pages.slug is unique
    // only within a source, so a slug-only join would fan out across sources.
    //
    // Only rows whose emotional_weight actually changes are rewritten (#4797):
    // a same-value row is skipped entirely — no new tuple version, no per-row
    // BEFORE UPDATE trigger fan-out (generation bump + search_vector), not
    // counted in the return value. Every rewritten row bumps
    // salience_touched_at to NOW() so the salience query window
    // (GREATEST(updated_at, salience_touched_at) >= boundary) surfaces a
    // previously calm page that just became salient without a content edit.
    const result = (await exec.run(sqlFragment`
      UPDATE pages
         SET emotional_weight = u.weight,
             salience_touched_at = now()
        FROM unnest(${slugs}::text[], ${sourceIds}::text[], ${weights}::real[])
          AS u(slug, source_id, weight)
       WHERE pages.slug = u.slug AND pages.source_id = u.source_id
         AND pages.emotional_weight IS DISTINCT FROM u.weight
      RETURNING 1
    `)).rows;
    return result.length;
  }

export async function getRecentSalience(exec: LegacyUnscopedRead, opts: SalienceOpts): Promise<SalienceResult[]> {
    const days = Math.max(0, opts.days ?? 14);
    const limit = clampSearchLimit(opts.limit, 20, 100);
    const slugPrefix = opts.slugPrefix;
    // Compute the boundary in JS so the SQL is identical across engines (eng review D5).
    const boundaryIso = new Date(Date.now() - days * 86400000).toISOString();
    // Escape LIKE meta for the optional prefix match.
    const prefixCondition = slugPrefix && opts.slugPrefixAlso?.length
      ? sqlFragment`AND p.slug LIKE ANY(${[slugPrefix, ...opts.slugPrefixAlso].map(prefix => prefix.replace(/[\\%_]/g, (c) => '\\' + c) + '%')}::text[])`
      : slugPrefix
      ? sqlFragment`AND p.slug LIKE ${slugPrefix.replace(/[\\%_]/g, (c) => '\\' + c) + '%'} ESCAPE '\\'`
      : sqlFragment``;
    // TIM-37: exclude briefing pages from their own Brain Pulse. The cron
    // briefing writes to 90_Briefings/, gets re-ingested, and would otherwise
    // top tomorrow's salience as pure self-reference. Suppress unless the
    // caller explicitly asked for the briefings/ prefix.
    const excludeBriefings = !(slugPrefix && slugPrefix.startsWith('briefings'))
      ? sqlFragment`AND p.slug NOT LIKE 'briefings/%'`
      : sqlFragment``;
    // Source scope: array wins over scalar (canonical precedence). Parity with
    // pglite-engine.getRecentSalience() and listEnrichCandidates().
    const sourceCondition = opts.sourceIds && opts.sourceIds.length > 0
      ? sqlFragment`AND p.source_id = ANY(${opts.sourceIds}::text[])`
      : opts.sourceId
        ? sqlFragment`AND p.source_id = ${opts.sourceId}`
        : sqlFragment``;
    // v0.29.1: third score term via buildRecencyComponentSql. Default
    // 'flat' = v0.29.0 behavior (1 / (1 + days_old)). 'on' opts into the
    // per-prefix decay map (concepts/ evergreen, daily/ aggressive, etc.).
    const recencyBias = opts.recency_bias ?? 'flat';
    const recencySql = recencyBias === 'on'
      ? buildRecencyComponentSql({
        slugColumn: 'p.slug',
        dateExpr: 'COALESCE(p.effective_date, p.updated_at)',
        decayMap: resolveRecencyDecayMap(),
        fallback: DEFAULT_FALLBACK,
      })
      : buildRecencyComponentSql({
        slugColumn: 'p.slug',
        dateExpr: 'p.updated_at',
        decayMap: {},
        fallback: { halflifeDays: 1, coefficient: 1.0 },
      });
    const restricted = opts.takesHoldersAllowList !== undefined;
    const hasMarkedTake = pageHasMarkedTakeSql('p');
    const emotionalSql = restricted ? '0' : `CASE WHEN ${hasMarkedTake} THEN 0 ELSE p.emotional_weight END`;
    const touchedSql = restricted
      ? 'p.updated_at'
      : `CASE WHEN ${hasMarkedTake} THEN p.updated_at ELSE GREATEST(p.updated_at, COALESCE(p.salience_touched_at, p.updated_at)) END`;
    const holderCondition = restricted ? sqlFragment`AND t.holder = ANY(${opts.takesHoldersAllowList!}::text[])` : sqlFragment``;
    // Scope is already bound above; use the shared live/privacy predicate
    // before ranking and LIMIT, including for holder-unrestricted callers.
    const readCondition = trustedSql(`AND ${pageReadFilter('p', { excludePrivate: opts.excludePrivate }, [], true)}`);
    // Score ties sort by source_id, then slug, so the order never depends on heap order.
    const rows = (await exec.run(sqlFragment`
      SELECT p.slug, p.source_id, p.title, p.type, p.updated_at, ${trustedSql(emotionalSql)} AS emotional_weight,
             COUNT(DISTINCT t.id) AS take_count,
             COALESCE(AVG(t.weight), 0) AS take_avg_weight,
             (${trustedSql(emotionalSql)} * 5)
               + ln(1 + COUNT(DISTINCT t.id))
               + ${trustedSql(recencySql)}
               AS score
        FROM pages p
        LEFT JOIN takes t ON t.page_id = p.id AND t.active = TRUE AND ${trustedSql(rederiveHiddenSql('takes', 't'))} ${holderCondition}
       WHERE ${trustedSql(touchedSql)} >= ${boundaryIso}::timestamptz
         ${prefixCondition}
         ${excludeBriefings}
         ${sourceCondition} ${readCondition}
       GROUP BY p.id
       ORDER BY score DESC, p.source_id ASC, p.slug ASC
       LIMIT ${limit}
    `)).rows;
    return rows.map((r: Record<string, unknown>) => ({
      slug: String(r.slug),
      source_id: String(r.source_id),
      title: String(r.title ?? ''),
      type: r.type as SalienceResult['type'],
      updated_at: r.updated_at as Date,
      emotional_weight: Number(r.emotional_weight ?? 0),
      take_count: Number(r.take_count ?? 0),
      take_avg_weight: Number(r.take_avg_weight ?? 0),
      score: Number(r.score ?? 0),
    }));
  }

export async function listEnrichCandidates(exec: LegacyUnscopedRead, opts: EnrichCandidatesOpts): Promise<EnrichCandidate[]> {
    // v0.41.39 (issue #1700). Empty types → no rows (no SQL).
    if (!opts.types || opts.types.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 5000));
    const threshold = Math.max(0, opts.thinThreshold);

    // Source scope: array wins over scalar (canonical precedence).
    const sourceCondition = opts.sourceIds && opts.sourceIds.length > 0
      ? sqlFragment`AND p.source_id = ANY(${opts.sourceIds}::text[])`
      : opts.sourceId
        ? sqlFragment`AND p.source_id = ${opts.sourceId}`
        : sqlFragment``;

    // Re-enrich recency guard. enriched_at is written as toISOString() so a
    // lexical text comparison is correct AND can't throw on a malformed value
    // (a ::timestamptz cast would). Pages never enriched (NULL) are eligible.
    const reenrichMs = opts.reenrichAfterMs ?? 0;
    const recencyCondition = reenrichMs > 0
      ? sqlFragment`AND NOT (
            p.frontmatter ->> 'enriched_at' IS NOT NULL
            AND p.frontmatter ->> 'enriched_at' > ${new Date(Date.now() - reenrichMs).toISOString()}
          )`
      : sqlFragment``;

    // Exclude dream/synthesize-generated pages (reflections, originals, cycle
    // logs carrying frontmatter dream_generated:true). enrich develops ENTITY
    // stubs; running it on a generated essay/log creates circular self-citation
    // and drops the H1. IS DISTINCT FROM 'true' keeps NULL/'false' rows.
    const dreamCondition = sqlFragment`AND (p.frontmatter ->> 'dream_generated') IS DISTINCT FROM 'true'`;
    const pageCondition = opts.excludeContactIdKey
      ? sqlFragment`${dreamCondition} AND jsonb_typeof(p.frontmatter -> ${opts.excludeContactIdKey}::text) IS DISTINCT FROM 'string'`
      : dreamCondition;

    // Whitelisted ORDER BY (no injection — enum maps to a literal fragment).
    const orderKey = ENRICH_ORDER_SQL[opts.order] ? opts.order : 'inbound-links';
    const orderBy = trustedSql(ENRICH_ORDER_SQL[orderKey]);
    // #9895: a stub is thin by its developed body; a growing attribution timeline must not make it ineligible.
    const bodyLen = trustedSql('char_length(p.compiled_truth)');
    if (orderKey === 'owner-contact') {
      return listOwnerContactCandidates(exec, { limit, threshold, bodyLen, sourceCondition, recencyCondition, pageCondition, orderBy, types: opts.types, ownerSlug: opts.ownerSlug, ownerSourceId: opts.ownerSourceId });
    }

    const rows = (await exec.run(sqlFragment`
      SELECT
        p.slug,
        p.source_id,
        p.title,
        p.type,
        ${bodyLen} AS body_len,
        COALESCE((
          SELECT COUNT(*)
            FROM links l
           WHERE l.to_page_id = p.id
             AND l.link_source IS DISTINCT FROM 'mentions'
             AND ${trustedSql(rankingLinkSql('l'))}
        ), 0)::int AS inbound_count
      FROM pages p
      WHERE p.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'p'))}
        AND p.type = ANY(${opts.types}::text[])
        AND ${bodyLen} < ${threshold}
        ${sourceCondition}
        ${recencyCondition}
        ${pageCondition}
      ORDER BY ${orderBy}
      LIMIT ${limit}
    `)).rows;
    return rows.map((r: Record<string, unknown>) => ({
      slug: String(r.slug),
      source_id: String(r.source_id),
      title: String(r.title ?? ''),
      type: r.type as EnrichCandidate['type'],
      body_len: Number(r.body_len ?? 0),
      inbound_count: Number(r.inbound_count ?? 0),
    }));
  }

/** Page types that record the owner talking to someone: meetings, chats, email threads and chronicle events. */
export const OWNER_CONTACT_EVIDENCE_TYPES = ['meeting', 'conversation', 'email', 'event'] as const;
/** Evidence older than this many days counts for nothing; newer evidence counts linearly more, up to 1 for today. */
export const OWNER_CONTACT_WINDOW_DAYS = 90;

/**
 * The `owner-contact` order, in one statement of aggregated CTEs (no subquery
 * per candidate). contact_score = sum of recency weights of evidence pages
 * (OWNER_CONTACT_EVIDENCE_TYPES dated in the window, by
 * COALESCE(effective_date, updated_at) so pages_coalesce_date_idx serves the
 * filter) that link to or mention the candidate, plus its open loops, plus 1
 * when it is linked to or from the owner's page, divided by
 * 1 + body_len / thin threshold, so a fuller page ranks lower. Ties fall back
 * to the inbound-link count.
 */
async function listOwnerContactCandidates(exec: LegacyUnscopedRead, o: {
  limit: number; threshold: number; bodyLen: ReturnType<typeof trustedSql>; types: string[]; ownerSlug?: string; ownerSourceId?: string;
  sourceCondition: SqlFragment; recencyCondition: SqlFragment; pageCondition: SqlFragment; orderBy: ReturnType<typeof trustedSql>;
}): Promise<EnrichCandidate[]> {
    const now = Date.now();
    const windowSeconds = OWNER_CONTACT_WINDOW_DAYS * 86_400;
    const nowIso = new Date(now).toISOString();
    const cutoffIso = new Date(now - windowSeconds * 1000).toISOString();
    const ownerPage = o.ownerSlug && o.ownerSourceId
      ? sqlFragment`SELECT op.id FROM pages op WHERE op.slug = ${o.ownerSlug} AND op.source_id = ${o.ownerSourceId} AND op.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'op'))}`
      : sqlFragment`SELECT NULL::int AS id WHERE FALSE`;
    const ranking = trustedSql(rankingLinkSql('l'));
    const rows = (await exec.run(sqlFragment`
      WITH cand AS (
        SELECT p.id, p.slug, p.source_id, p.title, p.type,
               ${o.bodyLen} AS body_len
          FROM pages p
         WHERE p.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'p'))}
           AND p.type = ANY(${o.types}::text[])
           AND ${o.bodyLen} < ${o.threshold}
           ${o.sourceCondition}
           ${o.recencyCondition}
           ${o.pageCondition}
      ),
      inbound AS (
        SELECT l.to_page_id AS page_id, COUNT(*) AS n
          FROM links l JOIN cand c ON c.id = l.to_page_id
         WHERE l.link_source IS DISTINCT FROM 'mentions' AND ${ranking}
         GROUP BY l.to_page_id
      ),
      recent AS (
        SELECT r.id,
               LEAST(1, GREATEST(0, 1 - EXTRACT(EPOCH FROM (${nowIso}::timestamptz - COALESCE(r.effective_date, r.updated_at)))::float8 / ${windowSeconds}::float8)) AS w
          FROM pages r
         WHERE r.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'r'))}
           AND r.type = ANY(${[...OWNER_CONTACT_EVIDENCE_TYPES]}::text[])
           AND COALESCE(r.effective_date, r.updated_at) >= ${cutoffIso}::timestamptz
      ),
      touches AS (
        SELECT DISTINCT l.from_page_id, l.to_page_id
          FROM links l JOIN recent r ON r.id = l.from_page_id JOIN cand c ON c.id = l.to_page_id
         WHERE ${ranking}
      ),
      evidence AS (
        SELECT t.to_page_id AS page_id, SUM(r.w) AS w
          FROM touches t JOIN recent r ON r.id = t.from_page_id
         GROUP BY t.to_page_id
      ),
      loops AS (
        SELECT c.id AS page_id, COUNT(*) AS n
          FROM open_loops ol JOIN cand c ON c.source_id = ol.source_id AND c.slug = ol.counterparty_slug
         WHERE ol.status = 'open'
         GROUP BY c.id
      ),
      owner_page AS (${ownerPage}),
      hop AS (
        SELECT l.to_page_id AS page_id FROM links l JOIN owner_page op ON op.id = l.from_page_id
        UNION
        SELECT l.from_page_id AS page_id FROM links l JOIN owner_page op ON op.id = l.to_page_id
      )
      SELECT p.slug, p.source_id, p.title, p.type, p.body_len,
             COALESCE(i.n, 0)::int AS inbound_count,
             ((COALESCE(e.w, 0) + COALESCE(lp.n, 0) + CASE WHEN h.page_id IS NULL THEN 0 ELSE 1 END)
               / (1 + p.body_len::float8 / ${Math.max(1, o.threshold)}::float8))::float8 AS contact_score
        FROM cand p
        LEFT JOIN inbound i ON i.page_id = p.id
        LEFT JOIN evidence e ON e.page_id = p.id
        LEFT JOIN loops lp ON lp.page_id = p.id
        LEFT JOIN hop h ON h.page_id = p.id
       ORDER BY ${o.orderBy}
       LIMIT ${o.limit}
    `)).rows;
    return rows.map((r: Record<string, unknown>) => ({
      slug: String(r.slug),
      source_id: String(r.source_id),
      title: String(r.title ?? ''),
      type: r.type as EnrichCandidate['type'],
      body_len: Number(r.body_len ?? 0),
      inbound_count: Number(r.inbound_count ?? 0),
      contact_score: Number(r.contact_score ?? 0),
    }));
  }

export async function findAnomalies(exec: LegacyUnscopedRead, opts: AnomaliesOpts): Promise<AnomalyResult[]> {
    const sigma = opts.sigma ?? 3.0;
    const lookbackDays = Math.max(1, opts.lookback_days ?? 30);
    // Boundaries: today's window is [since, since+1day); baseline is [since-lookback, since).
    const sinceIso = (opts.since ?? new Date().toISOString().slice(0, 10)); // YYYY-MM-DD
    const sinceDate = new Date(sinceIso + 'T00:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(sinceIso) || Number.isNaN(sinceDate.getTime()) || sinceDate.toISOString().slice(0, 10) !== sinceIso) {
      throw new RangeError('Invalid Date');
    }
    const sinceEnd = new Date(sinceDate.getTime() + 86400000);
    const baselineStart = new Date(sinceDate.getTime() - lookbackDays * 86400000);
    const sinceStartIso = sinceDate.toISOString();
    const sinceEndIso = sinceEnd.toISOString();
    const baselineStartIso = baselineStart.toISOString();

    // Source scope (array wins over scalar). Applied to the baseline AND today
    // windows so the anomaly math stays self-consistent. Parity with
    // pglite-engine.findAnomalies().
    const sourceCondition = opts.sourceIds && opts.sourceIds.length > 0
      ? sqlFragment`AND p.source_id = ANY(${opts.sourceIds}::text[])`
      : opts.sourceId
        ? sqlFragment`AND p.source_id = ${opts.sourceId}`
        : sqlFragment``;

    // Baseline keys, baseline counts and current counts must share visibility.
    const readCondition = trustedSql(`AND ${pageReadFilter('p', { excludePrivate: opts.excludePrivate }, [], true)}`);

    // Tag cohort baseline with day densification + zero-fill (codex C4#6).
    const tagBaseline = (await exec.run(sqlFragment`
      WITH days AS (
        SELECT day::date FROM generate_series(
          ${baselineStartIso}::date::timestamp,
          (${sinceStartIso}::date - 1)::timestamp,
          '1 day'::interval
        ) AS day
      ),
      cohort_keys AS (
        SELECT DISTINCT t.tag FROM tags t JOIN pages p ON p.id = t.page_id
         WHERE p.updated_at >= ${baselineStartIso}::timestamptz
           AND p.updated_at <  ${sinceStartIso}::timestamptz
           ${sourceCondition} ${readCondition}
      ),
      touched AS (
        SELECT t.tag,
               (p.updated_at AT TIME ZONE 'UTC')::date AS day,
               COUNT(DISTINCT p.id) AS cnt
          FROM tags t JOIN pages p ON p.id = t.page_id
         WHERE p.updated_at >= ${baselineStartIso}::timestamptz
           AND p.updated_at <  ${sinceStartIso}::timestamptz
           ${sourceCondition} ${readCondition}
         GROUP BY 1, 2
      )
      SELECT cd.tag AS cohort_value, d.day::text AS day, COALESCE(t.cnt, 0)::int AS count
        FROM cohort_keys cd CROSS JOIN days d
        LEFT JOIN touched t ON t.tag = cd.tag AND t.day = d.day
    `)).rows;

    const typeBaseline = (await exec.run(sqlFragment`
      WITH days AS (
        SELECT day::date FROM generate_series(
          ${baselineStartIso}::date::timestamp,
          (${sinceStartIso}::date - 1)::timestamp,
          '1 day'::interval
        ) AS day
      ),
      cohort_keys AS (
        SELECT DISTINCT p.type FROM pages p
         WHERE p.updated_at >= ${baselineStartIso}::timestamptz
           AND p.updated_at <  ${sinceStartIso}::timestamptz
           ${sourceCondition} ${readCondition}
      ),
      touched AS (
        SELECT p.type,
               (p.updated_at AT TIME ZONE 'UTC')::date AS day,
               COUNT(DISTINCT p.id) AS cnt
          FROM pages p
         WHERE p.updated_at >= ${baselineStartIso}::timestamptz
           AND p.updated_at <  ${sinceStartIso}::timestamptz
           ${sourceCondition} ${readCondition}
         GROUP BY 1, 2
      )
      SELECT cd.type AS cohort_value, d.day::text AS day, COALESCE(t.cnt, 0)::int AS count
        FROM cohort_keys cd CROSS JOIN days d
        LEFT JOIN touched t ON t.type = cd.type AND t.day = d.day
    `)).rows;

    // Today's window — current counts + slugs per cohort.
    const tagToday = (await exec.run(sqlFragment`
      SELECT t.tag AS cohort_value,
             COUNT(DISTINCT p.id)::int AS count,
             array_agg(DISTINCT p.slug) AS slugs
        FROM tags t JOIN pages p ON p.id = t.page_id
       WHERE p.updated_at >= ${sinceStartIso}::timestamptz
         AND p.updated_at <  ${sinceEndIso}::timestamptz
         ${sourceCondition} ${readCondition}
       GROUP BY 1
    `)).rows;
    const typeToday = (await exec.run(sqlFragment`
      SELECT p.type AS cohort_value,
             COUNT(DISTINCT p.id)::int AS count,
             array_agg(DISTINCT p.slug) AS slugs
        FROM pages p
       WHERE p.updated_at >= ${sinceStartIso}::timestamptz
         AND p.updated_at <  ${sinceEndIso}::timestamptz
         ${sourceCondition} ${readCondition}
       GROUP BY 1
    `)).rows;

    const baseline = [
      ...tagBaseline.map((r: Record<string, unknown>) => ({
        cohort_kind: 'tag' as const,
        cohort_value: String(r.cohort_value),
        day: String(r.day),
        count: Number(r.count),
      })),
      ...typeBaseline.map((r: Record<string, unknown>) => ({
        cohort_kind: 'type' as const,
        cohort_value: String(r.cohort_value),
        day: String(r.day),
        count: Number(r.count),
      })),
    ];
    const today = [
      ...tagToday.map((r: Record<string, unknown>) => ({
        cohort_kind: 'tag' as const,
        cohort_value: String(r.cohort_value),
        count: Number(r.count),
        page_slugs: (r.slugs as string[]) ?? [],
      })),
      ...typeToday.map((r: Record<string, unknown>) => ({
        cohort_kind: 'type' as const,
        cohort_value: String(r.cohort_value),
        count: Number(r.count),
        page_slugs: (r.slugs as string[]) ?? [],
      })),
    ];

    return computeAnomaliesFromBuckets(baseline, today, sigma);
  }
