/**
 * Tolerant decode of a JSON object (or array) embedded in LLM output. A leaf
 * util with no provider/gateway imports so any layer can reuse it without a
 * dependency cycle.
 *
 * Strategies, in order:
 *   1. Strip ```json...``` fences if present, then JSON.parse.
 *   2. Direct JSON.parse.
 *   3. Find the first {...} substring (or [...] when array=true) and parse.
 *   4. When a fence was found and 1-3 failed on its extract, locate the JSON
 *      value with the string-aware bracket scan instead (see
 *      recoverFromQuotedFence): a ``` inside a JSON string value ends the
 *      non-greedy fence extract early.
 *   5. Retry 1-4 with reasoning blocks stripped (see stripReasoningBlocks).
 *   6. Return null.
 *
 * Adversarial input throws are swallowed; callers get null on any failure.
 */
/**
 * Strip a reasoning model's chain-of-thought block.
 *
 * Reasoning models (DeepSeek-R1, MiniMax M2.x/M3, and any model configured to
 * emit visible thinking) put a reasoning block BEFORE the answer, in the same
 * text channel. That reasoning routinely contains braces, because the model
 * drafts its JSON while thinking. This defeats strategy 3 in parseLlmJson: the
 * greedy `/\{[\s\S]*\}/` spans from the FIRST brace inside the reasoning to
 * the LAST brace of the real answer, so the parse fails and the caller records
 * an "unparseable" result even though a perfectly good object was returned.
 *
 * Also strips `<thinking>`, emitted by some models/proxies that render
 * reasoning as a tag in the text channel. Deliberately NOT covered:
 * `<reasoning>` and MiniMax's `◁think▷` sentinel — neither appears in this
 * repo's providers or fixtures, and this helper is a recovery path, not a
 * general sanitiser; add a tag only with a captured payload that shows it.
 *
 * Handles both shapes: a closed `<think(ing)>…</think(ing)>` pair, and a
 * truncated block that was opened and never closed (the model exhausted its
 * output budget). The closed-pair arm backreferences the opening tag so a
 * `<think>` is only ever closed by `</think>` — that keeps behaviour on
 * `<think>` input byte-identical to before, with `<thinking>` purely additive;
 * a MISMATCHED pair still falls through to the open-ended arm exactly as it
 * did pre-change. Order matters: closed pairs first, then any surviving
 * unclosed opener to end-of-string.
 */
export function stripReasoningBlocks(raw: string): string {
  return raw
    .replace(/<(think|thinking)>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(?:think|thinking)>[\s\S]*$/i, '')
    .trim();
}

/**
 * Where the JSON array or object opening at `text[openAt]` ends: the index of
 * its own closing bracket, or -1 when `text[openAt]` is not `[`/`{` (including
 * an out-of-range `openAt`) or the value is still open at the end of `text`.
 * String literals are skipped whole, so a bracket quoted in a field cannot end
 * the value, and a bracketed citation after the value (`[Source: X]`,
 * `[[wikilink]]`) is never reached. Only the opener's own kind is counted; a
 * stray closer of the other kind is left for JSON.parse to reject.
 */
export function matchingCloseBracket(text: string, openAt = 0): number {
  const opener = text.charAt(openAt);
  if (opener !== '[' && opener !== '{') return -1;
  const closer = opener === '[' ? ']' : '}';
  let open = 0;
  for (let i = openAt; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      i = closingQuote(text, i);
      if (i === -1) return -1;
    } else if (ch === opener) {
      open += 1;
    } else if (ch === closer) {
      open -= 1;
      if (open === 0) return i;
    }
  }
  return -1;
}

/** Index of the `"` that ends the string literal starting at `text[quoteAt]`, or -1 if it never ends. */
function closingQuote(text: string, quoteAt: number): number {
  for (let i = quoteAt + 1; i < text.length; i++) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === '"') return i;
  }
  return -1;
}

const MAX_JSON_CANDIDATES = 64;

function nextJsonOpener(text: string, from: number): number {
  const offset = text.slice(from).search(/[[{]/);
  return offset < 0 ? -1 : from + offset;
}

function looksLikeJsonOpener(text: string, at: number): boolean {
  const opener = text[at];
  let i = at + 1;
  while (i < text.length && /\s/.test(text[i]!)) i += 1;
  const next = text[i];
  if (opener === '[') return next === '{' || next === '[' || next === '"' || next === ']';
  if (opener === '{') return next === '"' || next === '}';
  return false;
}

function inJsonStringAt(text: string, start: number, limit: number): boolean {
  if (!looksLikeJsonOpener(text, start)) return false;
  let depth = 0;
  let inString = false;
  for (let i = start; i < limit; i++) {
    const ch = text[i]!;
    if (inString) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) return false;
    }
  }
  return depth > 0 && inString;
}

function unclosedJsonBefore(text: string, limit: number, from = 0): number {
  let attempts = 0;
  for (let at = nextJsonOpener(text, from); at !== -1 && at < limit && attempts < MAX_JSON_CANDIDATES; attempts++) {
    if (looksLikeJsonOpener(text, at)) {
      const close = matchingCloseBracket(text, at);
      if (close === -1 || close > limit) return at;
      at = nextJsonOpener(text, close + 1);
      continue;
    }
    at = nextJsonOpener(text, at + 1);
  }
  return -1;
}

function valueAcrossTick(text: string, from: number, ticks: number, wantOpener?: '[' | '{'): string | null {
  let attempts = 0;
  for (let at = nextJsonOpener(text, from); at !== -1 && at < ticks && attempts < MAX_JSON_CANDIDATES; attempts++) {
    const close = matchingCloseBracket(text, at);
    if (close === -1) {
      // An unclosed JSON container whose string encloses `ticks` is a truncated reply;
      // never step inside it to extract an inner object or array fragment.
      if (inJsonStringAt(text, at, ticks)) return null;
      at = nextJsonOpener(text, at + 1);
      continue;
    }
    if (close > ticks) {
      const candidate = text.slice(at, close + 1);
      try {
        JSON.parse(candidate);
        // If a valid outer JSON container encloses `ticks` but is the wrong top-level
        // shape (e.g. an object when caller wants an array), stop instead of descending
        // into a nested field (#6069, #13394).
        if (wantOpener && text[at] !== wantOpener) return null;
        return candidate;
      } catch {
        // A malformed outer JSON container whose string encloses `ticks` (e.g. trailing comma)
        // must not descend into an inner object and lose the enclosing bracket (#13394).
        if (inJsonStringAt(text, at, ticks)) return null;
      }
      at = nextJsonOpener(text, at + 1);
      continue;
    }
    at = nextJsonOpener(text, close + 1);
  }
  return null;
}

interface ParsedFence {
  lang: string;
  body: string;
  fenceStart: number;
  fenceEnd: number;
  bodyStart: number;
  bodyEnd: number;
}

const MAX_FENCE_PEELS = 16;

function firstFence(text: string): ParsedFence | null {
  const m = /(`{3,})([a-z0-9_+-]*)[ \t]*\r?\n?([\s\S]*?)(`{3,})/i.exec(text);
  if (!m) return null;
  const fenceStart = m.index;
  const fenceEnd = fenceStart + m[0].length;
  const body = m[3]!;
  const bodyEnd = fenceEnd - m[4]!.length;
  const bodyStart = bodyEnd - body.length;
  return { lang: m[2]!, body, fenceStart, fenceEnd, bodyStart, bodyEnd };
}

function isJsonFenceBody(f: ParsedFence): boolean {
  const trimmed = f.body.trim();
  if (!trimmed) return false;
  const lang = f.lang.toLowerCase();
  if (lang === 'json') return /^[[{]/.test(trimmed) || hasNonEmptyStructuredJson(trimmed);
  if (lang === 'js' || lang === 'javascript') return /^[[{]/.test(trimmed);
  if (/^[[{]/.test(trimmed)) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === 'object') return true;
    } catch { /* fall through */ }
    return lang === '' && hasNonEmptyStructuredJson(trimmed);
  }
  return false;
}

const ANSWER_WRAPPER_KEYS = new Set(['atoms', 'events', 'items', 'messages', 'results', 'takes']);

function isEmptyAnswerWrapper(text: string): boolean {
  if (!text.startsWith('{')) return false;
  try {
    const val: unknown = JSON.parse(text);
    if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (ANSWER_WRAPPER_KEYS.has(k) && Array.isArray(v) && v.length === 0) return true;
    }
  } catch {
    // Not a complete JSON object.
  }
  return false;
}

function parsesAsJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function holdsOnlyEmptyArrays(text: string): boolean {
  try {
    const val: unknown = JSON.parse(text);
    if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
    const values = Object.values(val as Record<string, unknown>);
    return values.length > 0 && values.every((v) => Array.isArray(v) && v.length === 0);
  } catch {
    return false;
  }
}

type NamedAnswerLookup = { kind: 'found'; array: unknown[] } | { kind: 'ambiguous' } | null;

function extractNamedAnswerArray(text: string): NamedAnswerLookup {
  if (!text.startsWith('{')) return null;
  try {
    const val: unknown = JSON.parse(text);
    if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
    const matches: unknown[][] = [];
    let hasEmptyNamed = false;
    let hasOtherObjectArray = false;
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (!Array.isArray(v)) continue;
      if (ANSWER_WRAPPER_KEYS.has(k)) {
        if (v.length === 0) hasEmptyNamed = true;
        else if (v.some((el) => el !== null && typeof el === 'object')) matches.push(v);
      } else if (v.some((el) => el !== null && typeof el === 'object')) {
        hasOtherObjectArray = true;
      }
    }
    if (hasEmptyNamed) {
      return matches.length > 0 || hasOtherObjectArray ? { kind: 'ambiguous' } : null;
    }
    if (matches.length === 1) return { kind: 'found', array: matches[0]! };
    if (matches.length > 1) return { kind: 'ambiguous' };
  } catch {
    // Not a complete JSON object.
  }
  return null;
}

function namedAnswerText(text: string): string {
  const named = extractNamedAnswerArray(text);
  if (named === null) return text;
  return named.kind === 'found' ? JSON.stringify(named.array) : '';
}

function leadingNamedAnswerArray(prefix: string): NamedAnswerLookup {
  const trimmed = prefix.trimStart();
  if (!trimmed.startsWith('{')) return null;
  const end = matchingCloseBracket(trimmed, 0);
  if (end === -1) return null;
  const candidate = trimmed.slice(0, end + 1);
  if (/^\{\s*"/.test(candidate) && !parsesAsJson(candidate)) return { kind: 'ambiguous' };
  return extractNamedAnswerArray(candidate);
}

function hasLeadingEmptyAnswer(prefix: string): boolean {
  const trimmed = prefix.trimStart();
  if (/^\[\s*\]/.test(trimmed)) return true;
  if (!trimmed.startsWith('{')) return false;
  const end = matchingCloseBracket(trimmed, 0);
  return end !== -1 && isEmptyAnswerWrapper(trimmed.slice(0, end + 1));
}

function isEmptyJsonValue(trimmed: string): boolean {
  return trimmed === '[]' || trimmed === '{}';
}

function hasNonEmptyStructuredJson(text: string, requireObjectArray = false): boolean {
  let attempts = 0;
  for (let at = nextJsonOpener(text, 0); at !== -1 && attempts < MAX_JSON_CANDIDATES; attempts++) {
    const close = matchingCloseBracket(text, at);
    if (close === -1) {
      at = nextJsonOpener(text, at + 1);
      continue;
    }
    try {
      const val: unknown = JSON.parse(text.slice(at, close + 1));
      if (Array.isArray(val) && val.some((el) => el !== null && typeof el === 'object')) return true;
      if (!requireObjectArray && val && typeof val === 'object' && !Array.isArray(val) && Object.keys(val).length > 0) {
        return true;
      }
    } catch { /* continue */ }
    at = nextJsonOpener(text, at + 1);
  }
  return false;
}

/**
 * Extract the JSON-bearing portion of a model reply for callers with their own
 * array scan. A verbatim quote of a code block places ``` inside a JSON string
 * (#6093, #13394), so a complete JSON value spanning either side of the matched
 * fence wins over the fence body, a malformed or truncated outer container keeps
 * its enclosing bracket instead of descending inside, and non-JSON prose code
 * blocks before the real answer are skipped.
 */
export function jsonReplyText(raw: string, depth = 0): string {
  const text = raw.trim();
  if (depth >= MAX_FENCE_PEELS) return text;
  const first = firstFence(text);
  if (!first) return namedAnswerText(text);

  const spannedLeading = valueAcrossTick(text, 0, first.fenceStart);
  if (spannedLeading !== null) return namedAnswerText(spannedLeading);
  const openLeading = unclosedJsonBefore(text, first.fenceStart);
  if (openLeading !== -1) return text.slice(openLeading, /<\/?(?:think|thinking)>/i.test(text) ? undefined : first.fenceStart);
  const leadingPrefix = text.slice(0, first.fenceStart);
  if (hasLeadingEmptyAnswer(leadingPrefix) && hasNonEmptyStructuredJson(text.slice(first.fenceStart), true)) {
    return '';
  }
  const leadingNamed = leadingNamedAnswerArray(leadingPrefix);
  if (leadingNamed !== null) return leadingNamed.kind === 'found' ? JSON.stringify(leadingNamed.array) : '';

  const trimmed = first.body.trim();
  if (/^[[{]/.test(trimmed) || (first.lang.toLowerCase() === 'json' && nextJsonOpener(trimmed, 0) !== -1)) {
    const spannedInner = valueAcrossTick(text, first.bodyStart, first.bodyEnd);
    if (spannedInner !== null) return namedAnswerText(spannedInner);
    const openInner = unclosedJsonBefore(text, first.bodyEnd, first.bodyStart);
    if (openInner !== -1) return text.slice(openInner, first.bodyEnd);
  }

  if (!isJsonFenceBody(first)) {
    const rest = text.slice(first.fenceEnd).trim();
    return rest ? jsonReplyText(rest, depth + 1) : '';
  }

  if (trimmed === '[]' || isEmptyAnswerWrapper(trimmed)) {
    const rest = text.slice(first.fenceEnd).trim();
    if (rest && hasNonEmptyStructuredJson(rest, true)) return '';
    return namedAnswerText(trimmed);
  }
  const fencedNamed = extractNamedAnswerArray(trimmed);
  if (fencedNamed !== null) return fencedNamed.kind === 'found' ? JSON.stringify(fencedNamed.array) : '';
  if (trimmed.startsWith('{') && !hasNonEmptyStructuredJson(trimmed, true)) {
    const rest = text.slice(first.fenceEnd).trim();
    if (rest) {
      if (!parsesAsJson(trimmed) && hasNonEmptyStructuredJson(rest, true)) return '';
      if (hasNonEmptyStructuredJson(rest, true)) {
        if (first.fenceStart === 0 || !holdsOnlyEmptyArrays(trimmed)) return '';
        const later = jsonReplyText(rest, depth + 1);
        if (later && hasNonEmptyStructuredJson(later, true)) return later;
      }
    }
    const before = stripReasoningBlocks(text.slice(0, first.fenceStart)).trim();
    if (before && hasNonEmptyStructuredJson(before, true)) return before;
  }
  return trimmed;
}

const LEADING_OPEN_THINK_RE = /^<(think|thinking)>/i;
const LEADING_UNCLOSED_THINK_RE = /^<(think|thinking)>[\s\S]*$/i;

function findClosingThinkTag(
  text: string,
  from: number,
  tagName: string,
): { closeStart: number; closeEnd: number; sawAny: boolean } {
  const closeRe = tagName.toLowerCase() === 'thinking' ? /<\/thinking>/gi : /<\/think>/gi;
  closeRe.lastIndex = from;
  let sawAny = false;
  for (let m = closeRe.exec(text); m !== null; m = closeRe.exec(text)) {
    sawAny = true;
    if (!hasJsonValueSpanning(text, from, m.index)) {
      return { closeStart: m.index, closeEnd: m.index + m[0].length, sawAny };
    }
  }
  return { closeStart: -1, closeEnd: -1, sawAny };
}

export function startsWithJsonAnswer(text: string): boolean {
  return /^(?:`{3,}[a-z]*\s*)?[[{]/i.test(text);
}

function isStructuredJsonValue(val: unknown): boolean {
  if (val === null || typeof val !== 'object') return false;
  if (!Array.isArray(val)) return true;
  // Numeric footnote citations like [1] or [1, 2] in prose before <think> are
  // not structured answers; real answers are empty [] or hold objects/strings.
  return val.length === 0 || val.some((el) => (el !== null && typeof el === 'object') || typeof el === 'string');
}

function hasValidJsonValueBefore(text: string, limit: number): boolean {
  let pos = 0;
  while (pos < limit) {
    const start = nextJsonOpener(text, pos);
    if (start === -1 || start >= limit) return false;
    const end = matchingCloseBracket(text, start);
    if (end !== -1) {
      try {
        const parsed: unknown = JSON.parse(text.slice(start, end + 1));
        if (isStructuredJsonValue(parsed)) return true;
      } catch {
        // Prose brackets like [Source: notes/example] are not JSON; keep scanning.
      }
    }
    pos = start + 1;
  }
  return false;
}

function hasJsonValueSpanning(text: string, from: number, target: number): boolean {
  let pos = from;
  while (pos < target) {
    const start = nextJsonOpener(text, pos);
    if (start === -1 || start >= target) return false;
    const end = matchingCloseBracket(text, start);
    if (end > target) {
      try {
        JSON.parse(text.slice(start, end + 1));
        return true;
      } catch {
        // Not a valid JSON value spanning target.
      }
    }
    pos = start + 1;
  }
  return false;
}

/**
 * Strip ONLY leading reasoning blocks before the first JSON value or code fence
 * without altering any literal `<think>` / `</think>` tags inside the answer.
 */
export function stripLeadingReasoning(raw: string): { text: string; matched: boolean } {
  let cur = raw.trimStart();
  let matched = false;
  while (true) {
    const leadOpen = cur.match(LEADING_OPEN_THINK_RE);
    if (leadOpen) {
      const found = findClosingThinkTag(cur, leadOpen[0].length, leadOpen[1]!);
      if (found.closeStart !== -1) {
        cur = cur.slice(found.closeEnd).trimStart();
        matched = true;
        continue;
      }
      // If a matching close tag appeared only inside a valid JSON answer (T3),
      // stop stripping without eating the answer as an unclosed reasoning block.
      if (found.sawAny) break;
    }
    const open = cur.match(/<(think|thinking)>/i);
    if (open && open.index !== undefined) {
      const tagStart = open.index;
      const firstF = firstFence(cur);
      const fenceBefore = firstF !== null && firstF.fenceStart < tagStart;
      if (!fenceBefore && unclosedJsonBefore(cur, tagStart) === -1 && !hasValidJsonValueBefore(cur, tagStart)) {
        const afterOpenStart = tagStart + open[0].length;
        const found = findClosingThinkTag(cur, afterOpenStart, open[1]!);
        if (found.closeStart !== -1) {
          if (unclosedJsonBefore(cur, found.closeStart, afterOpenStart) === -1) {
            const afterClose = cur.slice(found.closeEnd).trimStart();
            if (afterClose || !/^\[[\d\s,.-]+\]/.test(cur)) {
              cur = afterClose;
              matched = true;
              continue;
            }
          }
        }
      }
    }
    if (!matched && LEADING_UNCLOSED_THINK_RE.test(cur)) {
      return { text: '', matched: true };
    }
    break;
  }
  return { text: cur, matched };
}

function isEmptyParsedShape(value: unknown, opts: { array?: boolean }): boolean {
  if (opts.array) return Array.isArray(value) && value.length === 0;
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0;
}

export function parseLlmJson<T>(raw: string, opts: { array?: boolean } = {}): T | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const lead = stripLeadingReasoning(raw);
  if (lead.matched) {
    if (!lead.text) return null;
    const afterLead = parseLlmJsonInner<T>(lead.text, opts);
    if (afterLead !== null && !isEmptyParsedShape(afterLead, opts)) return afterLead;
    const strippedTail = stripReasoningBlocks(lead.text);
    if (strippedTail && strippedTail !== lead.text.trim()) {
      const retry = parseLlmJsonInner<T>(strippedTail, opts);
      if (afterLead !== null) return retry;
      if (retry !== null) return retry;
    }
    return afterLead;
  }
  const direct = parseLlmJsonInner<T>(raw, opts);
  if (direct !== null && !isEmptyParsedShape(direct, opts)) return direct;
  // A fallback LADDER, not a pre-filter: when no reasoning block precedes JSON,
  // raw text is parsed first so a payload that legitimately contains "<think>"
  // inside a JSON string is unaffected.
  const stripped = stripReasoningBlocks(raw);
  if (stripped && stripped !== raw.trim()) {
    const retry = parseLlmJsonInner<T>(stripped, opts);
    if (direct !== null) return retry;
    if (retry !== null) return retry;
  }
  return direct;
}

function parseLlmJsonInner<T>(raw: string, opts: { array?: boolean } = {}, depth = 0): T | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const first = depth < MAX_FENCE_PEELS ? firstFence(raw) : null;
  let fenceMatch: RegExpMatchArray | null = null;
  if (first) {
    if (opts.array) {
      const spannedArr = valueAcrossTick(raw, 0, first.fenceStart, '[');
      if (spannedArr !== null) {
        const direct = decodeShape<T>(spannedArr, opts);
        if (direct !== null) return direct;
      }
    } else {
      const leadingStart = nextJsonOpener(raw, 0);
      if (leadingStart !== -1 && leadingStart < first.fenceStart) {
        const leadingEnd = matchingCloseBracket(raw, leadingStart);
        if (leadingEnd > first.fenceStart) {
          const direct = decodeShape<T>(raw.slice(leadingStart, leadingEnd + 1), opts);
          if (direct !== null) return direct;
        }
      }
    }
    if (unclosedJsonBefore(raw, first.fenceStart) !== -1) return null;
    if (opts.array) {
      const leadingPrefix = raw.slice(0, first.fenceStart);
      if (hasLeadingEmptyAnswer(leadingPrefix) && hasNonEmptyStructuredJson(raw.slice(first.fenceStart), true)) {
        return null;
      }
      const leadingNamed = leadingNamedAnswerArray(leadingPrefix);
      if (leadingNamed !== null) return leadingNamed.kind === 'found' ? (leadingNamed.array as T) : null;
    }

    const bodyTrim = first.body.trim();
    if (/^[[{]/.test(bodyTrim) || (first.lang.toLowerCase() === 'json' && nextJsonOpener(bodyTrim, 0) !== -1)) {
      const spannedInner = valueAcrossTick(raw, first.bodyStart, first.bodyEnd, opts.array ? '[' : undefined);
      if (spannedInner !== null) {
        const decoded = decodeShape<T>(spannedInner, opts);
        if (decoded !== null) return decoded;
      }
      if (unclosedJsonBefore(raw, first.bodyEnd, first.bodyStart) !== -1) return null;
    }

    if (!isJsonFenceBody(first)) {
      const rest = raw.slice(first.fenceEnd).trim();
      return rest ? parseLlmJsonInner<T>(rest, opts, depth + 1) : null;
    }

    if (isEmptyJsonValue(bodyTrim) || (opts.array && isEmptyAnswerWrapper(bodyTrim))) {
      if (opts.array && extractNamedAnswerArray(bodyTrim)?.kind === 'ambiguous') return null;
      const rest = raw.slice(first.fenceEnd).trim();
      if (rest && hasNonEmptyStructuredJson(rest, Boolean(opts.array))) return null;
    } else if (opts.array && bodyTrim.startsWith('{')) {
      const fencedNamed = extractNamedAnswerArray(bodyTrim);
      if (fencedNamed !== null) return fencedNamed.kind === 'found' ? (fencedNamed.array as T) : null;
      if (!hasNonEmptyStructuredJson(bodyTrim, true)) {
        const rest = raw.slice(first.fenceEnd).trim();
        if (rest) {
          if (!parsesAsJson(bodyTrim) && hasNonEmptyStructuredJson(rest, true)) return null;
          if (hasNonEmptyStructuredJson(rest, true)) {
            if (raw.slice(0, first.fenceStart).trim() === '' || !holdsOnlyEmptyArrays(bodyTrim)) return null;
            const later = parseLlmJsonInner<T>(rest, opts, depth + 1);
            if (later !== null && !isEmptyParsedShape(later, opts)) return later;
          }
        }
      }
    }
    const m = raw.slice(first.fenceStart, first.fenceEnd).match(/`{3,}[a-z0-9_+-]*[ \t]*\r?\n?([\s\S]*?)`{3,}/i);
    if (m) {
      m.index = first.fenceStart;
      fenceMatch = m;
    }
  }
  const cleaned = (fenceMatch ? fenceMatch[1] : raw).trim();
  if (opts.array && cleaned.startsWith('{')) {
    const named = extractNamedAnswerArray(cleaned);
    if (named !== null) return named.kind === 'found' ? (named.array as T) : null;
  }
  try {
    const direct = JSON.parse(cleaned);
    if (opts.array && Array.isArray(direct)) return direct as T;
    if (!opts.array && direct !== null && typeof direct === 'object') return direct as T;
  } catch {
    // fall through
  }
  const pattern = opts.array ? /\[[\s\S]*\]/ : /\{[\s\S]*\}/;
  const match = cleaned.match(pattern);
  if (match) {
    try {
      const second = JSON.parse(match[0]);
      if (opts.array && Array.isArray(second)) return second as T;
      if (!opts.array && second !== null && typeof second === 'object') return second as T;
    } catch {
      // fall through
    }
  }
  return fenceMatch ? recoverFromQuotedFence<T>(raw, fenceMatch, opts) : null;
}

/**
 * Second chance for a fenced reply whose extract did not parse (#6069). The
 * fence regex is non-greedy, so it ends at the first ``` after the opener,
 * and a verbatim quote of a code block puts exactly that inside a JSON string.
 * The matched ``` is then one of two things, and the string-aware bracket scan
 * (matchingCloseBracket) tells them apart without trusting any later ```:
 *
 *   - a quote inside an unfenced reply: the first JSON value in the text
 *     opens before the match and closes after it, so that value is the answer;
 *   - the real opening fence: the answer is the JSON value the fenced body
 *     starts with. Text before the fence (prose braces, a reasoning draft) is
 *     never a candidate, so a cut-off answer stays null, and a ``` quoted
 *     mid-string (followed by more string text) never passes for an opener,
 *     so a nested fragment after it is not mistaken for the answer.
 *
 * Either way the chosen value must itself be the wanted shape; a nested array
 * inside an object reply is not an array answer. Runs only after the extract
 * failed, so replies that parsed before are untouched. A value that never
 * closes, or does not parse, gives null.
 */
function recoverFromQuotedFence<T>(raw: string, fence: RegExpMatchArray, opts: { array?: boolean }): T | null {
  const fenceAt = fence.index ?? 0;
  const firstValueFrom = (from: number): { start: number; text: string } | null => {
    const offset = raw.slice(from).search(/[[{]/);
    if (offset < 0) return null;
    const start = from + offset;
    const close = matchingCloseBracket(raw, start);
    return close < 0 ? null : { start, text: raw.slice(start, close + 1) };
  };

  const leading = firstValueFrom(0);
  const quotesFence = leading !== null && leading.start < fenceAt && leading.start + leading.text.length > fenceAt;
  const bodyAt = fenceAt + fence[0].length - fence[1].length - 3;
  const opensBody = /^\s*[[{]/.test(raw.slice(bodyAt));
  const answer = quotesFence ? leading : opensBody ? firstValueFrom(bodyAt) : null;
  return answer === null ? null : decodeShape<T>(answer.text, opts);
}

function decodeShape<T>(text: string, opts: { array?: boolean }): T | null {
  try {
    const value: unknown = JSON.parse(text);
    if (opts.array) return Array.isArray(value) ? (value as T) : null;
    return value !== null && typeof value === 'object' ? (value as T) : null;
  } catch {
    return null;
  }
}
