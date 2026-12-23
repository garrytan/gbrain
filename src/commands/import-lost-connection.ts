import type { BrainEngine } from '../core/engine.ts';
import type { ImportResult } from '../core/import-file.ts';
import { isLostAnswer, isLostConnection, throughConnectionLoss } from '../core/settled-transaction.ts';

/** How long one file waits for a dropped connection to come back. */
const PAUSES_MS: readonly number[] = [100, 300, 900, 2000];

/**
 * Imports one file of a run through a dropped connection. A connection lost around the save says nothing about it:
 * importing the file again reads the stored page first, so `unchanged` on that second look means the save landed.
 * `repeatable` is only for Markdown without embeddings: any other file could pay a provider again, and
 * importFromContent repeats the save itself once it has paid for embeddings.
 */
export function lostConnectionImport() {
  /** A database that stays away costs one file its pauses, not every file. */
  let databaseAway = false;
  return async (engine: BrainEngine, settled: PromiseSettledResult<ImportResult> | undefined, importOnce: () => Promise<ImportResult>, repeatable: boolean): Promise<ImportResult> => {
    const result = settled?.status === 'fulfilled' ? settled.value
      : await throughConnectionLoss<ImportResult>(engine, async maybeSaved => {
        if (!maybeSaved && settled) throw settled.reason;
        const found = await importOnce();
        return maybeSaved && found.status === 'skipped' && !found.skip_reason && (!found.error || found.error === 'unchanged') ? { ...found, status: 'imported' } : found;
      }, databaseAway || !repeatable ? [] : PAUSES_MS, isLostConnection)
        .catch((error: unknown) => { databaseAway = isLostAnswer(error); throw error; });
    databaseAway = false;
    return result;
  };
}
