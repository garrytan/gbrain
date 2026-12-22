/**
 * Removes the text of reference libraries the reader can no longer open from a
 * conversation before it goes back to the model.
 *
 * Replaced: results that carried an excerpt, assistant messages written between the
 * first excerpt and the moment the loss of access was first seen (they can paraphrase
 * it), and compaction summaries of the session. Kept: the user's messages, everything
 * before the first excerpt, unrelated tool results, and replies to anything that arrived
 * after the loss, which the model wrote without the removed text. The first reply after
 * the loss is removed too: it may answer a prompt that was already on its way.
 */
import { extractLibrarySlugsFromText, hasLibraryQuoteFence } from './envelope-markers.ts';
import { LibraryMarkTracker } from './session-mark.ts';

export const LIBRARY_TEXT_REMOVED = '[omitted: text from a reference library this assistant cannot open right now]';

export interface ScrubMessage { role: string; content: unknown; [key: string]: unknown }
type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Library slugs whose excerpts these messages carry, with the index each first appears at. */
export function librarySlugsInMessages(messages: readonly ScrubMessage[]): Map<string, number> {
  const tracker = new LibraryMarkTracker();
  const first = new Map<string, number>();
  messages.forEach((m, i) => {
    tracker.observe(m);
    for (const slug of tracker.slugs) if (!first.has(slug)) first.set(slug, i);
  });
  return first;
}

export function writtenAt(m: ScrubMessage): number | null {
  const raw = m.timestamp;
  const ms = typeof raw === 'number' ? raw : typeof raw === 'string' ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
}

const isToolUse = (t: string) => /tool_?use$|tool_?call$|function_?call$/i.test(t);
const isToolResult = (t: string) => /tool_?result$/i.test(t);

function emptyArguments(call: Rec): Rec {
  const blank = (v: unknown) => (typeof v === 'string' ? '{}' : {});
  return {
    ...call,
    ...('input' in call ? { input: blank(call.input) } : {}),
    ...('arguments' in call ? { arguments: blank(call.arguments) } : {}),
    ...('args' in call ? { args: blank(call.args) } : {}),
    ...(isRec(call.function) ? { function: { ...call.function, arguments: '{}' } } : {}),
  };
}

/** Drops text and signed thinking; keeps every tool call and its id so results still pair with it. */
function withoutAssistantText(m: ScrubMessage): ScrubMessage {
  const next: ScrubMessage = { ...m };
  if (Array.isArray(m.content)) {
    const calls = m.content.filter((b): b is Rec => isRec(b) && typeof b.type === 'string' && isToolUse(b.type)).map(emptyArguments);
    next.content = [{ type: 'text', text: LIBRARY_TEXT_REMOVED }, ...calls];
  } else {
    next.content = LIBRARY_TEXT_REMOVED;
  }
  for (const key of ['toolCalls', 'tool_calls']) {
    const list = m[key];
    if (Array.isArray(list)) next[key] = list.map((c) => (isRec(c) ? emptyArguments(c) : c));
  }
  return next;
}

function withoutExcerpts(m: ScrubMessage, slug: string): ScrubMessage {
  if (m.role === 'user' && Array.isArray(m.content)) {
    return { ...m, content: m.content.map((b) => (isRec(b) && typeof b.type === 'string' && isToolResult(b.type) && carriesExcerpt(b, slug) ? { ...b, content: LIBRARY_TEXT_REMOVED } : b)) };
  }
  const { details: _details, ...rest } = m;
  return { ...rest, role: m.role, content: Array.isArray(m.content) ? [{ type: 'text', text: LIBRARY_TEXT_REMOVED }] : LIBRARY_TEXT_REMOVED };
}

function carriesExcerpt(v: unknown, slug: string): boolean {
  try {
    const text = typeof v === 'string' ? v : JSON.stringify(v) ?? '';
    return hasLibraryQuoteFence(text) && extractLibrarySlugsFromText(text).includes(slug);
  } catch { // silent-read-ok: a value JSON can't write never reaches the model either
    return false;
  }
}

const isToolRole = (role: string) => /^tool(_?result)?$/i.test(role);
export const isSummaryRole = (role: string) => /summary$/i.test(role);

export function removeRevokedLibraryText<T extends ScrubMessage>(messages: readonly T[], opts: {
  /** The lost library. Excerpts of other libraries stay. */
  slug: string;
  /** Index of its first excerpt; 0 when it was compacted away before these messages. */
  from: number;
  /** When the loss of access was first seen in this session, in epoch milliseconds. */
  lostAt: number;
}): T[] {
  let answersLaterMessage = false;
  return messages.map((m, i) => {
    if (isSummaryRole(m.role)) return { ...m, ...('summary' in m ? { summary: LIBRARY_TEXT_REMOVED } : {}), ...('content' in m ? { content: LIBRARY_TEXT_REMOVED } : {}) } as T;
    if (m.role === 'assistant') {
      if (i < opts.from) return m;
      return answersLaterMessage ? m : withoutAssistantText(m) as T;
    }
    const toolBearing = isToolRole(m.role) || (m.role === 'user' && Array.isArray(m.content) && m.content.some((b) => isRec(b) && typeof b.type === 'string' && isToolResult(b.type)));
    if ((m.role === 'user' || toolBearing) && (writtenAt(m) ?? Number.NEGATIVE_INFINITY) >= opts.lostAt) answersLaterMessage = true;
    return toolBearing && carriesExcerpt(m, opts.slug) ? withoutExcerpts(m, opts.slug) as T : m;
  });
}
