/**
 * Where a `gbrain embed --stale` walk goes on after a stop (#13443). The walk used to start at the first waiting page on
 * every run, so pages that keep failing at the front could use up the time limit each time and the pages behind them
 * were never tried. A stopped walk now saves the last page it tried, one `op_checkpoints` row per scope; the next one
 * starts after that page and then comes back to the front. A walk that went all the way round forgets the place.
 */
import type { BrainEngine } from './engine.ts';
import { clearOpCheckpoint, loadOpCheckpoint, recordCompleted, type OpCheckpointKey } from './op-checkpoint.ts';

/** A chunk index past every stored one: the walk goes on with the next page. */
export const AFTER_LAST_CHUNK = 2_147_483_647;

export class StaleWalkPlace {
  private last: number;
  private stored: boolean;
  private constructor(private readonly engine: BrainEngine, private readonly key: OpCheckpointKey, /** The page the last stopped walk ended at; 0 when there is none. */ readonly start: number) {
    this.last = start;
    this.stored = start > 0;
  }

  static async load(engine: BrainEngine, sourceId: string | undefined): Promise<StaleWalkPlace> {
    const key = { op: 'embed-stale', fingerprint: sourceId === undefined ? 'every-source' : `source:${sourceId}` };
    const saved = Number((await loadOpCheckpoint(engine, key))[0]);
    return new StaleWalkPlace(engine, key, Number.isSafeInteger(saved) && saved > 0 ? saved : 0);
  }

  /** Pages are tried in id order; ones still open at a stop are tried again on the way round. */
  tried(pageId: number): void { this.last = pageId; }

  async save(pageId: number = this.last): Promise<void> {
    this.last = pageId;
    if (pageId > 0) this.stored = await recordCompleted(this.engine, this.key, [String(pageId)]) || this.stored;
  }

  async clear(): Promise<void> { if (this.stored) await clearOpCheckpoint(this.engine, this.key); }
}
