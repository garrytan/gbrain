/**
 * The attendance lookup of frontmatter link extraction (src/core/link-extraction.ts `makeResolver` `resolveAttendance`):
 * the live person pages of a source an attendee name can mean. The statement is the caller's, byte for byte, and both
 * SQL engines run it through their own `executeRaw`. The Rust store serves the same member
 * (rust/crates/gbrain-store/src/meeting_pages.rs).
 */
import type { BrainEngine } from '../engine.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

/** The expanded attendance identity query that `makeResolver().resolveAttendance` evaluates. */
export interface AttendanceMatchQuery {
  slugs: readonly string[];
  name: string;
  email: string;
  firstPrefix: string;
  foldedName: string;
}

export interface AttendanceMatch {
  slug: string;
  byEmail: boolean;
  exact: boolean;
  hasEmail: boolean;
}

/** The SQL text is exported for the raw-SQL preservation pin. */
export function attendanceMatchesSql(): string {
  const foldSql = (expr: string) => `trim(regexp_replace(replace(replace(replace(replace(translate(regexp_replace(lower(normalize(${expr}, NFKD)), U&'[\\0300-\\036f]', '', 'g'),'đðøłħŧı','ddolhti'),'ß','ss'),'æ','ae'),'œ','oe'),'þ','th'), '[[:space:]]+', ' ', 'g'))`;
  const jbArr = (field: string) => `CASE WHEN jsonb_typeof(frontmatter->'${field}')='array' THEN frontmatter->'${field}' WHEN jsonb_typeof(frontmatter->'${field}')='string' THEN jsonb_build_array(frontmatter->>'${field}') ELSE '[]'::jsonb END`;
  const emailMatchSql = `($4::text <> '' AND (EXISTS (SELECT 1 FROM jsonb_array_elements_text(${jbArr('email')}) em WHERE lower(regexp_replace(trim(em),'^mailto:','','i'))=$4) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(${jbArr('emails')}) em WHERE lower(regexp_replace(trim(em),'^mailto:','','i'))=$4)))`;
  const exactSql = `(slug=ANY($2::text[]) OR ($3::text <> '' AND (${foldSql('title')}=$6 OR lower(title)=lower($3) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(${jbArr('aliases')}) al WHERE lower(al)=lower($3) OR ${foldSql('al')}=$6) OR ($6::text <> '' AND EXISTS (SELECT 1 FROM page_aliases pa WHERE pa.source_id=pages.source_id AND pa.slug=pages.slug AND pa.alias_norm=$6)))))`;
  const hasEmailSql = `(EXISTS (SELECT 1 FROM jsonb_array_elements_text(${jbArr('email')}) em WHERE trim(em) LIKE '%@%') OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(${jbArr('emails')}) em WHERE trim(em) LIKE '%@%'))`;
  return `SELECT slug,
        ${emailMatchSql} AS by_email, ${exactSql} AS exact, ${hasEmailSql} AS has_email
        FROM pages
        WHERE source_id=$1 AND deleted_at IS NULL AND type='person'
          AND (${exactSql} OR ${emailMatchSql} OR ($5::text <> '' AND ${foldSql('title')} LIKE $5 ESCAPE '\\'))
        ORDER BY by_email DESC, exact DESC, slug ASC
        LIMIT 4`;
}

/**
 * The live person pages of a source an attendee can mean. This preserves the resolver's exact-name, normalized alias,
 * page-alias, email and unambiguous first-name matching, in the order that determines its answer.
 */
export async function listAttendanceMatches(raw: Raw, sourceId: string, query: AttendanceMatchQuery): Promise<AttendanceMatch[]> {
  const matches = await raw.executeRaw<{ slug: string; by_email: boolean; exact: boolean; has_email: boolean }>(attendanceMatchesSql(),
  [sourceId, [...query.slugs], query.name, query.email, query.firstPrefix, query.foldedName]);
  return matches.map(row => ({ slug: row.slug, byEmail: row.by_email, exact: row.exact, hasEmail: row.has_email }));
}
