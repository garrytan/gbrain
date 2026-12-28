import { chunkSearchVectorTriggerFnSql, pageSearchVectorTriggerFnSql } from '../fts-language.ts';
import { FUNCTION_SEARCH_PATH_HARDENING_SQL } from '../function-search-path.ts';
import type { SqlExecutor } from './executor.ts';

type Exec = Pick<SqlExecutor, 'executeRaw'>;

/**
 * Recreate one keyword trigger function under `lang`. The chunks function goes second and also puts pg_temp back
 * last on both functions' search_path (CREATE OR REPLACE reset it, #7632, function-search-path.ts).
 */
export async function replaceSearchVectorTriggerFunction(exec: Exec, target: 'pages' | 'chunks', lang: string): Promise<void> {
  if (target === 'pages') {
    await exec.executeRaw(pageSearchVectorTriggerFnSql(lang));
    return;
  }
  await exec.executeRaw(chunkSearchVectorTriggerFnSql(lang));
  await exec.executeRaw(FUNCTION_SEARCH_PATH_HARDENING_SQL);
}
