/**
 * What the two page conversions of `unify-types` share (page-to-link.ts, page-to-alias.ts). Each replaces a page with a
 * link or an alias and then deletes the page, so the page goes only in the transaction that stored its replacement, and
 * a page that cannot be replaced is kept and named (#13393). The preview and the run read pages and judge them alike.
 */
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { MANAGED_LINK_SOURCES } from '../links-fence.ts';
import { stripCodeBlocks } from '../markdown-code.ts';
import { parseMarkdown } from '../markdown.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';

export interface ConversionPage {
  source_id: string;
  slug: string;
  /** Null when the text is too large to be stored in one piece; such a page is kept. */
  compiled_truth: string | null;
  /** Null when the stored frontmatter cannot be read. */
  frontmatter: Record<string, unknown> | null;
}

export interface KeptPage<Reason extends string> { slug: string; source_id: string; reason: Reason }

/** Why either conversion keeps a page: `still_linked` is a saved link of the page, or another name that leads to it. */
export type SharedKeptReason = 'text_too_large' | 'parse_failed' | 'still_linked' | 'note_not_stored' | 'page_changed';

/** A page whose text and frontmatter were read, as the rules' resolvers need it. */
export type ReadablePage = ConversionPage & { compiled_truth: string; frontmatter: Record<string, unknown> };
export const unreadable = (page: ConversionPage): 'text_too_large' | 'parse_failed' | null =>
  page.compiled_truth === null ? 'text_too_large' : page.frontmatter === null ? 'parse_failed' : null;

/** The first 240 characters of a page's text, as the note of its link or alias, without a last half character, which the database would store as another one. */
export const noteExcerpt = (text: string) => text.slice(0, 240).replace(/[\uD800-\uDBFF]$/, '');

export const pageRef = (page: { source_id: string; slug: string }) => `${page.source_id}:${page.slug}`;

type StoredPage = Omit<ConversionPage, 'frontmatter'> & { frontmatter: Record<string, unknown> | string | null };
const readPage = (row: StoredPage): ConversionPage =>
  ({ ...row, frontmatter: readFrontmatter(row.frontmatter, row.compiled_truth ?? '') });

/**
 * The live pages of `type`, of one source or of all of them, up to `limit`; `limited` says there are more. The pages in
 * `replaced` are left out: a run has already deleted them, a preview has not.
 */
export async function readConversionPages(engine: BrainEngine, type: string, sourceId: string | undefined, limit: number, replaced: ReadonlySet<string>): Promise<{ pages: ConversionPage[]; limited: boolean }> {
  const rows = (await engine.executeRaw<StoredPage>(
    `SELECT source_id, slug, compiled_truth, frontmatter FROM pages
     WHERE deleted_at IS NULL AND type = $1 AND ($2::text IS NULL OR source_id = $2) ORDER BY source_id, slug LIMIT ${limit + 1 + replaced.size}`,
    [type, sourceId ?? null],
  )).filter(row => !replaced.has(pageRef(row)));
  return { pages: rows.slice(0, limit).map(readPage), limited: rows.length > limit };
}

function readFrontmatter(stored: Record<string, unknown> | string | null, body: string): Record<string, unknown> | null {
  if (typeof stored !== 'string') return stored ?? {};
  try {
    return JSON.parse(stored);
  } catch {
    try {
      return parseMarkdown(`---\n${stored}\n---\n${body}`).frontmatter;
    } catch {
      return null;
    }
  }
}

const LABEL = String.raw`(?:[^[\]]|\[[^[\]]*\])*`;
const IMAGE = new RegExp(String.raw`!\[\[[^\]]*\]\]|!\[${LABEL}\]\([^)]*\)`, 'g');
/** A `[[slug]]` or `[text](slug)` link, or else an opener or ending of one that is not complete. */
const LINK = new RegExp(String.raw`\[\[([^[\]|\n]+)(?:\|${LABEL})?\]\]|\[${LABEL}\]\(([^)]*)\)|\[\[|\]\]\(|\]\[`, 'g');

/**
 * The slug of the first link in a page's text, `[[slug]]` or `[text](slug)`; code, comments, escaped brackets, images
 * and web addresses are not links to a page. Undefined when that first link is not complete: a later one may lead to
 * another page, and the page that is replaced is deleted.
 */
export function firstBodyLink(body: string): string | undefined {
  const text = stripCodeBlocks(body, { onHtmlComment: () => {} }).replace(/\\[\\[\]]/g, '\uFFFD').replace(IMAGE, 'image');
  for (const [, wiki, target] of text.matchAll(LINK)) {
    const slug = (wiki ?? target)?.trim();
    if (!slug || wiki || !/^(?:[a-z][a-z0-9+.-]*:\/\/|mailto:)/i.test(slug)) return slug || undefined;
  }
  return undefined;
}

/** The live pages among `refs`, each looked up in its own source: `source:slug` to its type. `hold` keeps them live until the transaction ends. */
export async function readLivePageTypes(engine: BrainEngine, refs: ReadonlyArray<{ source_id: string; slug: string }>, hold: boolean): Promise<Map<string, string>> {
  if (!refs.length) return new Map();
  const rows = await engine.executeRaw<{ source_id: string; slug: string; type: string }>(
    `SELECT p.source_id, p.slug, p.type FROM pages p JOIN unnest($1::text[], $2::text[]) AS r(source_id, slug)
     ON p.source_id = r.source_id AND p.slug = r.slug WHERE p.deleted_at IS NULL${hold ? ' ORDER BY p.id FOR SHARE OF p' : ''}`,
    [refs.map(ref => ref.source_id), refs.map(ref => ref.slug)],
  );
  return new Map(rows.map(row => [pageRef(row), row.type]));
}

/**
 * Those of `pages` that something else depends on: a link that no text can bring back once the purge removes the page
 * (any but the ones known to be derived from page text), or another name that leads to it.
 */
export async function readDependedOn(engine: BrainEngine, pages: ReadonlyArray<{ source_id: string; slug: string }>): Promise<Set<string>> {
  if (!pages.length) return new Set();
  const rows = await engine.executeRaw<{ source_id: string; slug: string }>(
    `SELECT p.source_id, p.slug FROM pages p JOIN unnest($1::text[], $2::text[]) AS r(source_id, slug)
     ON p.source_id = r.source_id AND p.slug = r.slug
     WHERE EXISTS (SELECT 1 FROM links l WHERE l.to_page_id = p.id AND (l.link_source = ANY($3::text[])) IS NOT TRUE)
       OR EXISTS (SELECT 1 FROM links l WHERE l.from_page_id = p.id AND (l.link_source = ANY($3::text[])) IS NOT TRUE)
       OR EXISTS (SELECT 1 FROM slug_aliases a WHERE a.source_id = p.source_id AND a.canonical_slug = p.slug)`,
    [pages.map(page => page.source_id), pages.map(page => page.slug), MANAGED_LINK_SOURCES],
  );
  return new Set(rows.map(pageRef));
}

/** Undoes the transaction of a page that has to stay, so nothing written for its replacement is left behind. */
class PageKept<Reason> { constructor(readonly reason: Reason) {} }

/**
 * Replaces one page in one transaction. `store` judges the page again as it is now, writes the replacement and reads it
 * back; it returns why the page must stay, or null once the replacement is stored, and only then is the page deleted.
 */
export async function replacePage<Reason extends string>(engine: BrainEngine, { source_id, slug }: ConversionPage, type: string,
  store: (tx: BrainEngine, page: ConversionPage) => Promise<Reason | null>): Promise<Reason | 'page_changed' | null> {
  return maintenanceTransaction(engine, async tx => {
    await tx.lockPageKeys([{ sourceId: source_id, slug }]);
    const [row] = await tx.executeRaw<StoredPage>(
      `SELECT source_id, slug, compiled_truth, frontmatter FROM pages WHERE source_id = $1 AND slug = $2 AND type = $3 AND deleted_at IS NULL FOR UPDATE`,
      [source_id, slug, type],
    );
    if (!row) return 'page_changed';
    const reason = await store(tx, readPage(row));
    if (reason) throw new PageKept(reason);
    if (!await tx.softDeletePage(slug, { sourceId: source_id })) throw new Error(`[unify-types] ${source_id}:${slug} was not deleted; its replacement was rolled back`);
    return null;
  }).catch((error: unknown) => {
    rethrowCapabilityRefusal(error);
    if (error instanceof PageKept) return error.reason as Reason;
    throw error;
  });
}
