import type { BrainEngine } from '../engine.ts';
import type { ArchiveLedgerEntry, ArchiveScanEntry } from './archive.ts';
import { archiveMessageId, daySignature } from './archive-message-id.ts';
import { transcriptFullId, type ParsedSession, type TranscriptMessage } from './types.ts';

/**
 * #12639: a session whose format records no time per message (TranscriptMessage.position) is dated as a whole, by times
 * that move while it grows. A message therefore keeps the day and time it was first archived with (its ledger row), and
 * the messages written after the newest archived one get the session's latest time, so nothing archived ever moves to
 * another day. Turns never archived keep the session's own times (daysMissingTurns).
 */
export async function pinLedgerDays(engine: BrainEngine, ledger: Map<string, ArchiveLedgerEntry>, sourceId: string, session: ParsedSession, save: (row: ArchiveLedgerEntry) => Promise<void>): Promise<void> {
  const { messages, meta } = session;
  if (messages[0]?.position === undefined) return;
  const prefix = meta.harness + '.' + transcriptFullId(meta.sessionId) + '.';
  const ids = messages.map(archiveMessageId);
  const pinned = new Map<string, string>();
  const pin = (row: ArchiveLedgerEntry) => row.times?.forEach((time, i) => pinned.set(row.ids![i]!, time));
  const rows = [...ledger].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1));
  for (const [, row] of rows) pin(row);
  // A day holds only messages after those of the days before it, so a reply given twice is matched past them.
  let after = -1;
  const passed = (row: ArchiveLedgerEntry) => { after = Math.max(after, ids.findLastIndex(id => row.ids!.includes(id))); };
  for (const [key, row] of rows) {
    if (row.times) passed(row);
    if (row.times || !row.hash || !row.slug || !row.ids) continue;
    const times = await legacyDayTimes(engine, sourceId, row as ArchiveLedgerEntry & { slug: string; ids: string[] }, session, i => i <= after || pinned.has(ids[i]!));
    if (!times) continue;
    const held = [...times.keys()].map(i => ids[i]!);
    const migrated = { ...row, ids: held, times: [...times.values()], source: daySignature(held) };
    pin(migrated);
    passed(migrated);
    ledger.set(key, migrated);
    await save(migrated);
  }
  const at = ids.map(id => pinned.get(id));
  const newest = at.findLastIndex(time => time !== undefined);
  const last = messages[messages.length - 1]!.timestamp;
  const newestPin = [...pinned.values()].sort().pop() ?? '';
  // The session's own time once it moved on; the log's modified time only while it has not, since copying a file resets that.
  const latest = last > newestPin ? last : [meta.lastActiveAt ?? '', newestPin].sort().pop()!;
  messages.forEach((m, i) => {
    if (at[i]) m.timestamp = at[i];
    else if (newest >= 0 && i > newest) m.timestamp = latest;
  });
}

/**
 * The days before `from` where a Grok session's log holds turns the archive does not: a first use long after the session
 * was created, or an earlier release that archived only its last turn. A run reports them (deferred_days) and the
 * catch-up archives them, beside the turns a day has that are gone from the log.
 */
export function daysMissingTurns(entry: ArchiveScanEntry, from: string, archived: (day: string) => ArchiveLedgerEntry | undefined): string[] {
  if (entry.harness !== 'grok') return [];
  return entry.days.filter(day => {
    const [row, ids] = [archived(day), entry.dayIds?.[day] ?? []];
    return day < from && (!row?.hash || (!!row.ids && (ids.some(id => !row.ids!.includes(id)) || (row.hash === 'unknown' && row.source !== daySignature(ids)))));
  });
}

/**
 * The time of each message on a day an earlier release archived, by message index. That release hashed the session
 * time into the id, and a day held at most two of those: its first and its last, which its page records. Null unless
 * every archived id is a message the session still holds, so a log that was reset keeps its page.
 */
async function legacyDayTimes(engine: BrainEngine, sourceId: string, row: { slug: string; ids: string[]; messages?: number }, session: ParsedSession, taken: (index: number) => boolean): Promise<Map<number, string> | null> {
  const day = (await engine.getPage(row.slug, { sourceId }))?.frontmatter.transcript_archive as { first_ts?: string; last_ts?: string } | undefined;
  const stamps = [day?.first_ts, day?.last_ts].filter((time): time is string => !!time);
  const missing = new Set(row.ids);
  const times = new Map<number, string>();
  // A reply given twice is the one the session still dates to that time, before any other with the same text.
  for (const own of [true, false]) session.messages.forEach((m, i) => {
    if (taken(i) || times.has(i)) return;
    const time = stamps.find(timestamp => (!own || timestamp === m.timestamp) && missing.delete(archiveMessageId({ role: m.role, timestamp, text: m.text })));
    if (time) times.set(i, time);
  });
  // `ids` names a reply given twice at one time once, while `messages` counts both: they are the day's only while its
  // messages still stand in one run. In a log that was shortened, a reply with that text can be a new one.
  const named = new Set(row.ids);
  const stamp = (m: TranscriptMessage) => stamps.find(timestamp => named.has(archiveMessageId({ role: m.role, timestamp, text: m.text })));
  const run = [...session.messages.keys()].filter(i => !taken(i)).slice(0, row.messages ?? 0).map(i => [i, times.get(i) ?? stamp(session.messages[i]!)] as const);
  if (missing.size === 0 && run.length === row.messages && run.every(([, time]) => time)) for (const [i, time] of run) times.set(i, time!);
  return missing.size === 0 ? new Map([...times].sort(([a], [b]) => a - b)) : null;
}
