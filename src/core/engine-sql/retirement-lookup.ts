/**
 * Static SQL helpers for batched retirement-chain resolution, retired-contributor
 * email checks, and known-retired attendance dead-end detection.
 */
import type { BrainEngine } from '../engine.ts';
import { MAX_RETIREMENT_HOPS, redirectSlug, retiredPageSql } from '../entities/retirement.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';

export interface LiveSlugBatchResult {
  live: string[];
  hasDeadEnd: boolean;
  deadEnds: string[];
}

const TARGET_EXPR_SQL = "COALESCE(NULLIF(btrim(p.frontmatter->>'superseded_by', E' \\t\\r\\n\\v\\f'), ''), NULLIF(btrim(p.frontmatter->>'merged_into', E' \\t\\r\\n\\v\\f'), ''))";

const NORMALIZED_TARGET_SQL = "regexp_replace(regexp_replace(btrim(split_part(regexp_replace(regexp_replace("
  + "COALESCE(NULLIF(btrim(p.frontmatter->>'superseded_by', E' \\t\\r\\n\\v\\f'), ''), NULLIF(btrim(p.frontmatter->>'merged_into', E' \\t\\r\\n\\v\\f'), ''), ''),"
  + " '^\\[\\[', ''), '\\]\\]$', ''), '|', 1), E' \\t\\r\\n\\v\\f'), '\\.md$', '', 'i'), '^/+', '')";

const EMAIL_ARRAY_SQL = "CASE WHEN jsonb_typeof(p.frontmatter->'email')='array' THEN p.frontmatter->'email' WHEN jsonb_typeof(p.frontmatter->'email')='string' THEN jsonb_build_array(p.frontmatter->>'email') ELSE '[]'::jsonb END";
const EMAILS_ARRAY_SQL = "CASE WHEN jsonb_typeof(p.frontmatter->'emails')='array' THEN p.frontmatter->'emails' WHEN jsonb_typeof(p.frontmatter->'emails')='string' THEN jsonb_build_array(p.frontmatter->>'emails') ELSE '[]'::jsonb END";
const ALIASES_ARRAY_SQL = "CASE WHEN jsonb_typeof(p.frontmatter->'aliases')='array' THEN p.frontmatter->'aliases' WHEN jsonb_typeof(p.frontmatter->'aliases')='string' THEN jsonb_build_array(p.frontmatter->>'aliases') ELSE '[]'::jsonb END";
const FOLD_TITLE_SQL = "trim(regexp_replace(replace(replace(replace(replace(translate(regexp_replace(lower(normalize(p.title, NFKD)), U&'[\\0300-\\036f]', '', 'g'),'đðøłħŧı','ddolhti'),'ß','ss'),'æ','ae'),'œ','oe'),'þ','th'), '[[:space:]]+', ' ', 'g'))";
const FOLD_ALIAS_SQL = "trim(regexp_replace(replace(replace(replace(replace(translate(regexp_replace(lower(normalize(al, NFKD)), U&'[\\0300-\\036f]', '', 'g'),'đðøłħŧı','ddolhti'),'ß','ss'),'æ','ae'),'œ','oe'),'þ','th'), '[[:space:]]+', ' ', 'g'))";

/**
 * Resolve a batch of candidate slugs across retirement chains in O(hops) SQL queries
 * (at most one query per hop, never O(N) per slug).
 */
export async function resolveLiveSlugsBatchSql(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string | undefined,
  slugs: readonly string[],
): Promise<LiveSlugBatchResult> {
  if (slugs.length === 0) return { live: [], hasDeadEnd: false, deadEnds: [] };
  const unique = [...new Set(slugs)];
  const pending = new Map<string, { current: string; scope: string | undefined; seen: Set<string> }>();
  for (const s of unique) {
    pending.set(s, { current: s, scope: sourceId, seen: new Set([s]) });
  }
  const live = new Set<string>();
  const deadEnds: string[] = [];

  for (let hop = 0; hop <= MAX_RETIREMENT_HOPS && pending.size > 0; hop++) {
    const frontier = [...new Set([...pending.values()].map(p => p.current))];
    const scopeParam = sourceId ?? null;
    const q = renderFragment(sqlFragment`
      SELECT p.slug, p.source_id, ${trustedSql(retiredPageSql('p'))} AS retired,
             ${trustedSql(TARGET_EXPR_SQL)} AS target
      FROM pages p
      WHERE (${scopeParam}::text IS NULL OR p.source_id = ${scopeParam})
        AND p.deleted_at IS NULL
        AND p.slug = ANY(${frontier}::text[])
      ORDER BY (${trustedSql(retiredPageSql('p'))}) ASC, p.source_id ASC
    `);
    const rows = await engine.executeRaw<{ slug: string; source_id: string; retired: boolean; target: string | null }>(q.text, q.params);

    const byKey = new Map<string, { slug: string; source_id: string; retired: boolean; target: string | null }>();
    const bySlugFirst = new Map<string, { slug: string; source_id: string; retired: boolean; target: string | null }>();
    for (const r of rows) {
      const k = `${r.source_id}\0${r.slug}`;
      if (!byKey.has(k)) byKey.set(k, r);
      if (!bySlugFirst.has(r.slug)) bySlugFirst.set(r.slug, r);
    }

    for (const [orig, state] of [...pending.entries()]) {
      const row = state.scope ? byKey.get(`${state.scope}\0${state.current}`) : bySlugFirst.get(state.current);
      if (!row) {
        deadEnds.push(orig);
        pending.delete(orig);
        continue;
      }
      state.scope ??= row.source_id;
      if (!row.retired) {
        live.add(row.slug);
        pending.delete(orig);
        continue;
      }
      const next = row.target ? redirectSlug(row.target) : null;
      if (!next || state.seen.has(next) || hop === MAX_RETIREMENT_HOPS) {
        deadEnds.push(orig);
        pending.delete(orig);
        continue;
      }
      state.seen.add(next);
      state.current = next;
    }
  }
  for (const orig of pending.keys()) deadEnds.push(orig);
  return { live: [...live], hasDeadEnd: deadEnds.length > 0, deadEnds };
}

/**
 * Check whether any retired person page redirecting (directly or across hops) into
 * `targetSlug` within `sourceId` carries email metadata (and whether any matches `email`).
 */
export async function loadRetiredContributorEmailInfo(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  targetSlug: string,
  email: string,
): Promise<{ byEmail: boolean; hasEmail: boolean }> {
  const normEmail = email.trim().toLowerCase();
  const q = renderFragment(sqlFragment`
    WITH RECURSIVE incoming(slug, hop) AS (
      SELECT p.slug, 1
      FROM pages p
      WHERE p.source_id = ${sourceId}
        AND p.deleted_at IS NULL
        AND ${trustedSql(retiredPageSql('p'))}
        AND ${trustedSql(NORMALIZED_TARGET_SQL)} = ${targetSlug}
      UNION
      SELECT p.slug, inc.hop + 1
      FROM pages p
      JOIN incoming inc ON ${trustedSql(NORMALIZED_TARGET_SQL)} = inc.slug
      WHERE p.source_id = ${sourceId}
        AND p.deleted_at IS NULL
        AND ${trustedSql(retiredPageSql('p'))}
        AND inc.hop < ${MAX_RETIREMENT_HOPS}::int
    )
    SELECT
      bool_or(
        EXISTS (SELECT 1 FROM jsonb_array_elements_text(${trustedSql(EMAIL_ARRAY_SQL)}) em WHERE trim(em) LIKE '%@%')
        OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(${trustedSql(EMAILS_ARRAY_SQL)}) em WHERE trim(em) LIKE '%@%')
      ) AS has_email,
      bool_or(${normEmail}::text <> '' AND (
        EXISTS (SELECT 1 FROM jsonb_array_elements_text(${trustedSql(EMAIL_ARRAY_SQL)}) em WHERE lower(regexp_replace(trim(em), '^mailto:', '', 'i')) = ${normEmail})
        OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(${trustedSql(EMAILS_ARRAY_SQL)}) em WHERE lower(regexp_replace(trim(em), '^mailto:', '', 'i')) = ${normEmail})
      )) AS by_email
    FROM incoming inc
    JOIN pages p ON p.source_id = ${sourceId} AND p.slug = inc.slug AND p.deleted_at IS NULL
    WHERE p.type = 'person'
  `);
  const [row] = await engine.executeRaw<{ has_email: boolean | null; by_email: boolean | null }>(q.text, q.params);
  return {
    hasEmail: row?.has_email === true,
    byEmail: row?.by_email === true,
  };
}

/**
 * True when the unresolved attendee matches at least one retired page in `sourceId`
 * and every matched page is a dead-end retirement (no live page resolved).
 */
export async function isKnownRetiredDeadEndSql(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  opts: { candidateSlugs: readonly string[]; lookupName: string; foldedName: string; email: string },
): Promise<boolean> {
  const uniqueSlugs = [...new Set(opts.candidateSlugs)];
  if (uniqueSlugs.length === 0 && !opts.lookupName && !opts.email) return false;
  const q = renderFragment(sqlFragment`
    SELECT p.slug, ${trustedSql(retiredPageSql('p'))} AS retired
    FROM pages p
    WHERE p.source_id = ${sourceId}
      AND p.deleted_at IS NULL
      AND (
        p.slug = ANY(${uniqueSlugs}::text[])
        OR (
          p.type = 'person'
          AND (
            (${opts.lookupName}::text <> '' AND (
              ${trustedSql(FOLD_TITLE_SQL)} = ${opts.foldedName}
              OR lower(p.title) = lower(${opts.lookupName})
              OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(${trustedSql(ALIASES_ARRAY_SQL)}) al WHERE lower(al) = lower(${opts.lookupName}) OR ${trustedSql(FOLD_ALIAS_SQL)} = ${opts.foldedName})
              OR (${opts.foldedName}::text <> '' AND EXISTS (SELECT 1 FROM page_aliases pa WHERE pa.source_id = p.source_id AND pa.slug = p.slug AND pa.alias_norm = ${opts.foldedName}))
            ))
            OR (${opts.email}::text <> '' AND (
              EXISTS (SELECT 1 FROM jsonb_array_elements_text(${trustedSql(EMAIL_ARRAY_SQL)}) em WHERE lower(regexp_replace(trim(em), '^mailto:', '', 'i')) = ${opts.email})
              OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(${trustedSql(EMAILS_ARRAY_SQL)}) em WHERE lower(regexp_replace(trim(em), '^mailto:', '', 'i')) = ${opts.email})
            ))
          )
        )
      )
    LIMIT 20
  `);
  const rows = await engine.executeRaw<{ slug: string; retired: boolean }>(q.text, q.params);
  if (rows.length === 0) return false;
  if (rows.some(r => !r.retired)) return false;
  const batch = await resolveLiveSlugsBatchSql(engine, sourceId, rows.map(r => r.slug));
  return batch.hasDeadEnd && batch.live.length === 0;
}
