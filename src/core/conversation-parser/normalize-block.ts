/**
 * Block-format conversation normalizer.
 *
 * Some chat exports — notably the Slack collector gbrain's own ingestion
 * uses — emit a HEADER + indented-body BLOCK per message instead of the
 * single-line `**Name** (time): body` shape the built-in patterns
 * (`builtins.ts`) recognize:
 *
 *     - **Theo** (Mon 11:18)
 *       Hey everyone — quick update on the renewal.
 *
 *       Second paragraph of the same message.
 *     - **Juan** (Mon 11:20)
 *       Reply body...
 *
 * None of the 14 line-oriented built-ins match this: a leading `- ` list
 * marker, a day-of-week + time with no trailing colon, and the message body on
 * the following indented lines. Result: `phase: 'no_match'`, zero messages,
 * and the whole comms corpus is silently un-extractable (facts stay empty →
 * `find_trajectory` returns nothing).
 *
 * This collapses each block into the canonical `**Name** (HH:MM): <body joined
 * to one line>` shape so the existing `bold-paren-time` pattern matches; the
 * per-message date fills in downstream via `fallbackDate` (the page date).
 *
 * STRICT no-op unless the block signature is present: the header regex requires
 * the paren-group to END the line (no inline `: body`), which is exactly what
 * the single-line patterns always produce — so feeding already-canonical
 * content through this function returns it unchanged.
 *
 * A page that already is a chat is left alone (`marginChat`, #13604): there `- **Lunch** (12:30)` is an item of a list
 * somebody wrote, and collapsing it dropped every message above it and joined the ones below into one, by "Lunch".
 */
import { BUILTIN_PATTERNS } from './builtins.ts';
import type { PatternEntry } from './types.ts';

// `- **Name** (Mon 11:18)` / `- **Name** (11:18 AM)` / `- **Name** (16:36)`.
// Day-of-week optional; 12h/24h time; optional am/pm; the line ENDS at the
// close paren (no inline `: body` — that is what distinguishes a block header
// from the single-line `**Name** (time): body` patterns).
const BLOCK_HEADER =
  /^\s*-\s+\*\*(.+?)\*\*\s+\((?:[A-Za-z]{2,9}\.?\s+)?(\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp][Mm])?\)\s*$/;

/** Layouts without times whose speakers are a fixed set of roles (You, ChatGPT, User, Assistant). */
const ROLE_LAYOUTS = new Set(['plain-role-no-time', 'chatgpt-export-you-chatgpt', 'markdown-heading-turn']);

const MARGIN_LIST_ITEM = /^(?:[-*+]|\d+[.)])\s/;

/** True when at least one line is a block-format message header. */
export function looksLikeBlockConversation(body: string): boolean {
  for (const line of body.split('\n')) {
    if (BLOCK_HEADER.test(line)) return true;
  }
  return false;
}

/**
 * Whether a body, fed one line at a time, already is a chat one of `patterns` reads: a line at the left margin opens a
 * message. Before the first block header one such line with a time, or two with a chat role, settle it. Otherwise a stray line of a block export
 * can look like one (`System: failed`, `<https://acme-example.com> is up`, `**Channel:** general`), so they have to
 * outnumber the block messages, which are the headers with a text under them; a label without a time counts by the
 * different texts under the label used most.
 */
export function marginChat(patterns: readonly PatternEntry[] = BUILTIN_PATTERNS): { line(line: string): void; readonly found: boolean } {
  const labels = new Map<string, { last: string; texts: number }>();
  let headers = 0, blockMessages = 0, openers = 0, mostUsedLabel = 0, roleTurns = 0;
  let afterHeader = false, settled = false;
  return {
    get found() { return settled || openers > blockMessages || (mostUsedLabel > 1 && mostUsedLabel > blockMessages); },
    line(line: string) {
      const text = line.trimEnd();
      if (settled || !text) return;
      if (BLOCK_HEADER.test(text)) { headers++; afterHeader = true; return; }
      if (afterHeader && !MARGIN_LIST_ITEM.test(text)) blockMessages++;
      afterHeader = false;
      if (/^\s/.test(text)) return;
      for (const entry of patterns) {
        if (entry.quick_reject && !entry.quick_reject.test(text)) continue;
        const match = entry.regex.exec(text);
        if (!match) continue;
        if (entry.repeat_speaker_min_turns === undefined) {
          openers++;
          if (headers === 0 && (entry.captures.hour_group !== undefined || (ROLE_LAYOUTS.has(entry.id) && ++roleTurns > 1))) settled = true;
          return;
        }
        const label = match[entry.captures.speaker_group] ?? '';
        const seen = labels.get(label) ?? { last: '', texts: 0 };
        if (seen.last !== text) labels.set(label, { last: text, texts: ++seen.texts });
        mostUsedLabel = Math.max(mostUsedLabel, seen.texts);
        return;
      }
    },
  };
}

function to24h(hour: number, ampm?: string): number {
  if (!ampm) return hour;
  const lower = ampm.toLowerCase();
  if (lower === 'pm' && hour < 12) return hour + 12;
  if (lower === 'am' && hour === 12) return 0;
  return hour;
}

/**
 * normalizeBlockConversation one line at a time: `emit` gets each collapsed message line once the message ends (the next
 * header, or `end()`); `headers` counts the block headers seen. Lines before the first header are dropped. With
 * `maxBodyChars`, a message's body keeps only its first that many characters (pattern detection, which needs the
 * collapsed line's shape, not all of its text), copied so a kept line never holds the text it was cut from alive.
 */
export function blockNormalizer(emit: (line: string) => void, opts: { maxBodyChars?: number } = {}): { line(line: string): void; end(): void; readonly headers: number } {
  let current: { name: string; time: string } | null = null;
  let bodyParts: string[] = [];
  let bodyChars = 0;
  let headers = 0;

  const flush = () => {
    if (current) {
      const text = bodyParts.join(' ').replace(/\s+/g, ' ').trim();
      emit(`**${current.name}** (${current.time}): ${text}`);
    }
    current = null;
    bodyParts = [];
    bodyChars = 0;
  };

  return {
    get headers() { return headers; },
    line(line: string) {
      const m = BLOCK_HEADER.exec(line);
      if (m) {
        flush();
        headers++;
        const hour = to24h(parseInt(m[2], 10), m[4]);
        const time = `${String(hour).padStart(2, '0')}:${m[3]}`;
        current = { name: m[1].trim(), time };
      } else if (current) {
        // Body line of the current message. Drop blank lines; keep the rest.
        const room = (opts.maxBodyChars ?? Infinity) - bodyChars;
        const trimmed = room > 0 ? line.trim().slice(0, room) : '';
        if (trimmed) { bodyParts.push(opts.maxBodyChars === undefined ? trimmed : Buffer.from(trimmed).toString()); bodyChars += trimmed.length; }
      }
      // Lines before the first header (page title, leading blanks) are dropped —
      // they never matched a pattern anyway.
    },
    end: flush,
  };
}

/**
 * Collapse block-format messages into canonical single-line `**Name** (HH:MM):
 * body` lines. Returns `body` unchanged when no block header is present, or
 * when it already is a chat one of `patterns` reads (marginChat).
 */
export function normalizeBlockConversation(body: string, patterns: readonly PatternEntry[] = BUILTIN_PATTERNS): string {
  if (!looksLikeBlockConversation(body)) return body;
  const out: string[] = [];
  const normalizer = blockNormalizer(line => out.push(line));
  const chat = marginChat(patterns);
  for (const line of body.split('\n')) {
    chat.line(line);
    normalizer.line(line);
  }
  if (chat.found) return body;
  normalizer.end();
  return out.length > 0 ? out.join('\n') : body;
}
