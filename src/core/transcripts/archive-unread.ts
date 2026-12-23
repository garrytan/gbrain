/**
 * archive-unread.ts — session files the conversation archive could not read, or could read only in part.
 *
 * One such file never stops a run, so the run itself succeeds. It is counted instead, and the run, the archive status
 * and doctor say so: the harness deletes its own files after a while, and then what was said in them is gone.
 */
import { statSync } from 'node:fs';
import { effectiveArchiveMaxBytes, isSqliteTranscriptFormat } from './byte-cap.ts';
import { TRANSCRIPT_JSONL_HARD_CAP, type TranscriptFormat } from './types.ts';

/** How many of a harness's session files are missing from the archive (`skipped`) or saved with a gap (`cut`). */
export interface UnreadSessions { skipped: number; cut: number }

export type UnreadKind = keyof UnreadSessions;

/** What the size of a file no run opens this time already says: over the limit, a Codex rollout loses its middle and any other session file is skipped. */
export function unreadBySize(format: TranscriptFormat, bytes: number, maxBytes?: number): UnreadKind | null {
  if (isSqliteTranscriptFormat(format) || bytes <= (effectiveArchiveMaxBytes(format, maxBytes) ?? TRANSCRIPT_JSONL_HARD_CAP)) return null;
  return format === 'codex' ? 'cut' : 'skipped';
}

/** Whether a file that failed to parse is still there: one deleted during the run is not unread. */
export function stillThere(path: string): boolean {
  try { statSync(path); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== 'ENOENT'; }
}

/** One sentence for people, without the final period; null when every session was read. */
export function unreadMessage(harness: string, unread: UnreadSessions | undefined): string | null {
  const count = (unread?.skipped ?? 0) + (unread?.cut ?? 0);
  if (!unread || count === 0) return null;
  const parts = [
    ...(unread.skipped ? [unread.skipped + ' could not be read'] : []),
    ...(unread.cut ? [unread.cut + ' could be read only in part'] : []),
  ];
  return harness + ': ' + count + (count === 1 ? ' session is' : ' sessions are') + ' missing or incomplete in the archive (' + parts.join(', ')
    + '; a session file over ' + TRANSCRIPT_JSONL_HARD_CAP / 1024 / 1024 + ' MiB is not read completely)'
    + (harness === 'claude-code'
      ? '. Claude Code deletes its session files after 30 days by default, so set cleanupPeriodDays higher in its settings.json to keep them until gbrain can read them'
      : '. Keep the session files until gbrain can read them');
}
