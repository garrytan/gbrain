/**
 * The database lookup behind meeting attendance (`resolveAttendance` in link-extraction.ts): the live person pages of
 * one source that a name, an email address or a page address could mean.
 *
 * A page matches by its folded title (accents, compatibility letters, case and spacing removed), its lowercase title,
 * an alias, the first word of its title, an email address, a confirmed alias (`page_aliases`) or its address. Two
 * matches mean "unclear" and no link is made, so the lookup must see every match: missing the second of two people with
 * one name would link the wrong one. `gbrain_person_keys` therefore returns one hashed key for each way a page can
 * match, `idx_pages_person_keys` holds those keys, and the statement reads the pages that share a key with the request.
 * The complete match conditions then run on those pages only. Key and condition are the same SQL text (`foldSql`,
 * `emailSql`, `stringsSql`), so a page that meets a condition always has the key; a hash collision only adds a page the
 * conditions drop again. Changing any of the three needs a new key function and index in a new migration.
 *
 * A brain without the index (its upgrade has not run or is still building, or its database is not UTF8) is answered by
 * the same conditions over every person page.
 */
import type { BrainEngine } from './engine.ts';
import { engineKey } from './engine-key.ts';

const foldSql = (expr: string) => `trim(regexp_replace(replace(replace(replace(replace(translate(regexp_replace(lower(normalize(${expr}, NFKD)), U&'[\\0300-\\036f]', '', 'g'),'đðøłħŧı','ddolhti'),'ß','ss'),'æ','ae'),'œ','oe'),'þ','th'), '[[:space:]]+', ' ', 'g'))`;
const emailSql = (expr: string) => `lower(regexp_replace(trim(${expr}),'^mailto:','','i'))`;
/** The strings of a frontmatter field that holds one string or a list. */
const stringsSql = (field: string) => `CASE WHEN jsonb_typeof(frontmatter->'${field}')='array' THEN frontmatter->'${field}' WHEN jsonb_typeof(frontmatter->'${field}')='string' THEN jsonb_build_array(frontmatter->>'${field}') ELSE '[]'::jsonb END`;

export const PERSON_KEYS_FUNCTION = 'gbrain_person_keys';
export const PERSON_KEYS_INDEX = 'idx_pages_person_keys';

/** One key as the index stores it. The source seeds the hash, so a lookup reads no other source's people. */
const keySql = (kind: 'name' | 'lower' | 'first' | 'email', expr: string) => `hashtextextended('${kind}:' || ${expr}, hashtextextended(source_id, 0))`;

/** COST keeps the planner from computing the keys of every page when the index can answer. */
export const PERSON_KEYS_FUNCTION_SQL = `CREATE OR REPLACE FUNCTION ${PERSON_KEYS_FUNCTION}(source_id text, title text, frontmatter jsonb) RETURNS bigint[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE COST 1000 SET search_path = pg_catalog, public, pg_temp AS $keys$
  SELECT array_agg(DISTINCT key) FILTER (WHERE key IS NOT NULL) FROM (
    SELECT ${keySql('name', 'folded')} AS key FROM (SELECT ${foldSql('title')} AS folded) t
    UNION ALL SELECT ${keySql('first', `split_part(${foldSql('title')}, ' ', 1)`)}
    UNION ALL SELECT ${keySql('lower', 'lower(title)')}
    UNION ALL SELECT ${keySql('name', foldSql('al'))} FROM jsonb_array_elements_text(${stringsSql('aliases')}) al
    UNION ALL SELECT ${keySql('lower', 'lower(al)')} FROM jsonb_array_elements_text(${stringsSql('aliases')}) al
    UNION ALL SELECT ${keySql('email', emailSql('em'))} FROM jsonb_array_elements_text(${stringsSql('email')}) em
    UNION ALL SELECT ${keySql('email', emailSql('em'))} FROM jsonb_array_elements_text(${stringsSql('emails')}) em
  ) k
$keys$`;

/** fastupdate is off so that a lookup never has to read a list of entries that are not sorted in yet. */
export const PERSON_KEYS_INDEX_SQL = `CREATE INDEX IF NOT EXISTS ${PERSON_KEYS_INDEX} ON pages USING gin (${PERSON_KEYS_FUNCTION}(source_id, title, frontmatter)) WITH (fastupdate = off) WHERE type = 'person' AND deleted_at IS NULL`;

const emailMatchSql = `($4::text <> '' AND (EXISTS (SELECT 1 FROM jsonb_array_elements_text(${stringsSql('email')}) em WHERE ${emailSql('em')}=$4) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(${stringsSql('emails')}) em WHERE ${emailSql('em')}=$4)))`;
const exactSql = `(slug=ANY($2::text[]) OR ($3::text <> '' AND (${foldSql('title')}=$6 OR lower(title)=lower($3) OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(${stringsSql('aliases')}) al WHERE lower(al)=lower($3) OR ${foldSql('al')}=$6) OR ($6::text <> '' AND EXISTS (SELECT 1 FROM page_aliases pa WHERE pa.source_id=pages.source_id AND pa.slug=pages.slug AND pa.alias_norm=$6)))))`;
const hasEmailSql = `(EXISTS (SELECT 1 FROM jsonb_array_elements_text(${stringsSql('email')}) em WHERE trim(em) LIKE '%@%') OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(${stringsSql('emails')}) em WHERE trim(em) LIKE '%@%'))`;

/** Parameters: source, page addresses, name, email, folded name and a space as a LIKE prefix (one-word names), folded name. */
const lookupSql = (candidates: string) => `SELECT slug,
        ${emailMatchSql} AS by_email, ${exactSql} AS exact, ${hasEmailSql} AS has_email
        FROM pages
        WHERE source_id=$1 AND deleted_at IS NULL AND type='person'${candidates}
          AND (${exactSql} OR ${emailMatchSql} OR ($5::text <> '' AND ${foldSql('title')} LIKE $5 ESCAPE '\\'))
        ORDER BY by_email DESC, exact DESC, slug ASC
        LIMIT 4`;

export const PERSON_LOOKUP_SCAN_SQL = lookupSql('');

const askedKey = (kind: Parameters<typeof keySql>[0], when: string, expr: string) =>
  `CASE WHEN ${when} THEN ${keySql(kind, expr).replace('source_id', '$1::text')} END`;
export const PERSON_LOOKUP_INDEXED_SQL = lookupSql(`
          AND id = ANY(ARRAY(
            SELECT c.id FROM pages c WHERE c.type='person' AND c.deleted_at IS NULL
              AND ${PERSON_KEYS_FUNCTION}(c.source_id, c.title, c.frontmatter) && array_remove(ARRAY[
                ${askedKey('name', `$3::text <> ''`, '$6::text')}, ${askedKey('lower', `$3::text <> ''`, 'lower($3::text)')},
                ${askedKey('first', `$5::text <> ''`, `split_part($6::text, ' ', 1)`)}, ${askedKey('email', `$4::text <> ''`, '$4::text')}], NULL)
            UNION ALL SELECT s.id FROM pages s WHERE s.source_id=$1 AND s.slug=ANY($2::text[])
            UNION ALL SELECT n.id FROM page_aliases a JOIN pages n ON n.source_id=a.source_id AND n.slug=a.slug
              WHERE a.source_id=$1 AND a.alias_norm=$6 AND $6::text <> ''))`);

export interface PersonMatch { slug: string; by_email?: boolean; exact?: boolean; has_email?: boolean }
export interface PersonLookup { sourceId: string; slugs: string[]; name: string; email: string; firstPrefix: string; foldedName: string }

const indexed = new WeakSet<object>();

/** Whether the key index answers on this brain. A yes is remembered; a no is asked again, since an upgrade may build it. */
async function hasPersonKeys(engine: BrainEngine): Promise<boolean> {
  if (!engine.kind) return false;
  const brain = engineKey(engine);
  if (indexed.has(brain)) return true;
  const [row] = await engine.executeRaw<{ valid: boolean }>('SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass($1)', [PERSON_KEYS_INDEX]);
  if (row?.valid) indexed.add(brain);
  return row?.valid === true;
}

/** A lookup for one resolver: at most four matches, address matches by email first, then exact names, then first names. */
export function createPersonLookup(engine: BrainEngine): (ask: PersonLookup) => Promise<PersonMatch[]> {
  let ready: boolean | undefined;
  return async ask => {
    ready ??= await hasPersonKeys(engine);
    return engine.executeRaw<PersonMatch>(ready ? PERSON_LOOKUP_INDEXED_SQL : PERSON_LOOKUP_SCAN_SQL,
      [ask.sourceId, ask.slugs, ask.name, ask.email, ask.firstPrefix, ask.foldedName]);
  };
}
