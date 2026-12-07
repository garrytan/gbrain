/**
 * The byte proof behind the Rust output parity tests (test/rust-cli-parity.serial.test.ts).
 *
 * A Rust brain's CLI/JSON, MCP and markdown output must be the same bytes as a PGLite brain's. This module holds the
 * pure parts of that proof, so test/rust-parity-proof.test.ts can check them without an addon:
 *  - `applyMasks`: the only rewriting a compare may do. Each mask is a named regex with a one-line reason, listed in
 *    the test file; nothing else is normalised (no key sorting, no float tolerance, no JSON re-encoding).
 *  - `firstByteDiff`: where two outputs first differ, as a byte offset with both bytes and some context.
 *  - `verdictFor`: `equal` only when both runs succeed with the same masked bytes. A typed refusal is `refused`, and
 *    two runs that fail with the same exit code are `unproven` (stderr, where a failure is told, is not compared):
 *    both prove nothing, and they are reported and fail, like `diverged`.
 *  - `checkEqualFloor`: the run fails when fewer cases are `equal` than the pinned floor.
 *
 * Outputs are read as latin1 text, so one character is one byte and an offset in the text is a byte offset.
 */

/** Which output a case compares. */
export type Surface = 'cli-json' | 'mcp' | 'markdown';

/**
 * One masked value: what two runs of the SAME engine can never share (a random id, the clock, the brain's temp
 * path). `surfaces`/`cases` narrow where the mask applies; leaving them out applies it everywhere.
 */
export type ByteMask = {
  id: string;
  reason: string;
  surfaces?: readonly Surface[];
  /** Case labels (exact) the mask applies to. */
  cases?: readonly string[];
} & (
  /** A function replacement rewrites inside the match (for example only the numbers of an object, keeping its keys). */
  | { pattern: RegExp; replacement: string | ((match: string) => string) }
  /** Mask numeric values inside one complete, unescaped JSON `timings` object. */
  | { timingsObject: true }
  /** Replace the literal temp paths of the brain that printed the output (`PathMark`s) with their marks. */
  | { brainPaths: true }
  /**
   * Replace the process id of the stdio `serve` that printed the output (`servePid`), only where a lock notice names it
   * (`kill <pid>`, `(PID <pid>)`). Any other number there stays, so a notice naming another process diverges.
   */
  | { servePid: true }
);

/** A literal path a run carries because of where its brain lives, and the mark the `brainPaths` mask puts there. */
export interface PathMark { path: string; mark: string }

export interface ArmOutput { exitCode: number; stdout: Buffer | Uint8Array | string; stderr?: Buffer | Uint8Array | string }

export type Verdict = 'equal' | 'refused' | 'diverged' | 'unproven';
/** A refusal matched exactly by the CLI-only checked-in approval fixture. */
export type ApprovedRefusal = 'approved-refusal';

export interface ByteDiff {
  /** Offset in the masked output (a byte offset: the text is latin1). */
  offset: number;
  /** The byte the reference has there, or null when the reference ended first. */
  want: number | null;
  got: number | null;
  wantContext: string;
  gotContext: string;
}

export interface CaseVerdict {
  verdict: Verdict;
  /** The refusal code and member when `refused`. `unproven`: both runs failed with the same exit code (`exit`). */
  code?: string;
  member?: string;
  /** Why it is not equal: the exit codes, or the first differing byte of the masked stdout. */
  exit?: { want: number; got: number };
  diff?: ByteDiff;
}

/** Bytes as latin1 text: one character per byte, so offsets and lengths are byte counts. */
export function latin1(bytes: Buffer | Uint8Array | string): string {
  if (typeof bytes === 'string') return Buffer.from(bytes, 'utf8').toString('latin1');
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
}

function applies(mask: ByteMask, surface: Surface, label: string): boolean {
  return (mask.surfaces === undefined || mask.surfaces.includes(surface)) && (mask.cases === undefined || mask.cases.includes(label));
}

/**
 * `text` with each applicable mask applied in list order, after each `<` already in it is doubled. `hits` counts, per mask id, how many values the mask
 * replaced, so a mask that never matches can be reported stale.
 */
export function applyMasks(text: string, masks: readonly ByteMask[],
  scope: { surface: Surface; label: string; paths?: readonly PathMark[]; servePid?: number }, hits?: Map<string, number>): string {
  // Every mark a mask writes starts with `<`. A `<` already in the output is doubled first (on both sides alike), so a
  // literal `<db>` or `<ms>` an engine prints stays `<<db>` and never compares equal to a masked value.
  let out = text.replace(/</g, '<<');
  for (const mask of masks) {
    if (!applies(mask, scope.surface, scope.label)) continue;
    let n = 0;
    if ('brainPaths' in mask) {
      for (const { path, mark } of scope.paths ?? []) {
        if (!path) continue;
        const parts = out.split(latin1(path));
        n += parts.length - 1;
        out = parts.join(mark);
      }
      if (hits && n > 0) hits.set(mask.id, (hits.get(mask.id) ?? 0) + n);
      continue;
    }
    if ('servePid' in mask) {
      if (scope.servePid === undefined) continue;
      const own = new RegExp(String.raw`(\bkill(?:\\?",\\?"| )|\(PID )${scope.servePid}(?!\d)`, 'g');
      n = out.match(own)?.length ?? 0;
      out = out.replace(own, '$1<pid>');
      if (hits && n > 0) hits.set(mask.id, (hits.get(mask.id) ?? 0) + n);
      continue;
    }
    if ('timingsObject' in mask) {
      const masked = maskTimingObjects(out);
      out = masked.text;
      n = masked.values;
      if (hits && n > 0) hits.set(mask.id, (hits.get(mask.id) ?? 0) + n);
      continue;
    }
    if (!mask.pattern.global) throw new Error(`mask ${mask.id}: the pattern must be global (/g)`);
    n = out.match(mask.pattern)?.length ?? 0;
    const { replacement } = mask;
    out = typeof replacement === 'string' ? out.replace(mask.pattern, replacement) : out.replace(mask.pattern, (m) => replacement(m));
    if (hits && n > 0) hits.set(mask.id, (hits.get(mask.id) ?? 0) + n);
  }
  return out;
}

/**
 * Mask numeric fields only inside complete unescaped `"timings": {...}` objects. The MCP tool result is JSON text
 * inside the reply, so its escaped `\"timings\"` is deliberately not a match. Brace matching keeps sibling reply
 * fields (for example `total_count`) outside the mask.
 */
function maskTimingObjects(text: string): { text: string; values: number } {
  const start = /(?<!\\)"timings":\{/g;
  let out = '';
  let from = 0;
  let values = 0;
  for (let match = start.exec(text); match;) {
    let depth = 1;
    let quoted = false;
    let escaped = false;
    let end = match.index + match[0].length;
    for (; end < text.length && depth > 0; end++) {
      const ch = text[end]!;
      if (quoted) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') quoted = false;
      } else if (ch === '"') quoted = true;
      else if (ch === '{') depth++;
      else if (ch === '}') depth--;
    }
    if (depth === 0) {
      const object = text.slice(match.index, end);
      const rendered = object.replace(/(":)-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi, (_value, prefix: string) => {
        values++;
        return `${prefix}<ms>`;
      });
      out += text.slice(from, match.index) + rendered;
      from = end;
      start.lastIndex = end;
    }
    match = start.exec(text);
  }
  return { text: out ? out + text.slice(from) : text, values };
}

const show = (s: string) => JSON.stringify(s);

/** The first byte where `got` differs from `want`, or null when they are the same bytes. */
export function firstByteDiff(want: string, got: string): ByteDiff | null {
  if (want === got) return null;
  const n = Math.min(want.length, got.length);
  let i = 0;
  while (i < n && want.charCodeAt(i) === got.charCodeAt(i)) i++;
  const from = Math.max(0, i - 24);
  return {
    offset: i,
    want: i < want.length ? want.charCodeAt(i) : null,
    got: i < got.length ? got.charCodeAt(i) : null,
    wantContext: show(want.slice(from, i + 24)),
    gotContext: show(got.slice(from, i + 24)),
  };
}

const hex = (b: number | null) => (b === null ? 'end of output' : `0x${b.toString(16).padStart(2, '0')} ${show(String.fromCharCode(b))}`);

/** One line for a report: where the bytes first differ and what is around it. */
export function describeDiff(d: ByteDiff): string {
  return `first differing byte ${d.offset}: PGLite ${hex(d.want)}, Rust ${hex(d.got)}; PGLite ${d.wantContext} / Rust ${d.gotContext}`;
}

/**
 * The verdict for one case. `refusal` is the code and member a Rust error named, or null.
 * `want`/`got` are the masked stdout texts. Equal means: no refusal, both exit 0, and the same bytes. Two runs that
 * fail with the same exit code are `unproven` whatever their stdout: the failure is told on stderr, which the proof does
 * not compare, so a Rust failure of another kind (a refusal the parser misses, another error) would look the same.
 */
export function verdictFor(want: { exitCode: number; text: string }, got: { exitCode: number; text: string }, refusal: Refusal | string | null): CaseVerdict {
  if (refusal !== null) return { verdict: 'refused', member: typeof refusal === 'string' ? refusal : refusal.member, ...(typeof refusal === 'string' ? {} : { code: refusal.code }) };
  const diff = firstByteDiff(want.text, got.text);
  const exit = { want: want.exitCode, got: got.exitCode };
  if (want.exitCode !== got.exitCode) return { verdict: 'diverged', exit, ...(diff ? { diff } : {}) };
  if (want.exitCode !== 0) return { verdict: 'unproven', exit };
  return diff ? { verdict: 'diverged', diff } : { verdict: 'equal' };
}

/** A case proves parity only when it is `equal`: an approved refusal proves nothing (failsRun decides the run). */
export function passes(v: CaseVerdict): boolean {
  return v.verdict === 'equal';
}

/** Every state a case can end in: a verdict, or `no-engine` when the CLI cannot select the Rust engine. */
export type CaseState = Verdict | ApprovedRefusal | 'no-engine';

/**
 * Whether a case in this state fails the run (the ratchet). Only `equal` and a refusal matched exactly by the
 * checked-in CLI approval fixture pass. An unapproved `refused` state fails: it proves nothing, never counts toward
 * the equal floor (checkEqualFloor), and a brain still needs every command `equal` before it may switch to Rust.
 */
export function failsRun(state: CaseState): boolean {
  return state !== 'equal' && state !== 'approved-refusal';
}

/** The floor check: at least `floor` cases are byte-equal. */
export function checkEqualFloor(verdicts: readonly CaseVerdict[], floor: number): { ok: boolean; equal: number; floor: number } {
  const equal = verdicts.filter((v) => v.verdict === 'equal').length;
  return { ok: equal >= floor, equal, floor };
}

/** The member as a refusal names it, preserving every qualifier that identifies the refusing call. */
const MEMBER = String.raw`.+?`;
/** The human line a typed refusal prints where there is no JSON body (`get` without `--json`, `export`). */
const REFUSAL_LINE = new RegExp(String.raw`engine does not support (${MEMBER}) yet \(it needs the \S+ capability\)`);
/** A machine-readable or human-line failure code, with a member when the engine named one. */
export interface Refusal { code: string; member?: string }

/** One explicit CLI parity refusal approval. Every field except `member` must be present and exact. */
export interface RefusalApproval {
  arm: string;
  surface: Surface | 'setup';
  case: string;
  code: string;
  member?: string;
  reason: string;
}

/** The exact identity of a refusal row: used to detect stale fixture rows as well as unapproved live refusals. */
export function refusalKey(refusal: Pick<RefusalApproval, 'arm' | 'surface' | 'case' | 'code' | 'member'>): string {
  return JSON.stringify([refusal.arm, refusal.surface, refusal.case, refusal.code, refusal.member ?? null]);
}

/** A refusal is allowed only by an exact checked-in row with an explanatory reason. */
export function approvedRefusal(approvals: readonly RefusalApproval[], refusal: Omit<RefusalApproval, 'reason'>): RefusalApproval | null {
  return approvals.find((approval) =>
    approval.reason.trim().length > 0 && refusalKey(approval) === refusalKey(refusal)) ?? null;
}

/** Fixture rows that no live refusal used are stale and must be removed. */
export function staleRefusalApprovals(approvals: readonly RefusalApproval[], observed: ReadonlySet<string>): string[] {
  return approvals.filter((approval) => !observed.has(refusalKey(approval))).map(refusalKey);
}

/** The refusal code and named member in a CLI/MCP output, or null when it is not a known refusal envelope. */
export function refusalIn(text: string): Refusal | null {
  let body: unknown;
  try { body = JSON.parse(text); } catch {
    // An outer terminal error can quote an earlier capability refusal in its message. Its code, not the quoted text,
    // identifies this failure.
    const code = /\[([a-z][a-z0-9_]*)\]/.exec(text)?.[1];
    if (code) return { code, ...(code === 'engine_capability_missing' ? { member: REFUSAL_LINE.exec(text)?.[1] ?? 'unknown member' } : {}) };
    const member = REFUSAL_LINE.exec(text)?.[1];
    return member ? { code: 'engine_capability_missing', member } : null;
  }
  // The outer JSON-RPC/operation envelope is terminal. Only fall through to its object error envelope when it does
  // not name a code itself.
  const holders = [body, (body as { error?: unknown } | null)?.error].filter((h): h is Record<string, unknown> => typeof h === 'object' && h !== null);
  for (const h of holders) {
    const code = h.code ?? (typeof h.error === 'string' ? h.error : undefined);
    if (typeof code !== 'string') continue;
    if (code !== 'engine_capability_missing') return { code };
    const fromDetail = /member=(.*?) capability=/.exec(String(h.detail ?? ''))?.[1];
    const fromMessage = new RegExp(String.raw`does not support (${MEMBER}) yet`).exec(String(h.message ?? ''))?.[1];
    return { code, member: fromDetail ?? fromMessage ?? 'unknown member' };
  }
  return null;
}

/** The member a typed `engine_capability_missing` refusal names, or null for every other error. */
export function refusedMemberIn(text: string): string | null {
  const refusal = refusalIn(text);
  return refusal?.code === 'engine_capability_missing' ? refusal.member ?? 'unknown member' : null;
}

// ---- the named masks -----------------------------------------------------------------------------------------------

/**
 * Every value the Rust output parity proof (test/rust-cli-parity.serial.test.ts) masks, with why two runs of the same engine cannot share it. Nothing else is rewritten.
 * The control brain proves each entry: drop one and its cases go `unproven`.
 */
export const PARITY_MASKS: readonly ByteMask[] = [
  {
    id: 'timings', reason: 'how long a run took in milliseconds is read off the wall clock; only the JSON field of the cases that report one',
    surfaces: ['cli-json'], cases: ['search-exact "graph memory" --json', 'orphans --json', 'entity "Alice Example" --json'],
    // A JSON key, not the same text inside a string value (there its quotes are escaped: `\"latency_ms\"`).
    pattern: /(?<!\\)("(?:latency_ms|elapsed_ms)": )\d+/g, replacement: '$1<ms>',
  },
  {
    id: 'mcp-timings', reason: 'the same run timing in the tool result of the MCP calls that report one (the result is a JSON string, so its keys are escaped once)',
    surfaces: ['mcp'], cases: ['tools/call search_exact {"phrase":"graph memory"}', 'tools/call entity {"name":"Alice Example"}'],
    pattern: /(?<!\\)(\\"(?:latency_ms|elapsed_ms)\\":)\d+/g, replacement: '$1<ms>',
  },
  {
    id: 'health-computed-at', reason: 'health stamps the instant it computed the report',
    surfaces: ['cli-json'], cases: ['health --json'],
    pattern: /(?<!\\)("computed_at": ")\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, replacement: '$1<instant>',
  },
  {
    id: 'mcp-health-computed-at', reason: 'the same instant in the MCP health result',
    surfaces: ['mcp'], cases: ['tools/call get_health {}'],
    pattern: /(?<!\\)(\\"computed_at\\":\\")\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, replacement: '$1<instant>',
  },
  {
    id: 'serve-pid', reason: 'a lock notice names the process id of the stdio serve that holds the brain (kill <pid>); only that serve\'s own id is masked',
    surfaces: ['mcp'], servePid: true,
  },
];

/** `whoami --json` stdout with each brain path replaced by its mark, for the `shared` cases (latin1, like every compare). */
export function whoamiBytes(stdout: Buffer, paths: readonly PathMark[]): string {
  return applyMasks(latin1(stdout), [{ id: 'brain-paths', reason: 'temp dirs', brainPaths: true }], { surface: 'cli-json', label: 'whoami --json', paths });
}

// ---- one MCP stdio session -----------------------------------------------------------------------------------------

/** The parts of a spawned stdio `serve` the exchange uses (a Bun subprocess, or a fake in a unit test). */
export interface McpProcess {
  stdin: { write(chunk: string): unknown; flush?(): unknown; end(): unknown };
  stdout: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  signalCode?: string | null;
  kill(signal?: number | NodeJS.Signals): void;
}

/**
 * One request's reply. `raw`, the bytes compared, is every stdout line the serve printed from the request to its reply
 * (notifications, other text, a reply to another id), and for the last request also what it printed after it, until
 * it exited. `text` is the tool result, for the refusal check. `exitCode` is 1 when the reply is a failure, and every
 * reply takes the serve's own failure when it exits nonzero, on a signal, or is killed by the watchdog.
 */
export interface McpReply { exitCode: number; raw: Buffer; text: string; note: string }

/**
 * Sends each request in order on one stdio session and reads up to its reply line. `who` and `stderr` only word the
 * error when the serve closes before answering.
 */
export async function mcpExchange(proc: McpProcess, requests: ReadonlyArray<{ label: string; message: { id: number; method: string } & Record<string, unknown> }>,
  opts: { timeoutMs: number; who: string; stderr: Promise<string> }): Promise<Map<string, McpReply>> {
  const reader = proc.stdout.getReader();
  let buf = Buffer.alloc(0);
  /** A complete stdout frame, retaining its line terminator; the final unterminated bytes are one frame too. */
  const nextFrame = async (): Promise<Buffer | null> => {
    for (;;) {
      const nl = buf.indexOf(0x0a);
      if (nl >= 0) {
        const frame = buf.subarray(0, nl + 1);
        buf = buf.subarray(nl + 1);
        return frame;
      }
      const { value, done } = await reader.read();
      if (done) {
        if (buf.length === 0) return null;
        const frame = buf;
        buf = Buffer.alloc(0);
        return frame;
      }
      buf = Buffer.concat([buf, Buffer.from(value)]);
    }
  };
  const parse = (line: Buffer): unknown => { try { return JSON.parse(line.toString('utf8')); } catch { return undefined; } };
  const out = new Map<string, McpReply>();
  let watchdog = false;
  const killer = setTimeout(() => { watchdog = true; try { proc.kill('SIGKILL'); } catch { /* gone */ } }, opts.timeoutMs);
  let last: McpReply | undefined;
  let code: number;
  try {
    for (const { label: name, message } of requests) {
      proc.stdin.write(`${JSON.stringify(message)}\n`);
      proc.stdin.flush?.();
      // No line is skipped: whatever the serve prints before the reply is part of the bytes compared.
      const frames: Buffer[] = [];
      let frame: Buffer | null;
      for (;;) {
        frame = await nextFrame();
        if (frame === null) break;
        frames.push(frame);
        if ((parse(frame) as { id?: unknown } | undefined)?.id === message.id) break;
      }
      if (frame === null) throw new Error(`MCP serve on ${opts.who} closed before answering ${name}: ${await opts.stderr}`);
      const body = parse(frame) as { result?: { isError?: boolean; content?: Array<{ text?: string }> }; error?: unknown } | undefined;
      const text = body?.result?.content?.[0]?.text ?? '';
      // A JSON-RPC error, a reply with no result, and a tool error are failures (exit 1): two of them are never `equal`.
      const failed = !body?.result || body.error !== undefined || body.result.isError === true;
      last = { exitCode: failed ? 1 : 0, text, raw: Buffer.concat(frames), note: '' };
      out.set(name, last);
      if (message.method === 'initialize') {
        proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
        proc.stdin.flush?.();
      }
    }
  } finally {
    proc.stdin.end();
    // What the serve prints after the last reply (on disconnect) belongs to the last case, byte for byte.
    const after: Buffer[] = [];
    if (last) for (let frame = await nextFrame(); frame !== null; frame = await nextFrame()) after.push(frame);
    if (last && after.length > 0) last.raw = Buffer.concat([last.raw, ...after]);
    code = await proc.exited;
    clearTimeout(killer);
  }
  const signal = proc.signalCode ?? null;
  if (watchdog || signal !== null || code !== 0) {
    const how = watchdog ? `the watchdog killed it after ${opts.timeoutMs} ms` : signal !== null ? `it ended on ${signal}` : `it exited ${code}`;
    for (const reply of out.values()) {
      reply.exitCode = code !== 0 ? code : 137;
      reply.note = `the MCP serve did not end cleanly: ${how}`;
    }
  }
  return out;
}
