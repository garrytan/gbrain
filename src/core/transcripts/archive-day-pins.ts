import type { BrainEngine } from '../engine.ts';
import type { ArchiveLedgerEntry, ArchiveScanEntry } from './archive.ts';
import { withheldText } from '../libraries/session-mark.ts';
import { archiveMessageId, daySignature } from './archive-message-id.ts';
import { speakerLabel } from './render.ts';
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
  const known = messages.map((m, i) => [ids[i]!, ...withheldText(m).map(text => archiveMessageId({ ...m, text }))]);
  const pinned = new Map<string, string>();
  const pin = (row: ArchiveLedgerEntry) => row.times?.forEach((time, i) => pinned.set(row.ids![i]!, time));
  const rows = [...ledger].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1));
  for (const [, row] of rows) pin(row);
  // A day holds only messages after those of the days before it, so a reply given twice is matched past them.
  let after = -1;
  const passed = (row: ArchiveLedgerEntry) => { after = Math.max(after, known.findLastIndex(names => names.some(id => row.ids!.includes(id)))); };
  for (const [key, row] of rows) {
    if (row.times) passed(row);
    if (row.times || !row.hash || !row.slug || !row.ids) continue;
    const times = await legacyDayTimes(engine, sourceId, row as ArchiveLedgerEntry & { slug: string; ids: string[] }, session, i => i <= after || known[i]!.some(id => pinned.has(id)));
    if (!times) continue;
    const held = [...times.keys()].map(i => ids[i]!);
    const migrated = { ...row, ids: held, times: [...times.values()], source: daySignature(held), reread: undefined };
    pin(migrated);
    passed(migrated);
    ledger.set(key, migrated);
    await save(migrated);
  }
  const at = known.map(names => names.map(id => pinned.get(id)).find(time => time !== undefined));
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
 * reply given twice at one time once, so the page tells which messages were the day's: the ones the log begins with, as
 * long as the page shows them one after another. A tool that shortened its log can put a summary first, so the page's last
 * turns, two or more, count further down too. What follows is newer, also when it repeats an earlier message. Otherwise
 * they are the day's only if the log begins with every archived id. A session without a creation time has to begin with
 * the whole page. Null: a log that was reset.
 */
async function legacyDayTimes(engine: BrainEngine, sourceId: string, row: { slug: string; ids: string[] }, session: ParsedSession, taken: (index: number) => boolean): Promise<Map<number, string> | null> {
  const { messages, meta: { createdAt } } = session;
  const page = await engine.getPage(row.slug, { sourceId });
  const day = page?.frontmatter.transcript_archive as { first_ts?: string; last_ts?: string } | undefined;
  const stamps = [day?.first_ts, day?.last_ts].filter((time): time is string => !!time);
  const [latest, dayEnd] = [messages[messages.length - 1]!.timestamp, stamps[stamps.length - 1]!];
  // A session created after that day.
  if (!page || !stamps.length || (createdAt && createdAt > dayEnd)) return null;
  // A reply left out now because it followed library text was archived in full by a release without that rule.
  const texts = messages.map(m => [m.text, ...withheldText(m)]);
  const free = [...messages.keys()].filter(i => !taken(i));
  const named = new Set(row.ids);
  const idsAt = (i: number, timestamp: string) => texts[i]!.map(text => archiveMessageId({ role: messages[i]!.role, timestamp, text }));
  const stampsOf = (i: number) => stamps.filter(time => idsAt(i, time).some(id => named.has(id)));
  // What someone wrote under a turn is not the turn's: `ids` proves where its own words end.
  const said = ({ text }: { text: string }) => {
    for (let end = text.length; end > 0; end = text.lastIndexOf('\n', end - 1)) {
      const own = text.slice(0, end).trimEnd();
      if (stamps.some(timestamp => ['user', 'assistant'].some(role => named.has(archiveMessageId({ role, timestamp, text: own }))))) return own;
    }
    return text;
  };
  // The session was active after that day, so its last message is newer unless nothing else is.
  const newLast = (times: Map<number, string>) => latest > dayEnd && times.has(messages.length - 1);
  const starts = [...free.keys()].filter(n => stampsOf(free[n]!).length);
  const turns = starts.length ? ((await readSavedTurns(engine, sourceId, row.slug, String(page.frontmatter.id).slice(0, -1), []))?.turns ?? []).map(turn => ({ ...turn, text: said(turn) })) : [];
  const runFrom = (start: number, at: number) => {
    const run = new Map<number, string>();
    const fromTop = !start && !at;
    for (let n = start; n < free.length && at < turns.length; n++) {
      const times = stampsOf(free[n]!);
      const next = times.length && turns[at]!.label === speakerLabel(messages[free[n]!]!) ? Math.max(...texts[free[n]!]!.map(text => shownUntil(turns, at, text))) : 0;
      if (!next) break;
      run.set(free[n]!, times[next === turns.length ? times.length - 1 : 0]!);
      at = next;
    }
    const whole = fromTop && at === turns.length;
    // Without a creation time a log that does not begin with the whole page may be another chat, so all of it is new, as before.
    if (!createdAt && !whole) return new Map<number, string>();
    // The log's first message, or one the session still dates to that day.
    const first = !start || stampsOf(free[start]!).includes(messages[free[start]!]!.timestamp);
    if (!whole && newLast(run)) run.delete(messages.length - 1);
    return first || (at === turns.length && run.size > 1) ? run : new Map<number, string>();
  };
  for (const n of starts) {
    const best = turns.map((_, at) => runFrom(n, at)).reduce((a, b) => (b.size > a.size ? b : a), new Map<number, string>());
    if (best.size) return best;
  }
  // The page does not show them so: the log's first messages are the day's if they are all of its ids, in their order. A
  // day after the session's first held only its last message then, and those before it were never archived.
  if (!createdAt) return null;
  const later = createdAt < stamps[0]!;
  const order = [...new Set(row.ids)];
  const times = new Map<number, string>();
  for (let n = 0, next = 0; next < order.length; n++) {
    if (n === free.length) return null;
    const known = stamps.map(time => [time, order.findIndex(id => idsAt(free[n]!, time).includes(id))] as const).filter(([, at]) => at >= 0 && at <= next);
    if (!known.length && later && !next) continue;
    if (!known.length) return null;
    const [time, at] = known.reduce((a, b) => (b[1] > a[1] ? b : a));
    times.set(free[n]!, time);
    if (at === next) next++;
  }
  return times.size < free.length && newLast(times) ? null : times;
}
