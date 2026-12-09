/**
 * The attendance lookup of frontmatter link extraction (src/core/link-extraction.ts `makeResolver` `resolveAttendance`):
 * the live person pages of a source an attendee name can mean. The statement is the caller's, byte for byte, and both
 * SQL engines run it through their own `executeRaw`. The Rust store serves the same member
 * (rust/crates/gbrain-store/src/meeting_pages.rs).
 */
import type { BrainEngine } from '../engine.ts';
import { renderFragment, sqlFragment, type SqlFragment } from './fragment.ts';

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

/**
 * The attendance statement binds each resolver input once, then references it through `query` wherever the prior
 * statement reused a positional placeholder. This preserves the resolver's six input values and every predicate while
 * avoiding hand-numbered placeholders in composed SQL.
 */
function attendanceMatchesFragment(sourceId: string, query: AttendanceMatchQuery): SqlFragment {
  return sqlFragment`WITH query AS (
      SELECT ${sourceId}::text AS source_id, ${[...query.slugs]}::text[] AS slugs, ${query.name}::text AS name,
        ${query.email}::text AS email, ${query.firstPrefix}::text AS first_prefix, ${query.foldedName}::text AS folded_name
    )
    SELECT slug,
      (q.email <> '' AND (EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'email')='array' THEN frontmatter->'email' WHEN jsonb_typeof(frontmatter->'email')='string' THEN jsonb_build_array(frontmatter->>'email') ELSE '[]'::jsonb END) em WHERE lower(regexp_replace(trim(em),'^mailto:','','i'))=q.email) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'emails')='array' THEN frontmatter->'emails' WHEN jsonb_typeof(frontmatter->'emails')='string' THEN jsonb_build_array(frontmatter->>'emails') ELSE '[]'::jsonb END) em WHERE lower(regexp_replace(trim(em),'^mailto:','','i'))=q.email))) AS by_email,
      (slug=ANY(q.slugs) OR (q.name <> '' AND (trim(regexp_replace(replace(replace(replace(replace(translate(regexp_replace(lower(normalize(title, NFKD)), U&'[\\0300-\\036f]', '', 'g'),'đðøłħŧı','ddolhti'),'ß','ss'),'æ','ae'),'œ','oe'),'þ','th'), '[[:space:]]+', ' ', 'g'))=q.folded_name OR lower(title)=lower(q.name) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'aliases')='array' THEN frontmatter->'aliases' WHEN jsonb_typeof(frontmatter->'aliases')='string' THEN jsonb_build_array(frontmatter->>'aliases') ELSE '[]'::jsonb END) al WHERE lower(al)=lower(q.name) OR trim(regexp_replace(replace(replace(replace(replace(translate(regexp_replace(lower(normalize(al, NFKD)), U&'[\\0300-\\036f]', '', 'g'),'đðøłħŧı','ddolhti'),'ß','ss'),'æ','ae'),'œ','oe'),'þ','th'), '[[:space:]]+', ' ', 'g'))=q.folded_name) OR (q.folded_name <> '' AND EXISTS (SELECT 1 FROM page_aliases pa WHERE pa.source_id=pages.source_id AND pa.slug=pages.slug AND pa.alias_norm=q.folded_name))))) AS exact,
      (EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'email')='array' THEN frontmatter->'email' WHEN jsonb_typeof(frontmatter->'email')='string' THEN jsonb_build_array(frontmatter->>'email') ELSE '[]'::jsonb END) em WHERE trim(em) LIKE '%@%') OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'emails')='array' THEN frontmatter->'emails' WHEN jsonb_typeof(frontmatter->'emails')='string' THEN jsonb_build_array(frontmatter->>'emails') ELSE '[]'::jsonb END) em WHERE trim(em) LIKE '%@%')) AS has_email
    FROM pages CROSS JOIN query q
    WHERE pages.source_id=q.source_id AND deleted_at IS NULL AND type='person'
      AND ((slug=ANY(q.slugs) OR (q.name <> '' AND (trim(regexp_replace(replace(replace(replace(replace(translate(regexp_replace(lower(normalize(title, NFKD)), U&'[\\0300-\\036f]', '', 'g'),'đðøłħŧı','ddolhti'),'ß','ss'),'æ','ae'),'œ','oe'),'þ','th'), '[[:space:]]+', ' ', 'g'))=q.folded_name OR lower(title)=lower(q.name) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'aliases')='array' THEN frontmatter->'aliases' WHEN jsonb_typeof(frontmatter->'aliases')='string' THEN jsonb_build_array(frontmatter->>'aliases') ELSE '[]'::jsonb END) al WHERE lower(al)=lower(q.name) OR trim(regexp_replace(replace(replace(replace(replace(translate(regexp_replace(lower(normalize(al, NFKD)), U&'[\\0300-\\036f]', '', 'g'),'đðøłħŧı','ddolhti'),'ß','ss'),'æ','ae'),'œ','oe'),'þ','th'), '[[:space:]]+', ' ', 'g'))=q.folded_name) OR (q.folded_name <> '' AND EXISTS (SELECT 1 FROM page_aliases pa WHERE pa.source_id=pages.source_id AND pa.slug=pages.slug AND pa.alias_norm=q.folded_name))))) OR (q.email <> '' AND (EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'email')='array' THEN frontmatter->'email' WHEN jsonb_typeof(frontmatter->'email')='string' THEN jsonb_build_array(frontmatter->>'email') ELSE '[]'::jsonb END) em WHERE lower(regexp_replace(trim(em),'^mailto:','','i'))=q.email) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'emails')='array' THEN frontmatter->'emails' WHEN jsonb_typeof(frontmatter->'emails')='string' THEN jsonb_build_array(frontmatter->>'emails') ELSE '[]'::jsonb END) em WHERE lower(regexp_replace(trim(em),'^mailto:','','i'))=q.email))) OR (q.first_prefix <> '' AND trim(regexp_replace(replace(replace(replace(replace(translate(regexp_replace(lower(normalize(title, NFKD)), U&'[\\0300-\\036f]', '', 'g'),'đðøłħŧı','ddolhti'),'ß','ss'),'æ','ae'),'œ','oe'),'þ','th'), '[[:space:]]+', ' ', 'g')) LIKE q.first_prefix ESCAPE '\\'))
    ORDER BY by_email DESC, exact DESC, slug ASC
    LIMIT 4`;
}

/**
 * The live person pages of a source an attendee can mean. This preserves the resolver's exact-name, normalized alias,
 * page-alias, email and unambiguous first-name matching, in the order that determines its answer.
 */
export async function listAttendanceMatches(raw: Raw, sourceId: string, query: AttendanceMatchQuery): Promise<AttendanceMatch[]> {
  const { text, params } = renderFragment(attendanceMatchesFragment(sourceId, query));
  const matches = await raw.executeRaw<{ slug: string; by_email: boolean; exact: boolean; has_email: boolean }>(text, params);
  return matches.map(row => ({ slug: row.slug, byEmail: row.by_email, exact: row.exact, hasEmail: row.has_email }));
}
