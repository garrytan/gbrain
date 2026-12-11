/**
 * #8586: strip session-start ambient-recall pull blocks (<gbrain_recall>...</gbrain_recall>
 * and <gbrain_turn_context>...</gbrain_turn_context>) from the first user turn (and .wb-
 * writeback files) before corpus extraction so pulled facts are never re-extracted into
 * memory as newly stated facts.
 */
import { corpusTextForExtraction, parseWbFileName } from './corpus-segments.ts';

export interface TextSpan {
  start: number;
  end: number;
}

export const AMBIENT_RECALL_OPEN_TAG = '<gbrain_recall>';
export const AMBIENT_RECALL_CLOSE_TAG = '</gbrain_recall>';
const SESSION_START_PULL_BLOCK_RE = /<(gbrain_recall|gbrain_turn_context)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi;

/** Finds UTF-16 exclusion spans for <gbrain_recall> / <gbrain_turn_context> blocks without mutating raw text. */
export function findSessionStartPullSpans(text: string): TextSpan[] {
  if (!text || !/<(gbrain_recall|gbrain_turn_context)(?:\s|>)/i.test(text)) return [];
  const spans: TextSpan[] = [];
  const re = new RegExp(SESSION_START_PULL_BLOCK_RE.source, SESSION_START_PULL_BLOCK_RE.flags);
  for (const match of text.matchAll(re)) {
    if (match.index === undefined) continue;
    let end = match.index + match[0].length;
    if (match.index === 0 || text[match.index - 1] === '\n') {
      while (end < text.length && (text[end] === '\n' || text[end] === '\r')) end++;
    }
    spans.push({ start: match.index, end });
  }
  return spans;
}

/** Projects whole-turn exclusion spans onto a sliced segment, merging overlaps cleanly. */
export function projectTextSpans(sliceText: string, sliceStart: number, spans: readonly TextSpan[]): string {
  if (spans.length === 0 || sliceText.length === 0) return sliceText;
  const sliceEnd = sliceStart + sliceText.length;
  const local: TextSpan[] = [];
  for (const s of spans) {
    if (s.end <= sliceStart || s.start >= sliceEnd) continue;
    local.push({ start: Math.max(0, s.start - sliceStart), end: Math.min(sliceText.length, s.end - sliceStart) });
  }
  if (local.length === 0) return sliceText;
  local.sort((a, b) => a.start - b.start || a.end - b.end);
  let out = '';
  let cursor = 0;
  for (const s of local) {
    if (s.start > cursor) out += sliceText.slice(cursor, s.start);
    if (s.end > cursor) cursor = s.end;
  }
  if (cursor < sliceText.length) out += sliceText.slice(cursor);
  return out;
}

/** Strips <gbrain_recall> and <gbrain_turn_context> wrapper blocks from a single turn text. */
export function stripSessionStartPullBlock(text: string): string {
  if (!text) return text;
  const stripped = text.replace(SESSION_START_PULL_BLOCK_RE, '').replace(/\n{3,}/g, '\n\n').trim();
  return stripped;
}

function stripFirstUserTurnPullBlocks(text: string): string {
  const USER_HEADER = '[user]\n';
  const NEXT_USER = '\n\n[user]\n';
  const NEXT_ASSISTANT = '\n\n[assistant]\n';
  const start = text.startsWith(USER_HEADER) ? 0 : (() => { const idx = text.indexOf(NEXT_USER); return idx >= 0 ? idx + 2 : -1; })();
  if (start < 0) return text;
  const bodyStart = start + USER_HEADER.length;
  const nu = text.indexOf(NEXT_USER, bodyStart);
  const na = text.indexOf(NEXT_ASSISTANT, bodyStart);
  const turnEnd = nu >= 0 && na >= 0 ? Math.min(nu, na) : nu >= 0 ? nu : na >= 0 ? na : text.length;
  const body = text.slice(bodyStart, turnEnd);
  if (!/<(gbrain_recall|gbrain_turn_context)(?:\s|>)/i.test(body)) return text;
  const cleaned = stripSessionStartPullBlock(body);
  const before = text.slice(0, start);
  const after = text.slice(turnEnd);
  if (cleaned) return `${before}${USER_HEADER}${cleaned}${after}`;
  if (!before) return after.replace(/^\n\n/, '');
  return before.replace(/\n\n$/, '') + after;
}

/** Calls corpusTextForExtraction and strips session-start ambient-recall pull blocks (#8586). */
export function extractableCorpusText(
  fileName: string,
  raw: string,
  opts?: Parameters<typeof corpusTextForExtraction>[2],
): string {
  const base = corpusTextForExtraction(fileName, raw, opts);
  if (!/<(gbrain_recall|gbrain_turn_context)(?:\s|>)/i.test(base)) return base;
  if (parseWbFileName(fileName)) return stripSessionStartPullBlock(base);
  return stripFirstUserTurnPullBlocks(base).trim();
}
