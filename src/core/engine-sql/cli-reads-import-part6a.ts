import type { LegacyUnscopedRead } from './brands.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';

/** A live page with its frontmatter aliases and knowledge revision (`listLinkPageMetadata`). */
export interface LinkPageMetadataRow {
  slug: string; source_id: string; type: string; title: string; aliases?: unknown; knowledge_revision: string;
  /** `page_aliases.alias_norm` of the page as a JSON array, null when it has none. */
  page_aliases?: unknown;
  /** The frontmatter fields attendance linking reads: text for `email`, `subtype`, `legacy_type`, `category`, `source_type`; JSON for `emails`, `tags`. */
  email?: string | null; emails?: unknown; subtype?: string | null; legacy_type?: string | null; category?: string | null; source_type?: string | null; tags?: unknown;
}

/**
 * The slugs of one source's pages (only those in `slugs` when given) that authored a body or frontmatter `attended`
 * link to themselves, in no set order: the attendance origins link extraction reconciles.
 */
export async function listAttendedOriginSlugs(exec: LegacyUnscopedRead, sourceId: string, slugs?: readonly string[]): Promise<string[]> {
    const scoped = slugs ? sqlFragment ` AND o.slug = ANY(${[...slugs]}::text[])` : sqlFragment ``;
    const { text, params } = renderFragment(sqlFragment `SELECT DISTINCT o.slug FROM links l
    JOIN pages o ON o.id=l.origin_page_id WHERE o.source_id=${sourceId} AND l.link_source IN ('markdown','wikilink-resolved','frontmatter')
      AND l.link_type='attended' AND l.to_page_id=l.origin_page_id${scoped}`);
    return (await exec.executeRaw<{
        slug: string;
    }>(text, params)).map(row => row.slug);
}

/** The columns a link resolver reads: aliases (frontmatter and page_aliases), the attendance fields, knowledge revision. */
const LINK_PAGE_METADATA_COLUMNS = `p.slug, p.source_id, p.type, p.title, p.frontmatter->'aliases' AS aliases,
  pa.page_aliases, p.frontmatter->>'email' AS email, p.frontmatter->'emails' AS emails,
  p.frontmatter->>'subtype' AS subtype, p.frontmatter->>'legacy_type' AS legacy_type,
  p.frontmatter->>'category' AS category, p.frontmatter->>'source_type' AS source_type,
  p.frontmatter->'tags' AS tags, p.knowledge_revision`;

const PAGE_ALIASES_JOIN = `LEFT JOIN LATERAL (SELECT jsonb_agg(alias_norm) AS page_aliases FROM page_aliases pa
  WHERE pa.source_id = p.source_id AND pa.slug = p.slug) pa ON true`;

/** Every live page (of one source when given) with its link metadata, by source then slug (database collation, as master sorts). */
export async function listLinkPageMetadata(exec: LegacyUnscopedRead, sourceId?: string): Promise<LinkPageMetadataRow[]> {
    const scope = sourceId ? sqlFragment ` AND p.source_id=${sourceId}` : sqlFragment ``;
    const { text, params } = renderFragment(sqlFragment `SELECT ${trustedSql(LINK_PAGE_METADATA_COLUMNS)} FROM pages p ${trustedSql(PAGE_ALIASES_JOIN)}
    WHERE p.deleted_at IS NULL${scope} ORDER BY p.source_id, p.slug`);
    return exec.executeRaw<LinkPageMetadataRow>(text, params);
}

/** The live pages of one source whose slug is in `slugs`, by slug (database collation, as master sorts; a sync's link extraction). */
export async function listLinkPageMetadataForSlugs(exec: LegacyUnscopedRead, sourceId: string, slugs: readonly string[]): Promise<LinkPageMetadataRow[]> {
    const { text, params } = renderFragment(sqlFragment `SELECT ${trustedSql(LINK_PAGE_METADATA_COLUMNS)}
    FROM pages p ${trustedSql(PAGE_ALIASES_JOIN)} WHERE p.deleted_at IS NULL AND p.source_id = ${sourceId} AND p.slug = ANY(${[...slugs]}::text[]) ORDER BY p.slug`);
    return exec.executeRaw<LinkPageMetadataRow>(text, params);
}
