/**
 * Regex scans over page text that read the text once.
 *
 * Each pattern keeps its regex, which stays the definition of what matches and what it captures. A
 * scanner first works out where the next match starts and runs the regex only there, so it yields
 * exactly the matches `text.matchAll(regex)` yields, in the same order.
 *
 * A caller that must not hold its process up runs its scans in `withScanLimit`.
 */

/** How long one uninterrupted read of a page's text may take. */
export const SCAN_LIMIT_MS = 1_000;

/** A page's text took longer than its limit to read. Whatever the read was for is unfinished. */
export class TextScanLimitError extends Error {
  override readonly name = 'TextScanLimitError';
  readonly code = 'unreadable_item';
  constructor(ms: number) {
    super(`Reading this page's text took more than ${ms} ms, so it was stopped. Its links are unfinished and the earlier ones were kept.`);
  }
}

let defaultMs = SCAN_LIMIT_MS;
/** @internal */
export function __setScanLimitForTests(ms: number | null): void { defaultMs = ms ?? SCAN_LIMIT_MS; }

let limit: { ms: number; stopAt: number } | null = null;
let steps = 0;

/** Runs `read`, which must not await, and throws TextScanLimitError once it has taken `ms`. A single regex call can't be cut short: the time is checked between the steps of every scan and at the end. */
export function withScanLimit<T>(read: () => T, ms: number = defaultMs): T {
  const outer = limit;
  limit = { ms, stopAt: performance.now() + ms };
  try {
    const out = read();
    checkLimit();
    return out;
  } finally {
    limit = outer;
  }
}

function checkLimit(): void {
  if (limit && performance.now() > limit.stopAt) throw new TextScanLimitError(limit.ms);
}

function step(): void {
  if (limit && (++steps & 63) === 0) checkLimit();
}

/** Start of the next match at or after `from`, or -1. Called with a `from` that never goes back. */
export type FindStart = (from: number) => number;

export const NONE = Number.POSITIVE_INFINITY;

/** Position of the next `what` at or after `from`. Keeps its last answer, so calls whose `from` never goes back read the text once. */
export function finder(text: string, what: string | RegExp): (from: number) => number {
  let asked = 0;
  let at = -1;
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- a global copy of a pattern written in the calling module
  const re = typeof what === 'string' ? null : new RegExp(what.source, 'g');
  return from => {
    step();
    if (at >= from && asked <= from) return at;
    asked = from;
    if (re) {
      re.lastIndex = from;
      at = re.exec(text)?.index ?? NONE;
    } else {
      const found = text.indexOf(what as string, from);
      at = found === -1 ? NONE : found;
    }
    return at;
  };
}

/** `findStart` that keeps its last answer while `from` has not passed it. */
export function kept(findStart: FindStart): FindStart {
  let at: number | undefined;
  return from => (at === undefined || (at !== -1 && at < from) ? (at = findStart(from)) : at);
}

export function* matchesAt(text: string, pattern: RegExp, findStart: FindStart): Generator<RegExpExecArray> {
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- a sticky copy of a pattern written in the calling module
  const re = new RegExp(pattern.source, pattern.flags.replace('g', 'y'));
  let from = 0;
  while (from < text.length) {
    step();
    const start = findStart(from);
    if (start === -1) return;
    re.lastIndex = start;
    const match = re.exec(text);
    if (match) yield match;
    from = match ? start + match[0].length : start + 1;
  }
}

/** `text` with each match replaced, like `text.replace(regex, to)`. */
export function replaceMatches(text: string, matches: Iterable<RegExpExecArray>, to: (match: RegExpExecArray) => string): string {
  let out = '';
  let at = 0;
  for (const match of matches) {
    out += text.slice(at, match.index) + to(match);
    at = match.index + match[0].length;
  }
  return out + text.slice(at);
}

const TAIL = '(.+?)\\s*$';

/**
 * A regex over one line that starts with `^` and ends in `\s*(.+?)\s*$`. Its last capture is everything after the
 * head, trimmed at the end, which is read off the line: the plain regex takes quadratic time on a long run of blanks.
 */
class RestOfLine extends RegExp {
  private readonly head: RegExp;
  constructor(line: RegExp) {
    super(line);
    if (!line.source.startsWith('^') || !line.source.endsWith(TAIL)) throw new Error(`not a rest-of-line pattern: ${line.source}`);
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- the head of a pattern written in the calling module
    this.head = new RegExp(line.source.slice(0, -TAIL.length), line.flags);
  }

  override exec(text: string): RegExpExecArray | null {
    const start = this.head.exec(text);
    if (!start) return null;
    const rest = text.slice(start[0].length).trimEnd();
    // Nothing but separators and blanks after the head: which of them the capture takes is the regex's to say.
    if (rest === '') return super.exec(text);
    if (/[\r\n\u2028\u2029]/.test(rest)) return null;
    start.push(rest);
    start[0] = text;
    return start;
  }
}

export const restOfLine = (line: RegExp): RegExp => new RestOfLine(line);
