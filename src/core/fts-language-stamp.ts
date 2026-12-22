/**
 * A brain's keyword index is built in one language, stamped into its `search_vector` trigger functions by migration
 * v123 or `gbrain reindex-search-vector`. This module reads that stamp back, so a process started without
 * GBRAIN_FTS_LANGUAGE (an MCP client's `gbrain serve`, the autopilot daemon, cron, an agent hook) searches and
 * replays the schema in the brain's own language instead of 'english' (#12596).
 */
import { isEmbeddedEngine } from './embedded-engine.ts';
import type { BrainEngine } from './engine.ts';
import { readPageSearchVectorFunctionSource } from './engine-sql/search-vector-stamp.ts';
import { setBrainFtsLanguage } from './fts-language.ts';
import { isSqlEngineKind } from './sql-engine-kind.ts';

/**
 * Reads the language `engine`'s brain is stamped with and uses it wherever GBRAIN_FTS_LANGUAGE is not set. A database
 * without the schema changes nothing. Rust brains are skipped: their keyword search serves only 'english'. Embedded
 * engines are skipped: a process can hold several, and this setting is process-wide.
 */
export async function adoptBrainFtsLanguage(engine: Pick<BrainEngine, 'kind' | 'executeRaw'>): Promise<void> {
  if (!isSqlEngineKind(engine.kind) || isEmbeddedEngine(engine)) return;
  const source = await readPageSearchVectorFunctionSource(engine);
  const lang = source?.match(/to_tsvector\('([^']+)'/)?.[1];
  if (lang) setBrainFtsLanguage(lang);
}
