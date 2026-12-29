/**
 * archive-unread.ts — session files the conversation archive could not read, or could read only in part.
 *
 * One such file never stops a run, so the run itself succeeds. It is counted instead, and the run, the archive status
 * and doctor say so: the harness deletes its own files after a while, and then what was said in them is gone.
 */
import { archiveFileLimit, isReadInPieces } from './byte-cap.ts';
import { TRANSCRIPT_JSONL_HARD_CAP, type TranscriptFormat } from './types.ts';

/** How many of a harness's session files are missing from the archive (`skipped`) or saved with a gap (`cut`). */
export interface UnreadSessions { skipped: number; cut: number }

export type UnreadKind = keyof UnreadSessions;

/** Two counts that can name the same files, as one: the larger of each. */
export function largerUnread(a: UnreadSessions | undefined, b: UnreadSessions): UnreadSessions {
  return { skipped: Math.max(a?.skipped ?? 0, b.skipped), cut: Math.max(a?.cut ?? 0, b.cut) };
}

/** What the size of a file no run opens this time already says: over the limit, a Codex rollout loses its middle and any other session file is skipped. */
export function unreadBySize(format: TranscriptFormat, bytes: number, maxBytes?: number): UnreadKind | null {
  const limit = archiveFileLimit(format, maxBytes);
  if (limit === undefined || bytes <= limit) return null;
  return format === 'codex' ? 'cut' : 'skipped';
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
    + (isReadInPieces(harness)
      ? '; if transcripts.archive.max_bytes is set below ' + TRANSCRIPT_JSONL_HARD_CAP / 1024 / 1024 + ' MiB, it also limits these files)'
      : '; a session file over ' + TRANSCRIPT_JSONL_HARD_CAP / 1024 / 1024 + ' MiB is not read completely' + (harness === 'openclaw' && unread.cut ? ', and the Gateway can return a message only in part)' : ')'))
    + (harness === 'claude-code'
      ? '. Claude Code deletes its session files after 30 days by default, so set cleanupPeriodDays higher in its settings.json to keep them until gbrain can read them'
      : '. Keep the session files until gbrain can read them');
}
