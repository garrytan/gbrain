import type { BrainEngine } from '../engine.ts';
import { unwrapReadOnlyEngine } from '../read-only-state.ts';
import type { EngineConfig } from '../types.ts';

/**
 * The settings a parallel import opens its worker connections with. For a mounted brain: its own address and its
 * `mounted` mark, so the workers write where `engine` writes and never read the host's direct address. Else `databaseUrl`.
 */
export function workerEngineConfig(engine: BrainEngine, databaseUrl: string): Pick<EngineConfig, 'database_url' | 'mounted'> {
  const own = (unwrapReadOnlyEngine(engine) as { _savedConfig?: EngineConfig | null })._savedConfig;
  return own?.mounted ? { database_url: own.database_url, mounted: true } : { database_url: databaseUrl };
}
