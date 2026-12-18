/**
 * Person-key index for attendee resolution. One read per run gives, for every
 * live person page of a source, the same SQL-computed keys the per-name
 * statement compares (title, folded title, aliases, alias table, emails), so
 * a lookup can be narrowed to the few pages that hold one of the name's keys
 * instead of folding every person page again.
 */
import type { BrainEngine } from './engine.ts';

export const foldSql = (expr: string) => `trim(regexp_replace(replace(replace(replace(replace(translate(regexp_replace(lower(normalize(${expr}, NFKD)), U&'[\\0300-\\036f]', '', 'g'),'đðøłħŧı','ddolhti'),'ß','ss'),'æ','ae'),'œ','oe'),'þ','th'), '[[:space:]]+', ' ', 'g'))`;
export const jbArr = (f: string) => `CASE WHEN jsonb_typeof(frontmatter->'${f}')='array' THEN frontmatter->'${f}' WHEN jsonb_typeof(frontmatter->'${f}')='string' THEN jsonb_build_array(frontmatter->>'${f}') ELSE '[]'::jsonb END`;
const emailKeys = (f: string) => `ARRAY(SELECT lower(regexp_replace(trim(em),'^mailto:','','i')) FROM jsonb_array_elements_text(${jbArr(f)}) em)`;

export type AttendanceKeyIndex = Map<string, string[]>;

export async function loadAttendanceKeyIndex(engine: BrainEngine, sourceId: string): Promise<AttendanceKeyIndex> {
  const rows = await engine.executeRaw<{ slug: string; keys: Array<string | null> | null }>(`SELECT slug,
    ARRAY[lower(title), ${foldSql('title')}, split_part(${foldSql('title')}, ' ', 1)]
    || ARRAY(SELECT lower(al) FROM jsonb_array_elements_text(${jbArr('aliases')}) al)
    || ARRAY(SELECT ${foldSql('al')} FROM jsonb_array_elements_text(${jbArr('aliases')}) al)
    || ARRAY(SELECT pa.alias_norm FROM page_aliases pa WHERE pa.source_id=pages.source_id AND pa.slug=pages.slug)
    || ${emailKeys('email')} || ${emailKeys('emails')} AS keys
    FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND type='person'`, [sourceId]);
  const index: AttendanceKeyIndex = new Map();
  for (const row of rows) {
    for (const key of new Set(row.keys ?? [])) {
      if (!key) continue;
      const bucket = index.get(key);
      if (bucket) bucket.push(row.slug); else index.set(key, [row.slug]);
    }
  }
  return index;
}

/** Pages holding any of the lookup's keys (a superset of what the statement matches). */
export async function attendanceCandidates(
  engine: BrainEngine, index: AttendanceKeyIndex,
  name: { lookupName: string; foldedName: string; email: string }, slugs: string[],
): Promise<string[]> {
  // lower() must be the database's, as in the statement, not JavaScript's.
  const [row] = await engine.executeRaw<{ l: string | null }>('SELECT lower($1::text) AS l', [name.lookupName]);
  const out = new Set(slugs);
  for (const key of [row?.l ?? '', name.foldedName, name.email]) for (const slug of index.get(key) ?? []) out.add(slug);
  return [...out];
}
