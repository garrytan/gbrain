import { createHash } from 'node:crypto';

/** One message's identity across readers and runs: role, timestamp and text, before redaction. */
export function archiveMessageId(m: { role: string; timestamp: string; text: string }): string {
  return createHash('sha256').update(m.role + '\u0000' + m.timestamp + '\u0000' + m.text).digest('hex').slice(0, 16);
}
