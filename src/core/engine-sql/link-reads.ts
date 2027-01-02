import {getFtsLanguage} from '../fts-language.ts';

import type { LegacyUnscopedRead } from './brands.ts';
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import { sqlFragment, trustedSql } from './fragment.ts';
import { rows } from './search-reads.ts';

/** One returned link context worldLinkContexts checks (eligibility/fence-overlay.ts): its row index, stored edge and text. */
export interface LinkContextMatch { i: number; link_source: string | null; context: string; page_id: number | null }
/** One ask worldLinkContexts sends: which row of the page's fence it is, its endpoints, its type and its context text. */
export interface LinkContextAsk { i: number; fromSourceId: string; fromSlug: string; toSourceId: string; toSlug: string; linkType: string; context: string }
/** An origin page body worldLinkContexts reads; a segmented page is never returned. */
export interface LinkContextOriginPage { id: number; source_id: string; slug: string; compiled_truth: string | null; timeline: string | null }

// Keep both endpoint ids available to the link lookup. Without the LATERAL
// fence the planner can join links to the hub before it knows the other page.
const LINK_CONTEXT_MATCH_SQL = (asks: readonly LinkContextAsk[]) => sqlFragment`SELECT u.i, l.link_source, l.context, CASE WHEN e.deleted_at IS NULL THEN e.id END AS page_id
       FROM unnest(${asks.map(a => a.i)}::int[], ${asks.map(a => a.fromSourceId)}::text[], ${asks.map(a => a.fromSlug)}::text[], ${asks.map(a => a.toSourceId)}::text[], ${asks.map(a => a.toSlug)}::text[], ${asks.map(a => a.linkType)}::text[], ${asks.map(a => a.context)}::text[]) AS u(i, fs, fslug, ts, tslug, lt, ctx)
       JOIN pages f ON f.source_id = u.fs AND f.slug = u.fslug
       JOIN pages t ON t.source_id = u.ts AND t.slug = u.tslug
       CROSS JOIN LATERAL (
         SELECT link_source, context, COALESCE(origin_page_id, from_page_id) AS origin_id
         FROM links WHERE from_page_id = f.id AND to_page_id = t.id AND link_type = u.lt
           AND (context = u.ctx OR (right(u.ctx, 1) = '…' AND left(context, char_length(u.ctx) - 1) = left(u.ctx, char_length(u.ctx) - 1)))
         OFFSET 0
       ) l
       LEFT JOIN pages e ON e.id = l.origin_id
       WHERE ${trustedSql(rederiveHiddenSql('pages', 'f'))} AND ${trustedSql(rederiveHiddenSql('pages', 't'))} AND ${trustedSql(rederiveHiddenSql('pages', 'e'))}`;

const LINK_CONTEXT_ORIGIN_SQL = (ids: readonly number[]) => sqlFragment`SELECT id, source_id, slug, compiled_truth, timeline FROM pages
       WHERE id = ANY(${[...ids]}::bigint[]) AND body_storage IS DISTINCT FROM 'segmented' AND ${trustedSql(rederiveHiddenSql('pages', 'pages'))}`;

/**
 * The stored link rows behind each ask (worldLinkContexts): every row of the ask's edge whose context is the ask's text,
 * or, for a text ending in `…`, starts with the text before it. The SQL leaves the row order to the plan.
 */
export async function readLinkContextMatches(exec: LegacyUnscopedRead, asks: readonly LinkContextAsk[]): Promise<LinkContextMatch[]> {
  if (asks.length === 0) return [];
  const found = await rows<LinkContextMatch>(exec, LINK_CONTEXT_MATCH_SQL(asks));
  return found.map(r => ({ ...r, i: Number(r.i), page_id: r.page_id == null ? null : Number(r.page_id) }));
}

/** The bodies of the pages in `ids` that are not stored in segments, deleted or not (worldLinkContexts). */
export async function readLinkContextOriginPages(exec: LegacyUnscopedRead, ids: readonly number[]): Promise<LinkContextOriginPage[]> {
  if (ids.length === 0) return [];
  const found = await rows<LinkContextOriginPage>(exec, LINK_CONTEXT_ORIGIN_SQL(ids));
  return found.map(r => ({ ...r, id: Number(r.id) }));
}

export async function wordLexemes(exec: LegacyUnscopedRead, words: string[]): Promise<Map<string, string[]>> {
  const found = await rows<{ w: string; lexemes: string[] | string | null }>(exec,
    sqlFragment`SELECT w, tsvector_to_array(to_tsvector(${getFtsLanguage()}::regconfig, w)) AS lexemes FROM unnest(${words}::text[]) AS w`);
  return new Map(found.map(r => [r.w,
    Array.isArray(r.lexemes) ? r.lexemes : typeof r.lexemes === 'string' ? r.lexemes.replace(/^\{|\}$/g, '').split(',').filter(Boolean) : []]));
}
