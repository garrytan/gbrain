/** Pure retirement-frontmatter helpers shared across resolver and static SQL builders (zero circular imports). */
const RETIRED_STATUS_RE = /(^|[^a-z])(alias|redirect|redirected)([^a-z]|$)/i;
const ASCII_WS_TRIM_RE = /^[ \t\r\n\v\f]+|[ \t\r\n\v\f]+$/g;
export const RETIRED_WS_SQL = "E' \\t\\r\\n\\v\\f'";
export const MAX_RETIREMENT_HOPS = 5;

export function trimAsciiWs(value: string): string {
  return value.replace(ASCII_WS_TRIM_RE, '');
}

function jsonbText(value: unknown): string {
  if (value === null || value === undefined) return '';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** JS mirror of `retiredPageSql` for in-memory frontmatter checks (matches Postgres `jsonb ->> key` coercion and `btrim(..., E' \t\r\n\v\f')`). */
export function isRetiredPageFrontmatter(frontmatter: Record<string, unknown> | null | undefined): boolean {
  if (!frontmatter || typeof frontmatter !== 'object') return false;
  const canonical = jsonbText(frontmatter.canonical).toLowerCase();
  if (canonical === 'false' || canonical === 'no') return true;
  if (trimAsciiWs(jsonbText(frontmatter.superseded_by)) !== '') return true;
  if (trimAsciiWs(jsonbText(frontmatter.merged_into)) !== '') return true;
  if (RETIRED_STATUS_RE.test(jsonbText(frontmatter.status))) return true;
  return false;
}

export function retiredPageSql(p: string): string {
  return `(lower(COALESCE(${p}.frontmatter->>'canonical', '')) IN ('false', 'no')
    OR btrim(COALESCE(${p}.frontmatter->>'superseded_by', ''), ${RETIRED_WS_SQL}) <> ''
    OR btrim(COALESCE(${p}.frontmatter->>'merged_into', ''), ${RETIRED_WS_SQL}) <> ''
    OR lower(COALESCE(${p}.frontmatter->>'status', '')) ~ '(^|[^a-z])(alias|redirect|redirected)([^a-z]|$)')`;
}

/** A frontmatter redirect value as a slug: `[[people/x|X]]`, `people/x.md` and `/people/x` are `people/x`. */
export function redirectSlug(value: string): string | null {
  const slug = trimAsciiWs(trimAsciiWs(value).replace(/^\[\[/, '').replace(/\]\]$/, '').split('|')[0]).replace(/\.md$/i, '').replace(/^\/+/, '');
  return slug || null;
}
