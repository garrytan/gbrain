/**
 * GST-5938: Build prior-context suppression text for the Retrieval Reflex
 * without letting directory/catalog/search tool outputs suppress proactive
 * pointers to unopened pages.
 *
 * Pages genuinely opened by `get_page` / `entity` / `fetch` / `context_pack`,
 * prior user/assistant prose, and already-injected proactive pointer or brief
 * blocks keep full suppression.
 */

export interface PriorContextMessage {
  role: string;
  content: string | unknown;
  [key: string]: unknown;
}

const CATALOG_TOOL_NAMES = new Set([
  'list_pages',
  'find_pages',
  'search',
  'query',
  'search_exact',
  'resolve_slugs',
  'list',
  'find',
  'get_backlinks',
  'get_links',
  'get_tags',
  'traverse_graph',
  'get_stats',
  'list_skills',
  'list_link_sources',
  'storage_find',
  'known_names',
]);

const OPENED_PAGE_TOOL_NAMES = new Set([
  'get_page',
  'entity',
  'fetch',
  'context_pack',
]);

const SHELL_TOOL_NAMES = new Set([
  'bash',
  'sh',
  'shell',
  'exec',
  'terminal',
  'run_command',
]);

const CATALOG_WRAPPER_KEYS = ['pages', 'matches', 'results', 'resolved', 'slugs', 'links', 'backlinks', 'items'] as const;
// 4-column `gbrain list` (slug, type, date|?, title) and 5-column `gbrain find` (slug, source_id, type, date|?|empty, title).
const TSV_LIST_LINE = /^\S+\t[^\t]*\t(?:\d{4}-\d{2}-\d{2}|\?)\t/;
const TSV_FIND_LINE = /^\S+\t[^\t]+\t[^\t]*\t(?:\d{4}-\d{2}-\d{2}|\?|)\t/;
const NOTICE_TRAILER_PREFIX = '[gbrain ';
const MAX_TRAILER_JSON_CUT_ATTEMPTS = 8;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Coerce a message's `content` (string or structured block array) to plain text.
 * Pulls `.text` out of content blocks and ignores non-text parts.
 */
export function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (isRecord(b) && typeof b.text === 'string' ? b.text : ''))
      .filter(Boolean)
      .join(' ');
  }
  return '';
}

function normalizeToolName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  // Strip MCP / namespace prefixes (e.g. mcp__gbrain__list_pages, gbrain:list_pages, gbrain.list_pages).
  const segment = trimmed.split(/(?:__|[:./])/).filter(Boolean).pop() ?? trimmed;
  const normalized = segment.replace(/-/g, '_');
  return normalized.startsWith('gbrain_') ? normalized.slice('gbrain_'.length) : normalized;
}

function isToolResultBlock(block: Record<string, unknown>): boolean {
  return block.type === 'tool_result' || (typeof block.type === 'string' && block.type.endsWith('_tool_result'));
}

function isNoticeContinuationLine(line: string): boolean {
  return (
    line.startsWith('why: ') ||
    line.startsWith('fix: ') ||
    line.startsWith('then: ') ||
    line.startsWith('next: ') ||
    line.startsWith('user_message: ') ||
    line.startsWith('decision ')
  );
}

function stripGbrainNoticeTrailer(text: string): string {
  let trimmed = text.trim();
  if (!trimmed) return '';
  while (trimmed.startsWith(NOTICE_TRAILER_PREFIX)) {
    let pos = trimmed.indexOf('\n');
    if (pos === -1) return '';
    pos += 1;
    while (pos < trimmed.length) {
      const nl = trimmed.indexOf('\n', pos);
      const end = nl === -1 ? trimmed.length : nl;
      const line = trimmed.slice(pos, end).trim();
      if (!line || isNoticeContinuationLine(line)) {
        pos = nl === -1 ? trimmed.length : nl + 1;
        continue;
      }
      break;
    }
    trimmed = trimmed.slice(pos).trim();
  }
  if (!trimmed) return '';
  const idx = trimmed.indexOf(`\n${NOTICE_TRAILER_PREFIX}`);
  return (idx === -1 ? trimmed : trimmed.slice(0, idx)).trim();
}

function extractToolResultPayloadText(content: unknown): string {
  if (typeof content === 'string') return stripGbrainNoticeTrailer(content);
  if (Array.isArray(content)) {
    return content
      .map((b) => (isRecord(b) && typeof b.text === 'string' ? stripGbrainNoticeTrailer(b.text) : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function extractToolResultBlockText(block: Record<string, unknown>): string {
  if (typeof block.content === 'string') return block.content;
  if (Array.isArray(block.content)) return extractMessageText(block.content);
  if (typeof block.text === 'string') return block.text;
  return '';
}

function extractToolResultBlockPayloadText(block: Record<string, unknown>): string {
  if (typeof block.content === 'string') return stripGbrainNoticeTrailer(block.content);
  if (Array.isArray(block.content)) return extractToolResultPayloadText(block.content);
  if (typeof block.text === 'string') return stripGbrainNoticeTrailer(block.text);
  return '';
}

function parseJsonIgnoringGbrainTrailer(core: string): { ok: true; value: unknown } | { ok: false } {
  if (!core.startsWith('[') && !core.startsWith('{')) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(core) };
  } catch { // silent-read-ok: non-JSON or space-joined [gbrain ...] trailer falls through
    // Hosts that join MCP text blocks with a space produce `[{...}] [gbrain notice ...]`.
    // Try cutting before a trailing `[gbrain ` immediately after a closing JSON delimiter.
  }
  const cutPoints: number[] = [];
  let pos = 0;
  while ((pos = core.indexOf(NOTICE_TRAILER_PREFIX, pos)) !== -1) {
    let i = pos - 1;
    while (i >= 0 && (core[i] === ' ' || core[i] === '\t')) i--;
    if (i < pos - 1 && i >= 0 && (core[i] === '}' || core[i] === ']')) {
      cutPoints.push(i + 1);
    }
    pos += NOTICE_TRAILER_PREFIX.length;
  }
  const start = Math.max(0, cutPoints.length - MAX_TRAILER_JSON_CUT_ATTEMPTS);
  for (let i = cutPoints.length - 1; i >= start; i--) {
    try {
      return { ok: true, value: JSON.parse(core.slice(0, cutPoints[i])) };
    } catch { // silent-read-ok: candidate `[gbrain ` appeared inside a JSON string; try earlier cut
    }
  }
  return { ok: false };
}

function collectToolNamesByCallId(messages: readonly PriorContextMessage[]): Map<string, string> {
  const byId = new Map<string, string>();
  for (const m of messages) {
    if (!m) continue;
    if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (!isRecord(b)) continue;
        const type = b.type;
        if (
          (type === 'toolCall' || type === 'tool_use' || type === 'mcp_tool_use' || type === 'server_tool_use' || type === 'tool-call') &&
          typeof b.id === 'string' &&
          typeof b.name === 'string'
        ) {
          byId.set(b.id, b.name);
        }
      }
    }
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (!isRecord(tc) || typeof tc.id !== 'string') continue;
        const fn = isRecord(tc.function) ? tc.function : null;
        const name = typeof fn?.name === 'string' ? fn.name : typeof tc.name === 'string' ? tc.name : null;
        if (name) byId.set(tc.id, name);
      }
    }
  }
  return byId;
}

function hasPageBodyField(obj: Record<string, unknown>): boolean {
  return 'compiled_truth' in obj || 'raw_markdown' in obj || 'body' in obj || 'lines' in obj || 'entity' in obj;
}

function isCatalogEntry(item: unknown): boolean {
  if (typeof item === 'string') return item.length > 0 && !/\s/.test(item);
  if (!isRecord(item)) return false;
  return typeof item.slug === 'string' && !hasPageBodyField(item);
}

/**
 * Fallback shape check for unnamed / shell-wrapped tool results: returns true
 * when a tool output is a catalog listing (JSON array/wrapper of slug metadata
 * without page bodies, or TSV `gbrain list` output).
 */
export function isCatalogToolPayload(text: string): boolean {
  const core = stripGbrainNoticeTrailer(text);
  if (!core) return false;
  const parsedResult = parseJsonIgnoringGbrainTrailer(core);
  if (parsedResult.ok) {
    const parsed = parsedResult.value;
    if (Array.isArray(parsed)) {
      return parsed.length > 0 && parsed.every((item) => isRecord(item) && typeof item.slug === 'string' && !hasPageBodyField(item));
    }
    if (isRecord(parsed)) {
      if (hasPageBodyField(parsed)) return false;
      for (const key of CATALOG_WRAPPER_KEYS) {
        const val = parsed[key];
        if (Array.isArray(val) && val.length > 0 && val.every(isCatalogEntry)) return true;
      }
      return false;
    }
  }
  const rawLines = core.split(/\r?\n/);
  let matchedTsv = 0;
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!.trim();
    if (!line || line.startsWith('[outside guest') || line.startsWith(NOTICE_TRAILER_PREFIX) || line.startsWith('[find] ')) {
      continue;
    }
    if (!TSV_LIST_LINE.test(line) && !TSV_FIND_LINE.test(line)) return false;
    matchedTsv += 1;
    if (line.includes(` ${NOTICE_TRAILER_PREFIX}`) || line.includes(`\t${NOTICE_TRAILER_PREFIX}`)) {
      let restIsNoticeOnly = true;
      for (let j = i + 1; j < rawLines.length; j++) {
        const rest = rawLines[j]!.trim();
        if (!rest || rest.startsWith(NOTICE_TRAILER_PREFIX) || isNoticeContinuationLine(rest)) continue;
        restIsNoticeOnly = false;
        break;
      }
      if (restIsNoticeOnly) return true;
    }
  }
  return matchedTsv > 0;
}

function isOpenedPagePayload(text: string): boolean {
  const core = stripGbrainNoticeTrailer(text);
  if (!core) return false;
  if (core.startsWith('{')) {
    const parsedResult = parseJsonIgnoringGbrainTrailer(core);
    return parsedResult.ok && isRecord(parsedResult.value) && hasPageBodyField(parsedResult.value);
  }
  // Plain markdown page body opened via shell (e.g. `gbrain get <slug>`) starts with YAML frontmatter.
  return /^---\r?\n[\s\S]+?\r?\n---(?:\r?\n|$)/.test(core);
}

function shouldIncludeToolResult(rawToolName: unknown, getPayloadText: () => string): boolean {
  const norm = normalizeToolName(rawToolName);
  if (norm && CATALOG_TOOL_NAMES.has(norm)) return false;
  if (norm && OPENED_PAGE_TOOL_NAMES.has(norm)) return true;
  return !isCatalogToolPayload(getPayloadText());
}

function shouldIncludeToolResultBlock(rawToolName: unknown, getPayloadText: () => string): boolean {
  const norm = normalizeToolName(rawToolName);
  if (norm && CATALOG_TOOL_NAMES.has(norm)) return false;
  if (norm && OPENED_PAGE_TOOL_NAMES.has(norm)) return true;
  return (!norm || SHELL_TOOL_NAMES.has(norm)) && isOpenedPagePayload(getPayloadText());
}

/**
 * Joined text of everything the agent has ALREADY seen — every message EXCEPT
 * the current turn (the last user message), excluding catalog/listing/search
 * tool results whose listed slugs were never opened. Capped for scan cost.
 */
export function getPriorContextText(messages: readonly PriorContextMessage[]): string {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  const toolNamesByCallId = collectToolNamesByCallId(messages);
  const parts: string[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (i === lastUserIdx) continue;
    const m = messages[i];
    if (!m) continue;
    if (m.role === 'toolResult' || m.role === 'tool') {
      const text = extractMessageText(m.content);
      if (!text) continue;
      const callId = typeof m.toolCallId === 'string' ? m.toolCallId : typeof m.tool_call_id === 'string' ? m.tool_call_id : undefined;
      const rawName = m.toolName ?? m.tool_name ?? m.name ?? (callId ? toolNamesByCallId.get(callId) : undefined);
      if (shouldIncludeToolResult(rawName, () => extractToolResultPayloadText(m.content))) parts.push(text);
      continue;
    }
    if (Array.isArray(m.content)) {
      const blockTexts: string[] = [];
      for (const b of m.content) {
        if (!isRecord(b)) continue;
        if (isToolResultBlock(b)) {
          const text = extractToolResultBlockText(b);
          if (!text) continue;
          const callId = typeof b.tool_use_id === 'string' ? b.tool_use_id : typeof b.toolCallId === 'string' ? b.toolCallId : undefined;
          const rawName = b.toolName ?? b.tool_name ?? b.name ?? (callId ? toolNamesByCallId.get(callId) : undefined);
          if (shouldIncludeToolResultBlock(rawName, () => extractToolResultBlockPayloadText(b))) blockTexts.push(text);
        } else if (typeof b.text === 'string' && b.text) {
          blockTexts.push(b.text);
        }
      }
      if (blockTexts.length > 0) parts.push(blockTexts.join(' '));
      continue;
    }
    const text = extractMessageText(m.content);
    if (text) parts.push(text);
  }
  return parts.join('\n').slice(-20_000);
}
