/**
 * The attendance lookup of frontmatter link extraction (link-extraction.ts `resolveAttendance`): the live `person`
 * pages of one source an attendee entry can name. One SQL implementation for both engines; the statement text is the
 * one link-extraction.ts sent through `executeRaw`. The choice of the one page an entry resolves to stays in the
 * caller.
 */
import type { EngineRawRead } from './cli-reads-ops.ts';

/** What one attendee entry looks for. Every field is the caller's: `firstPrefix` is a LIKE pattern, escaped. */
export interface AttendanceLookup {
  /** The candidate slugs the entry spells (exact). */
  slugs: readonly string[];
  /** The explicit slug or name of the entry, or ''. */
  lookupName: string;
  /** The lowered email of the entry, or ''. */
  email: string;
  /** `<folded first name> %` for a one-word name, or ''. */
  firstPrefix: string;
  /** The folded name (link-extraction.ts `attendanceNameKey`), or ''. */
  foldedName: string;
}

/** One candidate person page: whether its email, its slug, title or alias names the entry, and whether it has an email. */
export interface AttendanceMatchRow { slug: string; by_email: boolean; exact: boolean; has_email: boolean }

const foldSql = (expr: string) => `trim(regexp_replace(replace(replace(replace(replace(translate(regexp_replace(lower(normalize(${expr}, NFKD)), U&'[\\0300-\\036f]', '', 'g'),'đðøłħŧı','ddolhti'),'ß','ss'),'æ','ae'),'œ','oe'),'þ','th'), '[[:space:]]+', ' ', 'g'))`;
const jbArr = (f: string) => `CASE WHEN jsonb_typeof(frontmatter->'${f}')='array' THEN frontmatter->'${f}' WHEN jsonb_typeof(frontmatter->'${f}')='string' THEN jsonb_build_array(frontmatter->>'${f}') ELSE '[]'::jsonb END`;
// The bound-parameter references, each a static constant: engine-sql composes no `$n` into a template
// (check:engine-sql-dynamic), and the rendered statement stays the text link-extraction.ts sent.
// $1 sourceId, $2 slugs, $3 lookupName, $4 email, $5 firstPrefix, $6 foldedName.
const SOURCE_PARAM = 'source_id=$1';
const SLUGS_PARAM = 'slug=ANY($2::text[])';
const NAME_SET = "$3::text <> ''";
const NAME_LOWER = 'lower($3)';
const EMAIL_SET = "$4::text <> ''";
const EMAIL_EQ = '=$4';
const PREFIX_SET = "$5::text <> ''";
const PREFIX_LIKE = " LIKE $5 ESCAPE '\\'";
const FOLDED_SET = "$6::text <> ''";
const FOLDED_EQ = '=$6';
const ALIAS_NORM_EQ = 'pa.alias_norm=$6';

const emailMatchSql = `(${EMAIL_SET} AND (EXISTS (SELECT 1 FROM jsonb_array_elements_text(${jbArr('email')}) em WHERE lower(regexp_replace(trim(em),'^mailto:','','i'))${EMAIL_EQ}) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(${jbArr('emails')}) em WHERE lower(regexp_replace(trim(em),'^mailto:','','i'))${EMAIL_EQ})))`;
const exactSql = `(${SLUGS_PARAM} OR (${NAME_SET} AND (${foldSql('title')}${FOLDED_EQ} OR lower(title)=${NAME_LOWER} OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(${jbArr('aliases')}) al WHERE lower(al)=${NAME_LOWER} OR ${foldSql('al')}${FOLDED_EQ}) OR (${FOLDED_SET} AND EXISTS (SELECT 1 FROM page_aliases pa WHERE pa.source_id=pages.source_id AND pa.slug=pages.slug AND ${ALIAS_NORM_EQ})))))`;
const hasEmailSql = `(EXISTS (SELECT 1 FROM jsonb_array_elements_text(${jbArr('email')}) em WHERE trim(em) LIKE '%@%') OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(${jbArr('emails')}) em WHERE trim(em) LIKE '%@%'))`;

const ATTENDANCE_SQL = `SELECT slug,
        ${emailMatchSql} AS by_email, ${exactSql} AS exact, ${hasEmailSql} AS has_email
        FROM pages
        WHERE ${SOURCE_PARAM} AND deleted_at IS NULL AND type='person'
          AND (${exactSql} OR ${emailMatchSql} OR (${PREFIX_SET} AND ${foldSql('title')}${PREFIX_LIKE}))
        ORDER BY by_email DESC, exact DESC, slug ASC
        LIMIT 4`;

/**
 * At most four live `person` pages of `sourceId` whose email matches `lookup.email`, whose slug, title or alias names
 * the entry (`exact`), or whose folded title starts with `lookup.firstPrefix`: email matches first, then exact ones,
 * then by slug.
 */
export async function listAttendanceMatches(raw: EngineRawRead, sourceId: string, lookup: AttendanceLookup): Promise<AttendanceMatchRow[]> {
  return raw<AttendanceMatchRow>(ATTENDANCE_SQL,
    [sourceId, [...lookup.slugs], lookup.lookupName, lookup.email, lookup.firstPrefix, lookup.foldedName]);
}
