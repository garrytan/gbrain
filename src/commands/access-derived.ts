/**
 * GST-7149: `gbrain access derived`, the read-only list of the pages only the owner reads because of a page they were
 * derived from (hiddenByLineageSql, src/core/search/private-visibility.ts), each with the way to the private page and
 * why that one is private. A `direct` page names that page itself in `derived_from`; the others reach it across a
 * rename, by a label other than `visibility: private`, or through another page.
 */
import type { BrainEngine } from '../core/engine.ts';
import { withEngineScope } from '../core/engine-scope.ts';
import { usageError } from '../cli/cli-error.ts';
import { declaredOriginSlugsSql, hiddenByLineageSql, LINEAGE_NAME_LIMIT, originPrivateReasonSql, readHonorAliases, withoutCallerAccess } from '../core/search/private-visibility.ts';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

const REASONS = {
  private: 'visibility: private', privacy_label: 'an access or confidentiality label', pinned_question: 'a pinned question',
  no_visibility: 'an extracted page with no visibility', private_input: 'a synthesized page with a private input',
  meeting_page_missing: 'an event whose meeting page is missing', too_many_origins: `more than ${LINEAGE_NAME_LIMIT} origins to follow`,
} as const;
type Reason = keyof typeof REASONS;

export interface DerivedHiddenPage { source_id: string; slug: string; direct: boolean; reason: Reason; path: string[] }
export interface DerivedHiddenReport { total: number; pages: DerivedHiddenPage[]; truncated: boolean }

/** The slugs page `o` was made from: `derived_from`, an atom's `source_slug`, a Life Chronicle event's meeting page. */
const originsSql = (o: string) => `ARRAY(SELECT d.slug FROM (${declaredOriginSlugsSql(o)}) d WHERE d.slug IS NOT NULL
  UNION SELECT ${o}.frontmatter->>'source_slug' WHERE ${o}.type = 'atom' AND ${o}.frontmatter->>'source_slug' IS NOT NULL
  UNION SELECT ${o}.frontmatter->'event'->>'depth' WHERE ${o}.type = 'event' AND ${o}.frontmatter->'event'->>'depth' IS NOT NULL)`;

/** Walks from `named` one step at a time to the nearest private origin. */
async function nearestPrivateOrigin(engine: BrainEngine, sourceId: string, named: string[]): Promise<Pick<DerivedHiddenPage, 'reason' | 'path'>> {
  const via = new Map<string, string | null>(named.map(slug => [slug, null]));
  const pathTo = (slug: string): string[] => { const from = via.get(slug); return from == null ? [slug] : [...pathTo(from), slug]; };
  for (let level = [...via.keys()]; level.length && via.size <= LINEAGE_NAME_LIMIT;) {
    const pages = await engine.executeRaw<{ slug: string; reason: Reason | null; origins: string[] }>(
      `SELECT o.slug, ${originPrivateReasonSql('o')} AS reason, ${originsSql('o')} AS origins FROM pages o WHERE o.source_id = $1 AND o.slug = ANY($2::text[]) ORDER BY o.slug`, [sourceId, level]);
    const found = pages.find(p => p.reason === 'private') ?? pages.find(p => p.reason);
    if (found) return { reason: found.reason!, path: pathTo(found.slug) };
    const moves = await engine.executeRaw<{ slug: string; to_slug: string }>(
      `SELECT alias_slug AS slug, canonical_slug AS to_slug FROM slug_aliases WHERE source_id = $1 AND alias_slug = ANY($2::text[]) AND notes = 'rename'
       UNION SELECT old_slug, new_slug FROM slug_rename_history WHERE source_id = $1 AND old_slug = ANY($2::text[])`, [sourceId, level]);
    const next: string[] = [];
    for (const [from, to] of [...moves.map(m => [m.slug, m.to_slug] as const), ...pages.flatMap(p => p.origins.map(o => [p.slug, o] as const))]) {
      if (!via.has(to)) { via.set(to, from); next.push(to); }
    }
    level = next;
  }
  return { reason: 'too_many_origins', path: [] };
}

export async function readDerivedHidden(engine: BrainEngine, opts: { source?: string; limit?: number } = {}): Promise<DerivedHiddenReport> {
  await readHonorAliases(engine);
  return withoutCallerAccess(() => withEngineScope(engine, async () => {
    const limit = opts.limit ?? DEFAULT_LIMIT;
    const rows = await engine.executeRaw<{ source_id: string; slug: string; type: string; origins: string[]; total: number }>(
      `SELECT p.source_id, p.slug, p.type, ${originsSql('p')} AS origins, count(*) OVER ()::int AS total FROM pages p
       WHERE p.deleted_at IS NULL${opts.source ? ' AND p.source_id = $2' : ''} AND ${hiddenByLineageSql('p')} ORDER BY p.source_id, p.slug LIMIT $1`,
      opts.source ? [limit, opts.source] : [limit]);
    const pages: DerivedHiddenPage[] = [];
    for (const row of rows) {
      const origin = await nearestPrivateOrigin(engine, row.source_id, row.origins);
      pages.push({ source_id: row.source_id, slug: row.slug, direct: origin.reason === 'private' && origin.path.length === 1, ...origin });
    }
    const total = rows[0]?.total ?? 0;
    return { total, pages, truncated: total > pages.length };
  }));
}

export function parseDerivedLimit(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw usageError(`--limit takes a whole number from 1 to ${MAX_LIMIT}.`, 'gbrain access derived --limit 500');
  return limit;
}

export function derivedHiddenLines(report: DerivedHiddenReport): string[] {
  if (!report.total) return ['No page is kept to the owner because of a page it was derived from.'];
  return [
    `${report.total} page(s) only the owner reads because of a page they were derived from:`,
    ...report.pages.map(p => `  ${p.source_id}:${p.slug}  ${p.path.length ? `<- ${p.path.join(' <- ')}  (${REASONS[p.reason]})` : `(${REASONS[p.reason]})`}`),
    ...(report.truncated ? [`  ... ${report.total - report.pages.length} more: raise --limit (up to ${MAX_LIMIT}) or name one --source.`] : []),
    'To open one, check that its text holds nothing from the private page, then take the first page shown after it out of its derived_from.',
  ];
}
