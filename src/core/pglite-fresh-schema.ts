import type { PGlite } from '@electric-sql/pglite';
import { EMPTY_PUBLIC_SCHEMA_SQL } from './engine-sql/bootstrap.ts';
import { PGLITE_FRESH_SCHEMA_TEMPLATE, PGLITE_FRESH_SCHEMA_VERSION } from './pglite-fresh-schema.generated.ts';
import { getFtsLanguage } from './fts-language.ts';
import { noteSchemaVersion } from './migrate-pending.ts';
import { ACTIVATION_SERVED_REVISION } from './search/safe-chunks.ts';
import { hnswMaxDimsForType } from './vector-index.ts';
import { WRITE_GATE_DETECTOR_VERSION } from './write-gate-schema.ts';

export { PGLITE_FRESH_SCHEMA_VERSION };

export function getPGLiteFreshSchema(dims: number, model: string, ftsLanguage = getFtsLanguage()): string {
  if (!Number.isInteger(dims) || dims <= 0) throw new Error(`Invalid embedding dimensions: ${dims}`);
  if (!/^[a-z][a-z0-9_]*$/.test(ftsLanguage)) throw new Error('Invalid FTS language');
  let sql = PGLITE_FRESH_SCHEMA_TEMPLATE;
  if (dims > hnswMaxDimsForType('vector')) sql = sql.replace(/^CREATE INDEX (?:idx_chunks_embedding|idx_takes_embedding_hnsw) ON .*;$/gm, () => '');
  if (dims > hnswMaxDimsForType('halfvec')) sql = sql.replace(/^CREATE INDEX (?:idx_facts_embedding_hnsw|idx_query_cache_embedding_hnsw) ON .*;$/gm, () => '');
  const values: Record<string, string> = {
    __RESIZE_TAKES_EMBEDDING__: dims === 1536 ? '' : `ALTER TABLE public.takes DROP COLUMN embedding; ALTER TABLE public.takes ADD COLUMN embedding vector(${dims})`,
    __EMBEDDING_DIMS__: String(dims),
    __EMBEDDING_MODEL__: model.replaceAll("'", () => "''"),
    __FTS_LANGUAGE__: ftsLanguage,
    __WRITE_GATE_DETECTOR_VERSION__: String(WRITE_GATE_DETECTOR_VERSION),
    __NIL_STAGING_UUID__: '0'.repeat(32),
    __ACTIVATION_SERVED_REVISION__: ACTIVATION_SERVED_REVISION,
  };
  return sql.replace(/__[A-Z_]+__/g, token => values[token] ?? token);
}

export async function isEmptyPublicSchema(db: Pick<PGlite, 'query'>): Promise<boolean> {
  const { rows } = await db.query<{ empty: boolean }>(EMPTY_PUBLIC_SCHEMA_SQL);
  return rows[0].empty;
}

/** Above 4096d, v45/v55 used 1536d for facts and query_cache but not chunks or takes; replay that layout. */
export async function tryApplyFreshPgliteSchema(db: Pick<PGlite, 'query' | 'exec'>, engine: object,
  dims: number, model: string, latestVersion: number, env: NodeJS.ProcessEnv = {}): Promise<boolean> {
  if (dims > 4096 || env.GBRAIN_MIGRATE_VERBOSE === '1' || env.GBRAIN_PGLITE_NO_FRESH_SNAPSHOT === '1'
    || latestVersion !== PGLITE_FRESH_SCHEMA_VERSION || !await isEmptyPublicSchema(db)) return false;
  process.stderr.write(`  Setting up brain schema (v${latestVersion})...\n`);
  await db.exec(getPGLiteFreshSchema(dims, model));
  noteSchemaVersion(engine, 1);
  noteSchemaVersion(engine, PGLITE_FRESH_SCHEMA_VERSION);
  return true;
}
