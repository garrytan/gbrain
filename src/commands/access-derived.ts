/**
 * GST-7149: `gbrain access derived`, the read-only list of the pages only the owner reads because of a page they were
 * derived from (hiddenByLineageSql, src/core/search/page-lineage.ts), each with the way to the private page and
 * why that one is private. `newly_hidden` marks the pages that joined with migration v360's wider rule
 * (hiddenBeforeLineageWalkSql); doctor's derived_pages_owner_only counts them.
 */
import type { BrainEngine } from '../core/engine.ts';
import { withEngineScope } from '../core/engine-scope.ts';
import { usageError } from '../cli/cli-error.ts';
import { hiddenBeforeLineageWalkSql, hiddenByLineageSql, LINEAGE_NAME_LIMIT, originPrivateReasonSql, pageOriginNamesSql } from '../core/search/page-lineage.ts';
import { readHonorAliases, withoutCallerAccess } from '../core/search/private-visibility.ts';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;
const BOUNDED = { timeoutMs: 120_000 };

const REASONS = {
  private: 'visibility: private', privacy_label: 'an access or confidentiality label', pinned_question: 'a pinned question',
  no_visibility: 'an extracted page with no visibility', private_input: 'a synthesized page with a private input',
  meeting_page_missing: 'an event whose meeting page is missing', too_many_origins: `more than ${LINEAGE_NAME_LIMIT} origins to follow`,
} as const;
type Reason = keyof typeof REASONS;

/** `path` runs from the page's own origin to the private one; a page of another source is written `source:slug`. */
export interface DerivedHiddenPage { source_id: string; slug: string; newly_hidden: boolean; reason: Reason; path: string[] }
export interface DerivedHiddenReport { total: number; newly_hidden: number; pages: DerivedHiddenPage[]; truncated: boolean }

interface Name { source_id: string; slug: string }
/** A page's origins as [source_id, slug] pairs. */
const originsSql = (o: string) => `(SELECT COALESCE(jsonb_agg(DISTINCT jsonb_build_array(made_from.source_id, made_from.slug)), '[]'::jsonb) FROM (${pageOriginNamesSql(o)}) made_from WHERE made_from.slug IS NOT NULL)`;
const keyOf = (name: Name) => JSON.stringify([name.source_id, name.slug]);

/** Walks from `named` one step at a time to the nearest private origin. */
async function nearestPrivateOrigin(engine: BrainEngine, sourceId: string, named: Array<[string, string]>): Promise<Pick<DerivedHiddenPage, 'reason' | 'path'>> {
  const via = new Map<string, { name: Name; from: Name | null }>();
  const reach = (from: Name | null, names: Name[]): Name[] => names.filter(name => !via.has(keyOf(name)) && via.set(keyOf(name), { name, from }));
  const asNames = (pairs: Array<[string, string]>): Name[] => pairs.map(([source_id, slug]) => ({ source_id, slug }));
  const pathTo = (name: Name): string[] => {
    const path: string[] = [];
    for (let at: Name | null = name; at; at = via.get(keyOf(at))!.from) path.unshift(at.source_id === sourceId ? at.slug : `${at.source_id}:${at.slug}`);
    return path;
  };
  /** A name that ends in `.md` also stands for the slug without it, reached from the same page. */
  const withoutMd = (names: Name[]): Name[] => names.flatMap(name => name.slug.endsWith('.md')
    ? [name, ...withoutMd(reach(via.get(keyOf(name))!.from, [{ source_id: name.source_id, slug: name.slug.slice(0, -3) }]))] : [name]);
  for (let level = withoutMd(reach(null, asNames(named))); level.length && via.size <= LINEAGE_NAME_LIMIT;) {
    const at = [level.map(name => name.source_id), level.map(name => name.slug)];
    const pages = await engine.executeRaw<Name & { reason: Reason | null; origins: Array<[string, string]> }>(
      `SELECT o.source_id, o.slug, ${originPrivateReasonSql('o')} AS reason, ${originsSql('o')} AS origins FROM unnest($1::text[], $2::text[]) AS n(source_id, slug)
         JOIN pages o ON o.source_id = n.source_id AND o.slug = n.slug ORDER BY o.source_id <> $3, o.source_id, o.slug`, [...at, sourceId], BOUNDED);
    const found = pages.find(p => p.reason === 'private') ?? pages.find(p => p.reason);
    if (found) return { reason: found.reason!, path: pathTo(found) };
    const moves = await engine.executeRaw<Name & { to_slug: string }>(
      `SELECT a.source_id, a.alias_slug AS slug, a.canonical_slug AS to_slug FROM unnest($1::text[], $2::text[]) AS n(source_id, slug)
         JOIN slug_aliases a ON a.source_id = n.source_id AND a.alias_slug = n.slug AND a.notes = 'rename'
       UNION SELECT m.source_id, m.old_slug, m.new_slug FROM unnest($1::text[], $2::text[]) AS n(source_id, slug)
         JOIN slug_rename_history m ON m.source_id = n.source_id AND m.old_slug = n.slug`, at, BOUNDED);
    level = withoutMd([...moves.flatMap(m => reach(m, [{ source_id: m.source_id, slug: m.to_slug }])), ...pages.flatMap(p => reach(p, asNames(p.origins)))]);
  }
  return { reason: 'too_many_origins', path: [] };
}

const countsSql = (hidden: string) => `SELECT count(*)::int AS total, (count(*) FILTER (WHERE NOT ${hiddenBeforeLineageWalkSql('p')}))::int AS newly_hidden
  FROM pages p WHERE p.deleted_at IS NULL AND ($1::text[] IS NULL OR p.source_id = ANY($1::text[])) AND ${hidden}`;

/** How many live pages of `sources` (default every source) a page they were made from keeps to the owner, and how many of them joined with migration v360's wider rule. */
export async function countDerivedHidden(engine: BrainEngine, sources?: readonly string[], timeoutMs?: number): Promise<Pick<DerivedHiddenReport, 'total' | 'newly_hidden'>> {
  await readHonorAliases(engine);
  return withoutCallerAccess(() => withEngineScope(engine, async () => {
    const [row] = await engine.executeRaw<Pick<DerivedHiddenReport, 'total' | 'newly_hidden'>>(countsSql(hiddenByLineageSql('p')), [sources ? [...sources] : null], timeoutMs ? { timeoutMs } : undefined);
    return row!;
  }));
}

export async function readDerivedHidden(engine: BrainEngine, opts: { source?: string; limit?: number } = {}): Promise<DerivedHiddenReport> {
  await readHonorAliases(engine);
  return withoutCallerAccess(() => withEngineScope(engine, async () => {
    const limit = opts.limit ?? DEFAULT_LIMIT;
    const rows = await engine.executeRaw<{ source_id: string; slug: string; type: string; origins: Array<[string, string]>; newly_hidden: boolean }>(
      `SELECT p.source_id, p.slug, p.type, ${originsSql('p')} AS origins, NOT ${hiddenBeforeLineageWalkSql('p')} AS newly_hidden FROM pages p
       WHERE p.deleted_at IS NULL${opts.source ? ' AND p.source_id = $2' : ''} AND ${hiddenByLineageSql('p')} ORDER BY p.source_id, p.slug LIMIT $1`,
      opts.source ? [limit, opts.source] : [limit], BOUNDED);
    const pages: DerivedHiddenPage[] = [];
    for (const row of rows) {
      const origin = await nearestPrivateOrigin(engine, row.source_id, row.origins);
      pages.push({ source_id: row.source_id, slug: row.slug, newly_hidden: row.newly_hidden, ...origin });
    }
    const { total, newly_hidden } = rows.length ? await countDerivedHidden(engine, opts.source ? [opts.source] : undefined, BOUNDED.timeoutMs) : { total: 0, newly_hidden: 0 };
    return { total, newly_hidden, pages, truncated: total > pages.length };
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
    `${report.total} page(s) only the owner reads because of a page they were derived from, ${report.newly_hidden} of them new since gbrain follows origins the whole way (marked new):`,
    ...report.pages.map(p => `  ${p.source_id}:${p.slug}  ${p.path.length ? `<- ${p.path.join(' <- ')}  (${REASONS[p.reason]})` : `(${REASONS[p.reason]})`}${p.newly_hidden ? '  new' : ''}`),
    ...(report.truncated ? [`  ... ${report.total - report.pages.length} more: raise --limit (up to ${MAX_LIMIT}) or name one --source.`] : []),
    'To open one, check that its text holds nothing from the private page, then take the first page shown after it out of its derived_from. An extracted atom or synthesized page has no such field: it opens when its source page does.',
  ];
}
