/** Conversion keeps configured Rust stores guarded against accidental replacement. */
import type { GBrainConfig } from './config.ts';
import type { EngineConfig } from './types.ts';

export function toEngineConfig(config: GBrainConfig): EngineConfig {
  return {
    engine: config.engine,
    database_url: config.database_url,
    database_path: config.database_path,
    keyword_statement_timeout_ms: config.search?.keyword_statement_timeout_ms,
    // A configured Rust brain's store is never quietly replaced by an empty one (EngineConfig.guard_store).
    ...(config.engine === 'rust' ? { guard_store: true } : {}),
  };
}

