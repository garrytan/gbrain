import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';

/** Opens the local brain of the gbrain home `root` for one step. */
export async function openRepoBrain(root: string, step: (engine: PGLiteEngine) => Promise<void>): Promise<void> {
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite', database_path: join(root, '.gbrain', 'brain.pglite') });
  try { await step(engine); } finally { await engine.disconnect(); }
}
