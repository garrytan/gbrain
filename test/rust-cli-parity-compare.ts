/**
 * How test/rust-cli-parity.serial.test.ts decides that a Rust brain's CLI answer equals the reference answer, and what it
 * does with a command that did not run on Rust. Pure functions, so test/rust-cli-parity-compare.test.ts exercises them
 * without the addon.
 */

export interface Run { exitCode: number; stdout: string; stderr: string }

/** `[path, placeholder]`: one brain's temp paths, replaced by a shared placeholder before two runs are compared. */
export type PathMarks = Array<[string, string]>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A full wall-clock instant. The fixture holds calendar days only, so every such string is a run's clock. */
const INSTANT = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/;
/** Wall-clock stamps by key (the keys of test/rust-engine-differential.test.ts, plus first_seen). */
const TIMESTAMP_KEY = /(^|_)(created_at|updated_at|updated_at_iso|deleted_at|snapshot_at|ingested_at|embedded_at|last_written_at|last_sync_at|last_checked|first_seen)$/;
/** Timings and values read off the clock (how long ago "now" a page changed). */
const CLOCK_KEY = /(^|_)(latency_ms|duration_ms|duration_s|elapsed_ms|took_ms|days_since_effective)$/;
/** Row ids: serial numbers that follow insert order, never the brain's content. */
const ID_KEY = /^(id|page_id|event_page_id|chunk_id)$/;

/**
 * Values that decay with the clock, by command: salience and whoknows recency scores move between two runs a few
 * milliseconds apart. Only these keys of only these commands may drift (by one part in a million); every other number of
 * every other command compares to the digit.
 */
const DECAYED_KEYS: Record<string, RegExp> = {
  salience: /^score$/,
  whoknows: /^(score|expertise|recency_decay|recency_factor)$/,
};
const DRIFT = 1e-6;

const SPACE = /[ \t\n\r]+/y;
const NUMBER = /-?\d+(\.\d+)?([eE][+-]?\d+)?/y;
const LITERAL = /true|false|null/y;

/**
 * The raw stdout with only the run-specific values replaced, and the clock-decayed numbers taken out in order. A
 * scanner walks the JSON text and rewrites the text of each volatile value in place, so key order, number spelling,
 * whitespace, escapes and the final newline stay in what is compared. Text that is not JSON is compared whole, with
 * only the temp paths replaced.
 */
function scan(stdout: string, paths: PathMarks, decayed: RegExp | undefined): { text: string; decayed: number[] } {
  const replacePaths = (text: string) => paths.reduce((out, [path, mark]) => out.split(path).join(mark), text);
  if (parseJson(stdout) === undefined) return { text: replacePaths(stdout), decayed: [] };
  const out: string[] = [];
  const drifting: number[] = [];
  // One entry per open object or array: the key of the member being read (an array reads under its parent's key).
  const stack: Array<{ object: boolean; key: string; expectKey: boolean }> = [];
  const keyNow = () => (stack.length === 0 ? '' : stack[stack.length - 1]!.key);
  let at = 0;
  while (at < stdout.length) {
    const char = stdout[at]!;
    SPACE.lastIndex = at;
    const space = SPACE.exec(stdout);
    if (space) { out.push(space[0]); at += space[0].length; continue; }
    if (char === '{' || char === '[') {
      stack.push({ object: char === '{', key: char === '{' ? '' : keyNow(), expectKey: char === '{' });
      out.push(char); at++; continue;
    }
    if (char === '}' || char === ']') { stack.pop(); out.push(char); at++; continue; }
    if (char === ',') { const top = stack[stack.length - 1]; if (top?.object) top.expectKey = true; out.push(char); at++; continue; }
    if (char === ':') { out.push(char); at++; continue; }
    if (char === '"') {
      let end = at + 1;
      while (stdout[end] !== '"') end += stdout[end] === '\\' ? 2 : 1;
      const token = stdout.slice(at, end + 1);
      at = end + 1;
      const top = stack[stack.length - 1];
      if (top?.object && top.expectKey) { top.key = JSON.parse(token) as string; top.expectKey = false; out.push(token); continue; }
      const value = JSON.parse(token) as string;
      if (UUID.test(value)) out.push('"<uuid>"');
      else if (TIMESTAMP_KEY.test(keyNow()) || INSTANT.test(value)) out.push('"<timestamp>"');
      else out.push(replacePaths(token));
      continue;
    }
    NUMBER.lastIndex = at;
    const number = NUMBER.exec(stdout);
    if (number) {
      at += number[0].length;
      const key = keyNow();
      if (ID_KEY.test(key)) out.push('<id>');
      else if (CLOCK_KEY.test(key)) out.push('<clock>');
      else if (decayed?.test(key)) { drifting.push(Number(number[0])); out.push('<decayed>'); }
      else out.push(number[0]);
      continue;
    }
    LITERAL.lastIndex = at;
    const literal = LITERAL.exec(stdout);
    if (!literal) throw new Error(`rust-cli-parity-compare: unexpected text at offset ${at} of JSON that parsed`);
    out.push(literal[0]); at += literal[0].length;
  }
  return { text: out.join(''), decayed: drifting };
}

/** stdout parsed as JSON, or undefined when it is not JSON. */
export function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

/**
 * Whether the answer of `got` equals the reference answer `want`: the same exit code and the same stdout bytes, once
 * only what two runs cannot share is set aside (see `scan`). `command` is the CLI argument list that produced both; it
 * names the clock-decayed keys.
 */
export function sameAnswer(want: Run, got: Run, wantPaths: PathMarks, gotPaths: PathMarks, command: readonly string[]): boolean {
  if (want.exitCode !== got.exitCode) return false;
  const decayed = DECAYED_KEYS[command[0] ?? ''];
  const a = scan(want.stdout, wantPaths, decayed), b = scan(got.stdout, gotPaths, decayed);
  if (a.text !== b.text || a.decayed.length !== b.decayed.length) return false;
  return a.decayed.every((x, i) => Number.isFinite(x) && Number.isFinite(b.decayed[i]!)
    && Math.abs(x - b.decayed[i]!) <= DRIFT * Math.max(Math.abs(x), Math.abs(b.decayed[i]!)));
}

/** The member a typed `engine_capability_missing` refusal names, or null when the output is not that refusal. */
export function refusedMember(run: Run): string | null {
  if (run.exitCode === 0) return null;
  const body = parseJson(run.stdout) as { code?: string; error?: string; detail?: string; message?: string } | undefined;
  const code = body?.code ?? body?.error;
  if (code !== 'engine_capability_missing') return null;
  const fromDetail = /member=(\S+)/.exec(body?.detail ?? '')?.[1];
  const fromMessage = /does not support (\S+) yet/.exec(body?.message ?? '')?.[1];
  return fromDetail ?? fromMessage ?? UNNAMED_MEMBER;
}

/** The CLI of this build cannot select the Rust engine (no `rust` engine value yet). */
export function engineMissing(run: Run): boolean {
  return run.exitCode !== 0 && /Unknown engine type: \\?"rust\\?"/.test(run.stdout + run.stderr);
}

export interface RustRunVerdict {
  /** `no-engine`: the CLI could not select Rust; `refused`: a typed refusal; `ran`: the run is to be compared. */
  state: 'no-engine' | 'refused' | 'ran';
  /** The member a refusal names. */
  member: string | null;
  /** Why this run fails the test, or null. */
  failure: string | null;
}

/**
 * A served member that refuses one option of one CLI command with the typed `engine_capability_missing` refusal. The
 * list of these (test/rust-cli-parity-option-refusals.ts) is exact: a refusal that is not on it fails the parity test,
 * and so does an entry that no run raises any more.
 */
export interface OptionRefusal {
  /** The CLI command and form, as the parity table prints it (`list --type person --json`). */
  command: string;
  /** The store member that refuses. */
  member: string;
  /** The option or input of the member that the Rust store does not take. */
  option: string;
  code: 'engine_capability_missing';
  reason: string;
}

/** One row of the parity table, as far as the stale-entry check needs it. */
export interface TableRow { command: string; state: string; member?: string | null }

/** The entries of `list` that no row of `rows` raised as a refusal of the entry's member, each with why. */
export function staleOptionRefusals(list: readonly OptionRefusal[], rows: readonly TableRow[]): string[] {
  const stale: string[] = [];
  for (const entry of list) {
    const mine = rows.filter((row) => row.command === entry.command);
    if (mine.length === 0) { stale.push(`${entry.command} -> ${entry.member}: no case runs this command, so the entry is stale`); continue; }
    if (mine.some((row) => row.state === 'refused' && row.member === entry.member)) continue;
    const seen = mine.map((row) => (row.state === 'refused' ? `refused ${row.member ?? 'with no member'}` : row.state)).join(', ');
    stale.push(`${entry.command} -> ${entry.member} (${entry.option}): the command no longer refuses it (${seen}), so the entry is stale`);
  }
  return stale;
}

/** What `refusedMember` reports for a capability refusal that names no member. */
export const UNNAMED_MEMBER = 'unknown member';

/**
 * What to do with one Rust run of a setup write or a command, before its output is compared.
 *
 * Nothing that did not answer passes quietly:
 *  - after setup selected the Rust engine, a command that reports there is no Rust engine fails;
 *  - a typed capability refusal must name its member, and that member must be one the documented unsupported list holds,
 *    or one the option-refusal list holds for this exact command (test/rust-cli-parity-option-refusals.ts).
 *    Any other refusal means a command the engine claims was newly refused.
 */
export function classifyRustRun(rust: Run, options: { setupSelectedRust: boolean; isUnsupportedMember: (member: string) => boolean; command?: string; optionRefusals?: readonly OptionRefusal[] }): RustRunVerdict {
  if (engineMissing(rust)) {
    return {
      state: 'no-engine', member: null,
      failure: options.setupSelectedRust ? 'the CLI reported "Unknown engine type: rust" although setup selected the Rust engine' : null,
    };
  }
  const member = refusedMember(rust);
  if (member === null) return { state: 'ran', member: null, failure: null };
  if (member === UNNAMED_MEMBER) return { state: 'refused', member, failure: 'the capability refusal names no member, so it cannot be matched to the documented unsupported list' };
  if (!options.isUnsupportedMember(member)) {
    const listed = options.command !== undefined && (options.optionRefusals ?? []).some((e) => e.command === options.command && e.member === member);
    if (listed) return { state: 'refused', member, failure: null };
    return { state: 'refused', member, failure: `the capability refusal names ${member}, which neither the documented unsupported list nor the option-refusal list holds for ${options.command ?? 'this run'} (a member the engine serves, or an unknown one: a claimed command was newly refused)` };
  }
  return { state: 'refused', member, failure: null };
}
