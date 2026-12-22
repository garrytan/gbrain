import type { BrainEngine } from '../engine.ts';
import type { ArchiveLedgerEntry } from './archive.ts';
import { archiveMessageId, daySignature } from './archive-message-id.ts';
import { transcriptFullId, type ParsedSession } from './types.ts';

/** One turn's anchor line as renderSessionParts writes it (UTC, to the minute). */
const TURN = /^\*\*([^*\n]+)\*\* \((\d{4}-\d{2}-\d{2}) (\d{1,2}):(\d{2}) (AM|PM)\): (.*)$/gm;

/**
 * #12639: a session whose format records no time per message (TranscriptMessage.position) is dated as a whole, by times
 * that move while it grows. A message therefore keeps the day and time it was first archived with, and the messages
 * written after the newest archived one get the session's latest time. Nothing archived ever moves to another day.
 */
function pinArchivedDays(session: ParsedSession, days: Iterable<Pick<ArchiveLedgerEntry, 'ids' | 'times'>>): void {
  const latest = session.messages[session.messages.length - 1]?.timestamp;
  if (!latest) return;
  const pinned = new Map<string, string>();
  for (const row of days) row.times?.forEach((time, i) => pinned.set(row.ids![i]!, time));
  const at = session.messages.map(m => pinned.get(archiveMessageId(m)));
  const newest = at.findLastIndex(time => time !== undefined);
  if (newest < 0) return;
  session.messages.forEach((m, i) => { m.timestamp = at[i] ?? (i > newest ? latest : m.timestamp); });
}

/**
 * The ids and times of a day an earlier release archived under timestamp ids, read back from its page: every turn on
 * the page must be a turn of the session, in order. Null when one is not (the log was reset, or redaction changed the
 * line), and the page is then kept as it is.
 */
function readBackArchivedDay(session: ParsedSession, row: Pick<ArchiveLedgerEntry, 'messages'>, body: string): { ids: string[]; times: string[] } | null {
  const ids: string[] = [];
  const times: string[] = [];
  let next = 0;
  // A day's parts repeat a turn where one ends and the next starts.
  for (const line of new Set([...body.matchAll(TURN)].map(m => m[0]))) {
    const [, label, date, hour, minute, half, text] = [...line.matchAll(TURN)][0]!;
    const role = label === 'User' ? 'user' : 'assistant';
    const i = session.messages.findIndex((m, n) => n >= next && m.role === role && m.text.split('\n', 1)[0]!.trimEnd() === text!.trimEnd());
    if (i < 0) return null;
    next = i + 1;
    ids.push(archiveMessageId(session.messages[i]!));
    times.push(new Date(`${date}T${String((Number(hour) % 12) + (half === 'PM' ? 12 : 0)).padStart(2, '0')}:${minute}:00.000Z`).toISOString());
  }
  return ids.length > 0 && ids.length === row.messages ? { ids, times } : null;
}

/** Pin a session's messages from the run's ledger; a row from before times were recorded is read back once and saved. */
export async function pinLedgerDays(engine: BrainEngine, ledger: Map<string, ArchiveLedgerEntry>, sourceId: string, session: ParsedSession, save: (row: ArchiveLedgerEntry) => Promise<void>): Promise<void> {
  const prefix = session.meta.harness + '.' + transcriptFullId(session.meta.sessionId) + '.';
  const rows = [...ledger].filter(([key]) => key.startsWith(prefix));
  for (const entry of rows) {
    const [key, row] = entry;
    if (row.times || !row.hash || !row.slug) continue;
    const slugs = Array.from({ length: row.parts ?? 1 }, (_, i) => row.slug + (i ? '-p' + (i + 1) : ''));
    const pages = await engine.executeRaw<{ slug: string; body: string }>('SELECT slug, compiled_truth AS body FROM pages WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NULL', [sourceId, slugs]);
    const held = readBackArchivedDay(session, row, slugs.map(slug => pages.find(p => p.slug === slug)?.body ?? '').join('\n'));
    if (!held) continue;
    entry[1] = { ...row, ...held, source: daySignature(held.ids) };
    ledger.set(key, entry[1]);
    await save(entry[1]);
  }
  pinArchivedDays(session, rows.map(([, row]) => row));
}
