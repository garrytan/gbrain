/**
 * The attendance lookup of frontmatter link extraction (src/core/link-extraction.ts `makeResolver` `resolveAttendance`):
 * the live person pages of a source an attendee name can mean. Both SQL engines execute this typed
 * member; the Rust store implements the same selection in meeting_pages.rs.
 */
import type { BrainEngine } from '../engine.ts';
import { renderFragment, sqlFragment } from './fragment.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

export interface AttendanceMatchInput {
  email: string;
  firstPrefix: string;
  foldedName: string;
}

export interface AttendanceMatchRow {
  slug: string;
  by_email: boolean;
  exact: boolean;
  has_email: boolean;
}

/**
 * Up to four candidate live person pages, ordered by e-mail evidence, exact identity evidence,
 * then bytewise slug. `firstPrefix` is already escaped for SQL LIKE with `\\` as its escape
 * character; it is a parameter rather than interpolated attendee text.
 */
export async function listAttendanceMatches(
  raw: Raw,
  sourceId: string,
  slugs: readonly string[],
  name: string,
  match: AttendanceMatchInput,
): Promise<AttendanceMatchRow[]> {
  const statement = sqlFragment`WITH input AS (
    SELECT ${sourceId}::text AS source_id, ${[...slugs]}::text[] AS slugs, ${name}::text AS name,
      ${match.email}::text AS email, ${match.firstPrefix}::text AS first_prefix, ${match.foldedName}::text AS folded_name
  )
  SELECT slug,
    (i.email <> '' AND (EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'email')='array' THEN frontmatter->'email' WHEN jsonb_typeof(frontmatter->'email')='string' THEN jsonb_build_array(frontmatter->>'email') ELSE '[]'::jsonb END) em WHERE lower(regexp_replace(trim(em),'^mailto:','','i'))=i.email) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'emails')='array' THEN frontmatter->'emails' WHEN jsonb_typeof(frontmatter->'emails')='string' THEN jsonb_build_array(frontmatter->>'emails') ELSE '[]'::jsonb END) em WHERE lower(regexp_replace(trim(em),'^mailto:','','i'))=i.email))) AS by_email,
    (slug=ANY(i.slugs) OR (i.name <> '' AND (trim(regexp_replace(replace(replace(replace(replace(translate(regexp_replace(lower(normalize(title, NFKD)), U&'[\\0300-\\036f]', '', 'g'),'đðøłħŧı','ddolhti'),'ß','ss'),'æ','ae'),'œ','oe'),'þ','th'), '[[:space:]]+', ' ', 'g'))=i.folded_name OR lower(title)=lower(i.name) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'aliases')='array' THEN frontmatter->'aliases' WHEN jsonb_typeof(frontmatter->'aliases')='string' THEN jsonb_build_array(frontmatter->>'aliases') ELSE '[]'::jsonb END) al WHERE lower(al)=lower(i.name) OR trim(regexp_replace(replace(replace(replace(replace(translate(regexp_replace(lower(normalize(al, NFKD)), U&'[\\0300-\\036f]', '', 'g'),'đðøłħŧı','ddolhti'),'ß','ss'),'æ','ae'),'œ','oe'),'þ','th'), '[[:space:]]+', ' ', 'g'))=i.folded_name) OR (i.folded_name <> '' AND EXISTS (SELECT 1 FROM page_aliases pa WHERE pa.source_id=pages.source_id AND pa.slug=pages.slug AND pa.alias_norm=i.folded_name))))) AS exact,
    (EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'email')='array' THEN frontmatter->'email' WHEN jsonb_typeof(frontmatter->'email')='string' THEN jsonb_build_array(frontmatter->>'email') ELSE '[]'::jsonb END) em WHERE trim(em) LIKE '%@%') OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'emails')='array' THEN frontmatter->'emails' WHEN jsonb_typeof(frontmatter->'emails')='string' THEN jsonb_build_array(frontmatter->>'emails') ELSE '[]'::jsonb END) em WHERE trim(em) LIKE '%@%')) AS has_email
  FROM pages CROSS JOIN input i
  WHERE source_id=i.source_id AND deleted_at IS NULL AND type='person'
    AND ((slug=ANY(i.slugs) OR (i.name <> '' AND (trim(regexp_replace(replace(replace(replace(replace(translate(regexp_replace(lower(normalize(title, NFKD)), U&'[\\0300-\\036f]', '', 'g'),'đðøłħŧı','ddolhti'),'ß','ss'),'æ','ae'),'œ','oe'),'þ','th'), '[[:space:]]+', ' ', 'g'))=i.folded_name OR lower(title)=lower(i.name) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'aliases')='array' THEN frontmatter->'aliases' WHEN jsonb_typeof(frontmatter->'aliases')='string' THEN jsonb_build_array(frontmatter->>'aliases') ELSE '[]'::jsonb END) al WHERE lower(al)=lower(i.name) OR trim(regexp_replace(replace(replace(replace(replace(translate(regexp_replace(lower(normalize(al, NFKD)), U&'[\\0300-\\036f]', '', 'g'),'đðøłħŧı','ddolhti'),'ß','ss'),'æ','ae'),'œ','oe'),'þ','th'), '[[:space:]]+', ' ', 'g'))=i.folded_name) OR (i.folded_name <> '' AND EXISTS (SELECT 1 FROM page_aliases pa WHERE pa.source_id=pages.source_id AND pa.slug=pages.slug AND pa.alias_norm=i.folded_name))))) OR (i.email <> '' AND (EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'email')='array' THEN frontmatter->'email' WHEN jsonb_typeof(frontmatter->'email')='string' THEN jsonb_build_array(frontmatter->>'email') ELSE '[]'::jsonb END) em WHERE lower(regexp_replace(trim(em),'^mailto:','','i'))=i.email) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(frontmatter->'emails')='array' THEN frontmatter->'emails' WHEN jsonb_typeof(frontmatter->'emails')='string' THEN jsonb_build_array(frontmatter->>'emails') ELSE '[]'::jsonb END) em WHERE lower(regexp_replace(trim(em),'^mailto:','','i'))=i.email))) OR (i.first_prefix <> '' AND trim(regexp_replace(replace(replace(replace(replace(translate(regexp_replace(lower(normalize(title, NFKD)), U&'[\\0300-\\036f]', '', 'g'),'đðøłħŧı','ddolhti'),'ß','ss'),'æ','ae'),'œ','oe'),'þ','th'), '[[:space:]]+', ' ', 'g')) LIKE i.first_prefix ESCAPE '\\'))
  ORDER BY by_email DESC, exact DESC, slug COLLATE "C" ASC
  LIMIT 4`;
  const { text, params } = renderFragment(statement);
  return raw.executeRaw<AttendanceMatchRow>(text, params);
}
