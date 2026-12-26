/**
 * Removes the text of reference libraries the reader can no longer open from a
 * conversation before it goes back to the model.
 *
 * Replaced: results that carried an excerpt, named the library or repeat a passage of
 * one of its excerpts, assistant messages written between the first excerpt and the
 * moment the loss of access was first seen (they can paraphrase it), and compaction
 * summaries of the session. Earlier tool calls lose only the library's name and citation
 * ids. Kept: the user's messages, everything else before the first excerpt, unrelated
 * tool results, and replies to anything that arrived after the loss, which the model
 * wrote without the removed text. The first reply after the loss is removed too: it may
 * answer a prompt that was already on its way.
 */
import { extractLibrarySlugsFromText, hasLibraryQuoteFence, librarySlugsInArguments, librarySlugsInResult } from './envelope-markers.ts';
import { LibraryMarkTracker, partId } from './session-mark.ts';

export const LIBRARY_TEXT_REMOVED = '[omitted: text from a reference library this assistant cannot open right now]';

export interface ScrubMessage { role: string; content: unknown; [key: string]: unknown }
type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Library slugs whose excerpts these messages carry, with the index each first appears at. */
export function librarySlugsInMessages(messages: readonly ScrubMessage[]): Map<string, number> {
  return libraryUseInMessages(messages).excerpts;
}

/** The same, plus the libraries gbrain results report on without an excerpt, every one that calls or results name, and those read over a token or for another person. */
export function libraryUseInMessages(messages: readonly ScrubMessage[]): { excerpts: Map<string, number>; reported: Map<string, number>; named: string[]; connected: Map<string, number>; accessStamps?: ReadonlyMap<string, ReadonlySet<string>> } {
  const tracker = new LibraryMarkTracker();
  const excerpts = new Map<string, number>();
  const reported = new Map<string, number>();
  const connected = new Map<string, number>();
  messages.forEach((m, i) => {
    tracker.observe(m);
    for (const slug of tracker.slugs) if (!excerpts.has(slug)) excerpts.set(slug, i);
    for (const slug of tracker.reported) if (!reported.has(slug)) reported.set(slug, i);
    for (const slug of tracker.connected) if (!connected.has(slug)) connected.set(slug, i);
  });
  return { excerpts, reported, named: tracker.named, connected, ...(tracker.accessStamps.size > 0 ? { accessStamps: tracker.accessStamps } : {}) };
}

export function writtenAt(m: ScrubMessage): number | null {
  const raw = m.timestamp;
  const ms = typeof raw === 'number' ? raw : typeof raw === 'string' ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(ms) ? ms : null;
}

const isToolUse = (t: string) => /tool_?use$|tool_?call$|function_?call$/i.test(t);
const isToolResult = (t: string) => /tool_?result$/i.test(t);

/** What a call keeps next to its emptied arguments: enough to stay paired with its result, and the signature a provider needs to accept it. */
const CALL_FIELDS = ['type', 'id', 'name', 'index', 'toolName', 'tool_name', 'toolCallId', 'tool_call_id', 'tool_use_id', 'call_id', 'thoughtSignature', 'thought_signature', 'cache_control'];
/** What a removed reply keeps. Any other field, such as the model's reasoning, can hold the text again. */
const REPLY_FIELDS = ['type', 'role', 'id', 'name', 'timestamp', 'api', 'provider', 'model', 'usage', 'stopReason', 'stop_reason', 'cache_control'];
const only = (r: Rec, fields: readonly string[]): Rec => Object.fromEntries(fields.filter((k) => k in r).map((k) => [k, r[k]]));

function emptyArguments(call: Rec): Rec {
  const blank = (v: unknown) => (typeof v === 'string' ? '{}' : {});
  return {
    ...only(call, CALL_FIELDS),
    ...('input' in call ? { input: blank(call.input) } : {}),
    ...('arguments' in call ? { arguments: blank(call.arguments) } : {}),
    ...('args' in call ? { args: blank(call.args) } : {}),
    ...(isRec(call.function) ? { function: { ...only(call.function, ['name']), arguments: '{}' } } : {}),
  };
}

/** Drops text and thinking wherever the harness keeps it; keeps every tool call and its id so results still pair with it. */
function withoutAssistantText(m: ScrubMessage): ScrubMessage {
  const next = only(m, REPLY_FIELDS) as ScrubMessage;
  if (Array.isArray(m.content)) {
    const calls = m.content.filter(isCallPart).map(emptyArguments);
    next.content = [{ type: 'text', text: LIBRARY_TEXT_REMOVED }, ...calls];
  } else {
    next.content = LIBRARY_TEXT_REMOVED;
  }
  for (const key of ['toolCalls', 'tool_calls']) {
    const list = m[key];
    if (Array.isArray(list)) next[key] = list.map((c) => (isRec(c) ? emptyArguments(c) : c));
  }
  if (isRec(m.function_call)) next.function_call = emptyArguments(m.function_call);
  return next;
}

const isCallPart = (b: unknown): b is Rec => isRec(b) && typeof b.type === 'string' && isToolUse(b.type);
const isResultPart = (b: unknown): b is Rec => isRec(b) && typeof b.type === 'string' && isToolResult(b.type);

function textOf(v: unknown): string {
  try {
    return typeof v === 'string' ? v : JSON.stringify(v) ?? '';
  } catch { // silent-read-ok: a value JSON can't write never reaches the model either
    return '';
  }
}

const reportsOn = (result: unknown, slug: string): boolean =>
  extractLibrarySlugsFromText(textOf(result)).includes(slug) || strings(result).some((s) => librarySlugsInResult(s).includes(slug));

/** Keeps the call and what the user asked for; drops the library's name and its citation ids. */
function withoutLibraryName(v: unknown, slug: string): unknown {
  if (typeof v === 'string') {
    return v
      // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- slug is a library name, [a-z0-9_-] only
      .replace(new RegExp(String.raw`\bcit:v1:${slug}:[^\s"'\\<>]*`, 'g'), '[omitted]')
      // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- slug is a library name, [a-z0-9_-] only
      .replace(new RegExp(String.raw`(?<![A-Za-z0-9_-])${slug}(?![A-Za-z0-9_-])`, 'g'), '[omitted]');
  }
  if (Array.isArray(v)) return v.map((x) => withoutLibraryName(x, slug));
  if (isRec(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, withoutLibraryName(x, slug)]));
  return v;
}

/** Every lost library at once: taking out one name changes the list the next one is found in. */
export function withoutNamedArguments<T extends ScrubMessage>(m: T, slugs: readonly string[]): T {
  if (m.role !== 'assistant') return m;
  const cleanArguments = (v: unknown) => {
    const named = librarySlugsInArguments(v);
    return slugs.filter((slug) => named.includes(slug)).reduce(withoutLibraryName, v);
  };
  const clean = (c: unknown) => {
    if (!isRec(c)) return c;
    const next: Rec = { ...c };
    for (const key of ['input', 'arguments', 'args']) if (key in c) next[key] = cleanArguments(c[key]);
    if (isRec(c.function)) next.function = { ...c.function, arguments: cleanArguments(c.function.arguments) };
    return next;
  };
  const next: ScrubMessage = { ...m };
  if (Array.isArray(m.content)) next.content = m.content.map((b) => (isCallPart(b) ? clean(b) : b));
  for (const key of ['toolCalls', 'tool_calls']) if (Array.isArray(m[key])) next[key] = (m[key] as unknown[]).map(clean);
  return next as T;
}

/** What a removed result keeps: enough to stay paired with its call. Any other field can hold the text again. */
const RESULT_FIELDS = ['type', 'role', 'id', 'name', 'toolName', 'tool_name', 'toolCallId', 'tool_call_id', 'tool_use_id', 'call_id', 'isError', 'is_error', 'timestamp', 'cache_control'];
const bareResult = (r: Rec, content: unknown): Rec => ({ ...only(r, RESULT_FIELDS), content });

function withoutResults(m: ScrubMessage, gone: (part: unknown) => boolean): ScrubMessage {
  if (m.role === 'user' && Array.isArray(m.content)) {
    return { ...m, content: m.content.map((b) => (isResultPart(b) && gone(b) ? bareResult(b, LIBRARY_TEXT_REMOVED) : b)) };
  }
  return gone(m) ? bareResult(m, Array.isArray(m.content) ? [{ type: 'text', text: LIBRARY_TEXT_REMOVED }] : LIBRARY_TEXT_REMOVED) as ScrubMessage : m;
}

const COPIED_WORDS = 8;
const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

function strings(v: unknown): string[] {
  if (typeof v === 'string') return [v];
  return v && typeof v === 'object' ? Object.values(v).flatMap(strings) : [];
}

/** Runs of words from this library's excerpts, so a copy in another tool's result is found. */
function excerptPassages(messages: readonly ScrubMessage[], slug: string): Set<string> {
  const passages = new Set<string>();
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- slug is a library name, [a-z0-9_-] only
  const quote = new RegExp(String.raw`\[gbrain-library-quote\s+library=${slug}\s[^\]]*\]\n(\x60{3,})text\n([\s\S]*?)\n\1`, 'g');
  for (const m of messages) {
    if (!hasLibraryQuoteFence(textOf(m))) continue;
    for (const s of strings(m)) {
      for (const text of [s, unescaped(s)]) {
        for (const [, , body] of text.matchAll(quote)) {
          const words = wordsOf(body!);
          for (let i = 0; i + COPIED_WORDS <= words.length; i++) passages.add(words.slice(i, i + COPIED_WORDS).join(' '));
        }
      }
    }
  }
  return passages;
}

/** A result that is itself JSON holds its excerpts with escaped line breaks and quotes. */
const unescaped = (s: string): string => s.replace(/\\(["\\/nrt])/g, (_, c: string) => ({ n: '\n', r: '\r', t: '\t' })[c] ?? c);

function repeatsPassage(v: unknown, passages: ReadonlySet<string>): boolean {
  if (passages.size === 0) return false;
  return strings(v).some((s) => {
    const words = wordsOf(unescaped(s));
    return words.some((_, i) => passages.has(words.slice(i, i + COPIED_WORDS).join(' ')));
  });
}

const isToolRole = (role: string) => /^tool(_?result)?$/i.test(role);
export const isSummaryRole = (role: string) => /summary$/i.test(role);

export function removeRevokedLibraryText<T extends ScrubMessage>(messages: readonly T[], opts: {
  /** The lost library. Excerpts of other libraries stay. */
  slug: string;
  /** Index of its first excerpt; 0 when it was compacted away before these messages, Infinity when there never was one. */
  from: number;
  /** When the loss of access was first seen in this session, in epoch milliseconds. */
  lostAt: number;
  /** Where to look for this library's excerpts, when an earlier call already removed them here. */
  excerptsIn?: readonly ScrubMessage[];
}): T[] {
  let answersLaterMessage = false;
  const passages = excerptPassages(opts.excerptsIn ?? messages, opts.slug);
  const calls = new LibraryMarkTracker();
  for (const m of messages) calls.observe(m);
  const gone = (part: unknown) => reportsOn(part, opts.slug) || repeatsPassage(part, passages) || (isRec(part) && calls.filteredFrom(partId(part), opts.slug));
  return messages.map((m, i) => {
    if (isSummaryRole(m.role) && opts.from !== Number.POSITIVE_INFINITY) return { ...m, ...('summary' in m ? { summary: LIBRARY_TEXT_REMOVED } : {}), ...('content' in m ? { content: LIBRARY_TEXT_REMOVED } : {}) } as T;
    if (m.role === 'assistant') {
      if (i < opts.from) return withoutNamedArguments(m, [opts.slug]);
      return answersLaterMessage ? m : withoutAssistantText(m) as T;
    }
    const toolBearing = isToolRole(m.role) || (m.role === 'user' && Array.isArray(m.content) && m.content.some(isResultPart));
    if ((m.role === 'user' || toolBearing) && (writtenAt(m) ?? Number.NEGATIVE_INFINITY) >= opts.lostAt) answersLaterMessage = true;
    return toolBearing ? withoutResults(m, gone) as T : m;
  });
}
