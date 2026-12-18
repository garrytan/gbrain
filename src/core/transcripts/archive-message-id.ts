import { createHash } from 'node:crypto';

/**
 * One message's identity across readers and runs: role, timestamp and text, before redaction. A message whose
 * format records no time of its own (Grok) carries its place among the session's messages instead, which stays the
 * same as the session grows; its session-level timestamp changes, and is shared by messages that repeat the same text.
 */
export function archiveMessageId(m: { role: string; timestamp: string; text: string; position?: number }): string {
  const at = Number.isSafeInteger(m.position) ? '#' + m.position : m.timestamp;
  return createHash('sha256').update(m.role + '\u0000' + at + '\u0000' + m.text).digest('hex').slice(0, 16);
}
