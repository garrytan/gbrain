import { isAbsolute } from 'node:path';
import type { BrainEngine } from './engine.ts';
import type { EngineConfig } from './types.ts';

/**
 * A new, unconnected engine of `config.engine`, with nothing registered for it. createEngine (engine-factory.ts) adds the
 * process chat-usage sink; openEngine (engine-open.ts) gives its engine a sink of its own instead.
 * Dynamic imports, so PGLite WASM is never loaded for Postgres users.
 */
export async function constructEngine(config: EngineConfig): Promise<BrainEngine> {
  const engineType = config.engine || 'postgres';
  switch (engineType) {
    case 'pglite': {
      const { PGLiteEngine } = await import('./pglite-engine.ts');
      return new PGLiteEngine();
    }
    case 'postgres': {
      const { PostgresEngine } = await import('./postgres-engine.ts');
      return new PostgresEngine();
    }
    case 'rust': {
      // Opt-in. The loader loads only a verified cached addon (or the development override); no other engine reaches it.
      const { loadRustEngineAddon } = await import('./rust-engine/addon-loader.ts');
      const { openRustEngine } = await import('./rust-engine.ts');
      const { opError } = await import('./ops/contract.ts');
      const databasePath = config.database_path;
      if (!databasePath || !isAbsolute(databasePath)) {
        throw opError('config_error', 'A rust brain needs an absolute database_path in its config.', 'Set database_path in ~/.gbrain/config.json to the brain\'s store directory.');
      }
      const loaded = await loadRustEngineAddon();
      if (!loaded.ok) {
        // The same code and reason the loader raised, before the shell opens and before the brain is touched.
        const { addonMismatch, addonMissing } = await import('./rust-engine/addon-errors.ts');
        throw loaded.code === 'rust_engine_addon_mismatch'
          ? addonMismatch(loaded.reason as Parameters<typeof addonMismatch>[0], loaded.message)
          : addonMissing(loaded.reason as Parameters<typeof addonMissing>[0], loaded.message);
      }
      return openRustEngine({ addon: loaded.addon, databasePath });
    }
    case 'bundled-pg':
      throw new Error(
        'Engine "bundled-pg" is configured, but the opt-in bundled PostgreSQL runtime is not available in this build yet. Use pglite or postgres.'
      );
    default: {
      const unknownEngine: string = engineType;
      throw new Error(
        `Unknown engine type: "${unknownEngine}". Supported engines: postgres, pglite, rust, bundled-pg.` +
        (unknownEngine === 'sqlite' ? ' SQLite is not supported. Use pglite instead.' : '')
      );
    }
  }
}
