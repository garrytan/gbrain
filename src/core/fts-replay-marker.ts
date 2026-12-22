/**
 * What a schema replay does to a keyword index built in another language. The replay renders the trigger functions in
 * `getFtsLanguage()` and re-tokenizes no row, so under a different GBRAIN_FTS_LANGUAGE it leaves old rows in the old
 * language while every process adopts the new stamp (fts-language-stamp.ts). The brain is then in the state an
 * interrupted `gbrain reindex-search-vector` leaves, and it is recorded the same way: `gbrain doctor` fails with
 * `fts_reindex_incomplete` and names the rebuild.
 */
import { checkpointKey } from './backfill-base.ts';
import type { BrainEngine } from './engine.ts';
import { anyPageHasSearchVector } from './engine-sql/search-vector-stamp.ts';
import { readFtsLanguageStamp } from './fts-language-stamp.ts';
import { FTS_REINDEX_CHECKPOINT, FTS_REINDEX_MARKER_KEY, ftsLanguageIsPinned, getFtsLanguage } from './fts-language.ts';

/** Call under the schema lock, right before the replay. Writes nothing unless the replay is about to split the index. */
export async function markFtsReindexBeforeReplay(engine: BrainEngine): Promise<void> {
  const lang = getFtsLanguage();
  const stamped = await readFtsLanguageStamp(engine);
  if (!stamped || stamped === lang || ftsLanguageIsPinned()) return;
  if (!await anyPageHasSearchVector(engine)) return;
  // A checkpoint belongs to the run that saved it; the rebuild this asks for starts at the first row.
  for (const name of Object.values(FTS_REINDEX_CHECKPOINT)) await engine.unsetConfig(checkpointKey(name));
  await engine.setConfig(FTS_REINDEX_MARKER_KEY, lang);
  process.stderr.write(`  The keyword index was built in '${stamped}' and GBRAIN_FTS_LANGUAGE is '${lang}': existing pages stay in '${stamped}' until you run `
    + `GBRAIN_FTS_LANGUAGE=${lang} gbrain reindex-search-vector --yes (or the same command with '${stamped}' to go back).\n`);
}
