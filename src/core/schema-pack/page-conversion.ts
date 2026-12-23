/**
 * What the two page conversions of `unify-types` share (page-to-link.ts, page-to-alias.ts). Each replaces a page with a
 * link or an alias and then deletes the page, so the page goes only in the transaction that stored its replacement, and
 * a page that cannot be replaced is kept and named (#13393). The preview and the run read pages and judge them alike.
 */
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { withEngineScope } from '../engine-scope.ts';
import { MANAGED_LINK_SOURCES } from '../links-fence.ts';
import { stripCodeBlocks } from '../markdown-code.ts';
import { parseMarkdown } from '../markdown.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';
import { derivationPrivateSql, privatePagesFilterFragment, withoutCallerAccess } from '../search/private-visibility.ts';

export interface ConversionPage {
  source_id: string;
  slug: string;
  /** Null when the text is too large to be stored in one piece; such a page is kept. */
  compiled_truth: string | null;
  /** Null when the stored frontmatter cannot be read. */
  frontmatter: Record<string, unknown> | null;
  /** Not everyone who may read the brain may read this page; it is kept. */
  restricted: boolean;
}

export interface KeptPage<Reason extends string> { slug: string; source_id: string; reason: Reason }

/** Why either conversion keeps a page: `still_linked` is a saved link of the page, or another name that leads to it. */
export type SharedKeptReason = 'restricted' | 'text_too_large' | 'parse_failed' | 'still_linked' | 'note_not_stored' | 'page_changed';

/** A page whose text and frontmatter were read, as the rules' resolvers need it. */
export type ReadablePage = ConversionPage & { compiled_truth: string; frontmatter: Record<string, unknown> };
/** Why a page stays whatever its rule says, or null when it is a ReadablePage. */
export const mustStay = (page: ConversionPage): 'restricted' | 'text_too_large' | 'parse_failed' | null =>
  page.restricted ? 'restricted' : page.compiled_truth === null ? 'text_too_large' : page.frontmatter === null ? 'parse_failed' : null;

/** The first 240 characters of a page's text, as the note of its link or alias, without a last half character, which the database would store as another one. */
export const noteExcerpt = (text: string) => text.slice(0, 240).replace(/[\uD800-\uDBFF]$/, '');

export const pageRef = (page: { source_id: string; slug: string }) => `${page.source_id}:${page.slug}`;

/** The columns of a StoredPage of `pages p`. A page whose limits cannot be told counts as restricted. */
const storedPageSql = (engine: BrainEngine) => withEngineScope(engine, () => withoutCallerAccess(() =>
  `p.source_id, p.slug, p.compiled_truth, p.frontmatter, (NOT ${privatePagesFilterFragment('p')} OR ${derivationPrivateSql('p')}) IS NOT FALSE AS restricted`));

type StoredPage = Omit<ConversionPage, 'frontmatter'> & { frontmatter: Record<string, unknown> | string | null };
const readPage = (row: StoredPage): ConversionPage =>
  ({ ...row, frontmatter: readFrontmatter(row.frontmatter, row.compiled_truth ?? '') });

/**
 * The live pages of `type`, of one source or of all of them, up to `limit`; `limited` says there are more. The pages in
 * `replaced` are left out: a run has already deleted them, a preview has not.
 */
export async function readConversionPages(engine: BrainEngine, type: string, sourceId: string | undefined, limit: number, replaced: ReadonlySet<string>): Promise<{ pages: ConversionPage[]; limited: boolean }> {
  const rows = (await engine.executeRaw<StoredPage>(
    `SELECT ${storedPageSql(engine)} FROM pages p
     WHERE p.deleted_at IS NULL AND p.type = $1 AND ($2::text IS NULL OR p.source_id = $2) ORDER BY p.source_id, p.slug LIMIT ${limit + 1 + replaced.size}`,
    [type, sourceId ?? null],
  )).filter(row => !replaced.has(pageRef(row)));
  return { pages: rows.slice(0, limit).map(readPage), limited: rows.length > limit };
}

/** Pages of any of `types` that some readers may not see, deleted ones included while the purge has not removed them; up to `limit`. */
export async function readRestrictedPages(engine: BrainEngine, types: readonly string[], limit: number): Promise<Array<ConversionPage & { type: string; deleted: boolean }>> {
  const rows = await engine.executeRaw<StoredPage & { type: string; deleted: boolean }>(
    `SELECT * FROM (SELECT ${storedPageSql(engine)}, p.type, p.deleted_at IS NOT NULL AS deleted FROM pages p WHERE p.type = ANY($1::text[])) stored
     WHERE restricted ORDER BY source_id, slug LIMIT ${limit}`,
    [types],
  );
  return rows.map(row => ({ ...row, ...readPage(row) }));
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

/** Stands for what was taken out of a page's text. */
const REMOVED = '\uFFFD';
const LABEL = String.raw`(?:[^[\]]|\[[^[\]]*\])*`;
const LABEL_AND = String.raw`\[${LABEL}\]\(\s{0,9}`;
/** A link's address, with one level of parentheses, and its title. */
const REST = String.raw`[^\s()]*(?:\([^\s()]*\)[^\s()]*)*(?:\s{1,9}(?:"[^"]*"|'[^']*'))?\s{0,9}\)`;
/** `\\`, an escaped bracket, or a whole `[text](slug)` whose opening bracket is escaped. */
const ESCAPED = /\\\\|\\\[[^[\]]*\]\([^()[\]]*\)|\\[[\]]/g;
/** An image, or a link to a web address. */
const NOT_A_PAGE = new RegExp(String.raw`!\[\[[^\]]*\]\]|!${LABEL_AND}${REST}|${LABEL_AND}(?:[a-z][a-z0-9+.-]*:\/\/|mailto:)${REST}`, 'gi');
/** A `[[slug]]` or `[text](slug)` link, or else a sign of one in another form or not complete: `[[`, `](`, `][`, `]:` or an HTML tag with attributes. */
const LINK = new RegExp(String.raw`\[\[([^[\]|\n]+)(?:\|${LABEL})?\]\]|\[${LABEL}\]\(([^()\s]+)\)|\[\[|\][([:]|<[a-z][a-z0-9-]*\s`, 'i');

/**
 * The slug of the first link in a page's text, `[[slug]]` or `[text](slug)`; code, comments, escaped brackets, images
 * and web addresses are not links to a page. Undefined when there is none. Null when it is not complete, has another
 * form or was not written with exactly this slug: another one may lead to another page, and the page that is replaced is
 * deleted.
 */
export function firstBodyLink(body: string): string | null | undefined {
  const text = stripCodeBlocks(body, { onHtmlComment: () => {} }).replace(ESCAPED, REMOVED).replace(NOT_A_PAGE, REMOVED);
  const link = text.match(LINK);
  if (!link) return undefined;
  const [, wiki, target] = link;
  const slug = wiki ?? target ?? '';
  return !slug.includes(REMOVED) && body.includes(`${wiki ? '[[' : ']('}${slug}`) ? slug.trim() || null : null;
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
      `SELECT ${storedPageSql(tx)} FROM pages p WHERE p.source_id = $1 AND p.slug = $2 AND p.type = $3 AND p.deleted_at IS NULL FOR UPDATE OF p`,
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
