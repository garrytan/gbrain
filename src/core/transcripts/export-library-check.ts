/**
 * export-library-check.ts — what an account export says about gbrain reads, for the two export readers.
 *
 * LibraryMarkTracker withholds what follows library text it can see. An export can put a result in another order or
 * another field, leave it out, or repeat it in a person's message. These helpers put the order right, and name the
 * conversations where a gbrain read can't be followed from call to result. The import leaves those unsaved.
 */

import { createHash } from 'node:crypto';
import { hasLibraryQuoteFence } from '../libraries/envelope-markers.ts';
import { LibraryMarkTracker, payloadText, readsGbrain, toolParts, type ToolPart } from '../libraries/session-mark.ts';

export type ExportRow = Record<string, unknown>;
type Timed = { created_at?: unknown };

/** What Claude shows, usually in a code fence, for a block it doesn't include. */
const NOTICE_RE = /(?:```[^\S\n]*\n\s*)?This block is not supported on your current device[^\n]*(?:\n\s*```)?/g;
const noticesIn = (text: unknown): number => (typeof text === 'string' ? text.match(NOTICE_RE)?.length ?? 0 : 0);

const isTimed = (m: Timed): boolean => typeof m.created_at === 'string' && !Number.isNaN(Date.parse(m.created_at));

/** Order in time, to the last digit the server gives: `Date.parse` stops at milliseconds. */
export function byTime(a: Timed, b: Timed): number {
  const fraction = (m: Timed) => Number(`0.${/\.(\d+)/.exec(String(m.created_at))?.[1] ?? 0}`);
  return Date.parse(String(a.created_at)) - Date.parse(String(b.created_at)) || fraction(a) - fraction(b);
}

/** The messages that follow library text, in the order of the file or in time. One without a time can stand anywhere. */
export function afterLibraryText(rows: readonly ExportRow[]): Set<ExportRow> {
  const after = new Set<ExportRow>();
  const untimed = rows.filter((r) => !isTimed(r));
  for (const order of [rows, [...untimed, ...rows.filter(isTimed).sort(byTime), ...untimed]]) {
    const library = new LibraryMarkTracker();
    for (const r of rows) library.learnCalls(r);
    for (const r of order) {
      library.observe(r);
      if (library.marked) after.add(r);
    }
  }
  return after;
}

/** Stands in an id for a title that can repeat library text, and still tells two conversations apart. */
export const withheldKey = (title: unknown, firstWords: unknown): string =>
  createHash('sha256').update(JSON.stringify([title ?? null, firstWords ?? null])).digest('hex').slice(0, 16);

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A part that says it is something other than text, in any field that names a type, isn't the text of a result. */
const isText = (part: Rec): boolean => Object.entries(part).every(([key, v]) => !/(?:type|kind)$/i.test(key) || v == null || v === '' || /^(?:(?:input_|output_)?text|text\/.*)$/.test(String(v)));

/** The text a gbrain read shows; null when a part isn't text, or nothing but notices is left. */
function shownText(content: unknown): string | null {
  const parts = (Array.isArray(content) ? content : [content]).map((p) => (isRec(p) && isText(p) ? p.text : p));
  if (!parts.every((p) => typeof p === 'string')) return null;
  const text = parts.join('\n');
  return /[^\s`]/.test(text.replace(NOTICE_RE, '')) ? text : null;
}

/** An argument that asks for a library, however deep a connector wraps it. */
const ASKS_LIBRARY_RE = /["'](?:include_libraries|libraries|library_pins|library_slug|citation_id)["']\s*:\s*(?!false\b|null\b|\[\s*\]|["']{2})|--libraries\b|\bcit:v1:/;
const plain = (payload: unknown): string => payloadText(payload).replace(/\\+/g, '');
const asksForLibrary = (name: string, payload: unknown): boolean => /library_cite$/.test(name) || ASKS_LIBRARY_RE.test(plain(payload));

/**
 * What a conversation with a gbrain read that can't be followed means for its import. Undefined when every read is
 * answered. `always` when the conversation itself shows a library, so that no brain may save it.
 */
export interface UnclearReads { always: boolean }
const unclearReads = (unclear: boolean, asks: boolean, conversation: unknown): UnclearReads | undefined =>
  unclear ? { always: asks || hasLibraryQuoteFence(payloadText(conversation)) } : undefined;

/** Calls and results that belong together: the same id, or without one the same tool name. */
interface Group { calls: number; results: number; read: boolean }
function groupIn(groups: Map<string, Group>, key: string): Group {
  const group = groups.get(key) ?? { calls: 0, results: 0, read: false };
  groups.set(key, group);
  return group;
}

/**
 * Looks for a gbrain read in a Claude export whose result can't be followed: missing, not text, claimed by two tools,
 * without a tool name, or in one message with a person's words, which can then be what the tool returned.
 */
export function unclearClaudeReads(rows: readonly ExportRow[], messageText: (row: ExportRow) => string): UnclearReads | undefined {
  const groups = new Map<string, Group>();
  const namesById = new Map<string, Set<string>>();
  const keyOf = (p: ToolPart) => (p.id ? `id:${p.id}` : `name:${p.name}`);
  const parts = rows.map((row) => ({ row, ...toolParts(row) }));
  let unclear = false;
  let asks = false;
  for (const c of parts.flatMap((p) => p.calls)) {
    const group = groupIn(groups, keyOf(c));
    group.calls++;
    if (c.id) namesById.set(c.id, (namesById.get(c.id) ?? new Set()).add(c.name!));
    if (!readsGbrain(c.name, c.payload)) continue;
    group.read = true;
    asks ||= asksForLibrary(c.name!, c.payload);
  }
  for (const { row, results } of parts) {
    let holdsRead = false;
    for (const r of results) {
      const names = new Set(r.id ? namesById.get(r.id) : []);
      if (r.name) names.add(r.name);
      const group = groupIn(groups, keyOf(r));
      group.results++;
      const read = group.read || [...names].some((n) => readsGbrain(n, ''));
      const reader = read || hasLibraryQuoteFence(payloadText(r.payload));
      holdsRead ||= reader;
      const shown = shownText(isRec(r.payload) && 'content' in r.payload ? r.payload.content : r.payload);
      if (names.size === 0 || (reader && names.size > 1) || (read && shown === null)) unclear = true;
    }
    if (row.sender === 'human' && holdsRead && messageText(row)) unclear = true;
    const blocks = Array.isArray(row.content) ? row.content.filter(isRec) : [];
    const steps = blocks.filter((b) => /tool_?(?:use|result)$/.test(String(b.type)));
    if (steps.some((b) => /use$/.test(String(b.type)) && !(typeof b.name === 'string' && b.name))) unclear = true;
    if (row.sender === 'assistant' && (noticesIn(row.text) > steps.length || blocks.some((b) => b.type === 'text' && noticesIn(b.text) > 0))) unclear = true;
  }
  if ([...groups.values()].some((g) => g.read && g.calls !== g.results)) unclear = true;
  return unclearReads(unclear, asks, rows);
}

/** The same for the path of a ChatGPT export, in its order. A result carries the name of the tool and no id. */
export function unclearChatgptReads(messages: ReadonlyArray<{ author?: { role?: string; name?: string }; recipient?: unknown; content?: unknown }>, output: (content: unknown) => unknown[]): UnclearReads | undefined {
  const open = new Map<string, number>();
  const readers = new Set<string>();
  let unclear = false;
  let asks = false;
  for (const { author, recipient, content } of messages) {
    if (author?.role === 'assistant' && typeof recipient === 'string' && recipient !== 'all') {
      open.set(recipient, (open.get(recipient) ?? 0) + 1);
      // The general connector tool names the real one in its arguments.
      const names = recipient.startsWith('api_tool') ? [...plain(content).matchAll(/"path"\s*:\s*"([^"]+)"/g)].map((m) => m[1]!) : [recipient];
      if (names.length > 0 && !names.some((n) => readsGbrain(n, plain(content)))) continue;
      readers.add(recipient);
      asks ||= names.some((n) => asksForLibrary(n, content)) || asksForLibrary('', content);
    } else if (author?.role === 'tool') {
      const name = typeof author.name === 'string' ? author.name : '';
      const waiting = open.get(name) ?? 0;
      const read = readers.has(name) || readsGbrain(name, '') || (name.startsWith('api_tool') && waiting === 0);
      if (!name || (read && shownText(output(content)) === null)) unclear = true;
      if (waiting > 0) open.set(name, waiting - 1);
    }
  }
  if ([...readers].some((name) => open.get(name)! > 0)) unclear = true;
  return unclearReads(unclear, asks, messages);
}
