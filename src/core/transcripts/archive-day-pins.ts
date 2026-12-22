import type { BrainEngine } from '../engine.ts';
import type { ArchiveLedgerEntry, ArchiveScanEntry } from './archive.ts';
import { archiveMessageId, daySignature } from './archive-message-id.ts';
import { readSavedTurns, shownUntil } from './saved-turns.ts';
import { transcriptFullId, type ParsedSession } from './types.ts';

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
    const migrated = { ...row, ids: held, times: [...times.values()], source: daySignature(held), reread: undefined };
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
 * time into the id, and a day held at most two of those: its first and its last, which its page records. `ids` names a
 * reply given twice at one time once, so the page tells which messages were the day's: the run of them, in the page's
 * order, that comes first in the log. What follows it is newer, also when it repeats an earlier message. When the page
 * shows none of them, they are the day's only if the log still holds every archived id. Null: a log that was reset.
 */
async function legacyDayTimes(engine: BrainEngine, sourceId: string, row: { slug: string; ids: string[] }, session: ParsedSession, taken: (index: number) => boolean): Promise<Map<number, string> | null> {
  const { messages } = session;
  const page = await engine.getPage(row.slug, { sourceId });
  const day = page?.frontmatter.transcript_archive as { first_ts?: string; last_ts?: string } | undefined;
  const stamps = [day?.first_ts, day?.last_ts].filter((time): time is string => !!time);
  const idAt = (i: number, timestamp: string) => archiveMessageId({ role: messages[i]!.role, timestamp, text: messages[i]!.text });
  const free = [...messages.keys()].filter(i => !taken(i));
  const named = new Set(row.ids);
  const starts = [...free.keys()].filter(n => stamps.some(time => named.has(idAt(free[n]!, time))));
  const turns = page && starts.length ? (await readSavedTurns(engine, sourceId, row.slug, String(page.frontmatter.id).slice(0, -1)))?.turns ?? [] : [];
  const runFrom = (n: number, at: number) => {
    const run = new Map<number, string>();
    for (; n < free.length && at < turns.length; n++) {
      const [first, last] = [stamps.find(time => named.has(idAt(free[n]!, time))), stamps.findLast(time => named.has(idAt(free[n]!, time)))];
      const next = first ? shownUntil(turns, at, messages[free[n]!]!.text) : 0;
      if (!next) break;
      const time = next === turns.length ? last! : first!;
      run.set(free[n]!, time);
      at = next;
    }
    return run;
  };
  const own = (i: number) => stamps.includes(messages[i]!.timestamp) && named.has(idAt(i, messages[i]!.timestamp));
  // One the session still dates to that day comes before any other with the same text.
  for (const n of starts.sort((a, b) => Number(own(free[b]!)) - Number(own(free[a]!)) || a - b)) {
    const best = turns.map((_, at) => runFrom(n, at)).reduce((a, b) => (b.size > a.size ? b : a), new Map<number, string>());
    if (best.size) return best;
  }
  const missing = new Set(row.ids);
  const times = new Map<number, string>();
  for (const dated of [true, false]) for (const i of free) {
    const time = times.has(i) ? undefined : stamps.find(timestamp => (!dated || timestamp === messages[i]!.timestamp) && missing.delete(idAt(i, timestamp)));
    if (time) times.set(i, time);
  }
  return missing.size === 0 ? new Map([...times].sort(([a], [b]) => a - b)) : null;
}
