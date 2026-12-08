/**
 * The attendance lookup of frontmatter link extraction (src/core/link-extraction.ts `makeResolver` `resolveAttendance`):
 * the live `person` pages of a source one attendee entry can mean — by slug, by folded or `lower()` title/alias
 * (frontmatter `aliases` and the `page_aliases` alias table), or by a frontmatter `email`/`emails` address. The
 * statement is GST-5469's (commit 3752997fb9), byte for byte, and both SQL engines run it through their own
 * `executeRaw`. The Rust store serves the same member (rust/crates/gbrain-store/src/meeting_pages.rs).
 */
import type { BrainEngine } from '../engine.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

/** What `resolveAttendance` asks about one attendee entry, beside the slug candidates `slugs` already carry. */
export interface AttendanceMatchQuery {
  /** The entry's lookup name (an explicit slug or the parsed name); '' when only an email is known. */
  name: string;
  /** The entry's email address, lowercased with a `mailto:` prefix removed; '' when the entry gave none. */
  email: string;
  /** The name folded by `attendanceNameKey` when `name` has no `/` (a slug needs no folding), else ''. */
  foldedName: string;
  /** `escapeSqlLike(foldedName) + ' %'` for a single-word name (a folded-title prefix), else ''. */
  firstPrefix: string;
}

/** One candidate page: its slug and how the entry matched it. */
export interface AttendanceMatchRow { slug: string; by_email: boolean; exact: boolean; has_email: boolean }

/** Folds a SQL text expression the way `attendanceNameKey` folds a name (NFKD, accents, ligatures, spaces). */
const foldSql = (expr: string) => `trim(regexp_replace(replace(replace(replace(replace(translate(regexp_replace(lower(normalize(${expr}, NFKD)), U&'[\\0300-\\036f]', '', 'g'),'đðøłħŧı','ddolhti'),'ß','ss'),'æ','ae'),'œ','oe'),'þ','th'), '[[:space:]]+', ' ', 'g'))`;
/** A frontmatter field as a text array, whether the page stores it as an array or a single string. */
const jbArr = (f: string) => `CASE WHEN jsonb_typeof(frontmatter->'${f}')='array' THEN frontmatter->'${f}' WHEN jsonb_typeof(frontmatter->'${f}')='string' THEN jsonb_build_array(frontmatter->>'${f}') ELSE '[]'::jsonb END`;
const emailMatchSql = `($4::text <> '' AND (EXISTS (SELECT 1 FROM jsonb_array_elements_text(${jbArr('email')}) em WHERE lower(regexp_replace(trim(em),'^mailto:','','i'))=$4) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(${jbArr('emails')}) em WHERE lower(regexp_replace(trim(em),'^mailto:','','i'))=$4)))`;
const exactSql = `(slug=ANY($2::text[]) OR ($3::text <> '' AND (${foldSql('title')}=$6 OR lower(title)=lower($3) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(${jbArr('aliases')}) al WHERE lower(al)=lower($3) OR ${foldSql('al')}=$6) OR ($6::text <> '' AND EXISTS (SELECT 1 FROM page_aliases pa WHERE pa.source_id=pages.source_id AND pa.slug=pages.slug AND pa.alias_norm=$6)))))`;
const hasEmailSql = `(EXISTS (SELECT 1 FROM jsonb_array_elements_text(${jbArr('email')}) em WHERE trim(em) LIKE '%@%') OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(${jbArr('emails')}) em WHERE trim(em) LIKE '%@%'))`;

/**
 * The live `person` pages of the source that one attendee entry can mean: whose slug is one of `slugs`, whose title or
 * a frontmatter `aliases` entry equals `query.name` under `lower()` or `query.foldedName` under the fold, whose
 * `page_aliases` alias_norm is `query.foldedName`, whose frontmatter `email`/`emails` holds `query.email`, or — for a
 * single-word name — whose folded title starts with `query.firstPrefix`. At most four rows, best matches first
 * (by email, then exact, then slug). The caller resolves an entry by precedence over these rows.
 */
export async function listAttendanceMatches(raw: Raw, sourceId: string, slugs: readonly string[], query: AttendanceMatchQuery): Promise<AttendanceMatchRow[]> {
  const rows = await raw.executeRaw<{ slug: string; by_email: boolean; exact: boolean; has_email: boolean }>(`SELECT slug,
        ${emailMatchSql} AS by_email, ${exactSql} AS exact, ${hasEmailSql} AS has_email
        FROM pages
        WHERE source_id=$1 AND deleted_at IS NULL AND type='person'
          AND (${exactSql} OR ${emailMatchSql} OR ($5::text <> '' AND ${foldSql('title')} LIKE $5 ESCAPE '\\'))
        ORDER BY by_email DESC, exact DESC, slug ASC
        LIMIT 4`,
  [sourceId, [...slugs], query.name, query.email, query.firstPrefix, query.foldedName]);
  return rows.map(row =>
    ({ slug: row.slug, by_email: row.by_email === true, exact: row.exact === true, has_email: row.has_email === true }));
}
