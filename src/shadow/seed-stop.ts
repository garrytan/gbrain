import type { SeedProgressSummary } from './seed-progress.ts';

export type SeedStopCode =
  | 'seed_budget' | 'seed_interrupted' | 'seed_connection_lost' | 'seed_piece_timeout' | 'seed_import_failed'
  | 'seed_progress_corrupt' | 'seed_progress_mismatch' | 'seed_progress_orphan' | 'seed_count_unknown'
  | 'seed_disk_short' | 'seed_disk_unknown' | 'seed_checkpoint_failed' | 'seed_partial' | 'seed_busy' | 'seed_marks_unreadable';

/** A typed stop of the piece seed. `detail` holds only safe values (names, counts, codes, times); never row values. */
export class SeedStop extends Error {
  constructor(
    readonly code: SeedStopCode, message: string, readonly fix: string,
    readonly detail: Record<string, string | number | boolean | null> = {}, readonly reason?: string,
    readonly progress?: SeedProgressSummary,
  ) {
    super(message);
  }
}
