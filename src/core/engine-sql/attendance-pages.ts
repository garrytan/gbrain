/**
 * The attendance lookup of frontmatter link extraction (src/core/link-extraction.ts `makeResolver` `resolveAttendance`):
 * the live person pages of a source an attendee can mean, by slug, folded title or alias, page alias, email, or first
 * name. The statement is the caller's, byte for byte, and both SQL engines run it through their own `executeRaw`. The
 * Rust store serves the same member (rust/crates/gbrain-store/src/meeting_pages.rs).
 */
import type { BrainEngine } from '../engine.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

/** What the caller has parsed of an attendee: the parts the lookup compares a page against. */
export interface AttendanceQuery {
  /** The lowercased email the entry names, or ''. */
  email: string;
  /** The LIKE pattern (`\` escaped) a single-word entry's first name must match a folded title by, or ''. */
  firstPrefix: string;
  /** The entry's name through `attendanceNameKey` (accent-folded, lowercased), or '' for a path-shaped name. */
  foldedName: string;
}

/** One candidate page: its slug and why it matched. */
export interface AttendanceMatch {
  slug: string;
  by_email: boolean;
  exact: boolean;
  has_email: boolean;
}

/** `lower(normalize(x, NFKD))`, combining marks dropped, stroke and ligature letters spelled out, whitespace collapsed. */
const foldSql = (expr: string) => `trim(regexp_replace(replace(replace(replace(replace(translate(regexp_replace(lower(normalize(${expr}, NFKD)), U&'[\\0300-\\036f]', '', 'g'),'đðøłħŧı','ddolhti'),'ß','ss'),'æ','ae'),'œ','oe'),'þ','th'), '[[:space:]]+', ' ', 'g'))`;
/** A frontmatter field as a jsonb array: an array as it is, a string as a one-element array, anything else empty. */
const jbArr = (f: string) => `CASE WHEN jsonb_typeof(frontmatter->'${f}')='array' THEN frontmatter->'${f}' WHEN jsonb_typeof(frontmatter->'${f}')='string' THEN jsonb_build_array(frontmatter->>'${f}') ELSE '[]'::jsonb END`;

/**
 * Up to four live `person` pages of the source an attendee can mean, as `{ slug, by_email, exact, has_email }`, best
 * first (`by_email` pages, then `exact` ones, then by slug). A page is a candidate when it is `exact` (its slug is one of
 * `slugs`, or the entry's `name` is its title, a frontmatter alias or a page alias under `lower()` or the accent fold
 * `foldedName`), carries the entry's `email` in frontmatter `email`/`emails` (`by_email`), or has a folded title that
 * starts with the first name `firstPrefix`. `has_email` says the page carries any email. The caller resolves the entry
 * from these rows.
 */
export async function listAttendanceMatches(raw: Raw, sourceId: string, slugs: readonly string[], name: string, query: AttendanceQuery): Promise<AttendanceMatch[]> {
  const emailMatchSql = `($4::text <> '' AND (EXISTS (SELECT 1 FROM jsonb_array_elements_text(${jbArr('email')}) em WHERE lower(regexp_replace(trim(em),'^mailto:','','i'))=$4) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(${jbArr('emails')}) em WHERE lower(regexp_replace(trim(em),'^mailto:','','i'))=$4)))`;
  const exactSql = `(slug=ANY($2::text[]) OR ($3::text <> '' AND (${foldSql('title')}=$6 OR lower(title)=lower($3) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(${jbArr('aliases')}) al WHERE lower(al)=lower($3) OR ${foldSql('al')}=$6) OR ($6::text <> '' AND EXISTS (SELECT 1 FROM page_aliases pa WHERE pa.source_id=pages.source_id AND pa.slug=pages.slug AND pa.alias_norm=$6)))))`;
  const hasEmailSql = `(EXISTS (SELECT 1 FROM jsonb_array_elements_text(${jbArr('email')}) em WHERE trim(em) LIKE '%@%') OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(${jbArr('emails')}) em WHERE trim(em) LIKE '%@%'))`;
  return raw.executeRaw<AttendanceMatch>(`SELECT slug,
        ${emailMatchSql} AS by_email, ${exactSql} AS exact, ${hasEmailSql} AS has_email
        FROM pages
        WHERE source_id=$1 AND deleted_at IS NULL AND type='person'
          AND (${exactSql} OR ${emailMatchSql} OR ($5::text <> '' AND ${foldSql('title')} LIKE $5 ESCAPE '\\'))
        ORDER BY by_email DESC, exact DESC, slug ASC
        LIMIT 4`,
  [sourceId, [...slugs], name, query.email, query.firstPrefix, query.foldedName]);
}
