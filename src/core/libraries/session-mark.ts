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
import { connectionQuotesInText, extractLibrarySlugsFromText, BINARY_NAME, hasLibraryQuoteFence, librarySlugsInArguments, librarySlugsInResult } from './envelope-markers.ts';

export const LIBRARY_REPLY_WITHHELD = '[reply omitted: it followed text from a connected reference library]';

/** Code of a conversation left unsaved because its record doesn't show what a gbrain read returned. */
export const TOOL_RESULTS_MISSING = 'tool_results_missing';

/** What withheld turns and tool calls said. Only the secret scan reads it; it is never saved. */
let withheld: WeakMap<object, readonly string[]> | undefined;
export const withheldText = (turn: object): readonly string[] => withheld?.get(turn) ?? [];

function addWithheld(turn: object, texts: readonly string[]): void {
  if (texts.length) (withheld ??= new WeakMap()).set(turn, [...new Set([...withheldText(turn), ...texts])]);
}

/** A copy of a turn, or the turn that stands for it, carries what was withheld from the original. */
export function carryWithheld<T extends object>(from: object, to: T): T {
  if (from !== to) addWithheld(to, withheldText(from));
  return to;
}

export function withholdReply<T extends { text: string }>(turn: T): T {
  const out = { ...turn, text: LIBRARY_REPLY_WITHHELD };
  addWithheld(out, [turn.text]);
  return out;
}

export function withholdInput<T extends { input: unknown }>(call: T): T {
  const out = { ...call, input: {} };
  addWithheld(out, [payloadText(call.input)]);
  return out;
}

export const LIBRARY_SERVING_TOOL_RE = /(?:^|[_.:/-])(?:query|search|recall|library_cite)$/;
const LIBRARY_LIST_TOOL_RE = /(?:^|[_.:/-])library_list$/;
/** Searches of other services: their names end like a gbrain read. */
const OTHER_SEARCH_TOOL_RE = /^(?:web|browser|conversation|file|image|gmail|drive|google_drive|slack|notion|github|api_tool)[._]search$/i;
const SHELL_TOOL_RE = /^(?:bash|shell|exec|exec_command|local_shell|run_shell_command|run_terminal_cmd|terminal|execute)$/i;
const GAP = String.raw`(?:[ \t]|\\\r?\n)+`;
/** One shell word, quoted or not. Each alternative starts differently, so matching never backtracks far. */
const WORD = String.raw`(?:\\?"[^"]*"|\\?'[^']*'|\\(?!["'])[^\r\n]|[^\s;|&"'\\])+`;
const DASH = String.raw`\\?["']?-`;
/** gbrain, then a reading verb; only global flags and their values can come between. */
// nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- verbs is a literal at every call in this file
const gbrainCommand = (verbs: string) => new RegExp(
  String.raw`(?:^|[^\w.-])${BINARY_NAME}\\?["']?(?:${GAP}(?=${DASH})${WORD}(?:${GAP}(?!${DASH})${WORD})?){0,16}?${GAP}\\?["']?(?:${verbs})(?=$|[\s"';|&)\\])`,
);
const LIBRARY_COMMAND_RE = gbrainCommand('query|search|recall|ask|library|call|tools');
const LIBRARY_SEARCH_RE = gbrainCommand('query|search|recall|ask|call');
const LIBRARY_CITE_RE = new RegExp(`${gbrainCommand('library').source}${GAP}cite(?=$|[\\s"';|&)\\\\])|${gbrainCommand('call|tools').source}${GAP}\\\\?["']?library_cite\\b`);
/** A pipe, a redirect or a substitution: the shown output can be any part of what gbrain printed, without the excerpt markers. */
const FILTERED_RE = /[|>`]|\$\(/;
const STDERR_REDIRECT_RE = /2>(?:&1|\s*\S+)/g;
const LIBRARY_EXCERPT_RE = /\blibrary_evidence\b|\blibrary\s+cite\b|\blibrary_cite\b/;
/** A reading command with its question, which can mention library_evidence without printing any. */
const QUESTION_RE = new RegExp(String.raw`${LIBRARY_SEARCH_RE.source}(?:${GAP}(?:\\?"[^"]*"|\\?'[^']*'|[^\s|;&>"'()$\\` + '`' + String.raw`]+))*`, 'g');
/** Lines a harness adds around what a command printed. */
const HARNESS_LINE_RE = /^(?:Exit code|Wall time|Process exited|Chunk ID|Original token count|Total output lines|Output)\b.*$|^\(.*\bno output\b.*\)$/gim;
const NOT_FOUND_RE = /\b(?:library_not_found|library_citation_not_found)\b|No authorized reference library citation matched|^Library "[^"\n]*" is not (?:attached|found)/m;
/** Reading a file that holds the excerpt format is not reading the library. */
const FILE_TOOL_RE = /^(?:read_file|write_file|edit_file|search_files|list_files|patch)$/i;
const CALL_TYPE_RE = /(?:^|_)(?:tool_?use|tool_?call|function_?call)$/i;
const RESULT_TYPE_RE = /(?:tool_?result|function_call_output|custom_tool_call_output|mcp_tool_call_end)$/i;
const SPILLED_OUTPUT_RE = /(?:(?:saved|written) to:?|full result:)[ \t]*([^\n]+)/i;
/** How a harness names a command that is still running, and the argument a later call fetches it with. */
const RUNNING_HANDLE_RES = [
  /\b(?:session|process|task|shell|background|command)\b[^\n]{0,60}?\bID\b[:\s]+([A-Za-z0-9][\w-]{0,63})/gi,
  /\(session\s+([A-Za-z0-9][\w-]{0,63})/gi,
  /"(?:session|process|task|shell|bash)_?id"\s*:\s*"?([A-Za-z0-9][\w-]{0,63})/gi,
];
const HANDLE_KEY_RE = /^(?:session|process|task|shell|bash)_?id$/i;
const FILE_PATH_RE = /^(?:\/|~|[A-Za-z]:[\\/])/;
const MAX_DEPTH = 6;

export interface ToolPart {
  id: string | null;
  name: string | null;
  payload: unknown;
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

export function partId(o: Rec): string | null {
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
  // Codex 0.153+ records a finished tool run as one item holding both the call and its output.
  if (/^(?:CommandExecution|\w*ToolCall)$/.test(type) && (value.command !== undefined || str(value.tool))) {
    const id = partId(value) ?? type;
    const ran = value.command !== undefined ? 'shell' : str(value.tool);
    calls.push({ id, name: ran, payload: value.command ?? value.arguments });
    results.push({ id, name: ran, payload: value.aggregated_output ?? value.result ?? value.content_items ?? value });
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
    // A call can fill more than one of these fields; every one it fills counts.
    const given = [value.input, value.arguments, value.args].filter((v) => v !== undefined && v !== null);
    const filled = given.filter((v) => !isRec(v) || Object.keys(v).length > 0);
    const payload = filled.length > 1 ? { ...Object.assign({}, ...filled.filter(isRec)), filled } : filled[0] ?? given[0];
    calls.push({ id: partId(value), name, payload });
    if (value.result !== undefined) results.push({ id: partId(value), name, payload: value.result });
    return;
  }
  for (const key of ['message', 'payload', 'item', 'content', 'parts', 'toolCalls', 'tool_calls', 'messages']) {
    if (value[key] !== undefined && typeof value[key] === 'object') collectParts(value[key], calls, results, depth + 1, key === 'toolCalls' || key === 'tool_calls');
  }
}

/** The tool calls and results in one raw transcript record. */
export function toolParts(entry: unknown): { calls: ToolPart[]; results: ToolPart[] } {
  const calls: ToolPart[] = [];
  const results: ToolPart[] = [];
  collectParts(entry, calls, results);
  return { calls, results };
}

export function payloadText(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  try {
    return JSON.stringify(payload) ?? '';
  } catch {
    return '';
  }
}

function strings(value: unknown, out: string[] = [], depth = 0): string[] {
  if (typeof value === 'string') out.push(value);
  else if (depth <= MAX_DEPTH && value && typeof value === 'object') for (const v of Object.values(value)) strings(v, out, depth + 1);
  return out;
}

/** The command a shell call runs, decoded; an argument list reads like the command it runs. */
function commandText(payload: unknown): string {
  const args = parsedArguments(payload);
  if (!isRec(args)) return strings(args).join(' ');
  const { description: _description, ...rest } = args;
  return Object.values(rest).map((v) => strings(v).join(' ')).join('\n');
}

/** Codex, Grok and OpenAI-style calls store their arguments as JSON text. */
function parsedArguments(payload: unknown): unknown {
  if (typeof payload !== 'string') return payload;
  try {
    return JSON.parse(payload);
  } catch {
    return payload;
  }
}

export function servesLibraryText(name: string | null, payload: unknown): boolean {
  if (!name) return false;
  if (SHELL_TOOL_RE.test(name)) return LIBRARY_COMMAND_RE.test(commandText(payload));
  return LIBRARY_SERVING_TOOL_RE.test(name);
}

/** Whether a call reads gbrain, so that its result has to be seen before the reply can be kept. */
export const readsGbrain = (name: string | null, payload: unknown): boolean => servesLibraryText(name, payload) && !OTHER_SEARCH_TOOL_RE.test(name!);

/** Whether a filtered command printed anything but "nothing found": without a library, `jq .library_evidence` prints null. */
function holdsLibraryText(payload: unknown): boolean {
  const text = outputText(payload);
  if (text === null) return true;
  const printed = text.replace(HARNESS_LINE_RE, '').trim();
  if (/^(?:null|\[\]|\{\}|"")?(?:\s+(?:null|\[\]|\{\}|""))*$/.test(printed)) return false;
  if (printed.length < 2000 && NOT_FOUND_RE.test(printed)) return false;
  const fields = printed.match(/\blibrary_evidence\b[^\n]*/g) ?? [];
  return !(fields.length > 0 && fields.every((f) => /^library_evidence\\*"\s*:\s*null\b/.test(f)));
}

/** The text a result shows the assistant, or null when its shape is not known. */
function outputText(payload: unknown): string | null {
  if (typeof payload === 'string') {
    const parsed = parsedArguments(payload);
    return isRec(parsed) && ['output', 'stdout', 'content'].some((k) => k in parsed) ? outputText(parsed) : payload;
  }
  if (Array.isArray(payload)) {
    const parts = payload.map((p) => (isRec(p) && typeof p.text === 'string' ? p.text : outputText(p)));
    return parts.includes(null) ? null : parts.join('\n');
  }
  if (!isRec(payload)) return null;
  for (const key of ['content', 'output', 'aggregated_output', 'stdout', 'functionResponse', 'response', 'result']) {
    if (payload[key] !== undefined && payload[key] !== null) return outputText(payload[key]);
  }
  return null;
}

export class LibraryMarkTracker {
  private readonly servingCallIds = new Set<string>();
  private readonly otherCallIds = new Set<string>();
  /** Session ids and output files of gbrain commands whose text comes back through a later call. */
  private readonly pending = new Set<string>();
  private readonly slugSet = new Set<string>();
  private readonly namedSet = new Set<string>();
  private readonly reportedSet = new Set<string>();
  private readonly listCallIds = new Set<string>();
  /** Shell commands that read library text but filter gbrain's output, with the libraries they name. */
  private readonly filteredCalls = new Map<string, string[]>();
  private readonly unmarkedOutputIds = new Set<string>();
  /** Filtered calls that mark the session until their result is seen and turns out to hold nothing. */
  private readonly unansweredCalls = new Set<string>();
  private readonly connectedStamps = new Map<string, Set<string>>();
  private isMarked = false;

  /** `readSpilled` returns the text of a tool result the harness moved to a side file, or null when it can't be read. */
  constructor(private readonly readSpilled?: (path: string) => string | null, private readonly opts: {
    /** The harness doesn't always record which tool gave a result, so an excerpt marks the session unless a file tool returned it. */
    callsMayBeMissing?: boolean;
  } = {}) {}

  get marked(): boolean { return this.isMarked || this.unansweredCalls.size > 0; }
  /** Libraries read over a token or for another person. */
  get connected(): string[] { return [...this.connectedStamps.keys()].sort(); }
  /** Who could read each of those when it was read (access-stamp.ts), one per read. */
  get accessStamps(): ReadonlyMap<string, ReadonlySet<string>> { return this.connectedStamps; }
  get slugs(): string[] { return [...this.slugSet].sort(); }
  /** Libraries that gbrain calls and results named, with or without an excerpt. Naming one marks nothing. */
  get named(): string[] { return [...this.namedSet].sort(); }
  /** Libraries that gbrain results reported on: a list, a coverage notice, a citation. */
  get reported(): string[] { return [...this.reportedSet].sort(); }

  /** Results of gbrain reads whose output was filtered, so they can hold archive text without its markers. */
  get filteredResults(): ReadonlySet<string> { return this.unmarkedOutputIds; }
  /** Whether this result came from a filtered command that read this library, or one it didn't name. */
  filteredFrom(id: string | null, slug: string): boolean {
    const named = id !== null ? this.filteredCalls.get(id) : undefined;
    return named !== undefined && (named.length === 0 || named.includes(slug));
  }

  /** Start marked, for a session that continues a marked one. */
  inherit(): void { this.isMarked = true; }

  /** Learn the calls of a record that can stand after its result. */
  learnCalls(entry: unknown): void {
    this.noteCalls(toolParts(entry).calls);
  }

  /** Look at one raw transcript record, before the parser drops its tool payloads. */
  observe(entry: unknown): void {
    const { calls, results } = toolParts(entry);
    this.noteCalls(calls);
    this.noteResults(results);
  }

  private noteCalls(calls: readonly ToolPart[]): void {
    for (const c of calls) {
      const serves = servesLibraryText(c.name, c.payload);
      if (serves) for (const s of librarySlugsInArguments(c.payload)) this.namedSet.add(s);
      if (!c.id) continue;
      if (c.name && LIBRARY_LIST_TOOL_RE.test(c.name)) this.listCallIds.add(c.id);
      if (serves && SHELL_TOOL_RE.test(c.name!)) this.noteFilter(c.id, c.payload);
      if (serves || this.collectsPending(c.payload)) this.servingCallIds.add(c.id);
      else if (!this.opts.callsMayBeMissing || FILE_TOOL_RE.test(c.name ?? '')) this.otherCallIds.add(c.id);
    }
  }

  private noteResults(results: readonly ToolPart[]): void {
    for (const r of results) {
      const serves = this.isServing(r);
      if (serves) this.markFrom(r.payload);
      const filtered = r.id !== null ? this.filteredCalls.get(r.id) : undefined;
      if (filtered) {
        this.unansweredCalls.delete(r.id!);
        if (holdsLibraryText(r.payload)) this.markFiltered(filtered);
      }
      if (serves || (r.id !== null && this.listCallIds.has(r.id)) || (r.name !== null && LIBRARY_LIST_TOOL_RE.test(r.name))) {
        for (const text of strings(r.payload)) for (const s of librarySlugsInResult(text)) { this.namedSet.add(s); this.reportedSet.add(s); }
      }
    }
  }

  private isServing(r: ToolPart): boolean {
    if (r.id !== null && this.servingCallIds.has(r.id)) return true;
    if (r.id !== null && this.otherCallIds.has(r.id)) return false;
    if (this.opts.callsMayBeMissing) return !(r.name !== null && FILE_TOOL_RE.test(r.name));
    // The call was never seen, so a shell result has no command to check and its excerpt decides.
    return r.name !== null && (SHELL_TOOL_RE.test(r.name) || servesLibraryText(r.name, ''));
  }

  private noteFilter(id: string, payload: unknown): void {
    const command = commandText(payload);
    if (!FILTERED_RE.test(command.replace(STDERR_REDIRECT_RE, ''))) return;
    this.unmarkedOutputIds.add(id);
    const named = librarySlugsInArguments(payload);
    if (LIBRARY_EXCERPT_RE.test(command.replace(QUESTION_RE, ' ')) || LIBRARY_CITE_RE.test(command) || (named.length > 0 && LIBRARY_SEARCH_RE.test(command))) {
      this.filteredCalls.set(id, named);
      // Its result can be a row the caller never reads.
      if (this.opts.callsMayBeMissing) { this.unansweredCalls.add(id); for (const s of named) this.slugSet.add(s); }
    }
  }

  private markFiltered(named: readonly string[]): void {
    this.isMarked = true;
    for (const s of named) this.slugSet.add(s);
  }

  private collectsPending(payload: unknown): boolean {
    if (this.pending.size === 0) return false;
    const args = parsedArguments(payload);
    if (isRec(args) && Object.entries(args).some(([k, v]) => HANDLE_KEY_RE.test(k) && this.pending.has(String(v)))) return true;
    const paths = [...this.pending].filter((p) => FILE_PATH_RE.test(p));
    return paths.length > 0 && strings(args).some((v) => paths.some((p) => v.includes(p)));
  }

  private markFrom(payload: unknown): void {
    let body = payloadText(payload);
    if (!hasLibraryQuoteFence(body)) {
      const text = strings(payload).join('\n');
      const line = SPILLED_OUTPUT_RE.exec(text)?.[1]?.trim();
      const paths = line && FILE_PATH_RE.test(line) ? [line, line.split(/[\s"<>]/)[0]!] : [];
      body = paths.map((p) => this.readSpilled?.(p)).find(Boolean) ?? '';
      if (!hasLibraryQuoteFence(body)) {
        for (const p of paths) this.pending.add(p);
        for (const re of RUNNING_HANDLE_RES) for (const m of `${text}\n${payloadText(payload)}`.matchAll(re)) this.pending.add(m[1]!);
        return;
      }
    }
    this.isMarked = true;
    for (const s of extractLibrarySlugsFromText(body)) this.slugSet.add(s);
    for (const text of [...strings(payload), body]) for (const { slug, stamp } of connectionQuotesInText(text)) {
      const stamps = this.connectedStamps.get(slug) ?? new Set<string>();
      this.connectedStamps.set(slug, stamp === undefined ? stamps : stamps.add(stamp));
    }
  }

  /** The turn as personal memory may keep it. */
  keep<T extends { role: string; text: string }>(turn: T): T {
    return this.marked && turn.role === 'assistant' ? withholdReply(turn) : turn;
  }
}
