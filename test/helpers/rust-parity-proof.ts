/**
 * The byte proof behind the Rust output parity tests (test/rust-cli-parity.serial.test.ts).
 *
 * A Rust brain's CLI/JSON, MCP and markdown output must be the same bytes as a PGLite brain's. This module holds the
 * pure parts of that proof, so test/rust-parity-proof.test.ts can check them without an addon:
 *  - `applyMasks`: the only rewriting a compare may do. Each mask is a named regex with a one-line reason, listed in
 *    the test file; nothing else is normalised (no key sorting, no float tolerance, no JSON re-encoding).
 *  - `firstByteDiff`: where two outputs first differ, as a byte offset with both bytes and some context.
 *  - `verdictFor`: `equal` only when the exit codes and the masked bytes are the same. A typed refusal is `refused`,
 *    which proves nothing: it is reported and it fails, like `diverged`.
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
  | { pattern: RegExp; replacement: string }
  /** Replace the literal temp paths of the brain that printed the output (`PathMark`s) with their marks. */
  | { brainPaths: true }
);

/** A literal path a run carries because of where its brain lives, and the mark the `brainPaths` mask puts there. */
export interface PathMark { path: string; mark: string }

export interface ArmOutput { exitCode: number; stdout: Buffer | Uint8Array | string; stderr?: Buffer | Uint8Array | string }

export type Verdict = 'equal' | 'refused' | 'diverged';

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
  /** The refusing member when `refused`. */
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
 * `text` with each applicable mask applied in list order. `hits` counts, per mask id, how many values the mask
 * replaced, so a mask that never matches can be reported stale.
 */
export function applyMasks(text: string, masks: readonly ByteMask[], scope: { surface: Surface; label: string; paths?: readonly PathMark[] },
  hits?: Map<string, number>): string {
  let out = text;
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
    if (!mask.pattern.global) throw new Error(`mask ${mask.id}: the pattern must be global (/g)`);
    n = out.match(mask.pattern)?.length ?? 0;
    out = out.replace(mask.pattern, mask.replacement);
    if (hits && n > 0) hits.set(mask.id, (hits.get(mask.id) ?? 0) + n);
  }
  return out;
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
 * The verdict for one case. `refusal` is the member a typed `engine_capability_missing` refusal named, or null.
 * `want`/`got` are the masked stdout texts. Equal means: no refusal, the same exit code and the same bytes.
 */
export function verdictFor(want: { exitCode: number; text: string }, got: { exitCode: number; text: string }, refusal: string | null): CaseVerdict {
  if (refusal !== null) return { verdict: 'refused', member: refusal };
  const diff = firstByteDiff(want.text, got.text);
  if (want.exitCode !== got.exitCode) return { verdict: 'diverged', exit: { want: want.exitCode, got: got.exitCode }, ...(diff ? { diff } : {}) };
  return diff ? { verdict: 'diverged', diff } : { verdict: 'equal' };
}

/** A case passes only when it is `equal`: a refusal is reported and proves nothing. */
export function passes(v: CaseVerdict): boolean {
  return v.verdict === 'equal';
}

/** The floor check: at least `floor` cases are byte-equal. */
export function checkEqualFloor(verdicts: readonly CaseVerdict[], floor: number): { ok: boolean; equal: number; floor: number } {
  const equal = verdicts.filter((v) => v.verdict === 'equal').length;
  return { ok: equal >= floor, equal, floor };
}

/** The human line a typed refusal prints where there is no JSON body (`get` without `--json`, `export`). */
const REFUSAL_LINE = /engine does not support (\S+(?: for a remote caller)?) yet \(it needs the \S+ capability\)/;

/**
 * The member a typed `engine_capability_missing` refusal names: in a JSON body (CLI stdout or an MCP tool result), or
 * in the refusal's human line.
 */
export function refusedMemberIn(text: string): string | null {
  let body: unknown;
  try { body = JSON.parse(text); } catch { return REFUSAL_LINE.exec(text)?.[1] ?? null; }
  const holders = [body, (body as { error?: unknown } | null)?.error].filter((h): h is Record<string, unknown> => typeof h === 'object' && h !== null);
  for (const h of holders) {
    const code = h.code ?? (typeof h.error === 'string' ? h.error : undefined);
    if (code !== 'engine_capability_missing') continue;
    const fromDetail = /member=(\S+(?: for a remote caller)?)/.exec(String(h.detail ?? ''))?.[1];
    const fromMessage = /does not support (\S+) yet/.exec(String(h.message ?? ''))?.[1];
    return fromDetail ?? fromMessage ?? 'unknown member';
  }
  return null;
}
