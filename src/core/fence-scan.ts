/**
 * Linear (O(lines)) fenced-code-block scanner — the #2862 replacement for the
 * `marked.lexer` full-body walk in import-file.ts. marked's lexer is
 * quadratic on autolink/inline-dense text under bun (a single fence in a
 * 418KB autolink body cost ~50s of lexing; bigger bodies are an OOM class),
 * and fence extraction only ever consumed its top-level `code` tokens. The
 * scanner implements just the CommonMark fence grammar those tokens covered:
 *   - opener: up to 3 spaces of indent, then ``` or ~~~ (3+ chars) + info
 *     string. A backtick opener whose info string contains a backtick is
 *     inline code, not a fence (CommonMark).
 *   - closer: same fence char, at least as long as the opener, nothing but
 *     trailing whitespace. The OTHER fence char never closes it.
 *   - unclosed fence runs to EOF.
 *   - lang = first whitespace-delimited info-string word (```ts title=x → ts).
 *   - opener indentation is stripped from body lines (up to opener depth),
 *     matching CommonMark/marked.
 * Lines are split on /\r\n|\r|\n/ mirroring marked's CR/CRLF normalization.
 */

/**
 * Maximum code fences extracted from a single markdown page. Fence-bomb DOS
 * defense — a malicious markdown file with 10K ```ts blocks could generate
 * 10K chunks × embedding API calls. Override per-page via the
 * `GBRAIN_MAX_FENCES_PER_PAGE` env var if docs-heavy brains legitimately
 * exceed 100 fences on a single page.
 */
export const MAX_FENCES_PER_PAGE = Number.parseInt(
  process.env.GBRAIN_MAX_FENCES_PER_PAGE || '100',
  10,
);

/** A code fence found by the linear scanner: first info-string word + body. */
export interface ScannedFence {
  lang: string | undefined;
  text: string;
}

/** Scan `markdown` for fenced code blocks. Empty-bodied fences are dropped;
 *  collection stops (capped: true) once `maxFences` non-empty fences exist. */
export function scanFencedBlocks(
  markdown: string,
  maxFences: number = MAX_FENCES_PER_PAGE,
): { fences: ScannedFence[]; capped: boolean } {
  const lines = markdown.split(/\r\n|\r|\n/);
  const fences: ScannedFence[] = [];
  const OPEN_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
  let i = 0;
  while (i < lines.length) {
    const m = OPEN_RE.exec(lines[i]!);
    if (!m) {
      i++;
      continue;
    }
    const indent = m[1]!.length;
    const marker = m[2]!;
    const fenceChar = marker[0]!;
    const info = m[3]!.trim();
    if (fenceChar === '`' && info.includes('`')) {
      i++; // ```foo`bar``` is inline code, not a fence opener
      continue;
    }
    const bodyLines: string[] = [];
    let j = i + 1;
    let closed = false;
    for (; j < lines.length; j++) {
      const line = lines[j]!;
      const cm = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (cm && cm[1]![0] === fenceChar && cm[1]!.length >= marker.length) {
        closed = true;
        break;
      }
      // Strip up to the opener's indentation from body lines (CommonMark).
      if (indent > 0) {
        // CommonMark: strip up to the opener's indentation. `indent` is a
        // bounded number (0-3), so a plain count-and-slice replaces the
        // dynamic RegExp this used to build.
        let strip = 0;
        while (strip < indent && strip < line.length && line[strip] === ' ') strip++;
        bodyLines.push(line.slice(strip));
      } else {
        bodyLines.push(line);
      }
    }
    const text = bodyLines.join('\n');
    if (text.trim()) {
      if (fences.length >= maxFences) {
        return { fences, capped: true };
      }
      fences.push({ lang: info ? info.split(/\s+/)[0] : undefined, text });
    }
    i = closed ? j + 1 : j; // unclosed → j === lines.length → loop exits
  }
  return { fences, capped: false };
}

/**
 * Where markdown code sits in a body, for deciding whether facts/takes fence
 * marker text is live: closed fenced code blocks (same opener/closer grammar as
 * scanFencedBlocks above) and inline code spans that open and close on the
 * same line. A page that documents the marker syntax in a ```markdown example
 * or a `backtick` mention is quoting the marker, not writing a fence.
 *
 * Fenced blocks are found up front in one line walk. Inline spans are only
 * needed on the few lines that hold a marker, so codeEndAt computes them for
 * that line on demand (spans never cross lines, so the answer is the same as
 * computing every line) and keeps the last line's spans for the next query.
 *
 * The two kinds of code are not equally reliable. An inline span is decided
 * within its own line. Whether a fenced block is closed depends on pairing
 * fence lines across the whole body, so one stray ``` far away shifts every
 * pairing after it: a stray opener pairs with the NEXT block's opener, and a
 * real fence between them reads as "inside a closed block". So:
 *   - fenced blocks are trusted only when the pairing shows no sign of a
 *     stray: every opener closes, and no block holds a line that could open a
 *     block as long as its own (correct nesting uses a longer outer fence).
 *     Otherwise `fenced` is empty and every marker outside an inline span
 *     stays live, exactly as before;
 *   - the privacy boundary (protectedRegions) never trusts fenced blocks at
 *     all: a real fence wrapped in a balanced code block must still be hidden;
 *   - inline spans are same-line only (a multi-line span stays live);
 *   - indented code blocks are not recognised (a fence line is never indented
 *     by four spaces in writer output, and the lazy-continuation rules would
 *     make a guess here fail open).
 * Offsets index the string as given (CRLF / CR line endings are preserved).
 */
export interface MarkdownCodeMap {
  readonly body: string;
  /** Closed fenced code blocks, sorted and disjoint; empty when fence pairing is untrustworthy. */
  readonly fenced: Array<[number, number]>;
  /** Start of the first fenced code block that never closes (runs to EOF), or -1. */
  readonly unclosedAt: number;
  readonly hasCR: boolean;
  /** Inline spans of the line last queried by inlineCodeEndAt. */
  line: { start: number; end: number; spans: Array<[number, number]> } | null;
}

export function scanMarkdownCode(markdown: string): MarkdownCodeMap {
  const { fenced, unclosedAt, mispaired, hasCR } = walkMarkdownCode(markdown);
  return { body: markdown, fenced: mispaired || unclosedAt !== -1 ? [] : fenced, unclosedAt, hasCR, line: null };
}

/**
 * Whether scanMarkdownCode trusts this body's fenced blocks: every opener
 * closes and no block holds a line that could open a block as long as its own.
 */
export function markdownFenceTrusted(markdown: string): boolean {
  const { unclosedAt, mispaired } = walkMarkdownCode(markdown);
  return unclosedAt === -1 && !mispaired;
}

function walkMarkdownCode(markdown: string): { fenced: Array<[number, number]>; unclosedAt: number; mispaired: boolean; hasCR: boolean } {
  const fenced: Array<[number, number]> = [];
  const len = markdown.length;
  const hasCR = markdown.includes('\r');
  // Line ends are found with a cursor that only moves forward: a per-line
  // indexOf that runs to EOF on every line lacking the character is quadratic
  // on ordinary prose. CR handling is skipped when the body has none.
  const eol: EolCursor = { s: markdown, cr: hasCR ? -1 : Infinity };
  let mispaired = false;
  let start = 0;
  while (start <= len) {
    const end = lineEnd(eol, start);
    const next = lineNext(markdown, end);
    const open = fenceOpenerAt(markdown, start, end);
    if (open) {
      let s = next;
      let closedAt = -1;
      while (s <= len) {
        const e = lineEnd(eol, s);
        if (closesFence(markdown, s, e, open)) { closedAt = lineNext(markdown, e); break; }
        // A correctly nested example uses a longer outer fence, so an inner
        // line that could open a block as long as this one means the opener
        // is a stray that paired with the wrong line.
        if (!mispaired && opensFenceAsLong(markdown, s, e, open)) mispaired = true;
        s = lineNext(markdown, e);
      }
      if (closedAt !== -1) {
        fenced.push([start, Math.min(closedAt, len)]);
        start = closedAt;
        continue;
      }
      // Unclosed: this is the block every fence writer must stay above. No
      // block is trusted any more, so there is nothing left to pair.
      return { fenced, unclosedAt: start, mispaired, hasCR };
    }
    start = next;
  }
  return { fenced, unclosedAt: -1, mispaired, hasCR };
}

/**
 * End of the markdown code that contains offset `at` (a closed fenced block or
 * an inline span on at's line), or -1 when `at` is not inside code.
 */
export function codeEndAt(map: MarkdownCodeMap, at: number): number {
  const fencedEnd = insideRange(map.fenced, at);
  if (fencedEnd !== -1) return fencedEnd;
  return inlineCodeEndAt(map, at);
}

/** End of the same-line inline code span that contains `at`, or -1. */
export function inlineCodeEndAt(map: MarkdownCodeMap, at: number): number {
  const s = map.body;
  let line = map.line;
  if (!line || at < line.start || at > line.end) {
    // Bounds of at's line, scanning only that line (never toward EOF/BOF).
    let start = s.lastIndexOf('\n', at - 1) + 1;
    let end = s.indexOf('\n', at);
    if (end === -1) end = s.length;
    if (map.hasCR) {
      for (let k = start; k < at; k++) if (s[k] === '\r') start = k + 1;
      for (let k = at; k < end; k++) if (s[k] === '\r') { end = k; break; }
    }
    // Search inside the line only: an indexOf over the whole body would run to
    // the next backtick anywhere (EOF on backtick-free pages) for every query.
    const text = s.slice(start, end);
    const spans: Array<[number, number]> = [];
    if (text.includes('`')) {
      pushInlineCodeRanges(text, 0, text.length, spans);
      for (const span of spans) { span[0] += start; span[1] += start; }
    }
    line = map.line = { start, end, spans };
  }
  return insideRange(line.spans, at);
}

interface EolCursor { s: string; cr: number }

/** Offset of the line terminator (\n, \r\n or \r) of the line at `start`, or length. */
function lineEnd(c: EolCursor, start: number): number {
  const nlAt = c.s.indexOf('\n', start);
  const nl = nlAt === -1 ? c.s.length : nlAt;
  if (c.cr === Infinity) return nl;
  if (c.cr < start) {
    const at = c.s.indexOf('\r', start);
    c.cr = at === -1 ? Infinity : at;
  }
  return c.cr < nl ? c.cr : nl;
}

/** Start of the line after the terminator at `end` (length + 1 past the last line). */
function lineNext(s: string, end: number): number {
  if (end >= s.length) return s.length + 1;
  return s[end] === '\r' && s[end + 1] === '\n' ? end + 2 : end + 1;
}

// Fence lines are judged by comparing characters in place: slicing the line
// and running a regex costs more than the rest of the scan on code-heavy
// pages. The grammar is CommonMark's, as in scanFencedBlocks:
//   opener  ^ {0,3}(`{3,}|~{3,})(.*)$   a backtick info string holds no backtick
//   closer  ^ {0,3}(`{3,}|~{3,})[ \t]*$ same char, at least as long as the opener
// `(.*)$` rejects the line terminators `.` does not match (CR, U+2028, U+2029).

/** Offset of the fence char run after up to three spaces of indent, or -1. */
function fenceRunStart(s: string, start: number, end: number): number {
  let p = start;
  while (p < end && p - start < 3 && s[p] === ' ') p++;
  return p < end && (s[p] === '`' || s[p] === '~') ? p : -1;
}

/** The opener run (e.g. "```") when the line opens a fenced code block. */
export function fenceOpenerAt(s: string, start: number, end: number): string | null {
  const p = fenceRunStart(s, start, end);
  if (p === -1) return null;
  const c = s[p]!;
  let q = p;
  while (q < end && s[q] === c) q++;
  if (q - p < 3) return null;
  for (let k = q; k < end; k++) {
    const ch = s[k];
    if ((c === '`' && ch === '`') || ch === '\r' || ch === '\u2028' || ch === '\u2029') return null;
  }
  return s.slice(p, q);
}

function opensFenceAsLong(s: string, start: number, end: number, opener: string): boolean {
  const inner = fenceOpenerAt(s, start, end);
  return !!inner && inner[0] === opener[0] && inner.length >= opener.length;
}

export function closesFence(s: string, start: number, end: number, opener: string): boolean {
  const p = fenceRunStart(s, start, end);
  if (p === -1 || s[p] !== opener[0]) return false;
  let q = p;
  while (q < end && s[q] === opener[0]) q++;
  if (q - p < opener.length) return false;
  for (let k = q; k < end; k++) if (s[k] !== ' ' && s[k] !== '\t') return false;
  return true;
}

/**
 * Advance CommonMark code-fence state across one line (no trailing `\n`; optional `\r` stripped):
 * returns the next open fence run (`null` when outside) and whether this line opened or closed a fence.
 */
export function stepCodeFence(line: string, open: string | null): { open: string | null; isFenceLine: boolean } {
  const end = line.endsWith('\r') ? line.length - 1 : line.length;
  if (open !== null) {
    return closesFence(line, 0, end, open) ? { open: null, isFenceLine: true } : { open, isFenceLine: false };
  }
  const opened = fenceOpenerAt(line, 0, end);
  return opened !== null ? { open: opened, isFenceLine: true } : { open: null, isFenceLine: false };
}

function pushInlineCodeRanges(s: string, start: number, end: number, out: Array<[number, number]>): void {
  /** Start of the last run of each length on the line. */
  const lastRun = new Map<number, number>();
  for (let at = s.indexOf('`', start); at !== -1 && at < end; at = s.indexOf('`', at)) {
    const from = at;
    while (at < end && s[at] === '`') at++;
    lastRun.set(at - from, from);
  }
  let k = start;
  while (k < end) {
    k = s.indexOf('`', k);
    if (k === -1 || k >= end) return;
    let run = k;
    while (run < end && s[run] === '`') run++;
    const len = run - k;
    let escaped = 0;
    for (let b = k - 1; b >= start && s[b] === '\\'; b--) escaped++;
    if (escaped % 2 === 1 || lastRun.get(len)! < run) { k = run; continue; }
    let close = -1;
    for (let c = run; c < end;) {
      c = s.indexOf('`', c);
      if (c === -1 || c >= end) break;
      let r = c;
      while (r < end && s[r] === '`') r++;
      if (r - c === len) { close = c; break; }
      c = r;
    }
    if (close === -1) { k = run; continue; }
    out.push([k, close + len]);
    k = close + len;
  }
}

/** Same-line inline code spans of one line (no line terminator), as `inlineCodeEndAt` computes them. */
export function inlineCodeSpans(line: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  if (line.includes('`')) pushInlineCodeRanges(line, 0, line.length, spans);
  return spans;
}

function insideRange(ranges: Array<[number, number]>, at: number): number {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [s, e] = ranges[mid]!;
    if (at < s) hi = mid - 1;
    else if (at >= e) lo = mid + 1;
    else return e;
  }
  return -1;
}

/**
 * `body.indexOf(needle, fromIndex)`, skipping occurrences that start inside
 * markdown code (see scanMarkdownCode). The code scan only runs when the
 * needle is present at all, so marker-free pages pay one indexOf. Callers that
 * search one body repeatedly pass `code` (scanned once) to avoid rescans.
 */
export function indexOfOutsideCode(
  body: string,
  needle: string,
  fromIndex = 0,
  code?: MarkdownCodeMap,
): number {
  let at = body.indexOf(needle, fromIndex);
  if (at === -1) return -1;
  code ??= scanMarkdownCode(body);
  for (let skip = codeEndAt(code, at); skip !== -1; skip = codeEndAt(code, at)) {
    at = body.indexOf(needle, skip);
    if (at === -1) return -1;
  }
  return at;
}

/** How many times `needle` occurs in `body` outside markdown code: the count the fence readers see (indexOfOutsideCode). */
export function countOutsideCode(body: string, needle: string, code?: MarkdownCodeMap): number {
  let n = 0;
  if (!body.includes(needle)) return n;
  code ??= scanMarkdownCode(body);
  for (let at = indexOfOutsideCode(body, needle, 0, code); at !== -1; at = indexOfOutsideCode(body, needle, at + needle.length, code)) n++;
  return n;
}

export function repeatsOutsideCode(body: string, marker: string, code?: MarkdownCodeMap): boolean {
  if (!body.includes(marker)) return false;
  code ??= scanMarkdownCode(body);
  const first = indexOfOutsideCode(body, marker, 0, code);
  return first !== -1 && indexOfOutsideCode(body, marker, first + marker.length, code) !== -1;
}

/**
 * Offset where an unclosed fenced code block opens (it runs to EOF), or -1.
 * Fence writers insert a new fence above it so the fence is not rendered as
 * code — the same "place the fence where it is read" rule as the timeline
 * sentinel (#4756).
 */
export function unclosedCodeFenceStart(markdown: string): number {
  return scanMarkdownCode(markdown).unclosedAt;
}

/** A fence line: `run` times the character `mark`, `blank` when nothing but spaces and tabs follow, `deep` when it is indented by more than three spaces. */
export interface FenceLine { mark: number; run: number; blank: boolean; deep: boolean }

/**
 * Reads the fence line in one line given in pieces of any size, by the grammar of fenceOpenerAt and closesFence (a trailing CR is the line's
 * ending, any other CR makes it prose). Holds no text, so a line of any length costs the same memory.
 */
export class FenceLineReader {
  private phase: 'lead' | 'run' | 'rest' | 'prose' = 'lead';
  private spaces = 0;
  private deep = false;
  private mark = 0;
  private run = 0;
  private blank = true;
  private isAfterCr = false;

  get isProse(): boolean { return this.phase === 'prose'; }

  push(text: string, from = 0, to = text.length): void {
    for (let i = from; i < to && this.phase !== 'prose'; i++) this.step(text.charCodeAt(i));
  }

  /** The line's fence, or null; the reader is ready for the next line. */
  end(): FenceLine | null {
    const isFence = this.run >= 3 && this.phase !== 'prose';
    const fence = isFence ? { mark: this.mark, run: this.run, blank: this.blank, deep: this.deep } : null;
    this.phase = 'lead';
    this.spaces = this.run = 0;
    this.deep = this.isAfterCr = false;
    this.blank = true;
    return fence;
  }

  private step(c: number): void {
    if (this.phase === 'lead') {
      if (c === 96 || c === 126) {
        this.phase = 'run';
        this.mark = c;
        this.run = 1;
      } else if (c === 32) {
        if (++this.spaces > 3) this.deep = true;
      } else if ((c >= 9 && c <= 13) || (c >= 0xa0 && /\s/.test(String.fromCharCode(c)))) {
        this.deep = true;
      } else {
        this.phase = 'prose';
      }
      return;
    }
    if (this.phase === 'run') {
      if (c === this.mark) { this.run++; return; }
      if (this.run < 3) { this.phase = 'prose'; return; }
      this.phase = 'rest';
    }
    if (this.isAfterCr || c === 0x2028 || c === 0x2029 || (c === 96 && this.mark === 96)) this.phase = 'prose';
    else if (c === 13) this.isAfterCr = true;
    else if (c !== 32 && c !== 9) this.blank = false;
  }
}

const wholeLine = new FenceLineReader();

export function fenceLine(line: string): FenceLine | null {
  wholeLine.push(line);
  return wholeLine.end();
}

export interface FenceWalk { opener: FenceLine | null; mispaired: boolean }

/** Advance the fence pairing of MarkdownCodeMap by one line's fence; a line that could open a block as long as the open one is `mispaired`. */
export function stepFence(walk: FenceWalk, fence: FenceLine | null): void {
  if (!fence || fence.deep) return;
  const open = walk.opener;
  if (!open) walk.opener = fence;
  else if (fence.mark !== open.mark || fence.run < open.run) return;
  else if (fence.blank) walk.opener = null;
  else walk.mispaired = true;
}

/** Advance the fence pairing by one line (a trailing CR is its line ending). */
export function stepFenceWalk(walk: FenceWalk, line: string): void {
  stepFence(walk, fenceLine(line));
}

/**
 * Locate a begin/end marker pair outside markdown code with ONE code scan —
 * the paired form of indexOfOutsideCode that every fence reader and writer
 * uses. Same offsets as the two-call form: `endIdx` is searched from
 * `beginIdx + begin.length` even when `beginIdx` is -1.
 */
export function locateOutsideCode(
  body: string,
  begin: string,
  end: string,
  code?: MarkdownCodeMap,
): { beginIdx: number; endIdx: number } {
  if (!body.includes(begin) && !body.includes(end)) return { beginIdx: -1, endIdx: -1 };
  code ??= scanMarkdownCode(body);
  const beginIdx = indexOfOutsideCode(body, begin, 0, code);
  return { beginIdx, endIdx: indexOfOutsideCode(body, end, beginIdx + begin.length, code) };
}

/** A begin/end marker pair that delimits a protected fence. */
export interface FencePair {
  readonly begin: string;
  readonly end: string;
}

/** A protected fence found by protectedRegions: body.slice(start, end) spans begin..end markers. */
export interface ProtectedRegion {
  /** Index into the `pairs` argument. */
  readonly pair: number;
  readonly start: number;
  readonly end: number;
  /**
   * True when readers (parse, upsert) also see this fence. False when its begin
   * sits inside markdown code (an inline span or a closed fenced block): readers
   * treat it as an example and project nothing from it; only the privacy
   * boundary hides it.
   */
  readonly read: boolean;
}

/**
 * The privacy boundary's view of protected fences: what must never leave the
 * page (remote reads, chunks, synopses) and what a remote write must keep.
 *
 * It never hides less than the plain lexical scan: every marker token opens or
 * closes regions exactly as before, whether or not it sits in markdown code,
 * because a stray ``` elsewhere can make a real fence look like the inside of
 * a closed block (see MarkdownCodeMap). The one difference only hides more: a
 * region whose begin readers see runs past an end marker quoted in code to the
 * end readers pair with it, so rows between the two never leak. Every other
 * marker inside such a region still makes the tail ambiguous.
 *
 * `truncatedAt` is where an ambiguous tail starts (an unpaired begin, a second
 * begin, the wrong end): everything from there to EOF is protected. -1 when
 * every begin paired.
 */
export function protectedRegions(
  body: string,
  pairs: readonly FencePair[],
): { regions: ProtectedRegion[]; truncatedAt: number } {
  const regions: ProtectedRegion[] = [];
  const markers = pairs.flatMap(p => [p.begin, p.end]);
  // The code scan runs only once a marker exists at all.
  let code: MarkdownCodeMap | undefined;
  let open: { pair: number; start: number; read: boolean } | null = null;
  // Each marker occurrence is visited once, in body order (literal search, no
  // regex). `next[i]` caches marker i's next occurrence, so each marker's
  // indexOf only moves forward and the whole scan stays linear in the body.
  const next = markers.map(m => body.indexOf(m));
  for (let from = 0; ;) {
    let at = -1;
    let token = '';
    for (let i = 0; i < markers.length; i++) {
      if (next[i] !== -1 && next[i]! < from) next[i] = body.indexOf(markers[i]!, from);
      const hit = next[i]!;
      if (hit !== -1 && (at === -1 || hit < at || (hit === at && markers[i]!.length > token.length))) { at = hit; token = markers[i]!; }
    }
    if (at === -1) break;
    from = at + token.length;
    code ??= scanMarkdownCode(body);
    const read = codeEndAt(code, at) === -1;
    if (!open) {
      const pair = pairs.findIndex(p => p.begin === token);
      if (pair !== -1) open = { pair, start: at, read };
      continue;
    }
    const isEnd = token === pairs[open.pair]!.end;
    // A reader-visible fence runs to its reader-visible end.
    if (open.read && !read && isEnd) continue;
    if (!isEnd) return { regions, truncatedAt: open.start };
    regions.push({ pair: open.pair, start: open.start, end: at + token.length, read: open.read });
    open = null;
  }
  return { regions, truncatedAt: open ? open.start : -1 };
}
