import type { LegacyUnscopedRead } from './brands.ts';
import { renderFragment, sqlFragment } from './fragment.ts';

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
