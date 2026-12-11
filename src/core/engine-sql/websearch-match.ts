/**
 * Whether each text matches a websearch query under the brain's full-text configuration: the match the keyword
 * statement runs on a chunk (`to_tsvector(lang, gbrain_fts_input(text)) @@ websearch_to_tsquery(lang, q)`), so its
 * stemming, stopwords and query parser decide, not a second matcher. Reads no table. search/evidence.ts re-checks a
 * keyword hit with it after it removed text the reader may not see.
 */
import { getFtsLanguage } from '../fts-language.ts';
import type { LegacyUnscopedRead } from './brands.ts';
import { sqlFragment } from './fragment.ts';
import { rows } from './search-reads.ts';

/** One flag per text, in text order. */
export async function matchTextsToWebsearch(exec: LegacyUnscopedRead, texts: string[], query: string): Promise<boolean[]> {
  if (texts.length === 0) return [];
  const lang = getFtsLanguage();
  const found = await rows<{ m: boolean }>(exec, sqlFragment`SELECT to_tsvector(${lang}::regconfig, gbrain_fts_input(t.text))
       @@ websearch_to_tsquery(${lang}::regconfig, ${query}) AS m
     FROM unnest(${texts}::text[]) WITH ORDINALITY AS t(text, ord) ORDER BY t.ord`);
  return found.map(r => r.m === true);
}
