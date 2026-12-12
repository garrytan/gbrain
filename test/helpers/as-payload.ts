/** The structured result a caller reads from a raw reply: a dispatch tool result's structuredContent (or its JSON text), else the handler's own return. */
export function payloadOf(out: unknown): any {
  const o = out as { structuredContent?: unknown; content?: Array<{ text?: string }> } | null;
  if (o?.structuredContent !== undefined) return o.structuredContent;
  const text = o?.content?.[0]?.text;
  if (typeof text === 'string') { try { return JSON.parse(text); } catch { return text; } }
  return out;
}
