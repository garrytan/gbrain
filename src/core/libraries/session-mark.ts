/**
 * Marks the point in a transcript where text from an attached reference library
 * reached the assistant, so later assistant turns never become personal memory.
 *
 * Used inside the transcript parsers, where tool payloads are still visible: every
 * path into personal memory (session corpus, compaction segments, sweep, dream,
 * archive, ingest) starts from the turns a parser returns.
 *
 * From the first excerpt on, assistant text is withheld (a later reply can
 * paraphrase the excerpt); the user's own turns and everything earlier are kept.
 * Only the result of a library-serving gbrain tool, or of a shell command that runs
 * gbrain, can mark a session. Text that merely mentions the excerpt format, such as
 * a source file the agent read, never does.
 */
import { extractLibrarySlugsFromText, hasLibraryQuoteFence } from './envelope-markers.ts';

export const LIBRARY_REPLY_WITHHELD = '[reply omitted: it followed text from a connected reference library]';

const LIBRARY_SERVING_TOOL_RE = /(?:^|[_.:/-])(?:query|search|recall|library_cite)$/;
const SHELL_TOOL_RE = /^(?:bash|shell|exec|exec_command|local_shell|run_shell_command|run_terminal_cmd|terminal|execute)$/i;
const GBRAIN_COMMAND_RE = /(?:^|[^\w.-])gbrain\s+(?:query|search|recall|ask|library|call|tools)\b/;
const CALL_TYPE_RE = /(?:^|_)(?:tool_?use|tool_?call|function_?call)$/i;
const RESULT_TYPE_RE = /(?:tool_?result|function_call_output|custom_tool_call_output|mcp_tool_call_end)$/i;
const SPILLED_OUTPUT_RE = /saved to:?\s*([^\s"\\<>]+)/i;
const MAX_DEPTH = 6;

interface ToolPart {
  id: string | null;
  name: string | null;
  payload: unknown;
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

function partId(o: Rec): string | null {
  return str(o.tool_use_id) ?? str(o.tool_call_id) ?? str(o.toolCallId) ?? str(o.call_id) ?? str(o.id);
}

function collectParts(value: unknown, calls: ToolPart[], results: ToolPart[], depth = 0, inCallList = false): void {
  if (depth > MAX_DEPTH) return;
  if (Array.isArray(value)) {
    for (const v of value) collectParts(v, calls, results, depth + 1, inCallList);
    return;
  }
  if (!isRec(value)) return;
  const type = str(value.type) ?? '';
  const role = (str(value.role) ?? '').toLowerCase();
  const name = str(value.toolName) ?? str(value.tool_name) ?? str(value.name);

  if (RESULT_TYPE_RE.test(type) || role === 'tool' || role === 'toolresult') {
    const invocation = isRec(value.invocation) ? value.invocation : null;
    results.push({ id: partId(value), name: name ?? (invocation ? str(invocation.tool) : null), payload: value });
    return;
  }
  if (isRec(value.functionResponse)) {
    results.push({ id: partId(value.functionResponse), name: str(value.functionResponse.name), payload: value.functionResponse });
    return;
  }
  if (isRec(value.functionCall)) {
    calls.push({ id: partId(value.functionCall), name: str(value.functionCall.name), payload: value.functionCall.args });
    return;
  }
  if (isRec(value.function) && str(value.function.name)) {
    calls.push({ id: partId(value), name: str(value.function.name), payload: value.function.arguments });
    return;
  }
  if (name && (inCallList || CALL_TYPE_RE.test(type))) {
    const payload = value.input ?? value.arguments ?? value.args;
    calls.push({ id: partId(value), name, payload });
    if (value.result !== undefined) results.push({ id: partId(value), name, payload: value.result });
    return;
  }
  for (const key of ['message', 'payload', 'item', 'content', 'parts', 'toolCalls', 'tool_calls', 'messages']) {
    if (value[key] !== undefined && typeof value[key] === 'object') collectParts(value[key], calls, results, depth + 1, key === 'toolCalls' || key === 'tool_calls');
  }
}

function payloadText(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  try {
    return JSON.stringify(payload) ?? '';
  } catch {
    return '';
  }
}

function servesLibraryText(name: string | null, input: string): boolean {
  if (!name) return false;
  if (SHELL_TOOL_RE.test(name)) return GBRAIN_COMMAND_RE.test(input);
  return LIBRARY_SERVING_TOOL_RE.test(name);
}

export class LibraryMarkTracker {
  private readonly servingCallIds = new Set<string>();
  private readonly otherCallIds = new Set<string>();
  private readonly slugSet = new Set<string>();
  private isMarked = false;

  /** `readSpilled` returns the text of a tool result the harness moved to a side file, or null when it can't be read. */
  constructor(private readonly readSpilled?: (path: string) => string | null) {}

  get marked(): boolean { return this.isMarked; }
  get slugs(): string[] { return [...this.slugSet].sort(); }

  /** Start marked, for a session that continues a marked one. */
  inherit(): void { this.isMarked = true; }

  /** Look at one raw transcript record, before the parser drops its tool payloads. */
  observe(entry: unknown): void {
    const calls: ToolPart[] = [];
    const results: ToolPart[] = [];
    collectParts(entry, calls, results);
    for (const c of calls) {
      if (c.id) (servesLibraryText(c.name, payloadText(c.payload)) ? this.servingCallIds : this.otherCallIds).add(c.id);
    }
    for (const r of results) {
      if (this.isServing(r)) this.markFrom(payloadText(r.payload));
    }
  }

  private isServing(r: ToolPart): boolean {
    if (r.id !== null && this.servingCallIds.has(r.id)) return true;
    if (r.id !== null && this.otherCallIds.has(r.id)) return false;
    // The call was never seen. A shell result then has no command to check (Hermes stores none), so its excerpt decides.
    return r.name !== null && (SHELL_TOOL_RE.test(r.name) || servesLibraryText(r.name, ''));
  }

  private markFrom(text: string): void {
    let body = text;
    if (!hasLibraryQuoteFence(body)) {
      const spilled = this.readSpilled ? SPILLED_OUTPUT_RE.exec(body)?.[1] : undefined;
      body = (spilled && this.readSpilled?.(spilled)) || '';
      if (!hasLibraryQuoteFence(body)) return;
    }
    this.isMarked = true;
    for (const s of extractLibrarySlugsFromText(body)) this.slugSet.add(s);
  }

  /** The turn as personal memory may keep it. */
  keep<T extends { role: string; text: string }>(turn: T): T {
    return this.isMarked && turn.role === 'assistant' ? { ...turn, text: LIBRARY_REPLY_WITHHELD } : turn;
  }
}
