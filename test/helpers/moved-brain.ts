import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { suppressConnectRootRefresh } from '../../src/core/persistence/filesystem-guard.ts';

/** A fresh in-memory brain, or the one at `databasePath` opened without refreshing roots or migrating. The caller disconnects it. */
export async function movedBrainEngine(databasePath?: string): Promise<PGLiteEngine> {
  const engine = new PGLiteEngine();
  if (databasePath) suppressConnectRootRefresh(engine);
  await engine.connect(databasePath ? { engine: 'pglite', database_path: databasePath } : {});
  if (!databasePath) await engine.initSchema();
  return engine;
}
