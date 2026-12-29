/**
 * `gbrain migrate --force`, legacy copier: what the target held is copied and
 * named before it is deleted (#14075). A PGLite target keeps a copy of its
 * folder beside it, a Postgres target a schema of its own in the database.
 */
import { constants, cpSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import type { EngineConfig } from '../core/types.ts';
import { PGLiteEngine } from '../core/pglite-engine.ts';
import { keepCopyOfTarget, keptCopySchema } from '../core/persistence/graduation-kept-copy.ts';
import { clearForcedTarget, occupiedTargetTable, readCommitted } from './migrate-takes.ts';
import { tableHasRows } from './migrate-files.ts';

/** Copies the target's folder beside it while this process holds the brain's lock, so nobody writes in between. */
async function keepFolder(target: PGLiteEngine, config: EngineConfig): Promise<string> {
  const from = realpathSync(config.database_path!);
  const kept = `${from}.kept-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`;
  const partial = `${kept}.copying`;
  const lock = await target.closeRetainingLock();
  try {
    cpSync(from, partial, { recursive: true, mode: constants.COPYFILE_FICLONE, verbatimSymlinks: true, errorOnExist: true, force: false,
      filter: path => basename(path) !== '.gbrain-lock' });
    renameSync(partial, kept);
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    throw new Error(`gbrain could not keep a copy of the brain at ${from}, so it deleted nothing there: ${(error as Error).message}`, { cause: error });
  } finally { await target.connectWithHeldLock(config, lock); }
  return kept;
}

export async function clearTargetKeepingCopy(target: BrainEngine, config: EngineConfig): Promise<void> {
  const holdsBrain = async (engine: BrainEngine) => await tableHasRows(engine, 'pages') || await occupiedTargetTable(engine) !== null;
  const occupied = await holdsBrain(target);
  if (occupied && target instanceof PGLiteEngine) {
    const kept = await keepFolder(target, config);
    console.log(`--force: the brain that was there is kept, complete, in ${kept}. gbrain does not use it; to go back to it, close gbrain and put that folder where ${config.database_path} is.`);
  }
  let schema: string | null = null;
  await target.transaction(async tx => {
    await readCommitted(tx);
    if (occupied && !(target instanceof PGLiteEngine)) schema = (await keepCopyOfTarget(tx, keptCopySchema(randomUUID()))).schema;
    await tx.executeRaw('DELETE FROM pages');
    await clearForcedTarget(tx);
  });
  if (schema) console.log(`--force: what the database held is kept in its schema ${schema}. gbrain does not use or delete it. Bring it back: docs/guides/move-to-postgres.md#kept-copy`);
}
