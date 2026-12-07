/**
 * Pure TypeScript single-AST query operator parser and negative filter
 * (sb2-09 Part 1 PR 2, GST-5482).
 *
 * One lexical parser drives every search surface (`search`, `query`, `recall`,
 * `hybridSearch`, `term-evidence`, `filter-hint`):
 *   1. NFKC + curly-quote normalization (full-width CJK `－` / `＂` -> `-` / `"`,
 *      macOS/iOS `“ ”` -> `"`; en/em dashes `–` / `—` stay literal).
 *   2. Outside-quote tokenizer separating positive AST branches (split on `OR`),
 *      `-term` (starting with `\p{L}` or `_`), `-"phrase"`, and `path:`/`-path:`.
 *   3. Explicitly preserves literals (`-5`, `-3.14`, `-20%`, `--flag`, `-#tag`,
 *      `-@handle`, lone `-`, `---`, `-(...)`, interior hyphens, quoted text,
 *      URLs, YAML `path: /usr`, `PYTHONPATH:`, `file:`).
 *   4. Compiles `compiledWebsearchQuery` from the AST: quotes leading-dash
 *      literals so PG/Rust `websearch_to_tsquery` never negates them, distributes
 *      exclusions across every `OR` branch, guards stopword-only branches against
 *      bare `!'term'` full-corpus matches, and keeps CJK tokens out of English FTS.
 *   5. O(N) non-regex `matchesNegativeFilter` with Unicode word boundaries for
 *      non-CJK terms, substring matching for CJK, and whitespace-folded phrases,
 *      strictly over authored text (never synthetic labels, slugs, or cross-field).
 */
import { hasCJK } from '../cjk.ts';
import { getFtsLanguage } from '../fts-language.ts';
import type { SearchResult } from '../types.ts';

export const MAX_PATH_GLOBS = 8;
export const MAX_NEGATIVE_FILTERS = 16;
export const MAX_PATH_GLOB_CHARS = 256;
export const MAX_NEGATIVE_CHARS = 128;
export const MAX_WILDCARDS_PER_GLOB = 8;

const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const NEG_TERM_START_RE = /^[\p{L}_]/u;
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const TRAILING_PUNCT_RE = /[,;:!?.。，、？！；：]+$/u;
const PURE_DASH_RE = /^-+$/;

// PostgreSQL `english` stopwords used solely to guard stopword-only branches
// from compiling to bare `!'term'` in `websearch_to_tsquery('english', ...)`.
const PG_ENGLISH_STOPWORDS: ReadonlySet<string> = new Set((
  'i me my myself we our ours ourselves you your yours yourself yourselves he him his himself ' +
  'she her hers herself it its itself they them their theirs themselves what which who whom whose ' +
  'this that these those am is are was were be been being have has had having do does did doing ' +
  'a an the and but if or because as until while of at by for with about against between into ' +
  'through during before after above below to from up down in out on off over under again further ' +
  'then once here there when where why how all any both each few more most other some such no nor ' +
  'not only own same so than too very s t can will just don should now'
).split(' '));

export type QueryPositiveNode =
  | { kind: 'term'; text: string; needsQuoteInWebsearch: boolean; pureDashRun: boolean }
  | { kind: 'phrase'; text: string };

export type QueryOperatorRefusal =
  | {
      kind: 'path_operator_unsupported';
      includePaths: string[];
      excludePaths: string[];
      firstPattern: string;
      message: string;
      suggestion: string;
    }
  | {
      kind: 'operator_only';
      message: string;
      suggestion: string;
      firstPathPattern?: string;
    }
  | {
      kind: 'too_many_negatives' | 'negative_too_long' | 'too_many_path_globs' | 'path_glob_too_long' | 'too_many_wildcards' | 'empty_path_glob';
      message: string;
      suggestion: string;
    };

export interface QueryOperatorNotice {
  code: 'query_operators_normalized';
  kind: 'info';
  why: string;
}

export interface QueryOperatorsMeta {
  clean_query: string;
  exclude_terms?: string[];
  exclude_phrases?: string[];
  include_paths?: string[];
  exclude_paths?: string[];
}

export interface ParsedQueryOperators {
  raw: string;
  normalized: string;
  alternatives: QueryPositiveNode[][];
  cleanQuery: string;
  compiledWebsearchQuery: string;
  compiledOrFallbackQuery: string | null;
  excludeTerms: string[];
  excludePhrases: string[];
  includePaths: string[];
  excludePaths: string[];
  hasOperators: boolean;
  hasExclusions: boolean;
  hasCjkExclusions: boolean;
  notices: QueryOperatorNotice[];
  refusal?: QueryOperatorRefusal;
}

export interface ParseQueryOperatorsOpts {
  /** Wave 1 defaults to false (refuses path:/-path: with find_pages pointer). */
  allowPathGlobs?: boolean;
}

/** Normalize full-width NFKC operators and smart double quotes while keeping en/em dashes literal. */
export function normalizeOperatorQuery(raw: string): string {
  return raw.normalize('NFKC').replace(/[\u201C\u201D]/g, '"');
}

function normalizePathGlob(rawGlob: string): string {
  const trimmed = rawGlob.trim();
  if (!trimmed) return '';
  if (/[*?]/.test(trimmed)) return trimmed;
  return trimmed.endsWith('/') ? `${trimmed}*` : `${trimmed}/*`;
}

function countWildcards(glob: string): number {
  let count = 0;
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*' || ch === '?') count++;
  }
  return count;
}

function readQuoted(norm: string, startQuoteIdx: number): { text: string; nextIdx: number } {
  const close = norm.indexOf('"', startQuoteIdx + 1);
  if (close === -1) {
    return { text: norm.slice(startQuoteIdx + 1), nextIdx: norm.length };
  }
  return { text: norm.slice(startQuoteIdx + 1, close), nextIdx: close + 1 };
}

function readContiguous(norm: string, start: number): { text: string; nextIdx: number } {
  let i = start;
  while (i < norm.length && !/\s/.test(norm[i]!)) i++;
  return { text: norm.slice(start, i), nextIdx: i };
}

function tryReadPathOperator(norm: string, start: number): {
  negated: boolean;
  rawGlob: string;
  nextIdx: number;
} | null {
  let idx = start;
  let negated = false;
  if (norm[idx] === '-') {
    negated = true;
    idx++;
  }
  const prefix = norm.slice(idx, idx + 5).toLowerCase();
  if (prefix !== 'path:') return null;
  const afterColon = idx + 5;
  if (afterColon >= norm.length || /\s/.test(norm[afterColon]!)) return null;
  if (norm[afterColon] === '"') {
    const { text, nextIdx } = readQuoted(norm, afterColon);
    return { negated, rawGlob: text, nextIdx };
  }
  const { text, nextIdx } = readContiguous(norm, afterColon);
  return { negated, rawGlob: text, nextIdx };
}

function isEnglishFts(): boolean {
  return getFtsLanguage() === 'english';
}

function textHasNonStopwordLexeme(text: string): boolean {
  if (CJK_CHAR_RE.test(text)) return true;
  const english = isEnglishFts();
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  if (!tokens || tokens.length === 0) return false;
  if (!english) return true;
  return tokens.some(t => !PG_ENGLISH_STOPWORDS.has(t));
}

function branchHasNonStopword(branch: readonly QueryPositiveNode[]): boolean {
  return branch.some(n => (n.kind === 'phrase' ? textHasNonStopwordLexeme(n.text) : !n.pureDashRun && textHasNonStopwordLexeme(n.text)));
}

function renderPositiveNodeForClean(node: QueryPositiveNode): string {
  return node.kind === 'phrase' ? `"${node.text}"` : node.text;
}

function renderPositiveNodeForWebsearch(node: QueryPositiveNode): string | null {
  if (node.kind === 'phrase') return `"${node.text}"`;
  if (node.pureDashRun) return null;
  if (node.needsQuoteInWebsearch) {
    const safe = node.text.replace(/"/g, ' ').trim();
    return safe ? `"${safe}"` : null;
  }
  return node.text;
}

function formatExclusionTokenForWebsearch(term: string): string {
  const safe = term.replace(/"/g, '');
  if (!safe) return '';
  // Quote hyphenated or dotted exclusion terms only when needed? No: PG parses
  // -foo-bar as !('foo-bar' <-> 'foo' <-> 'bar') and -"a b" as !('a' <-> 'b').
  return `-${safe}`;
}

function formatExclusionPhraseForWebsearch(phrase: string): string {
  const safe = phrase.replace(/"/g, ' ').replace(/\s+/g, ' ').trim();
  return safe ? `-"${safe}"` : '';
}

function websearchExclusionTokens(excludeTerms: readonly string[], excludePhrases: readonly string[]): string[] {
  const out: string[] = [];
  for (const t of excludeTerms) {
    if (CJK_CHAR_RE.test(t)) continue;
    const f = formatExclusionTokenForWebsearch(t);
    if (f) out.push(f);
  }
  for (const p of excludePhrases) {
    if (CJK_CHAR_RE.test(p)) continue;
    const f = formatExclusionPhraseForWebsearch(p);
    if (f) out.push(f);
  }
  return out;
}

function buildCompiledWebsearch(
  alternatives: readonly QueryPositiveNode[][],
  cleanQuery: string,
  normalized: string,
  hasOperators: boolean,
  hadLeadingDashLiteral: boolean,
  excludeTerms: readonly string[],
  excludePhrases: readonly string[],
): string {
  if (!cleanQuery) return '';
  if (!hasOperators && !hadLeadingDashLiteral) return normalized.trim();
  const renderedBranches = alternatives
    .map(b => b.map(renderPositiveNodeForWebsearch).filter((s): s is string => s !== null && s.length > 0))
    .filter(b => b.length > 0);
  if (renderedBranches.length === 0) return cleanQuery;

  // Never emit websearch -term operators when the positive query is CJK (engines
  // dispatch CJK queries to LIKE and would treat -term as a required literal).
  if (hasCJK(cleanQuery)) {
    return renderedBranches.map(b => b.join(' ')).join(' OR ');
  }

  const exclTokens = websearchExclusionTokens(excludeTerms, excludePhrases);
  if (exclTokens.length === 0) {
    return renderedBranches.map(b => b.join(' ')).join(' OR ');
  }

  const exclSuffix = exclTokens.join(' ');
  const nonStopBranches: string[] = [];
  for (let i = 0; i < alternatives.length; i++) {
    const branch = alternatives[i]!;
    if (!branchHasNonStopword(branch)) continue;
    const parts = branch.map(renderPositiveNodeForWebsearch).filter((s): s is string => s !== null && s.length > 0);
    if (parts.length > 0) nonStopBranches.push(`${parts.join(' ')} ${exclSuffix}`);
  }
  if (nonStopBranches.length === 0) {
    // Every positive branch is stopword-only (e.g. "the -oauth"): omit exclusions
    // from websearch_to_tsquery so PG returns empty tsquery instead of !'oauth'.
    return renderedBranches.map(b => b.join(' ')).join(' OR ');
  }
  return nonStopBranches.join(' OR ');
}

function buildCompiledOrFallback(
  alternatives: readonly QueryPositiveNode[][],
  cleanQuery: string,
  excludeTerms: readonly string[],
  excludePhrases: readonly string[],
): string | null {
  if (excludeTerms.length === 0 && excludePhrases.length === 0) return null;
  if (!cleanQuery || hasCJK(cleanQuery)) return null;
  // Already has explicit OR or a quoted phrase -> never relax.
  if (alternatives.length !== 1) return null;
  const branch = alternatives[0]!;
  if (branch.some(n => n.kind === 'phrase')) return null;

  const exclTokens = websearchExclusionTokens(excludeTerms, excludePhrases);
  const exclSuffix = exclTokens.join(' ');
  const seen = new Set<string>();
  const positiveTokens: string[] = [];
  const english = isEnglishFts();

  for (const node of branch) {
    if (node.kind !== 'term' || node.pureDashRun) continue;
    if (node.needsQuoteInWebsearch) {
      const rendered = renderPositiveNodeForWebsearch(node);
      if (!rendered || !textHasNonStopwordLexeme(node.text)) continue;
      const k = rendered.toLowerCase();
      if (!seen.has(k)) { seen.add(k); positiveTokens.push(rendered); }
      continue;
    }
    const pieces = node.text.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    for (const p of pieces) {
      const low = p.toLowerCase();
      if (low === 'or' || low === 'and') continue;
      if (english && PG_ENGLISH_STOPWORDS.has(low)) continue;
      if (!seen.has(low)) { seen.add(low); positiveTokens.push(p); }
    }
  }
  if (positiveTokens.length < 2) return null;
  return exclSuffix
    ? positiveTokens.map(t => `${t} ${exclSuffix}`).join(' OR ')
    : positiveTokens.join(' OR ');
}

function validateOperatorBounds(
  excludeTerms: readonly string[],
  excludePhrases: readonly string[],
  includePaths: readonly string[],
  excludePaths: readonly string[],
  rawPathGlobs: readonly string[],
  hadEmptyPathGlob: boolean,
): QueryOperatorRefusal | undefined {
  if (hadEmptyPathGlob) {
    return {
      kind: 'empty_path_glob',
      message: 'path: operator requires a non-empty folder or glob pattern (e.g. path:docs/*).',
      suggestion: 'Pass a non-empty path pattern or remove the empty path: token.',
    };
  }
  const negCount = excludeTerms.length + excludePhrases.length;
  if (negCount > MAX_NEGATIVE_FILTERS) {
    return {
      kind: 'too_many_negatives',
      message: `Query has ${negCount} exclusions; the limit is ${MAX_NEGATIVE_FILTERS}.`,
      suggestion: `Keep at most ${MAX_NEGATIVE_FILTERS} -term / -"phrase" exclusions in one query.`,
    };
  }
  for (const item of [...excludeTerms, ...excludePhrases]) {
    if (item.length > MAX_NEGATIVE_CHARS) {
      return {
        kind: 'negative_too_long',
        message: `An exclusion filter is ${item.length} characters; the limit is ${MAX_NEGATIVE_CHARS}.`,
        suggestion: `Shorten each -term / -"phrase" exclusion to at most ${MAX_NEGATIVE_CHARS} characters.`,
      };
    }
  }
  const pathCount = includePaths.length + excludePaths.length;
  if (pathCount > MAX_PATH_GLOBS) {
    return {
      kind: 'too_many_path_globs',
      message: `Query has ${pathCount} path: filters; the limit is ${MAX_PATH_GLOBS}.`,
      suggestion: `Keep at most ${MAX_PATH_GLOBS} path: / -path: filters in one query.`,
    };
  }
  for (const g of rawPathGlobs) {
    if (g.length > MAX_PATH_GLOB_CHARS) {
      return {
        kind: 'path_glob_too_long',
        message: `A path: glob is ${g.length} characters; the limit is ${MAX_PATH_GLOB_CHARS}.`,
        suggestion: `Shorten each path: glob to at most ${MAX_PATH_GLOB_CHARS} characters.`,
      };
    }
    const wc = countWildcards(g);
    if (wc > MAX_WILDCARDS_PER_GLOB) {
      return {
        kind: 'too_many_wildcards',
        message: `A path: glob has ${wc} wildcards (* or ?); the limit is ${MAX_WILDCARDS_PER_GLOB}.`,
        suggestion: `Use at most ${MAX_WILDCARDS_PER_GLOB} wildcards per path: glob.`,
      };
    }
  }
  return undefined;
}

/**
 * Single-AST operator parser. Never throws — returns any refusal in `.refusal`
 * so pure/library callers can inspect it and op handlers can throw typed
 * `OperationError('invalid_params', ...)` with surface-appropriate `readFix`.
 */
export function parseQueryOperators(raw: string, opts?: ParseQueryOperatorsOpts): ParsedQueryOperators {
  const allowPathGlobs = opts?.allowPathGlobs === true;
  const normalized = normalizeOperatorQuery(raw);

  const branches: QueryPositiveNode[][] = [[]];
  let current = branches[0]!;
  let branchHadOperator = false;
  let hadDegenerateOrBranch = false;
  let hadExplicitOr = false;
  let hadLeadingDashLiteral = false;
  let hadEmptyPathGlob = false;

  const excludeTerms: string[] = [];
  const excludePhrases: string[] = [];
  const includePaths: string[] = [];
  const excludePaths: string[] = [];
  const rawPathGlobs: string[] = [];
  const seenNegTerms = new Set<string>();
  const seenNegPhrases = new Set<string>();
  const seenIncPaths = new Set<string>();
  const seenExcPaths = new Set<string>();

  let i = 0;
  const n = normalized.length;
  while (i < n) {
    while (i < n && /\s/.test(normalized[i]!)) i++;
    if (i >= n) break;

    // Case A: quoted positive phrase "..."
    if (normalized[i] === '"') {
      const { text, nextIdx } = readQuoted(normalized, i);
      i = nextIdx;
      if (text.trim().length > 0) current.push({ kind: 'phrase', text });
      continue;
    }

    // Case B: negative quoted phrase -"..."
    if (normalized[i] === '-' && normalized[i + 1] === '"') {
      const { text, nextIdx } = readQuoted(normalized, i + 1);
      i = nextIdx;
      const cleaned = text.replace(/\s+/g, ' ').trim();
      if (cleaned.length > 0) {
        branchHadOperator = true;
        const key = cleaned.toLowerCase();
        if (!seenNegPhrases.has(key)) {
          seenNegPhrases.add(key);
          excludePhrases.push(cleaned);
        }
      }
      continue;
    }

    // Case C: path:<glob> / -path:<glob>
    const pathHit = tryReadPathOperator(normalized, i);
    if (pathHit) {
      i = pathHit.nextIdx;
      branchHadOperator = true;
      const glob = normalizePathGlob(pathHit.rawGlob);
      if (!glob) {
        hadEmptyPathGlob = true;
      } else {
        rawPathGlobs.push(glob);
        const key = glob.toLowerCase();
        if (pathHit.negated) {
          if (!seenExcPaths.has(key)) { seenExcPaths.add(key); excludePaths.push(glob); }
        } else {
          if (!seenIncPaths.has(key)) { seenIncPaths.add(key); includePaths.push(glob); }
        }
      }
      continue;
    }

    // Contiguous unquoted token
    const { text: tok, nextIdx } = readContiguous(normalized, i);
    i = nextIdx;

    // Case D: boolean OR separator (outside quotes)
    if (tok.length === 2 && (tok === 'OR' || tok === 'or' || tok === 'Or' || tok === 'oR')) {
      hadExplicitOr = true;
      if (current.length === 0 && branchHadOperator) hadDegenerateOrBranch = true;
      current = [];
      branches.push(current);
      branchHadOperator = false;
      continue;
    }

    // Case E: -<term> exclusion iff <term> starts with Unicode letter or '_'
    if (tok.startsWith('-')) {
      const rawRest = tok.slice(1);
      if (NEG_TERM_START_RE.test(rawRest)) {
        const stripped = rawRest.replace(TRAILING_PUNCT_RE, '');
        const term = stripped.length > 0 ? stripped : rawRest;
        branchHadOperator = true;
        const key = term.toLowerCase();
        if (!seenNegTerms.has(key)) {
          seenNegTerms.add(key);
          excludeTerms.push(term);
        }
        continue;
      }
      // Explicitly literal leading-dash token (-5, --flag, -#tag, -@handle, lone -, ---, -(beta))
      hadLeadingDashLiteral = true;
      current.push({
        kind: 'term',
        text: tok,
        needsQuoteInWebsearch: true,
        pureDashRun: PURE_DASH_RE.test(tok),
      });
      continue;
    }

    // Case F: positive literal term
    current.push({ kind: 'term', text: tok, needsQuoteInWebsearch: false, pureDashRun: false });
  }

  if (hadExplicitOr && current.length === 0 && branchHadOperator) {
    hadDegenerateOrBranch = true;
  }

  const hasExclusions = excludeTerms.length > 0 || excludePhrases.length > 0;
  const hasPaths = includePaths.length > 0 || excludePaths.length > 0 || hadEmptyPathGlob;
  const hasOperators = hasExclusions || hasPaths;
  const hasCjkExclusions = excludeTerms.some(t => CJK_CHAR_RE.test(t)) || excludePhrases.some(p => CJK_CHAR_RE.test(p));

  const alternatives = branches.filter(b => b.length > 0);
  const cleanQuery = !hasOperators
    ? normalized.trim()
    : alternatives.map(b => b.map(renderPositiveNodeForClean).join(' ')).join(' OR ').trim();

  const compiledWebsearchQuery = buildCompiledWebsearch(
    alternatives,
    cleanQuery,
    normalized,
    hasOperators,
    hadLeadingDashLiteral,
    excludeTerms,
    excludePhrases,
  );
  const compiledOrFallbackQuery = buildCompiledOrFallback(alternatives, cleanQuery, excludeTerms, excludePhrases);

  const notices: QueryOperatorNotice[] = [];
  if (hasExclusions && hadDegenerateOrBranch && cleanQuery.length > 0) {
    notices.push({
      code: 'query_operators_normalized',
      kind: 'info',
      why: `Normalized degenerate OR branch with exclusion to '${compiledWebsearchQuery}'.`,
    });
  }

  let refusal = validateOperatorBounds(excludeTerms, excludePhrases, includePaths, excludePaths, rawPathGlobs, hadEmptyPathGlob);

  if (!refusal && hasPaths && !allowPathGlobs) {
    const firstPattern = includePaths[0] ?? excludePaths[0] ?? '*';
    refusal = {
      kind: 'path_operator_unsupported',
      includePaths,
      excludePaths,
      firstPattern,
      message: `Inline path:/-path: folder filters are not yet supported in search/query/recall (found ${[...includePaths.map(p => `path:${p}`), ...excludePaths.map(p => `-path:${p}`)].join(', ')}).`,
      suggestion: `Use find_pages (CLI: gbrain find "${firstPattern}") to list pages by path or folder, or remove path: from the query.`,
    };
  }

  if (!refusal && hasOperators && cleanQuery.length === 0) {
    refusal = {
      kind: 'operator_only',
      message: 'Query contains only operators with no positive search terms.',
      suggestion: includePaths.length > 0
        ? `Use find_pages (CLI: gbrain find "${includePaths[0]}") to list pages by path, or add a positive search term.`
        : 'Add at least one positive search term before exclusions (e.g. "auth -oauth").',
      ...(includePaths[0] ? { firstPathPattern: includePaths[0] } : {}),
    };
  }

  return {
    raw,
    normalized,
    alternatives,
    cleanQuery,
    compiledWebsearchQuery,
    compiledOrFallbackQuery,
    excludeTerms,
    excludePhrases,
    includePaths,
    excludePaths,
    hasOperators,
    hasExclusions,
    hasCjkExclusions,
    notices,
    ...(refusal ? { refusal } : {}),
  };
}

/** Compile an expanded query variant (from expandQuery) with the original request's non-CJK exclusions. */
export function compileVariantWebsearchQuery(variant: string, ops: ParsedQueryOperators): string {
  if (!ops.hasExclusions) return variant;
  const trimmed = variant.trim();
  if (!trimmed || hasCJK(trimmed)) return trimmed;
  const exclTokens = websearchExclusionTokens(ops.excludeTerms, ops.excludePhrases);
  if (exclTokens.length === 0) return trimmed;
  const parsed = parseQueryOperators(trimmed, { allowPathGlobs: true });
  const nonStop = parsed.alternatives.filter(branchHasNonStopword);
  if (nonStop.length === 0) return trimmed;
  const exclSuffix = exclTokens.join(' ');
  return nonStop
    .map(b => b.map(renderPositiveNodeForWebsearch).filter((s): s is string => s !== null && s.length > 0).join(' '))
    .filter(Boolean)
    .map(b => `${b} ${exclSuffix}`)
    .join(' OR ');
}

/** Compile a whole-query entity alias OR query (match: "keyword") preserving exclusions on every branch. */
export function compileAliasOrWebsearchQuery(aliases: readonly string[], ops: ParsedQueryOperators): string {
  const phrased = aliases.map(n => `"${n.replace(/"/g, ' ').trim()}"`).filter(s => s !== '""');
  if (!ops.hasExclusions || phrased.some(hasCJK)) return phrased.join(' OR ');
  const exclTokens = websearchExclusionTokens(ops.excludeTerms, ops.excludePhrases);
  if (exclTokens.length === 0) return phrased.join(' OR ');
  const exclSuffix = exclTokens.join(' ');
  return phrased.map(p => `${p} ${exclSuffix}`).join(' OR ');
}

function isWordCharAt(str: string, idx: number): boolean {
  if (idx < 0 || idx >= str.length) return false;
  const cp = str.codePointAt(idx);
  return cp !== undefined && WORD_CHAR_RE.test(String.fromCodePoint(cp));
}

function isWordCharBefore(str: string, idx: number): boolean {
  if (idx <= 0) return false;
  let pos = idx - 1;
  const low = str.charCodeAt(pos);
  if (low >= 0xdc00 && low <= 0xdfff && pos > 0) {
    const high = str.charCodeAt(pos - 1);
    if (high >= 0xd800 && high <= 0xdbff) pos--;
  }
  return isWordCharAt(str, pos);
}

function firstCharIsNonCjkWord(str: string): boolean {
  const cp = str.codePointAt(0);
  if (cp === undefined) return false;
  const ch = String.fromCodePoint(cp);
  return WORD_CHAR_RE.test(ch) && !CJK_CHAR_RE.test(ch);
}

function lastCharIsNonCjkWord(str: string): boolean {
  if (str.length === 0) return false;
  let pos = str.length - 1;
  const low = str.charCodeAt(pos);
  if (low >= 0xdc00 && low <= 0xdfff && pos > 0) {
    const high = str.charCodeAt(pos - 1);
    if (high >= 0xd800 && high <= 0xdbff) pos--;
  }
  const cp = str.codePointAt(pos);
  if (cp === undefined) return false;
  const ch = String.fromCodePoint(cp);
  return WORD_CHAR_RE.test(ch) && !CJK_CHAR_RE.test(ch);
}

function containsWordBounded(hay: string, needle: string, checkLeft: boolean, checkRight: boolean): boolean {
  if (!needle) return false;
  let idx = hay.indexOf(needle, 0);
  while (idx !== -1) {
    const leftOk = !checkLeft || !isWordCharBefore(hay, idx);
    const rightOk = !checkRight || !isWordCharAt(hay, idx + needle.length);
    if (leftOk && rightOk) return true;
    idx = hay.indexOf(needle, idx + 1);
  }
  return false;
}

/**
 * O(N) non-regex negative matcher: returns `true` when `text` matches any
 * exclusion in `ops` (meaning the item SHOULD BE EXCLUDED).
 * - Non-CJK terms: NFKC + case-folded with Unicode word boundaries `(?<![\p{L}\p{N}])t(?![\p{L}\p{N}])`.
 * - CJK terms: NFKC + case-folded substring.
 * - Phrases: whitespace-folded NFKC + case-folded match (word-bounded on non-CJK edges).
 */
export function matchesNegativeFilter(text: string, ops: ParsedQueryOperators): boolean {
  if (!ops.hasExclusions || !text) return false;
  const hay = text.normalize('NFKC').toLowerCase();

  for (const rawTerm of ops.excludeTerms) {
    const term = rawTerm.normalize('NFKC').toLowerCase();
    if (!term) continue;
    if (CJK_CHAR_RE.test(term)) {
      if (hay.includes(term)) return true;
    } else if (containsWordBounded(hay, term, true, true)) {
      return true;
    }
  }

  if (ops.excludePhrases.length > 0) {
    const hayFolded = hay.replace(/\s+/g, ' ');
    for (const rawPhrase of ops.excludePhrases) {
      const phrase = rawPhrase.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
      if (!phrase) continue;
      const leftBound = firstCharIsNonCjkWord(phrase);
      const rightBound = lastCharIsNonCjkWord(phrase);
      if (!leftBound && !rightBound) {
        if (hayFolded.includes(phrase)) return true;
      } else if (containsWordBounded(hayFolded, phrase, leftBound, rightBound)) {
        return true;
      }
    }
  }

  return false;
}

/** Linear-time removal of synthetic snippet truncation suffix (`… [truncated N chars — ...]`). */
function stripSyntheticSnippetSuffix(text: string): string {
  const idx = text.lastIndexOf('… [truncated ');
  if (idx < 0) return text;
  const tail = text.slice(idx);
  if (/^… \[truncated \d+ chars — [^\]\n]+\]$/.test(tail)) return text.slice(0, idx);
  const cut = tail.endsWith('\n\n[…]') ? tail.slice(0, -5) : tail.endsWith('[…]') ? tail.slice(0, -3) : '';
  if (cut && !cut.includes('\n') && /^… \[truncated \d+ chars — /.test(cut)) return text.slice(0, idx);
  return text;
}

type FilterableRow = Pick<Partial<SearchResult>, 'slug' | 'result_type' | 'title' | 'source_subject' | 'chunk_text' | 'evidence_omitted'>;

/**
 * Authored-text-only negative check for a SearchResult row: checks `title`,
 * `source_subject`, and `chunk_text` separately (never bridging fields, never
 * checking slugs or synthetic labels). Fact rows (`result_type === 'fact'`) are
 * filtered on raw authored `c.fact` inside `facts-arm.ts` before wrapping.
 */
export function rowMatchesNegativeFilter(row: FilterableRow, ops: ParsedQueryOperators): boolean {
  if (!ops.hasExclusions) return false;
  if (row.result_type === 'fact') return false;
  if (row.title && matchesNegativeFilter(row.title, ops)) return true;
  if (row.source_subject && matchesNegativeFilter(row.source_subject, ops)) return true;
  if (!row.evidence_omitted && row.chunk_text) {
    const authored = stripSyntheticSnippetSuffix(row.chunk_text);
    if (matchesNegativeFilter(authored, ops)) return true;
  }
  return false;
}

/** Filter out any rows whose authored text matches `ops` exclusions. */
export function filterExcludedRows<T extends FilterableRow>(rows: T[], ops: ParsedQueryOperators): T[] {
  if (!ops.hasExclusions || rows.length === 0) return rows;
  return rows.filter(r => !rowMatchesNegativeFilter(r, ops));
}

/** Caller-only deterministic operator summary for `_meta.retrieval.operators` (zero corpus counts). */
export function buildOperatorsMeta(ops: ParsedQueryOperators): QueryOperatorsMeta | undefined {
  if (!ops.hasOperators) return undefined;
  return {
    clean_query: ops.cleanQuery,
    ...(ops.excludeTerms.length > 0 ? { exclude_terms: [...ops.excludeTerms] } : {}),
    ...(ops.excludePhrases.length > 0 ? { exclude_phrases: [...ops.excludePhrases] } : {}),
    ...(ops.includePaths.length > 0 ? { include_paths: [...ops.includePaths] } : {}),
    ...(ops.excludePaths.length > 0 ? { exclude_paths: [...ops.excludePaths] } : {}),
  };
}
