/**
 * GST-5938 / GST-6257: Build prior-context suppression text for the Retrieval Reflex
 * without letting directory/catalog/search tool outputs or partial/filtered page reads
 * (`grep`, `section`, `lines`, `bytes`, `around_chunk_id`, `cursor`, `outline`,
 * `window`, `#line=`, or truncated reads) suppress proactive pointers to unopened
 * full pages.
 *
 * Pages genuinely opened in full by `get_page` / `entity` / `fetch` / `context_pack`,
 * prior user/assistant prose, and already-injected proactive pointer or brief blocks
 * keep full suppression.
 */

export interface PriorContextMessage {
  role: string;
  content: string | unknown;
  [key: string]: unknown;
}

interface ToolCallMeta {
  name: string;
  args: unknown;
}

interface ParsedToolPayload {
  core: string;
  jsonObj: Record<string, unknown> | null;
  jsonParsed: { ok: true; value: unknown } | { ok: false } | null;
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

const PAGE_READ_TOOL_NAMES = new Set([
  'get_page',
  'fetch',
]);

const FULL_OPEN_TOOL_NAMES = new Set([
  'entity',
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

const PARTIAL_BODY_MODES = new Set([
  'grep',
  'section',
  'window',
  'outline',
  'none',
  'segmented',
  'unavailable',
]);

const NON_BODY_STATUS_VALUES = new Set([
  ...PARTIAL_BODY_MODES,
  'live',
  'version',
  'inline',
  'full',
  'auto',
]);

const PAGE_BODY_STRING_KEYS = ['compiled_truth', 'raw_markdown', 'content', 'timeline'] as const;
const CATALOG_WRAPPER_KEYS = ['pages', 'matches', 'results', 'resolved', 'slugs', 'links', 'backlinks', 'items'] as const;
// 4-column `gbrain list` (slug, type, date|?, title) and 5-column `gbrain find` (slug, source_id, type, date|?|empty, title).
const TSV_LIST_LINE = /^\S+\t[^\t]*\t(?:\d{4}-\d{2}-\d{2}|\?)\t/;
const TSV_FIND_LINE = /^\S+\t[^\t]+\t[^\t]*\t(?:\d{4}-\d{2}-\d{2}|\?|)\t/;
const NOTICE_TRAILER_PREFIX = '[gbrain ';
const MAX_TRAILER_JSON_CUT_ATTEMPTS = 8;
const SLUG_LINE_ANCHOR_RE = /#line=[1-9]\d*(?:-[1-9]\d*)?$/;
const SHELL_PARTIAL_GET_FLAG_RE = /(?:^|\s)--(?:grep|section|lines|bytes|around[-_]chunk[-_]id|cursor|outline[-_]from)(?:=|\s|$)/i;
const SHELL_PARTIAL_GET_BODY_RE = /(?:^|\s)--body(?:=|\s+)['"]?(?:none|outline|window|grep|section)['"]?(?:\s|$)/i;
const SHELL_KNOWN_AS_OF_FLAG_RE = /(?:^|\s)--known[-_]as[-_]of(?:=|\s|$)/i;
const SHELL_LINE_ANCHOR_CAPTURE_RE = /(#line=[1-9]\d*(?:-[1-9]\d*)?)(?:['"\s]|$)/;
const SHELL_GLOBAL_VALUE_FLAGS = new Set(['--brain', '--source', '--timeout', '--config', '--home', '--cwd']);
const CLI_PARTIAL_HEADER_RE = /^\[gbrain\] (?:partial page[:( ]|grep |section )/;
const CLI_STATUS_HEADER_PREFIX = '[gbrain] ';
const CLI_GREP_BLOCK_RE = /^-- lines \d+-\d+ \(match at \d+/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasNonEmptyArg(v: unknown): boolean {
  if (v === undefined || v === null || v === false) return false;
  if (typeof v === 'string') return v.trim().length > 0;
  return true;
}

function parseToolCallArgs(raw: unknown): Record<string, unknown> | null {
  if (isRecord(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        return isRecord(parsed) ? parsed : null;
      } catch { // silent-read-ok: malformed tool-call JSON args fall back to payload inspection
        return null;
      }
    }
  }
  return null;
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

function stripLeadingCliStatusHeaders(core: string): string {
  let rest = core;
  while (rest.startsWith(CLI_STATUS_HEADER_PREFIX) || rest.startsWith('[outside guest')) {
    const nl = rest.indexOf('\n');
    const first = (nl === -1 ? rest : rest.slice(0, nl)).trim();
    if (CLI_PARTIAL_HEADER_RE.test(first)) break;
    if (nl === -1) return '';
    rest = rest.slice(nl + 1).trimStart();
  }
  return rest;
}

function parseToolPayload(text: string): ParsedToolPayload {
  const rawCore = stripGbrainNoticeTrailer(text);
  if (!rawCore) return { core: '', jsonObj: null, jsonParsed: null };
  const core = stripLeadingCliStatusHeaders(rawCore);
  if (!core) return { core: rawCore, jsonObj: null, jsonParsed: null };
  if (core.startsWith('{') || core.startsWith('[')) {
    const jsonParsed = parseJsonIgnoringGbrainTrailer(core);
    const jsonObj = jsonParsed.ok && isRecord(jsonParsed.value) ? jsonParsed.value : null;
    return { core, jsonObj, jsonParsed };
  }
  return { core, jsonObj: null, jsonParsed: null };
}

function collectToolCallsByCallId(messages: readonly PriorContextMessage[]): Map<string, ToolCallMeta> {
  const byId = new Map<string, ToolCallMeta>();
  for (const m of messages) {
    if (!m) continue;
    if (Array.isArray(m.content)) {
      for (const b of m.content) {
        if (!isRecord(b)) continue;
        const type = b.type;
        if (type === 'toolCall' || type === 'tool_use' || type === 'mcp_tool_use' || type === 'server_tool_use' || type === 'tool-call') {
          const id = typeof b.id === 'string' ? b.id : typeof b.toolCallId === 'string' ? b.toolCallId : null;
          const name = typeof b.name === 'string' ? b.name : typeof b.toolName === 'string' ? b.toolName : null;
          if (id && name) {
            byId.set(id, { name, args: b.arguments ?? b.input ?? b.args });
          }
        }
      }
    }
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (!isRecord(tc) || typeof tc.id !== 'string') continue;
        const fn = isRecord(tc.function) ? tc.function : null;
        const name = typeof fn?.name === 'string' ? fn.name : typeof tc.name === 'string' ? tc.name : null;
        if (name) {
          byId.set(tc.id, { name, args: fn?.arguments ?? tc.arguments ?? tc.input ?? tc.args });
        }
      }
    }
  }
  return byId;
}

function getShellCommand(rawArgs: unknown): string | null {
  const args = parseToolCallArgs(rawArgs);
  if (!args) return null;
  if (typeof args.command === 'string') return args.command;
  if (typeof args.cmd === 'string') return args.cmd;
  if (typeof args.script === 'string') return args.script;
  return null;
}

interface ShellGbrainGetMatch {
  segment: string;
  stage: string;
  hasPipe: boolean;
}

function stripShellQuotes(token: string): string {
  if (token.length >= 2 && ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'")))) {
    return token.slice(1, -1);
  }
  return token;
}

function findShellGbrainGetSegments(cmd: string): ShellGbrainGetMatch[] {
  const matches: ShellGbrainGetMatch[] = [];
  const segments = cmd.split(/&&|\|\||[;\n]/);
  for (const rawSeg of segments) {
    const segment = rawSeg.trim();
    if (!segment) continue;
    const pipeIdx = segment.indexOf('|');
    const stage = (pipeIdx === -1 ? segment : segment.slice(0, pipeIdx)).trim();
    if (!stage) continue;
    const tokens = stage.split(/\s+/);
    let idx = 0;
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)) idx++;
    if (idx >= tokens.length) continue;
    const bin = stripShellQuotes(tokens[idx]!).toLowerCase();
    if (bin !== 'gbrain' && !bin.endsWith('/gbrain')) continue;
    idx++;
    while (idx < tokens.length) {
      const tok = tokens[idx]!;
      if (tok === '--') {
        idx++;
        break;
      }
      if (!tok.startsWith('-')) break;
      const eqIdx = tok.indexOf('=');
      const flagName = (eqIdx === -1 ? tok : tok.slice(0, eqIdx)).toLowerCase();
      idx++;
      if (eqIdx === -1 && SHELL_GLOBAL_VALUE_FLAGS.has(flagName) && idx < tokens.length) {
        idx++;
      }
    }
    if (idx < tokens.length && stripShellQuotes(tokens[idx]!).toLowerCase() === 'get') {
      matches.push({ segment, stage, hasPipe: pipeIdx !== -1 });
    }
  }
  return matches;
}

function isExplicitPartialShellGet(match: ShellGbrainGetMatch): boolean {
  if (match.hasPipe) return true;
  if (SHELL_PARTIAL_GET_BODY_RE.test(match.stage)) return true;
  // Historical reads (`--known-as-of`) set aside current-page selectors and return the full recorded page.
  if (SHELL_KNOWN_AS_OF_FLAG_RE.test(match.stage)) return false;
  return SHELL_PARTIAL_GET_FLAG_RE.test(match.stage);
}

function getShellLineAnchorSuffix(match: ShellGbrainGetMatch): string | null {
  if (SHELL_KNOWN_AS_OF_FLAG_RE.test(match.stage)) return null;
  const m = SHELL_LINE_ANCHOR_CAPTURE_RE.exec(match.stage);
  return m?.[1] ?? null;
}

function hasPositiveOutlineFrom(v: unknown): boolean {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0;
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (!trimmed) return false;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n > 0 : true;
  }
  return false;
}

function isExplicitPartialPageCall(normToolName: string | null, rawArgs: unknown): boolean {
  const args = parseToolCallArgs(rawArgs);
  if (!args) return false;
  if (normToolName === 'get_page') {
    if (typeof args.body === 'string' && PARTIAL_BODY_MODES.has(args.body.trim().toLowerCase())) {
      return true;
    }
    // `known_as_of` ignores current-page window selectors (set_aside.ignored) and returns the full recorded page;
    // defer to isCompletePageRead on the returned payload instead of discarding on args alone.
    if (hasNonEmptyArg(args.known_as_of)) {
      return false;
    }
    if (
      hasNonEmptyArg(args.grep) ||
      hasNonEmptyArg(args.section) ||
      hasNonEmptyArg(args.lines) ||
      hasNonEmptyArg(args.bytes) ||
      hasNonEmptyArg(args.around_chunk_id) ||
      hasNonEmptyArg(args.cursor) ||
      hasPositiveOutlineFrom(args.outline_from)
    ) {
      return true;
    }
    return false;
  }
  if (!normToolName || SHELL_TOOL_NAMES.has(normToolName)) {
    const cmd = getShellCommand(rawArgs);
    const matches = cmd ? findShellGbrainGetSegments(cmd) : [];
    if (matches.some(isExplicitPartialShellGet)) return true;
  }
  return false;
}

function getRequestedLineAnchorSlug(normToolName: string | null, rawArgs: unknown): string | null {
  if (normToolName !== 'get_page') return null;
  const args = parseToolCallArgs(rawArgs);
  if (!args || typeof args.slug !== 'string') return null;
  const trimmed = args.slug.trim();
  return SLUG_LINE_ANCHOR_RE.test(trimmed) ? trimmed : null;
}

function hasPageBodyField(obj: Record<string, unknown>): boolean {
  for (const key of PAGE_BODY_STRING_KEYS) {
    if (typeof obj[key] === 'string') return true;
  }
  if ('entity' in obj) return true;
  if ('body' in obj && typeof obj.body === 'string') {
    const mode = obj.body.trim().toLowerCase();
    return mode.length > 0 && !NON_BODY_STATUS_VALUES.has(mode);
  }
  return false;
}

function looksLikePageRecord(obj: Record<string, unknown>): boolean {
  return (
    typeof obj.slug === 'string' ||
    typeof obj.id === 'string' ||
    'body' in obj ||
    isRecord(obj.window) ||
    isRecord(obj.grep) ||
    isRecord(obj.section) ||
    isRecord(obj.outline) ||
    isRecord(obj.body_ref)
  );
}

function isPartialPageRecord(obj: Record<string, unknown>): boolean {
  if (typeof obj.body === 'string' && PARTIAL_BODY_MODES.has(obj.body.trim().toLowerCase())) {
    return true;
  }
  if (obj.truncated === true || obj.body_omitted === true || isRecord(obj.body_ref)) {
    return true;
  }
  if (isRecord(obj.metadata)) {
    if (obj.metadata.truncated === true) return true;
    if (isRecord(obj.metadata.quarantined) && obj.metadata.quarantined.body_omitted === true) {
      return true;
    }
  }
  if (isRecord(obj.quarantined) && obj.quarantined.body_omitted === true) {
    return true;
  }
  if (!hasPageBodyField(obj)) {
    if (
      isRecord(obj.grep) ||
      isRecord(obj.section) ||
      isRecord(obj.window) ||
      isRecord(obj.outline) ||
      isRecord(obj.window_selector) ||
      (typeof obj.next_cursor === 'string' && obj.next_cursor.length > 0) ||
      typeof obj.auto_reason === 'string' ||
      typeof obj.focus_line === 'number' ||
      typeof obj.line_start === 'number' ||
      typeof obj.line_end === 'number' ||
      typeof obj.omitted_chars === 'number'
    ) {
      return true;
    }
  }
  return false;
}

function firstNonEmptyLine(text: string): string {
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    const end = nl === -1 ? text.length : nl;
    const line = text.slice(pos, end).trim();
    if (line) return line;
    if (nl === -1) break;
    pos = nl + 1;
  }
  return '';
}

function lastNonEmptyLine(text: string): string {
  let end = text.length;
  while (end > 0) {
    const nl = text.lastIndexOf('\n', end - 1);
    const start = nl === -1 ? 0 : nl + 1;
    const line = text.slice(start, end).trim();
    if (line) return line;
    if (nl === -1) break;
    end = nl;
  }
  return '';
}

function isPartialCliPageText(core: string): boolean {
  const first = firstNonEmptyLine(core);
  if (CLI_PARTIAL_HEADER_RE.test(first) || CLI_GREP_BLOCK_RE.test(first)) return true;
  const last = lastNonEmptyLine(core);
  return last !== first && CLI_PARTIAL_HEADER_RE.test(last);
}

function isPartialPayloadParsed(parsed: ParsedToolPayload): boolean {
  if (!parsed.core) return false;
  if (parsed.jsonObj) return isPartialPageRecord(parsed.jsonObj);
  return isPartialCliPageText(parsed.core);
}

/**
 * Detect partial, filtered, sliced, or truncated page-read payloads (JSON
 * `get_page` grep/section/window/outline/none responses, truncated `fetch`
 * windows, and CLI `gbrain get` partial stderr/slice outputs), stripping
 * `[gbrain ...]` notice trailers in linear time.
 */
export function isPartialPagePayload(text: string): boolean {
  return isPartialPayloadParsed(parseToolPayload(text));
}

function isToolErrorParsed(parsed: ParsedToolPayload): boolean {
  return parsed.jsonObj !== null && 'error' in parsed.jsonObj && !hasPageBodyField(parsed.jsonObj);
}

function isCatalogEntry(item: unknown): boolean {
  if (typeof item === 'string') return item.length > 0 && !/\s/.test(item);
  if (!isRecord(item)) return false;
  return typeof item.slug === 'string' && !hasPageBodyField(item);
}

function isCatalogPayloadParsed(parsed: ParsedToolPayload): boolean {
  if (!parsed.core) return false;
  if (parsed.jsonParsed?.ok) {
    const value = parsed.jsonParsed.value;
    if (Array.isArray(value)) {
      return value.length > 0 && value.every((item) => isRecord(item) && typeof item.slug === 'string' && !hasPageBodyField(item));
    }
    if (parsed.jsonObj) {
      if (hasPageBodyField(parsed.jsonObj)) return false;
      for (const key of CATALOG_WRAPPER_KEYS) {
        const val = parsed.jsonObj[key];
        if (Array.isArray(val) && val.length > 0 && val.every(isCatalogEntry)) return true;
      }
      return false;
    }
  }
  const rawLines = parsed.core.split(/\r?\n/);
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

/**
 * Fallback shape check for unnamed / shell-wrapped tool results: returns true
 * when a tool output is a catalog listing (JSON array/wrapper of slug metadata
 * without page bodies, or TSV `gbrain list` output).
 */
export function isCatalogToolPayload(text: string): boolean {
  return isCatalogPayloadParsed(parseToolPayload(text));
}

function isCompletePageRead(norm: string, parsed: ParsedToolPayload): boolean {
  if (!parsed.core) return false;
  if (parsed.core.startsWith('{') || parsed.core.startsWith('[')) {
    if (!parsed.jsonObj) return false;
    if (isPartialPageRecord(parsed.jsonObj) || isToolErrorParsed(parsed)) return false;
    if (norm === 'fetch') {
      return (
        (typeof parsed.jsonObj.text === 'string' && parsed.jsonObj.text.trim().length > 0) ||
        hasPageBodyField(parsed.jsonObj)
      );
    }
    return hasPageBodyField(parsed.jsonObj);
  }
  return !isPartialCliPageText(parsed.core);
}

function isOpenedPageParsed(parsed: ParsedToolPayload): boolean {
  if (!parsed.core) return false;
  if (parsed.core.startsWith('{')) {
    return parsed.jsonObj !== null && !isPartialPageRecord(parsed.jsonObj) && hasPageBodyField(parsed.jsonObj);
  }
  if (isPartialCliPageText(parsed.core)) return false;
  // Plain markdown page body opened via shell (e.g. `gbrain get <slug>`) starts with YAML frontmatter.
  return /^---\r?\n[\s\S]+?\r?\n---(?:\r?\n|$)/.test(parsed.core);
}

function shouldIncludeToolResult(
  rawToolName: unknown,
  rawToolArgs: unknown,
  getPayloadText: () => string,
  isError: boolean,
): boolean {
  const norm = normalizeToolName(rawToolName);
  if (norm && CATALOG_TOOL_NAMES.has(norm)) return false;
  if (norm && FULL_OPEN_TOOL_NAMES.has(norm)) return !isError;
  if (norm && PAGE_READ_TOOL_NAMES.has(norm)) {
    if (isError) return false;
    if (isExplicitPartialPageCall(norm, rawToolArgs)) return false;
    const parsed = parseToolPayload(getPayloadText());
    const lineAnchorSlug = getRequestedLineAnchorSlug(norm, rawToolArgs);
    if (lineAnchorSlug !== null) {
      return isCompletePageRead(norm, parsed) && parsed.jsonObj?.slug === lineAnchorSlug;
    }
    return isCompletePageRead(norm, parsed);
  }
  if (!norm || SHELL_TOOL_NAMES.has(norm)) {
    if (isError) return false;
    if (isExplicitPartialPageCall(norm, rawToolArgs)) return false;
    const parsed = parseToolPayload(getPayloadText());
    const cmd = getShellCommand(rawToolArgs);
    const shellGets = cmd ? findShellGbrainGetSegments(cmd) : [];
    if (shellGets.length > 0) {
      const anchors = shellGets.map(getShellLineAnchorSuffix).filter((a): a is string => a !== null);
      if (anchors.length > 0) {
        return (
          shellGets.length === 1 &&
          isOpenedPageParsed(parsed) &&
          typeof parsed.jsonObj?.slug === 'string' &&
          parsed.jsonObj.slug.endsWith(anchors[0]!)
        );
      }
      return isOpenedPageParsed(parsed);
    }
    if (parsed.jsonObj ? looksLikePageRecord(parsed.jsonObj) && isPartialPageRecord(parsed.jsonObj) : isPartialCliPageText(parsed.core)) {
      return false;
    }
    return !isCatalogPayloadParsed(parsed);
  }
  const parsed = parseToolPayload(getPayloadText());
  return !isCatalogPayloadParsed(parsed);
}

function shouldIncludeToolResultBlock(
  rawToolName: unknown,
  rawToolArgs: unknown,
  getPayloadText: () => string,
  isError: boolean,
): boolean {
  const norm = normalizeToolName(rawToolName);
  if (norm && CATALOG_TOOL_NAMES.has(norm)) return false;
  if (norm && FULL_OPEN_TOOL_NAMES.has(norm)) return !isError;
  if (norm && PAGE_READ_TOOL_NAMES.has(norm)) {
    if (isError) return false;
    if (isExplicitPartialPageCall(norm, rawToolArgs)) return false;
    const parsed = parseToolPayload(getPayloadText());
    const lineAnchorSlug = getRequestedLineAnchorSlug(norm, rawToolArgs);
    if (lineAnchorSlug !== null) {
      return isCompletePageRead(norm, parsed) && parsed.jsonObj?.slug === lineAnchorSlug;
    }
    return isCompletePageRead(norm, parsed);
  }
  if (!norm || SHELL_TOOL_NAMES.has(norm)) {
    if (isError) return false;
    if (isExplicitPartialPageCall(norm, rawToolArgs)) return false;
    const parsed = parseToolPayload(getPayloadText());
    const cmd = getShellCommand(rawToolArgs);
    const shellGets = cmd ? findShellGbrainGetSegments(cmd) : [];
    if (shellGets.length > 0) {
      const anchors = shellGets.map(getShellLineAnchorSuffix).filter((a): a is string => a !== null);
      if (anchors.length > 0) {
        return (
          shellGets.length === 1 &&
          isOpenedPageParsed(parsed) &&
          typeof parsed.jsonObj?.slug === 'string' &&
          parsed.jsonObj.slug.endsWith(anchors[0]!)
        );
      }
      return isOpenedPageParsed(parsed);
    }
    if (parsed.jsonObj ? looksLikePageRecord(parsed.jsonObj) && isPartialPageRecord(parsed.jsonObj) : isPartialCliPageText(parsed.core)) {
      return false;
    }
    return isOpenedPageParsed(parsed);
  }
  return false;
}

/**
 * Joined text of everything the agent has ALREADY seen — every message EXCEPT
 * the current turn (the last user message), excluding catalog/listing/search
 * tool results and partial/filtered/truncated page reads whose full page was
 * never opened. Capped for scan cost.
 */
export function getPriorContextText(messages: readonly PriorContextMessage[]): string {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  const toolCallsByCallId = collectToolCallsByCallId(messages);
  const parts: string[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (i === lastUserIdx) continue;
    const m = messages[i];
    if (!m) continue;
    if (m.role === 'toolResult' || m.role === 'tool') {
      const text = extractMessageText(m.content);
      if (!text) continue;
      const callId = typeof m.toolCallId === 'string' ? m.toolCallId : typeof m.tool_call_id === 'string' ? m.tool_call_id : undefined;
      const callMeta = callId ? toolCallsByCallId.get(callId) : undefined;
      const rawName = m.toolName ?? m.tool_name ?? m.name ?? callMeta?.name;
      const rawArgs = callMeta?.args ?? m.toolArgs ?? m.arguments ?? m.input;
      const isError = m.isError === true || m.is_error === true;
      if (shouldIncludeToolResult(rawName, rawArgs, () => extractToolResultPayloadText(m.content), isError)) parts.push(text);
      continue;
    }
    if (Array.isArray(m.content)) {
      const blockTexts: string[] = [];
      for (const b of m.content) {
        if (!isRecord(b)) continue;
        if (isToolResultBlock(b)) {
          const text = extractToolResultBlockText(b);
          if (!text) continue;
          const callId =
            typeof b.tool_use_id === 'string'
              ? b.tool_use_id
              : typeof b.toolCallId === 'string'
                ? b.toolCallId
                : typeof b.tool_call_id === 'string'
                  ? b.tool_call_id
                  : undefined;
          const callMeta = callId ? toolCallsByCallId.get(callId) : undefined;
          const rawName = b.toolName ?? b.tool_name ?? b.name ?? callMeta?.name;
          const rawArgs = callMeta?.args ?? b.toolArgs ?? b.arguments ?? b.input;
          const isError = b.isError === true || b.is_error === true;
          if (shouldIncludeToolResultBlock(rawName, rawArgs, () => extractToolResultBlockPayloadText(b), isError)) blockTexts.push(text);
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
