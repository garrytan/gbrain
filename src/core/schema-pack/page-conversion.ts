/**
 * What the two page conversions of `unify-types` share (page-to-link.ts, page-to-alias.ts). Each replaces a page with a
 * link or an alias and then deletes the page, so the page goes only in the transaction that stored its replacement, and
 * a page that cannot be replaced is kept and named (#13393). The preview and the run read pages and judge them alike.
 */
import type { BrainEngine } from '../engine.ts';
import { parseMarkdown } from '../markdown.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';

export interface ConversionPage {
  source_id: string;
  slug: string;
  compiled_truth: string;
  /** Null when the stored frontmatter cannot be read. */
  frontmatter: Record<string, unknown> | null;
}

export interface KeptPage<Reason extends string> { slug: string; source_id: string; reason: Reason }

/** The live pages of `type`, of one source or of all of them, up to `limit`; `limited` says there are more. */
export async function readConversionPages(engine: BrainEngine, type: string, sourceId: string | undefined, limit: number): Promise<{ pages: ConversionPage[]; limited: boolean }> {
  const rows = await engine.executeRaw<Omit<ConversionPage, 'frontmatter'> & { frontmatter: Record<string, unknown> | string | null }>(
    `SELECT source_id, slug, compiled_truth, frontmatter FROM pages
     WHERE deleted_at IS NULL AND type = $1 AND ($2::text IS NULL OR source_id = $2) ORDER BY source_id, slug LIMIT ${limit + 1}`,
    [type, sourceId ?? null],
  );
  return {
    pages: rows.slice(0, limit).map(row => ({ ...row, compiled_truth: row.compiled_truth ?? '', frontmatter: readFrontmatter(row.frontmatter, row.compiled_truth ?? '') })),
    limited: rows.length > limit,
  };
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

/** The live pages among `refs`, each looked up in its own source: `source:slug` to its type. */
export async function readLivePageTypes(engine: BrainEngine, refs: ReadonlyArray<{ source_id: string; slug: string }>): Promise<Map<string, string>> {
  if (!refs.length) return new Map();
  const rows = await engine.executeRaw<{ source_id: string; slug: string; type: string }>(
    `SELECT p.source_id, p.slug, p.type FROM pages p JOIN unnest($1::text[], $2::text[]) AS r(source_id, slug)
     ON p.source_id = r.source_id AND p.slug = r.slug WHERE p.deleted_at IS NULL`,
    [refs.map(ref => ref.source_id), refs.map(ref => ref.slug)],
  );
  return new Map(rows.map(row => [pageRef(row), row.type]));
}

export const pageRef = (page: { source_id: string; slug: string }) => `${page.source_id}:${page.slug}`;

/**
 * Replaces one page in one transaction. `store` judges the page again as it is now, writes the replacement and reads it
 * back; it returns why the page must stay, or null once the replacement is stored, and only then is the page deleted.
 */
export async function replacePage<Reason extends string>(engine: BrainEngine, planned: ConversionPage, type: string,
  store: (tx: BrainEngine, page: ConversionPage) => Promise<Reason | null>): Promise<Reason | 'page_changed' | null> {
  const { source_id, slug } = planned;
  return maintenanceTransaction(engine, async tx => {
    await tx.lockPageKeys([{ sourceId: source_id, slug }]);
    const page = await tx.getPage(slug, { sourceId: source_id });
    if (!page || page.type !== type) return 'page_changed';
    const reason = await store(tx, { source_id, slug, compiled_truth: page.compiled_truth ?? '', frontmatter: page.frontmatter ?? {} });
    if (reason) return reason;
    if (!await tx.softDeletePage(slug, { sourceId: source_id })) throw new Error(`[unify-types] ${source_id}:${slug} was not deleted; its replacement was rolled back`);
    return null;
  });
}
