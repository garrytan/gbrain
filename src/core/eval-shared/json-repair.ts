/**
 * eval-shared/json-repair — best-effort JSON parser for LLM output.
 *
 * Hoisted from src/core/cross-modal-eval/json-repair.ts in v0.32 (EXP-5
 * + codex review #1). Both cross-modal-eval and takes-quality-eval need
 * the same 4-strategy parser; sharing one source of truth here means a
 * future bug fix lands once. The original location is now a re-export
 * shim — v0.27.x callers see zero behavior change.
 *
 * Frontier models routinely return:
 *   - Plain JSON
 *   - JSON wrapped in ```json fences
 *   - JSON with trailing commas before } or ]
 *   - JSON with embedded newlines inside strings
 *   - JSON with single quotes used as string delimiters
 *   - Double-wrapped `{"scores": {"scores": {...}}}` or flat top-level dimension objects
 *
 * Four-strategy fallback chain. The "nuclear option" extracts scores via
 * regex when none of the above parses succeed; if even that fails to find
 * valid dimension scores, we throw rather than fabricate.
 *
 * The aggregator (aggregate.ts) treats a throw here as "this model
 * contributed nothing this cycle" — the model is excluded from the verdict
 * but the gate can still PASS at >=2/3 successes.
 */

export interface ParsedScore {
  score: number;
  feedback?: string;
}

export interface ParsedModelResult {
  scores: Record<string, ParsedScore>;
  overall?: number;
  improvements: string[];
  /** True when the result was reconstructed via the regex nuclear option. */
  _repaired?: boolean;
}

export interface ParseModelJSONOptions {
  /**
   * Optional expected dimension keys (e.g. ['CORRECTNESS', 'DIRECTNESS']).
   * When provided and non-empty, every expected key must be present with a
   * finite score (matched trimmed + case-insensitively) or parseModelJSON
   * throws instead of silently returning partial scores.
   */
  expectedDimensions?: readonly string[];
}

const FENCE_RE = /```(?:json)?\s*\n?([\s\S]*?)```/i;
const RESERVED_ENVELOPE_KEYS = new Set(['scores', 'overall', 'improvements']);
const MIN_RUBRIC_SCORE = 1;
const MAX_RUBRIC_SCORE = 10;

export function parseModelJSON(raw: string, opts?: ParseModelJSONOptions): ParsedModelResult {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('parseModelJSON: empty or non-string input');
  }

  // Strategy 1: strip markdown fences if present, then JSON.parse.
  const cleaned = stripFences(raw).trim();
  const direct = tryParse(cleaned);
  if (direct.ok) return shape(direct.value, opts);

  // Strategy 2: extract the first {...} object substring.
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) {
    throw new Error('parseModelJSON: no JSON object found in input');
  }
  const obj = match[0];

  const second = tryParse(obj);
  if (second.ok) return shape(second.value, opts);

  // Strategy 3: repair common LLM-JSON mistakes (single quotes, trailing
  // commas outside strings, raw control chars inside strings).
  const fixed = repairJson(obj);
  const third = tryParse(fixed);
  if (third.ok) return shape(third.value, opts);

  // Strategy 4: nuclear option — regex-extract scores + improvements.
  // Pass from the first '{' through the end of cleaned so trailing fields
  // after the last '}' in a truncated outer object ("overall", "improvements")
  // are still visible to extraction.
  const tailFromOpen = cleaned.slice(match.index ?? 0);
  const reconstructed = regexNuclearOption(tailFromOpen, opts);
  if (reconstructed) return reconstructed;

  throw new Error('parseModelJSON: all repair strategies failed');
}

function stripFences(s: string): string {
  const m = s.match(FENCE_RE);
  return m ? m[1]! : s;
}

function tryParse(s: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(s) };
  } catch {
    return { ok: false };
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseBoundedScore(value: unknown): number | null {
  let n: number;
  if (typeof value === 'number') {
    n = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    n = Number(trimmed);
  } else {
    return null;
  }
  return Number.isFinite(n) && n >= MIN_RUBRIC_SCORE && n <= MAX_RUBRIC_SCORE ? n : null;
}

function expectedSetFrom(opts?: ParseModelJSONOptions): Set<string> | null {
  const dims = opts?.expectedDimensions;
  if (!dims || dims.length === 0) return null;
  const set = new Set<string>();
  for (const d of dims) {
    const norm = d.trim().toLowerCase();
    if (norm) set.add(norm);
  }
  return set.size > 0 ? set : null;
}

/**
 * Single-pass character-level JSON repair:
 *  - Converts single-quoted string literals outside double-quoted strings.
 *  - Escapes raw \n / \r / \t inside strings without touching structural whitespace.
 *  - Strips trailing commas before } or ] outside strings only.
 */
function repairJson(s: string): string {
  const out: string[] = [];
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (inDouble) {
      if (escaped) {
        out.push(ch);
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        out.push(ch);
        escaped = true;
        continue;
      }
      if (ch === '"') {
        out.push(ch);
        inDouble = false;
        continue;
      }
      if (ch === '\n') {
        out.push('\\n');
        continue;
      }
      if (ch === '\r') {
        out.push('\\r');
        continue;
      }
      if (ch === '\t') {
        out.push('\\t');
        continue;
      }
      out.push(ch);
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      out.push(ch);
      continue;
    }

    if (ch === "'") {
      // Convert single-quoted string delimiter outside double-quoted strings.
      let j = i + 1;
      let innerEscaped = false;
      const body: string[] = [];
      let closed = false;
      while (j < s.length) {
        const c = s[j]!;
        if (innerEscaped) {
          body.push(c === "'" ? "'" : '\\' + c);
          innerEscaped = false;
        } else if (c === '\\') {
          innerEscaped = true;
        } else if (c === "'") {
          closed = true;
          break;
        } else if (c === '"') {
          body.push('\\"');
        } else if (c === '\n') {
          body.push('\\n');
        } else if (c === '\r') {
          body.push('\\r');
        } else if (c === '\t') {
          body.push('\\t');
        } else {
          body.push(c);
        }
        j++;
      }
      if (closed) {
        out.push('"', ...body, '"');
        i = j;
        continue;
      }
      out.push(ch);
      continue;
    }

    if (ch === ',') {
      let j = i + 1;
      while (j < s.length && (s[j] === ' ' || s[j] === '\t' || s[j] === '\n' || s[j] === '\r')) {
        j++;
      }
      if (j < s.length && (s[j] === '}' || s[j] === ']')) {
        continue;
      }
    }

    out.push(ch);
  }

  return out.join('');
}

/**
 * Last-resort: scan for `"<dim>": { ... "score": N }` leaf objects (never
 * crossing nested `{` or `}`, so `"scores": { "CORRECTNESS": { "score": 10 }`
 * can never match `"scores"` and swallow the first dimension) and any
 * numbered `"N. ..."` improvement strings. Throws if zero scores are
 * recoverable or expected dimensions are missing (better than fabricating).
 */
const STRICT_NUMBER_TOKEN_RE = /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

function parseStrictBoundedScore(rawToken: string): number | null {
  const trimmed = rawToken.trim();
  if (!STRICT_NUMBER_TOKEN_RE.test(trimmed)) return null;
  return parseBoundedScore(trimmed);
}

function extractJsonStringArrayItems(tail: string): { items: string[]; closed: boolean; hasContent: boolean } {
  const items: string[] = [];
  let braceDepth = 0;
  let bracketDepth = 0;
  let hasContent = false;
  let i = 0;
  while (i < tail.length) {
    const ch = tail[i]!;
    if (ch === '"' || ch === "'") {
      hasContent = true;
      const quote = ch;
      const start = i + 1;
      let j = start;
      let escaped = false;
      let closedQuote = false;
      while (j < tail.length) {
        const c = tail[j]!;
        if (escaped) {
          escaped = false;
        } else if (c === '\\') {
          escaped = true;
        } else if (c === quote) {
          closedQuote = true;
          break;
        }
        j++;
      }
      if (!closedQuote) {
        return { items, closed: false, hasContent };
      }
      if (braceDepth === 0 && bracketDepth === 0) {
        const raw = tail.slice(start, j);
        if (raw.length > 0) {
          let decoded = raw;
          if (quote === '"') {
            try {
              decoded = JSON.parse(`"${raw}"`) as string;
            } catch {
              decoded = raw;
            }
          } else {
            decoded = raw.replace(/\\(['"\\bfnrt])/g, (_m, esc: string) => {
              switch (esc) {
                case 'n': return '\n';
                case 'r': return '\r';
                case 't': return '\t';
                case 'b': return '\b';
                case 'f': return '\f';
                default: return esc;
              }
            });
          }
          items.push(decoded);
        }
      }
      i = j + 1;
      continue;
    }
    if (ch === '{') {
      hasContent = true;
      braceDepth++;
    } else if (ch === '}') {
      if (braceDepth === 0 && bracketDepth === 0) {
        return { items, closed: false, hasContent };
      }
      if (braceDepth > 0) braceDepth--;
    } else if (ch === '[') {
      hasContent = true;
      bracketDepth++;
    } else if (ch === ']') {
      if (bracketDepth === 0) {
        return { items, closed: true, hasContent };
      }
      bracketDepth--;
    } else if (!/\s/.test(ch)) {
      hasContent = true;
    }
    i++;
  }
  return { items, closed: false, hasContent };
}

function regexNuclearOption(obj: string, opts?: ParseModelJSONOptions): ParsedModelResult | null {
  const expectedSet = expectedSetFrom(opts);
  const scores: Record<string, ParsedScore> = {};
  const scoreRe = /["']?(\w[\w_-]*)["']?\s*:\s*\{[^{}]*?(?<=[{,]\s*)(?:"score"|'score'|score)\s*:\s*([^,}\]]+)(?=[,}\]])/g;
  for (const m of obj.matchAll(scoreRe)) {
    const dim = m[1]!;
    const norm = dim.trim().toLowerCase();
    if (norm === 'scores' && !expectedSet?.has(norm)) {
      throw new Error('parseModelJSON: reserved key "scores" cannot be used as a dimension score');
    }
    if (RESERVED_ENVELOPE_KEYS.has(norm) && !expectedSet?.has(norm)) continue;
    const num = parseStrictBoundedScore(m[2]!);
    if (num !== null) scores[dim] = { score: num };
  }

  if (Object.keys(scores).length === 0) return null;

  const validatedScores = validateExpectedDimensions(scores, opts?.expectedDimensions);

  const improvements: string[] = [];
  let explicitEmptyImprovements = false;
  const impArrayMatches = [
    ...obj.matchAll(/(?:^|(?<=[{,]\s*))(?:"improvements"|'improvements'|improvements)\s*:\s*\[/g),
  ];
  const lastImpMatch = impArrayMatches[impArrayMatches.length - 1];
  if (lastImpMatch && lastImpMatch.index !== undefined) {
    const rawArrayTail = obj.slice(lastImpMatch.index + lastImpMatch[0].length);
    const { items, closed, hasContent } = extractJsonStringArrayItems(rawArrayTail);
    if (closed && !hasContent) {
      explicitEmptyImprovements = true;
    } else {
      improvements.push(...items);
    }
  }
  if (!explicitEmptyImprovements && improvements.length === 0) {
    const impRe = /"(\d+\.\s[^"]{10,})"/g;
    for (const m of obj.matchAll(impRe)) {
      improvements.push(m[1]!);
    }
  }

  const overallMatch = obj.match(/(?:^|(?<=[{,]\s*))(?:"overall"|'overall'|overall)\s*:\s*([^,}\]]+)(?=[,}\]])/);
  return {
    scores: validatedScores,
    overall: overallMatch ? (parseStrictBoundedScore(overallMatch[1]!) ?? undefined) : undefined,
    improvements:
      explicitEmptyImprovements
        ? []
        : improvements.length > 0
          ? improvements
          : ['(could not parse improvements from malformed JSON)'],
    _repaired: true,
  };
}

function validateExpectedDimensions(
  scores: Record<string, ParsedScore>,
  expectedDimensions?: readonly string[],
): Record<string, ParsedScore> {
  if (!expectedDimensions || expectedDimensions.length === 0) return scores;

  const byNorm = new Map<string, [string, ParsedScore]>();
  for (const [key, value] of Object.entries(scores)) {
    const norm = key.trim().toLowerCase();
    if (norm) byNorm.set(norm, [key, value]);
  }

  const missing: string[] = [];
  const filtered: Record<string, ParsedScore> = {};
  for (const dim of expectedDimensions) {
    const norm = dim.trim().toLowerCase();
    if (!norm) {
      throw new Error('parseModelJSON: expectedDimensions contains an empty dimension key');
    }
    const found = byNorm.get(norm);
    if (!found) {
      missing.push(dim);
    } else {
      filtered[found[0]] = found[1];
    }
  }

  if (missing.length > 0) {
    throw new Error(
      `parseModelJSON: missing expected dimension(s) [${missing.join(', ')}] (received ${Object.keys(scores).length} key(s))`,
    );
  }

  if (Object.keys(filtered).length === 0) {
    throw new Error('parseModelJSON: parsed object has no usable scores');
  }

  return filtered;
}

function shape(parsed: unknown, opts?: ParseModelJSONOptions): ParsedModelResult {
  if (!isPlainObject(parsed)) {
    throw new Error('parseModelJSON: parsed value is not an object');
  }
  const p = parsed;
  const expectedSet = expectedSetFrom(opts);
  const scores: Record<string, ParsedScore> = {};

  if (p.scores !== undefined) {
    if (!isPlainObject(p.scores)) {
      const gotType = p.scores === null ? 'null' : Array.isArray(p.scores) ? 'array' : typeof p.scores;
      throw new Error(`parseModelJSON: "scores" must be an object of dimension scores, got ${gotType}`);
    }
    let scoresRaw: Record<string, unknown> = p.scores;
    // Unwrap unambiguous double-wrapped { scores: { scores: { ... } } }.
    for (let depth = 0; depth < 2; depth++) {
      const keys = Object.keys(scoresRaw);
      if (keys.length === 1 && keys[0]!.trim().toLowerCase() === 'scores' && isPlainObject(scoresRaw[keys[0]!])) {
        const inner = scoresRaw[keys[0]!] as Record<string, unknown>;
        if ('score' in inner && parseBoundedScore(inner.score) !== null) break;
        scoresRaw = inner;
      } else {
        break;
      }
    }

    for (const [dim, v] of Object.entries(scoresRaw)) {
      const norm = dim.trim().toLowerCase();
      if (!norm) continue;
      if (norm === 'scores' && !expectedSet?.has(norm)) {
        throw new Error('parseModelJSON: reserved key "scores" cannot be used as a dimension score');
      }
      const directScore = parseBoundedScore(v);
      if (directScore !== null) {
        scores[dim] = { score: directScore };
      } else if (isPlainObject(v)) {
        const score = parseBoundedScore(v.score);
        if (score === null) continue;
        const feedback = typeof v.feedback === 'string' ? v.feedback : undefined;
        scores[dim] = { score, feedback };
      }
    }
  } else {
    // Unambiguous fallback when outer "scores" wrapper was omitted: accept
    // top-level { "<dim>": { "score": N, ... } } objects (or bare 1-10 numbers
    // matching expectedDimensions), never mistaking "overall" for a dimension.
    for (const [dim, v] of Object.entries(p)) {
      const norm = dim.trim().toLowerCase();
      if (!norm || (RESERVED_ENVELOPE_KEYS.has(norm) && !expectedSet?.has(norm))) continue;
      if (isPlainObject(v)) {
        const score = parseBoundedScore(v.score);
        if (score === null) continue;
        const feedback = typeof v.feedback === 'string' ? v.feedback : undefined;
        scores[dim] = { score, feedback };
      } else if (expectedSet?.has(norm)) {
        const directScore = parseBoundedScore(v);
        if (directScore !== null) scores[dim] = { score: directScore };
      }
    }
  }

  const improvements = Array.isArray(p.improvements)
    ? (p.improvements as unknown[]).filter((x): x is string => typeof x === 'string')
    : [];

  const overall = parseBoundedScore(p.overall) ?? undefined;

  if (Object.keys(scores).length === 0) {
    throw new Error('parseModelJSON: parsed object has no usable scores');
  }

  const validatedScores = validateExpectedDimensions(scores, opts?.expectedDimensions);

  return { scores: validatedScores, overall, improvements };
}
