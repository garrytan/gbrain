/**
 * Re-reads after a GBrain update, beside new commits.
 *
 * An update that changes how files are parsed makes every import record of a source old, so each of its files is due once
 * more although neither the file nor its page changed. Admitted with the round's other work they went in path order: on a
 * source of a few hundred thousand files the next commit waited hours for its turn, because a pass stamps only when nothing is left.
 *
 * A pass (sync-pass-run.ts) now settles everything else first and stamps the commit. Only then it re-reads such files, a step
 * at a time and for a bounded time, and leaves the rest to the next passes: each unread file's record still carries the old
 * parser, so no pass can lose one. The pass row names the last path read, and the next pass goes on behind it: a file whose
 * re-read records nothing (a #5751 waiver) would otherwise be first in line every time. The stamp asks for a full read (`rescreen`), so no later pass is
 * idle while files are left. A source with only a few such files re-reads them in the round, as before.
 *
 * Deletions, renames and their limits are never part of a re-read: a re-read's file has a live page at its own origin.
 */
import type { ShadowPath } from './sync-pass.ts';

export interface RereadLimits {
  /** Up to this many are read with the round's other work, before the stamp. */
  inline: number;
  /** Files per step; HEAD, the time and a stop are checked between steps. */
  step: number;
  /** After the stamp a pass re-reads at least this long although HEAD moved, so a writer that never pauses cannot stop the re-read. */
  minMs: number;
  /** The longest one pass re-reads after its stamp. */
  maxMs: number;
}
const DEFAULT_LIMITS: RereadLimits = { inline: 256, step: 128, minMs: 60_000, maxMs: 900_000 };
let limits = DEFAULT_LIMITS;
export const rereadLimits = (): RereadLimits => limits;
export function __setRereadLimitsForTests(next?: Partial<RereadLimits>): void { limits = { ...DEFAULT_LIMITS, ...next }; }

/** Whether a path is due only because an older parser or schema pack read it: same file, same page, same origin, no hold, no `--full` or retry asking for it. */
export function rereadOnly(entry: ShadowPath): boolean {
  const { state, result } = entry;
  return result.action === 'reparse' && !!state.record && !state.record.parserSame && state.page?.live === true && state.page.originMatches === true
    && !state.episodeUnsatisfied && !state.hold && !state.marker && !state.spelling && state.retried !== true;
}

/** The re-reads in path order, those behind the last path an earlier pass read first. */
export function rereadOrder(entries: readonly ShadowPath[], after: string | undefined): ShadowPath[] {
  const sorted = [...entries].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  if (after === undefined) return sorted;
  const at = sorted.findIndex(entry => entry.path > after);
  return at <= 0 ? sorted : [...sorted.slice(at), ...sorted.slice(0, at)];
}
