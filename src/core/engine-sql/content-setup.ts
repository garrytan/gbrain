/**
 * SQL once for both SQL engines.
 */
import type { EngineRawRead } from './cli-reads-ops.ts';

/** The source content setup works on. */
export interface ContentSetupSource { id: string; incarnation: string; local_path: string | null }

/** No pages, config or persistence_brain table yet: a database `gbrain init` is creating (read before initSchema). */
export async function readFreshContentDatabase(raw: EngineRawRead): Promise<boolean> {
  const [row] = await raw<{ fresh: boolean }>("SELECT to_regclass('public.pages') IS NULL AND to_regclass('public.config') IS NULL AND to_regclass('public.persistence_brain') IS NULL AS fresh");
  return row?.fresh === true;
}

/** The source when it is registered and not archived, else null. */
export async function readContentSetupSource(raw: EngineRawRead, sourceId: string): Promise<ContentSetupSource | null> {
  const [row] = await raw<ContentSetupSource>('SELECT id,incarnation,local_path FROM sources WHERE id=$1 AND NOT archived', [sourceId]);
  return row ?? null;
}
