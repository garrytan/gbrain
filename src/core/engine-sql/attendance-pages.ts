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

/**
 * The statement of `listAttendanceMatches`, master's caller text byte for byte (pinned by
 * test/engine-sql-caller-raw-sql-pins.test.ts). It is one constant because its placeholders repeat ($3, $4 and $6 occur
 * several times), and engine-sql may hand-number placeholders only in constant text (scripts/check-engine-sql-dynamic.ts).
 * `exact` is the slug, title, alias or page-alias match under `lower()` or the NFKD accent fold (combining marks dropped,
 * stroke and ligature letters spelled out, whitespace collapsed); a frontmatter `email`/`emails`/`aliases` field counts as
 * a one-element array when it is a string.
 */
const ATTENDANCE_MATCH_SQL = `SELECT slug,
        ($4::text <> '' AND (EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'email')='array' THEN frontmatter->'email' WHEN jsonb_typeof(frontmatter->'email')='string' THEN jsonb_build_array(frontmatter->>'email') ELSE '[]'::jsonb END) em WHERE lower(regexp_replace(trim(em),'^mailto:','','i'))=$4) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'emails')='array' THEN frontmatter->'emails' WHEN jsonb_typeof(frontmatter->'emails')='string' THEN jsonb_build_array(frontmatter->>'emails') ELSE '[]'::jsonb END) em WHERE lower(regexp_replace(trim(em),'^mailto:','','i'))=$4))) AS by_email, (slug=ANY($2::text[]) OR ($3::text <> '' AND (trim(regexp_replace(replace(replace(replace(replace(translate(regexp_replace(lower(normalize(title, NFKD)), U&'[\\0300-\\036f]', '', 'g'),'đðøłħŧı','ddolhti'),'ß','ss'),'æ','ae'),'œ','oe'),'þ','th'), '[[:space:]]+', ' ', 'g'))=$6 OR lower(title)=lower($3) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'aliases')='array' THEN frontmatter->'aliases' WHEN jsonb_typeof(frontmatter->'aliases')='string' THEN jsonb_build_array(frontmatter->>'aliases') ELSE '[]'::jsonb END) al WHERE lower(al)=lower($3) OR trim(regexp_replace(replace(replace(replace(replace(translate(regexp_replace(lower(normalize(al, NFKD)), U&'[\\0300-\\036f]', '', 'g'),'đðøłħŧı','ddolhti'),'ß','ss'),'æ','ae'),'œ','oe'),'þ','th'), '[[:space:]]+', ' ', 'g'))=$6) OR ($6::text <> '' AND EXISTS (SELECT 1 FROM page_aliases pa WHERE pa.source_id=pages.source_id AND pa.slug=pages.slug AND pa.alias_norm=$6))))) AS exact, (EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'email')='array' THEN frontmatter->'email' WHEN jsonb_typeof(frontmatter->'email')='string' THEN jsonb_build_array(frontmatter->>'email') ELSE '[]'::jsonb END) em WHERE trim(em) LIKE '%@%') OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'emails')='array' THEN frontmatter->'emails' WHEN jsonb_typeof(frontmatter->'emails')='string' THEN jsonb_build_array(frontmatter->>'emails') ELSE '[]'::jsonb END) em WHERE trim(em) LIKE '%@%')) AS has_email
        FROM pages
        WHERE source_id=$1 AND deleted_at IS NULL AND type='person'
          AND ((slug=ANY($2::text[]) OR ($3::text <> '' AND (trim(regexp_replace(replace(replace(replace(replace(translate(regexp_replace(lower(normalize(title, NFKD)), U&'[\\0300-\\036f]', '', 'g'),'đðøłħŧı','ddolhti'),'ß','ss'),'æ','ae'),'œ','oe'),'þ','th'), '[[:space:]]+', ' ', 'g'))=$6 OR lower(title)=lower($3) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'aliases')='array' THEN frontmatter->'aliases' WHEN jsonb_typeof(frontmatter->'aliases')='string' THEN jsonb_build_array(frontmatter->>'aliases') ELSE '[]'::jsonb END) al WHERE lower(al)=lower($3) OR trim(regexp_replace(replace(replace(replace(replace(translate(regexp_replace(lower(normalize(al, NFKD)), U&'[\\0300-\\036f]', '', 'g'),'đðøłħŧı','ddolhti'),'ß','ss'),'æ','ae'),'œ','oe'),'þ','th'), '[[:space:]]+', ' ', 'g'))=$6) OR ($6::text <> '' AND EXISTS (SELECT 1 FROM page_aliases pa WHERE pa.source_id=pages.source_id AND pa.slug=pages.slug AND pa.alias_norm=$6))))) OR ($4::text <> '' AND (EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'email')='array' THEN frontmatter->'email' WHEN jsonb_typeof(frontmatter->'email')='string' THEN jsonb_build_array(frontmatter->>'email') ELSE '[]'::jsonb END) em WHERE lower(regexp_replace(trim(em),'^mailto:','','i'))=$4) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'emails')='array' THEN frontmatter->'emails' WHEN jsonb_typeof(frontmatter->'emails')='string' THEN jsonb_build_array(frontmatter->>'emails') ELSE '[]'::jsonb END) em WHERE lower(regexp_replace(trim(em),'^mailto:','','i'))=$4))) OR ($5::text <> '' AND trim(regexp_replace(replace(replace(replace(replace(translate(regexp_replace(lower(normalize(title, NFKD)), U&'[\\0300-\\036f]', '', 'g'),'đðøłħŧı','ddolhti'),'ß','ss'),'æ','ae'),'œ','oe'),'þ','th'), '[[:space:]]+', ' ', 'g')) LIKE $5 ESCAPE '\\'))
        ORDER BY by_email DESC, exact DESC, slug ASC
        LIMIT 4`;

/**
 * Up to four live `person` pages of the source an attendee can mean, as `{ slug, by_email, exact, has_email }`, best
 * first (`by_email` pages, then `exact` ones, then by slug). A page is a candidate when it is `exact` (its slug is one of
 * `slugs`, or the entry's `name` is its title, a frontmatter alias or a page alias under `lower()` or the accent fold
 * `foldedName`), carries the entry's `email` in frontmatter `email`/`emails` (`by_email`), or has a folded title that
 * starts with the first name `firstPrefix`. `has_email` says the page carries any email. The caller resolves the entry
 * from these rows.
 */
export async function listAttendanceMatches(raw: Raw, sourceId: string, slugs: readonly string[], name: string, query: AttendanceQuery): Promise<AttendanceMatch[]> {
  return raw.executeRaw<AttendanceMatch>(ATTENDANCE_MATCH_SQL,
  [sourceId, [...slugs], name, query.email, query.firstPrefix, query.foldedName]);
}
