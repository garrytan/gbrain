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

/** The JSON with run-specific values replaced; `paths` maps this brain's temp paths to a shared placeholder. */
function normalize(value: unknown, paths: PathMarks, key = ''): unknown {
  if (value === null || value === undefined) return value === null ? null : '<undefined>';
  if (typeof value === 'string') {
    if (UUID.test(value)) return '<uuid>';
    if (TIMESTAMP_KEY.test(key) || INSTANT.test(value)) return '<timestamp>';
    return paths.reduce((text, [path, mark]) => text.split(path).join(mark), value);
  }
  if (typeof value === 'number') {
    if (ID_KEY.test(key)) return '<id>';
    if (CLOCK_KEY.test(key)) return '<clock>';
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => normalize(item, paths, key));
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(obj).sort().map((k) => [k, normalize(obj[k], paths, k)]));
  }
  return value;
}

/**
 * Same normalised JSON. Fractions may differ by one part in a million: scores that decay with the clock (salience,
 * whoknows recency) move between two runs a few milliseconds apart. Integers, strings and order compare exactly.
 */
function same(a: unknown, b: unknown): boolean {
  if (typeof a === 'number' && typeof b === 'number') {
    if (Number.isInteger(a) && Number.isInteger(b)) return a === b;
    return Math.abs(a - b) <= 1e-6 * Math.max(Math.abs(a), Math.abs(b));
  }
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return a === b;
}

/** stdout parsed as JSON, or undefined when it is not JSON. */
export function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

/** Whether the answer of `got` equals the reference answer `want` (the parsed, normalised JSON; `command` is unused). */
export function sameAnswer(want: Run, got: Run, wantPaths: PathMarks, gotPaths: PathMarks, _command: readonly string[]): boolean {
  if (want.exitCode !== got.exitCode) return false;
  const a = parseJson(want.stdout), b = parseJson(got.stdout);
  if (a !== undefined && b !== undefined) return same(normalize(a, wantPaths), normalize(b, gotPaths));
  const text = (run: Run, paths: PathMarks) => paths.reduce((out, [path, mark]) => out.split(path).join(mark), run.stdout.trim());
  return text(want, wantPaths) === text(got, gotPaths);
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

/** What `refusedMember` reports for a capability refusal that names no member. */
export const UNNAMED_MEMBER = 'unknown member';

/** What to do with one Rust run of a setup write or a command, before its output is compared. */
export function classifyRustRun(rust: Run, _options: { setupSelectedRust: boolean; isUnsupportedMember: (member: string) => boolean }): RustRunVerdict {
  if (engineMissing(rust)) return { state: 'no-engine', member: null, failure: null };
  const member = refusedMember(rust);
  if (member === null) return { state: 'ran', member: null, failure: null };
  return { state: 'refused', member, failure: null };
}
