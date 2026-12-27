/**
 * Bounded title-prefix metadata candidate arm for strict keyword search
 * (`match: "keyword"`). Reuses the existing `idx_pages_trgm` GIN trigram index
 * on `pages.title` with zero schema migrations.
 *
 * Parses websearch-style `OR` alternatives identically to `keyword-handles.ts`:
 * any alternative with a `-` negation or mixed quoted/bare segments produces no
 * title-prefix candidate so the arm never bypasses exclusions or phrase order.
 * Prefixes shorter than MIN_TITLE_PREFIX_LEN (3) are skipped so `idx_pages_trgm`
 * stays eligible on both PGLite and PostgreSQL.
 */
import { escapeLikePattern } from '../cjk.ts';

/** At most this many title-prefix OR alternatives per query. */
export const MAX_TITLE_PREFIXES = 16;
/** Minimum normalized prefix length so pg_trgm GIN index (idx_pages_trgm) can serve ILIKE. */
export const MIN_TITLE_PREFIX_LEN = 3;
/** Maximum normalized prefix length to keep title-prefix predicates bounded. */
export const MAX_TITLE_PREFIX_LEN = 200;

/** Exact title match score (before source boost factor). */
export const TITLE_EXACT_SCORE = 1.0;
/** Non-exact title-prefix floor (recovers body-miss pages without perturbing chunk ts_rank tiers). */
export const TITLE_PREFIX_SCORE = 1e-6;

/**
 * Extract normalized title-prefix candidates from a websearch query, or null
 * when no alternative qualifies.
 */
export function titlePrefixes(query: string): string[] | null {
  const seen = new Set<string>();
  const out: string[] = [];
  let parts: Array<{ kind: 'quoted' | 'bare'; text: string }> = [];
  let excluded = false;

  const endAlternative = () => {
    if (!excluded && parts.length > 0 && out.length < MAX_TITLE_PREFIXES) {
      let candidate: string | null = null;
      if (parts.length === 1 && parts[0]!.kind === 'quoted') {
        candidate = parts[0]!.text;
      } else if (parts.every(p => p.kind === 'bare')) {
        candidate = parts.map(p => p.text).join(' ').replace(/\s+/g, ' ').trim();
      }
      if (candidate && candidate.length >= MIN_TITLE_PREFIX_LEN && candidate.length <= MAX_TITLE_PREFIX_LEN && /[\p{L}\p{N}]/u.test(candidate)) {
        const key = candidate.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          out.push(candidate);
        }
      }
    }
    parts = [];
    excluded = false;
  };

  for (const m of query.normalize('NFKC').matchAll(/"([^"]*)(?:"|$)|([^\s"]+)/g)) {
    const bare = m[2];
    if (bare !== undefined) {
      if (bare.toLowerCase() === 'or') {
        endAlternative();
      } else if (bare.startsWith('-')) {
        excluded = true;
      } else {
        parts.push({ kind: 'bare', text: bare });
      }
    } else {
      const phrase = m[1]!.trim().replace(/\s+/g, ' ');
      if (phrase !== '') parts.push({ kind: 'quoted', text: phrase });
    }
  }
  endAlternative();
  return out.length ? out : null;
}

/**
 * Build the SQL WHERE predicate and exact-title expression for `prefixes`.
 * Uses `ILIKE $pat ESCAPE '\'` (served by `idx_pages_trgm`) plus a non-alphanumeric
 * boundary check so prefixes never match mid-word (e.g. "Amber" does not match "Ambergris").
 */
export function buildTitlePrefixMatchSql(
  pageAlias: string,
  prefixes: readonly string[],
  params: unknown[],
): { where: string; exactSql: string } {
  const whereArms: string[] = [];
  const exactArms: string[] = [];
  for (const prefix of prefixes) {
    const patParam = `$${params.push(`${escapeLikePattern(prefix)}%`)}`;
    const exactParam = `$${params.push(prefix)}`;
    const exact = `lower(btrim(${pageAlias}.title)) = lower(${exactParam})`;
    exactArms.push(exact);
    whereArms.push(
      `(${pageAlias}.title ILIKE ${patParam} ESCAPE '\\' AND (${exact} OR substr(lower(${pageAlias}.title), char_length(lower(${exactParam})) + 1, 1) ~ '[^[:alnum:]]'))`,
    );
  }
  return {
    where: whereArms.length === 1 ? whereArms[0]! : `(${whereArms.join(' OR ')})`,
    exactSql: exactArms.length === 1 ? exactArms[0]! : `(${exactArms.join(' OR ')})`,
  };
}

/** #7338: whether any page title starts with one of `prefixes`, by the arm's own predicate and no other page filter. */
export function buildTitlePrefixProbe(prefixes: readonly string[]): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  const { where } = buildTitlePrefixMatchSql('p', prefixes, params);
  return { sql: `SELECT EXISTS (SELECT 1 FROM pages p WHERE ${where}) AS hit`, params };
}
