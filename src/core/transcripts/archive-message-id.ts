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

export const daySignature = (ids: Iterable<string>) => createHash('sha256').update([...new Set(ids)].sort().join(',')).digest('hex');
