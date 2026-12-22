import { createHash } from 'node:crypto';

/**
 * One message's identity across readers and runs: role, timestamp and text, before redaction. A message whose format
 * records no time of its own (TranscriptMessage.position, #12639) goes by its place in the session instead of its
 * timestamp; the leading tag keeps those ids apart from every timestamp id, which starts with a role.
 */
export function archiveMessageId(m: { role: string; timestamp: string; text: string; position?: number }): string {
  const parts = m.position === undefined ? [m.role, m.timestamp, m.text] : ['position', String(m.position), m.role, m.text];
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16);
}

/**
 * Why rewriting an archived day would drop a message, or null when it would not. `lost`: the source no longer holds one
 * (a reset or compaction). `moved`: the session dates its messages (they have a position), one that left this day is
 * dated to another day now, and that day's page does not hold it yet. A day of such messages archived before positions
 * existed holds timestamp ids that match nothing now, so it is compared by count.
 */
export function archivedDayKept(
  before: { ids?: string[]; messages?: number; positions?: boolean },
  now: {
    ids: readonly string[]; messages: number; filtered?: readonly string[];
    session: ReadonlyArray<Parameters<typeof archiveMessageId>[0]>;
    days: Iterable<[string, { indexes: readonly number[] }]>;
    archivedIds(day: string): readonly string[] | undefined;
  },
): 'lost' | 'moved' | null {
  const safe = new Set([...now.ids, ...(now.filtered ?? [])]);
  const count = before.messages ?? 0;
  if (!now.session.some(m => m.position !== undefined)) return (before.ids ? before.ids.some(id => !safe.has(id)) : count > now.messages) ? 'lost' : null;
  const held = new Set(safe);
  for (const [day, { indexes }] of now.days) {
    const archived = new Set(now.archivedIds(day));
    for (const id of indexes.map(i => archiveMessageId(now.session[i]!))) {
      held.add(id);
      if (archived.has(id)) safe.add(id);
    }
  }
  if (!before.ids || !before.positions) return count <= now.ids.length ? null : count > held.size ? 'lost' : safe.size < held.size ? 'moved' : null;
  if (before.ids.every(id => safe.has(id))) return null;
  return before.ids.every(id => held.has(id)) ? 'moved' : 'lost';
}

export const KEPT_REASON = {
  lost: 'the source no longer holds every message the archive wrote for this day (a reset or compaction); the archived page is kept',
  moved: 'a message the archive wrote for this day is dated to another day now, and that day is not archived yet; the archived page is kept until it is',
} as const;
