/**
 * `gbrain migrate --force`, legacy copier: what the target held is copied and
 * named before it is deleted (#14075). A PGLite target keeps a copy of its
 * folder beside it, a Postgres target a schema of its own in the database.
 */
import { constants, cpSync, existsSync, lstatSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import type { EngineConfig } from '../core/types.ts';
import { PGLiteEngine } from '../core/pglite-engine.ts';
import { GRADUATION_INVENTORY } from '../core/persistence/graduation-inventory.ts';
import { keepCopyOfTarget, keptCopySchema, lockBrainTables } from '../core/persistence/graduation-kept-copy.ts';
import { clearForcedTarget, forceDeletesRows, readCommitted } from './migrate-takes.ts';

/** Copies the target's folder beside it while this process holds the brain's lock, so nobody writes in between. */
async function keepFolder(target: PGLiteEngine, config: EngineConfig): Promise<string> {
  const from = realpathSync(config.database_path!);
  const stamped = `${from}.kept-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`;
  let kept = stamped;
  for (let n = 2; existsSync(kept); n++) kept = `${stamped}-${n}`;
  const partial = `${kept}.copying`;
  const lock = await target.closeRetainingLock();
  try {
    cpSync(from, partial, { recursive: true, mode: constants.COPYFILE_FICLONE, verbatimSymlinks: true, errorOnExist: true, force: false,
      filter: path => basename(path) !== '.gbrain-lock' && !lstatSync(path).isSocket() }); // a killed `gbrain serve` leaves its sockets behind
    renameSync(partial, kept);
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    throw new Error(`gbrain could not keep a copy of the brain at ${from}, so it deleted nothing there: ${(error as Error).message}`, { cause: error });
  } finally { await target.connectWithHeldLock(config, lock); }
  return kept;
}

export async function clearTargetKeepingCopy(target: BrainEngine, config: EngineConfig): Promise<void> {
  const folder = target instanceof PGLiteEngine;
  if (folder && await forceDeletesRows(target)) {
    const kept = await keepFolder(target, config);
    console.log(`--force: the brain that was there is kept, complete, in ${kept}. gbrain does not use it; to go back to it, close gbrain and put that folder where ${config.database_path} is.`);
  }
  let schema: string | null = null;
  await target.transaction(async tx => {
    await readCommitted(tx);
    if (!folder) {
      // Other clients can write here until the tables are locked, so what is there is read after that.
      const locked = await lockBrainTables(tx, GRADUATION_INVENTORY);
      if (await forceDeletesRows(tx)) schema = (await keepCopyOfTarget(tx, keptCopySchema(randomUUID()), locked)).schema;
    }
    await tx.executeRaw('DELETE FROM pages');
    await clearForcedTarget(tx);
  });
  if (schema) console.log(`--force: what the database held is kept in its schema ${schema}. gbrain does not use or delete it. Bring it back: docs/guides/move-to-postgres.md#kept-copy`);
}
