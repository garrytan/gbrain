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
 * Whether rewriting an archived day would drop a message its source no longer holds (a reset or compaction). Messages
 * with a position are dated by the session, so one that left the day but is still in the session only moved to another
 * day. A day of such messages archived before positions existed holds timestamp ids that match nothing now, so it is
 * compared by count.
 */
export function archivedMessagesLost(
  before: { ids?: string[]; messages?: number; positions?: boolean } | undefined,
  now: { ids: readonly string[]; messages: number; session: ReadonlyArray<Parameters<typeof archiveMessageId>[0]>; filtered?: readonly string[] },
): boolean {
  if (!before) return false;
  const positions = now.session.some(m => m.position !== undefined);
  if (!before.ids || (positions && !before.positions)) return (before.messages ?? 0) > (positions ? now.session.length : now.messages);
  const held = new Set([...(positions ? now.session.map(archiveMessageId) : now.ids), ...(now.filtered ?? [])]);
  return before.ids.some(id => !held.has(id));
}
