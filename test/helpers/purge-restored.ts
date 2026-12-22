import { mkdtempSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { stampPurgeDatabase } from '../../src/core/belief/purge-gate.ts';
import { withEnv } from './with-env.ts';

/** Runs `fn` as the restored brain on `engine` once its replay is done: with a brain home of its own under `root`, as a restore gives it. */
export const asRestored = <T>(root: string, engine: BrainEngine, fn: () => Promise<T>): Promise<T> => withEnv({ GBRAIN_HOME: mkdtempSync(join(root, 'restored-home-')) }, async () => {
  await stampPurgeDatabase(engine);
  return fn();
});

/** Runs a restore as on a machine that has the record of purges in `home` and no longer the brain's database. */
export async function withoutOriginal<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const database = join(home, '.gbrain', 'brain.pglite');
  renameSync(database, `${database}.away`);
  try { return await fn(); } finally { renameSync(`${database}.away`, database); }
}
