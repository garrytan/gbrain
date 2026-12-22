import type { GBrainConfig } from './config.ts';

/** A local PGLite config file with no `database_path` at all names `<home>/.gbrain/brain.pglite` (#12401); an empty or null value stays an invalid path. */
export function namesDefaultPglitePath(file: Partial<GBrainConfig> | null | undefined): boolean {
  return file?.engine === 'pglite' && file.database_path === undefined && !file.database_url && !file.remote_mcp;
}
