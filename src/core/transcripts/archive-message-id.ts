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

/** The most lines of `m.text` that are a message without a position that `ids` names, and its name. */
export function namedLines(m: { role: string; timestamp: string; text: string }, ids: ReadonlySet<string>): { lines: number; id: string } {
  const hash = createHash('sha256').update([m.role, m.timestamp, ''].join('\u0000'));
  let named = { lines: 0, id: '' };
  let [read, start] = [0, 0];
  for (const [i, line] of m.text.split('\n').entries()) {
    const end = start + line.trimEnd().length;
    if (end > start) {
      hash.update(m.text.slice(read, end));
      read = end;
      const id = hash.copy().digest('hex').slice(0, 16);
      if (ids.has(id)) named = { lines: i + 1, id };
    }
    start += line.length + 1;
  }
  return named;
}

export const daySignature = (ids: Iterable<string>) => createHash('sha256').update([...new Set(ids)].sort().join(',')).digest('hex');
