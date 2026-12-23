/**
 * Shared primitives for HTML-comment-delimited markdown fences.
 *
 * Two consumers today:
 *   - `src/core/takes-fence.ts` (v0.28+) — the `## Takes` fence.
 *   - `src/core/facts-fence.ts` (v0.32.2+) — the `## Facts` fence.
 *
 * Both fences share row-level shape (pipe-separated cells, strikethrough on
 * the claim for inactive rows, optional separator row, escape-on-write for
 * embedded pipes). Lifting these helpers out makes that contract a single
 * source of truth — so a fix to one fence's parsing semantics applies to
 * the other automatically.
 *
 * Behavior is byte-identical to the inlined versions that shipped in
 * takes-fence at v0.28 — this is a refactor, not a behavior change. The
 * takes-fence test suite is the regression gate.
 *
 * Future fences (hunches as a third category, anything else that needs
 * fenced markdown tables) should consume these helpers and add only the
 * domain-specific parser layer on top.
 */

/**
 * Match a markdown table row's cell-stripped content.
 *
 * Returns `null` when the line is not a table row (doesn't start with `|`
 * or has no second pipe). On a match, returns the cells with surrounding
 * whitespace trimmed, with the outer pipes already stripped.
 *
 * Escaped pipes (`\|`) stay inside their cell and are decoded back to `|`.
 * After cell boundaries are found, `<br>` (also `<br/>` and `<br />`, case
 * insensitive) decodes to `\n`; the writer stores a literal `<br>` as
 * `&#60;br>`, so it reads back as written. Other backslashes are preserved
 * verbatim.
 */
export function parseRowCells(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|') || !trimmed.includes('|', 1)) return null;
  const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let cell = '';
  for (let i = 0; i < inner.length; i++) {
    const char = inner[i];
    if (char === '\\' && inner[i + 1] === '|') {
      cell += '|';
      i += 1;
    } else if (char === '|') {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += char;
    }
  }
  cells.push(cell.trim());
  return cells.map(decodeFenceCell);
}

/**
 * The cell-content decoder `parseRowCells` applies after cell boundaries are
 * found: `<br>` (also `<br/>`, `<br />`, case insensitive) → `\n`, then one
 * level of the literal `<br>` and fence-marker encodings below is removed. Exported so a parser
 * that tracks offsets itself (`fence-repair/raw-rows.ts`) reads cells
 * byte-identically to `parseRowCells`.
 */
export function decodeFenceCell(cell: string): string {
  return readLineBreaks(cell).replace(ENCODED_BREAK_RE, (_m, amps: string, tag: string) => amps === '' ? `<${tag}` : `&${amps.slice('amp;'.length)}#60;${tag}`)
    .replace(ENCODED_MARKER_RE, (_m, amps: string, kind: string, edge: string) =>
    amps === '' ? `gbrain:${kind}:${edge}` : `gbrain&${amps.slice('amp;'.length)}#58;${kind}:${edge}`);
}

/** Every `<br>` as the line break it stands for. Before #13047 a claim's own `<br>` was stored bare, so this is also how such a row reads back. */
export function readLineBreaks(text: string): string {
  return text.replace(/<br\s*\/?>/gi, '\n');
}

/**
 * A claim's own `<br>` (#13047), which would read back as a line break. Its `<` is written as the HTML entity `&#60;`,
 * with the ampersand run one longer for text that already holds that form, as for the fence markers below, so every text
 * reads back as written.
 */
const BARE_OR_ENCODED_BREAK_RE = /(?:<|&((?:amp;)*)#60;)(br\s*\/?>)/gi;
const ENCODED_BREAK_RE = /&((?:amp;)*)#60;(br\s*\/?>)/gi;

/**
 * Fence-marker text inside a cell (#5395). A claim that quotes
 * `gbrain:facts:begin` outside code would otherwise be written as a live
 * marker inside the table: the fence scanner pairs with it, the row and
 * every row after it vanish with no warning, and the remote boundary cuts
 * the body at the section. The encoding lengthens the ampersand run in
 * front of `#58;` (`&#58;` is the HTML entity for `:`; GFM renders it as a
 * colon, and no marker regex matches it):
 *
 *   gbrain:facts:begin          → gbrain&#58;facts:begin
 *   gbrain&#58;facts:begin      → gbrain&amp;#58;facts:begin
 *   gbrain&amp;#58;facts:begin  → gbrain&amp;amp;#58;facts:begin
 *
 * Decoding removes exactly one level, so the codec is injective: a claim
 * that literally held `gbrain&#58;facts:begin` reads back as that literal,
 * never as a live marker. A `&#58;` not followed by `(facts|takes):(begin|end)`
 * is left alone in both directions, and the transcript renderer's
 * `gbrain\:facts:begin` form contains no bare marker and passes through.
 */
const BARE_OR_ENCODED_MARKER_RE = /gbrain(:|&(?:amp;)*#58;)(facts|takes):(begin|end)/g;
const ENCODED_MARKER_RE = /gbrain&((?:amp;)*)#58;(facts|takes):(begin|end)/g;

function encodeFenceMarkers(s: string): string {
  return s.replace(BARE_OR_ENCODED_MARKER_RE, (_m, mid: string, kind: string, edge: string) =>
    mid === ':' ? `gbrain&#58;${kind}:${edge}` : `gbrain&amp;${mid.slice(1)}${kind}:${edge}`);
}

/**
 * Markdown table separator detector. A row like `|---|---|---|` (or with
 * colons for alignment) returns true. Used to skip past the header
 * separator when iterating fence rows.
 */
export function isSeparatorRow(cells: string[]): boolean {
  return cells.every(c => /^[-:\s]+$/.test(c)) && cells.length > 0;
}

/**
 * The text between a fence's markers with each table row numbered in `rowNums` replaced by `replacement`, or removed
 * without one; every other line stays as it is. `numberAt` finds the row number's column from the header. Only for a
 * table whose parse has no warnings: its first table line is then the header, and each later one a row or a separator.
 */
export function editTableRows(inner: string, rowNums: ReadonlySet<number>, numberAt: (header: readonly string[]) => number,
  replacement?: (rowNum: number, columns: number) => string): string {
  const lines = inner.split('\n');
  let header: string[] | undefined;
  return lines.flatMap((line, i) => {
    const cells = parseRowCells(line);
    if (!cells || isSeparatorRow(cells)) return [line];
    if (!header) {
      header = cells;
      return [line];
    }
    const rowNum = parseInt(cells[numberAt(header)] ?? '', 10);
    if (!rowNums.has(rowNum)) return [line];
    if (replacement) return [replacement(rowNum, header.length) + (line.endsWith('\r') ? '\r' : '')];
    return i === lines.length - 1 ? [''] : [];
  }).join('\n');
}

/**
 * Detect strikethrough wrapping on a cell.
 *
 * `~~text~~` → `{ text: 'text', struck: true }`
 * `text`     → `{ text: 'text', struck: false }`
 *
 * Used by both fences to mark a row as inactive (takes: superseded /
 * retracted; facts: superseded / forgotten — the parser distinguishes
 * via the `context` cell at the domain layer, not here).
 */
export function stripStrikethrough(s: string): { text: string; struck: boolean } {
  // [\s\S] rather than `.`: cells may hold decoded newlines (<br>).
  const m = s.match(/^~~([\s\S]+?)~~$/);
  if (m) return { text: m[1].trim(), struck: true };
  return { text: s.replace(ENCODED_STRIKE_RE, (_m, space: string, amps: string, rest: string) => `${space}${amps === '' ? '~' : `&${amps.slice('amp;'.length)}#126;`}${rest}`), struck: false };
}

/** An active claim that itself starts and ends with `~~` (#13047), whose first `~` is stored as `&#126;` so the row does not read as struck. */
const BARE_OR_ENCODED_STRIKE_RE = /^(\s*)(?:~|&((?:amp;)*)#126;)(~[\s\S]+?~~\s*)$/;
const ENCODED_STRIKE_RE = /^(\s*)&((?:amp;)*)#126;(~[\s\S]+?~~\s*)$/;

/** The claim cell of a row: `escapeFenceCell`, struck when the row is inactive. `stripStrikethrough` reads it back. */
export function escapeClaimCell(claim: string, active = true): string {
  return escapeFenceCell(!active ? `~~${claim}~~` : claim.replace(BARE_OR_ENCODED_STRIKE_RE,
    (_m, space: string, amps: string | undefined, rest: string) => amps === undefined ? `${space}&#126;${rest}` : `${space}&amp;${amps}#126;${rest}`));
}

/**
 * Trim a cell's surrounding whitespace and collapse empty / whitespace-only
 * cells to `undefined`. The `''` → `undefined` mapping is what callers want
 * for optional string fields.
 */
export function parseStringCell(raw: string): string | undefined {
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

const PLAIN_NUMBER_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * A numeric cell that is a plain number and nothing else, or `undefined`.
 * `parseFloat` would read `0.7abc` as 0.7 and `50%` as 50 without a word.
 */
export function parsePlainNumberCell(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!PLAIN_NUMBER_RE.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Escape a value for safe placement inside a pipe-separated cell. Replaces
 * literal `|` with `\|`, a literal `<br>` with `&#60;br>` and line breaks
 * (`\r\n`, `\r`, `\n`) with `<br>` so each row stays on one physical line,
 * and encodes fence-marker text (see `encodeFenceMarkers`) so a quoted marker
 * never becomes a live one. `parseRowCells` decodes these after identifying
 * cell boundaries.
 */
export function escapeFenceCell(s: string): string {
  return encodeFenceMarkers(s.replace(/\|/g, '\\|').replace(BARE_OR_ENCODED_BREAK_RE, (_m, amps: string | undefined, tag: string) =>
    amps === undefined ? `&#60;${tag}` : `&amp;${amps}#60;${tag}`).replace(/\r\n?|\n/g, '<br>'));
}

/** The most claim forms one segment-text statement tests per row; a longer list runs in batches of this size. */
export const CLAIM_FORMS_BATCH = 512;

/** Each claim lowered, plain and as a facts-fence cell stores it (escapeClaimCell), deduplicated: the forms stored text holds it in. */
export function claimTextForms(claims: readonly string[]): string[] {
  return [...new Set(claims.flatMap(claim => [claim.toLowerCase(), escapeClaimCell(claim).toLowerCase()]).filter(Boolean))];
}

/**
 * A fence rewrite refused because the fence it starts from does not parse
 * cleanly. Every rewriter re-renders the rows the parser returned, so
 * rewriting such a fence would silently delete the rows the parser skipped.
 * The message names the fence only: parser warnings embed row text, so they
 * stay on `warnings` for the caller to locate, never in the message.
 */
export class FenceRewriteRefusal extends Error {
  constructor(readonly fence: 'facts' | 'takes', readonly warnings: readonly string[]) {
    super(`The ${fence} fence does not parse cleanly, so it was not rewritten; fix the fence first.`);
    this.name = 'FenceRewriteRefusal';
  }
}

/** Parse warning channels that make whole-fence re-rendering unsafe. */
export interface FenceParseWarnings {
  readonly warnings: readonly string[];
  readonly rewriteWarnings?: readonly string[];
}

/** All warnings (canonical parse defects plus lossy unpreserved content) that block whole-fence re-rendering. */
export function fenceRewriteWarnings(parsed: FenceParseWarnings): readonly string[] {
  if (!parsed.rewriteWarnings?.length) return parsed.warnings;
  if (!parsed.warnings.length) return parsed.rewriteWarnings;
  return [...parsed.warnings, ...parsed.rewriteWarnings];
}

/** Throw `FenceRewriteRefusal` when the parse a rewrite starts from has warnings or lossy unpreserved content. */
export function assertFenceRewritable(fence: 'facts' | 'takes', parsed: FenceParseWarnings): void {
  const problems = fenceRewriteWarnings(parsed);
  if (problems.length > 0) throw new FenceRewriteRefusal(fence, problems);
}
