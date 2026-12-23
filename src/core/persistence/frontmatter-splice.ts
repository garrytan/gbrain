import type { BrainEngine } from '../engine.ts';
import type { Page } from '../types.ts';
import { dumpFrontmatterYaml, FRONTMATTER_CLOSE_RE, FRONTMATTER_SCHEMA, loadBoundedYaml, stringifyDataFrontmatter } from '../data-frontmatter.ts';
import {
  classifyImportHold,
  coerceFrontmatterString,
  comparableFrontmatter,
  needsEmptyTimelineSentinel,
  parseMarkdown,
  parseMarkdownHead,
  slugStampedFrontmatter,
  splitBody,
  type ParsedMarkdown,
  type ParseOpts,
} from '../markdown.ts';
import { PROTECTED_FRONTMATTER_KEYS } from '../frontmatter-recovery.ts';
import { BodyScanner } from '../page-body/body-scan.ts';
import { FRONTMATTER_HEAD_MAX_BYTES } from '../page-body/limits.ts';
import { PUSH_SCAN_MAX_FILE_BYTES } from '../page-size-policy.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { overlayCanonicalBodies } from '../page-state/snapshot.ts';
import { alignWithStored } from './align-stored.ts';
import { digest, sha256 } from './digest.ts';
import { opError } from '../ops/contract.ts';
import { waitingOnWhile, type ClaimPhaseClock } from './claim-phase.ts';
import type { GitHeadPin } from './effect-model.ts';
import { FileBytes, isStreamedContent, readFileHeadPrefix, StreamedFileContent } from './large-file.ts';
import { addsOnlyPageWrite, committedParentBlobBytes } from './pending-import.ts';
import { POLICY_KEYS } from './reconcile-additive.ts';
import { protectedReconcileKey } from './reconcile-merge.ts';
import { RECONCILE_SAFETY_KEYS, withoutSafetyAssessments } from './reconcile-safety.ts';
import { materializedSnapshot } from './segmented-apply.ts';

const normalizeLf = (text: string): string => text.replace(/\r\n/g, '\n');
const applyEol = (text: string, eol: '\n' | '\r\n'): string => (eol === '\r\n' ? text.replace(/\r?\n/g, '\r\n') : normalizeLf(text));

/** Canonical page comparison for file-versus-database matching, normalizing CRLF bodies to LF so CRLF files match stored LF bodies. */
export function fileCanonical(
  page: Pick<Page, 'type' | 'title' | 'compiled_truth' | 'timeline' | 'frontmatter'>,
  tags: string[],
) {
  return {
    type: page.type,
    title: page.title.trim(),
    compiled_truth: normalizeLf(page.compiled_truth),
    timeline: normalizeLf(page.timeline ?? ''),
    frontmatter: comparableFrontmatter(page.frontmatter),
    tags: [...new Set(tags)].sort(),
  };
}

/** Both readings of a stored page whose empty timeline was saved without a sentinel (#5962). */
export function storedReadings<T extends Pick<Page, 'compiled_truth' | 'timeline'>>(page: T): T[] {
  if ((page.timeline ?? '').trim() || !needsEmptyTimelineSentinel(page.compiled_truth)) return [page];
  const split = splitBody(page.compiled_truth);
  return [page, { ...page, compiled_truth: split.compiled_truth.trim(), timeline: split.timeline.trim() }];
}

/** The type a file's parse compares with (`fileMatchesSnapshot`), after aligning the parse with what its import over `page` stores. */
export function importedFileType(
  parsed: ParsedMarkdown,
  page: Pick<Page, 'type' | 'frontmatter'>,
  inferred: boolean,
): Page['type'] {
  delete parsed.inferredSubtype;
  alignWithStored(parsed, page, inferred);
  return parsed.type;
}

interface FrontmatterEnvelope {
  prefix: string;
  openLine: string;
  language: string;
  block: string;
  closeLine: string;
  head: string;
  body: string;
  eol: '\n' | '\r\n';
}

interface FrontmatterKeyEdit {
  set: Record<string, unknown>;
  remove: string[];
}

export type PreserveFrontmatterResult =
  | { kind: 'preserved'; content: string }
  | { kind: 'no_frontmatter' }
  | { kind: 'invalid_before' }
  | { kind: 'over_push_scan_cap' }
  | { kind: 'unspliceable' };

/**
 * Mirror markdown.ts stripLeadingBlanksBeforeFence without splitting the whole
 * document: when line 1 is ASCII blank, skip all Unicode-blank lines (trim().length === 0)
 * if the first non-blank line trims to '---'. Returns the offset of that line,
 * or 0 when not lifted (or -1 if every line in text is blank and allowAllBlank).
 */
function leadingFenceOffset(text: string, allowAllBlank = false): number {
  if (!/^[ \t\r]*\n/.test(text)) return 0;
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    const end = nl === -1 ? text.length : nl;
    const line = text.slice(pos, end);
    if (line.trim().length === 0) {
      if (nl === -1) return allowAllBlank ? -1 : 0;
      pos = nl + 1;
      continue;
    }
    if (line.trim() === '---') return pos;
    if (allowAllBlank && nl === -1 && line.replace(/^\uFEFF/, '').startsWith('---')) return pos;
    return 0;
  }
  return allowAllBlank ? -1 : 0;
}

/**
 * Split a markdown document with a leading frontmatter fence into its exact raw
 * envelope components (supporting empty frontmatter blocks, BOM before or after
 * leading blank lines, Unicode blank lines lifted by parseMarkdown,
 * ---yaml/---yml/---json tags, and LF or CRLF line endings).
 */
export function parseFrontmatterEnvelope(text: string): FrontmatterEnvelope | null {
  const liftedOffset = leadingFenceOffset(text);
  const lifted = text.slice(liftedOffset);
  const bomLen = lifted.startsWith('\uFEFF') ? 1 : 0;
  const afterBom = lifted.slice(bomLen);
  const asciiLead = /^(?:[\t ]*\r?\n)*/.exec(afterBom)![0];
  const openOffset = liftedOffset + bomLen + asciiLead.length;
  const afterLead = text.slice(openOffset);
  const openMatch = /^---([^\r\n]*)\r?\n/.exec(afterLead);
  if (!openMatch || openMatch[1]!.startsWith('-') || openMatch[1]!.trimEnd().endsWith('---')) return null;
  const language = openMatch[1]!.trim().toLowerCase();
  if (language !== '' && language !== 'yaml' && language !== 'yml' && language !== 'json') return null;
  const prefix = text.slice(0, openOffset);
  const openLine = openMatch[0];
  const rest = afterLead.slice(openLine.length);
  const closeMatch = FRONTMATTER_CLOSE_RE.exec(rest);
  if (!closeMatch) return null;
  const block = rest.slice(0, closeMatch.index);
  const closeLine = closeMatch[0];
  const body = rest.slice(closeMatch.index + closeLine.length);
  const head = prefix + openLine + block + closeLine;
  const eol: '\n' | '\r\n' = openLine.endsWith('\r\n') ? '\r\n' : '\n';
  return { prefix, openLine, language, block, closeLine, head, body, eol };
}

function joinEnvelope(env: FrontmatterEnvelope, block: string, body: string): string {
  const closeLine = env.closeLine.endsWith('\n') ? env.closeLine : `${env.closeLine}${env.eol}`;
  return env.prefix + env.openLine + block + closeLine + applyEol(body, env.eol);
}

function parseYamlMap(block: string): Record<string, unknown> | null {
  if (!block.trim()) return {};
  try {
    const parsed = loadBoundedYaml(block, { schema: FRONTMATTER_SCHEMA });
    if (parsed === null || parsed === undefined) return {};
    if (typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch { // silent-read-ok: malformed YAML frontmatter fails closed to null so caller falls back to canonical render
    return null;
  }
}

function parseTopLevelKeyLine(line: string): { key: string; rest: string } | null {
  const stripped = line.replace(/\r?\n$/, '');
  if (!stripped || /^[ \t#\-?:,\[\]{}&*!|>%@`]/.test(stripped)) return null;
  let name: string;
  let rest: string;
  if (stripped.startsWith('"')) {
    const m = /^"((?:[^"\\]|\\.)*)"[ \t]*:(.*)$/.exec(stripped);
    if (!m) return null;
    try {
      const parsed = JSON.parse(`"${m[1]}"`);
      if (typeof parsed !== 'string') return null;
      name = parsed;
    } catch { // silent-read-ok: malformed double-quoted YAML key fails closed to null
      return null;
    }
    rest = m[2]!;
  } else if (stripped.startsWith("'")) {
    const m = /^'((?:[^']|'')*)'[ \t]*:(.*)$/.exec(stripped);
    if (!m) return null;
    name = m[1]!.replace(/''/g, "'");
    rest = m[2]!;
  } else {
    const m = /^([^\s#:?,\[\]{}&*!|>'"%@`-](?:[^:\r\n]|:(?![ \t]|$))*?):(?=[ \t]|$)(.*)$/.exec(stripped);
    if (!m) return null;
    name = m[1]!.trim();
    rest = m[2]!;
    if (!name || /(?:^|[ \t])#/.test(name)) return null;
  }
  if (rest.length > 0 && rest[0] !== ' ' && rest[0] !== '\t') return null;
  if (name === '<<') return null;
  return { key: name, rest };
}

/** Single-pass linear check for YAML anchor definitions (`&name`) outside quoted strings and comments. */
function hasYamlAnchor(spanLines: string[]): boolean {
  let quote: '"' | "'" | null = null;
  for (const raw of spanLines) {
    const line = raw.replace(/\r?\n$/, '');
    let canQuote = true;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (quote === '"') {
        if (ch === '\\') { i += 1; continue; }
        if (ch === '"') quote = null;
        continue;
      }
      if (quote === "'") {
        if (ch === "'") {
          if (line[i + 1] === "'") { i += 1; continue; }
          quote = null;
        }
        continue;
      }
      if (ch === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) break;
      if ((ch === '"' || ch === "'") && canQuote) { quote = ch; canQuote = false; continue; }
      if (ch === '&' && (i === 0 || /[\s,\[{]/.test(line[i - 1]!))) {
        const next = line[i + 1];
        if (next && !/[\s,\[\]{}]/.test(next)) return true;
      }
      canQuote = ch === ' ' || ch === '\t' || ch === ':' || ch === ',' || ch === '[' || ch === '{' || ch === '-';
    }
  }
  return false;
}

function formatYamlEntry(key: string, value: unknown, eol: '\n' | '\r\n'): string {
  const dumped = dumpFrontmatterYaml({ [key]: value });
  const withEol = applyEol(dumped, eol);
  return withEol.endsWith(eol) ? withEol : `${withEol}${eol}`;
}

interface TopLevelSpan {
  key: string;
  start: number;
  end: number;
}

interface FlowQuoteState {
  flowDepth: number;
  quote: '"' | "'" | null;
}

const VALUE_PROP_PREFIX_RE = /^[ \t]*(?:(?:&[^\s,\[\]{}]+|![^\s,\[\]{}]*)[ \t]+)*/;
const BLOCK_SCALAR_HEADER_RE = /^([|>])(?:([+-])([1-9])?|([1-9])([+-])?)?[ \t]*(?:#.*)?$/;
const NESTED_BLOCK_SCALAR_BODY_RE = /^(?:[^#:\r\n]*:|-)[ \t]+(?:(?:&[^\s,\[\]{}]+|![^\s,\[\]{}]*)[ \t]+)*[|>](?:([+-])([1-9])?|([1-9])([+-])?)?[ \t]*(?:#.*)?\r?\n?$/;
const NESTED_KEY_VALUE_BODY_RE = /^(?:-[ \t]+)?(?:(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#:?,\[\]{}&*!|>'"]+(?:[ \t]+[^\s#:?,\[\]{}&*!|>'"]+)*)[ \t]*:(?=[ \t]|$)|-(?=[ \t]|$))(.*)$/;

function stripValuePrefix(text: string): string {
  return text.replace(/\r?\n$/, '').replace(VALUE_PROP_PREFIX_RE, '');
}

function explicitBlockIndent(text: string): number | null {
  const m = BLOCK_SCALAR_HEADER_RE.exec(text);
  if (!m) return null;
  const digit = m[3] ?? m[4];
  return digit ? Number(digit) : -1;
}

/** Advance quote and flow bracket depth across one line when already in a flow collection or quoted scalar. */
function advanceFlowOrQuote(line: string, state: FlowQuoteState): FlowQuoteState | null {
  const text = line.replace(/\r?\n$/, '');
  let { flowDepth, quote } = state;
  let canQuote = flowDepth > 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote === '"') {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '"') {
        quote = null;
        canQuote = false;
        if (flowDepth === 0) {
          const tail = text.slice(i + 1).trim();
          if (tail && !tail.startsWith('#')) return null;
          return { flowDepth: 0, quote: null };
        }
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") { i += 1; continue; }
        quote = null;
        canQuote = false;
        if (flowDepth === 0) {
          const tail = text.slice(i + 1).trim();
          if (tail && !tail.startsWith('#')) return null;
          return { flowDepth: 0, quote: null };
        }
      }
      continue;
    }
    if (ch === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t')) break;
    if ((ch === '"' || ch === "'") && canQuote) { quote = ch; canQuote = false; continue; }
    if (ch === '[' || ch === '{') { flowDepth += 1; canQuote = true; continue; }
    if (ch === ']' || ch === '}') {
      flowDepth -= 1;
      if (flowDepth < 0) return null;
      canQuote = false;
      if (flowDepth === 0) {
        const tail = text.slice(i + 1).trim();
        if (tail && !tail.startsWith('#')) return { flowDepth: 0, quote: null };
        return { flowDepth: 0, quote: null };
      }
      continue;
    }
    canQuote = ch === ' ' || ch === '\t' || ch === ',' || ch === ':';
  }
  return { flowDepth, quote };
}

function initialFlowOrQuote(valStart: string): FlowQuoteState | null {
  if (!valStart) return { flowDepth: 0, quote: null };
  if (valStart[0] === '[' || valStart[0] === '{') {
    return advanceFlowOrQuote(valStart, { flowDepth: 0, quote: null });
  }
  if (valStart[0] === '"' || valStart[0] === "'") {
    return advanceFlowOrQuote(valStart.slice(1), { flowDepth: 0, quote: valStart[0] });
  }
  return { flowDepth: 0, quote: null };
}

function leadingSpaces(line: string): number {
  let n = 0;
  while (n < line.length && line[n] === ' ') n += 1;
  return n;
}

function scanTopLevelSpans(lines: string[]): TopLevelSpan[] | null {
  const spans: TopLevelSpan[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (/^[ \t]*(?:#[^\r\n]*)?\r?\n?$/.test(line)) {
      i += 1;
      continue;
    }
    if (/^(?:%|---(?:[ \t]|\r?\n|$)|\.\.\.(?:[ \t]|\r?\n|$)|[\[{]|\?(?:[ \t]|\r?\n|$))/.test(line)) {
      return null;
    }
    const parsed = parseTopLevelKeyLine(line);
    if (!parsed) return null;
    const valStart = stripValuePrefix(parsed.rest);
    const allowZeroIndentSeq = valStart === '' || valStart.startsWith('#');
    let blockMinIndent = explicitBlockIndent(valStart);
    let blockParentIndent = 0;
    let flowState = blockMinIndent === null ? initialFlowOrQuote(valStart) : { flowDepth: 0, quote: null };
    if (!flowState) return null;
    let lastContent = i;
    let j = i + 1;
    while (j < lines.length) {
      const next = lines[j]!;
      if (flowState.flowDepth > 0 || flowState.quote !== null) {
        const advanced = advanceFlowOrQuote(next, flowState);
        if (!advanced) return null;
        flowState = advanced;
        lastContent = j;
        j += 1;
        continue;
      }
      if (/^[ \t]*\r?\n?$/.test(next)) {
        j += 1;
        continue;
      }
      if (/^[ \t]/.test(next)) {
        const indent = leadingSpaces(next);
        if (blockMinIndent !== null) {
          if (blockMinIndent === -1) {
            if (indent > blockParentIndent) blockMinIndent = indent;
            else blockMinIndent = null;
          }
          if (blockMinIndent !== null && indent >= blockMinIndent) {
            lastContent = j;
            j += 1;
            continue;
          }
          blockMinIndent = null;
        }
        if (/^[ \t]*#/.test(next)) {
          j += 1;
          continue;
        }
        lastContent = j;
        const trimmedNext = next.slice(indent);
        const nestedBlock = NESTED_BLOCK_SCALAR_BODY_RE.exec(trimmedNext);
        if (nestedBlock) {
          blockParentIndent = indent;
          const digit = nestedBlock[2] ?? nestedBlock[3];
          blockMinIndent = digit ? blockParentIndent + Number(digit) : -1;
        } else {
          const keyMatch = NESTED_KEY_VALUE_BODY_RE.exec(trimmedNext);
          const nestedVal = keyMatch ? stripValuePrefix(keyMatch[1]!) : '';
          if (nestedVal.startsWith('[') || nestedVal.startsWith('{')) {
            const nestedFlow = initialFlowOrQuote(nestedVal);
            if (!nestedFlow) return null;
            flowState = nestedFlow;
          }
        }
        j += 1;
        continue;
      }
      blockMinIndent = null;
      if (allowZeroIndentSeq && /^-(?:[ \t]|\r?\n|$)/.test(next)) {
        lastContent = j;
        const seqVal = stripValuePrefix(next.slice(1));
        const seqBlock = explicitBlockIndent(seqVal);
        if (seqBlock !== null) {
          blockParentIndent = 0;
          blockMinIndent = seqBlock;
        } else if (seqVal.startsWith('[') || seqVal.startsWith('{')) {
          const seqFlow = initialFlowOrQuote(seqVal);
          if (!seqFlow) return null;
          flowState = seqFlow;
        }
        j += 1;
        continue;
      }
      break;
    }
    if (flowState.flowDepth !== 0 || flowState.quote !== null) return null;
    spans.push({ key: parsed.key, start: i, end: lastContent + 1 });
    i = lastContent + 1;
  }
  return spans;
}

function topLevelYamlKeys(block: string): Set<string> | null {
  if (!block.trim()) return new Set();
  if (!block.endsWith('\n')) return null;
  const spans = scanTopLevelSpans(block.split(/(?<=\n)/));
  return spans ? new Set(spans.map(s => s.key)) : null;
}

/**
 * Splice targeted top-level key additions, updates, and removals into a raw YAML
 * frontmatter block while leaving every untouched line (comments, blank lines,
 * key ordering, quoting, leading zeros, big integers, version strings, bare dates,
 * and EOL style) verbatim. Fails closed (returns null) on ambiguous or complex
 * top-level YAML constructs (flow mappings, directives, merge keys, duplicate
 * edited keys, anchors on edited spans).
 */
function spliceYamlBlock(block: string, edit: FrontmatterKeyEdit, eol: '\n' | '\r\n'): string | null {
  const setKeys = Object.keys(edit.set).filter(k => edit.set[k] !== undefined);
  const removeSet = new Set(edit.remove.filter(k => !Object.hasOwn(edit.set, k) || edit.set[k] === undefined));
  if (setKeys.length === 0 && removeSet.size === 0) return block;
  if (block.length > 0 && !block.endsWith('\n')) return null;

  const lines = block.length ? block.split(/(?<=\n)/) : [];
  const spans = scanTopLevelSpans(lines);
  if (!spans) return null;

  const touchedKeys = new Set([...setKeys, ...removeSet]);
  const spanByKey = new Map<string, TopLevelSpan>();
  for (const span of spans) {
    if (!touchedKeys.has(span.key)) continue;
    if (spanByKey.has(span.key)) return null;
    if (hasYamlAnchor(lines.slice(span.start, span.end))) return null;
    spanByKey.set(span.key, span);
  }

  const replacements = new Map<number, { end: number; text: string }>();
  const appended: string[] = [];
  for (const key of removeSet) {
    const span = spanByKey.get(key);
    if (span) replacements.set(span.start, { end: span.end, text: '' });
  }
  for (const key of setKeys) {
    const formatted = formatYamlEntry(key, edit.set[key], eol);
    const span = spanByKey.get(key);
    if (span) replacements.set(span.start, { end: span.end, text: formatted });
    else appended.push(formatted);
  }

  const out: string[] = [];
  let cursor = 0;
  while (cursor < lines.length) {
    const rep = replacements.get(cursor);
    if (rep) {
      if (rep.text) out.push(rep.text);
      cursor = rep.end;
    } else {
      out.push(lines[cursor]!);
      cursor += 1;
    }
  }
  for (const entry of appended) out.push(entry);
  return out.join('');
}

function buildFrontmatterDiff(
  beforeYaml: Record<string, unknown> | null,
  beforeKeys: ReadonlySet<string>,
  targetYaml: Record<string, unknown>,
  parsedBefore: ParsedMarkdown,
  beforeType: Page['type'],
  parsedTarget: ParsedMarkdown,
  stored?: Pick<Page, 'type' | 'frontmatter'> | null,
  implicitTitleCheck?: 'matches' | 'splice',
): FrontmatterKeyEdit {
  const set: Record<string, unknown> = {};
  const remove: string[] = [];

  if (beforeType !== parsedTarget.type) {
    set.type = Object.hasOwn(targetYaml, 'type') ? targetYaml.type : parsedTarget.type;
  }
  if (implicitTitleCheck === 'splice') {
    set.title = Object.hasOwn(targetYaml, 'title') ? targetYaml.title : parsedTarget.title;
  } else if (implicitTitleCheck !== 'matches' && parsedBefore.title.trim() !== parsedTarget.title.trim()) {
    set.title = Object.hasOwn(targetYaml, 'title') ? targetYaml.title : parsedTarget.title;
  }
  const beforeTags = [...new Set(parsedBefore.tags)].sort();
  const targetTags = [...new Set(parsedTarget.tags)].sort();
  if (digest(beforeTags) !== digest(targetTags)) {
    if (Object.hasOwn(targetYaml, 'tags')) set.tags = targetYaml.tags;
    else if (beforeKeys.has('tags')) remove.push('tags');
  }
  const beforeSlug = beforeYaml && Object.hasOwn(beforeYaml, 'slug')
    ? beforeYaml.slug
    : Object.hasOwn(parsedBefore.frontmatter, 'slug')
      ? parsedBefore.frontmatter.slug
      : undefined;
  if (Object.hasOwn(targetYaml, 'slug')) {
    if (beforeSlug === undefined || digest(beforeSlug) !== digest(targetYaml.slug)) {
      set.slug = targetYaml.slug;
    }
  } else if (beforeKeys.has('slug') && parsedBefore.slug !== parsedTarget.slug) {
    remove.push('slug');
  }

  const beforeFm = comparableFrontmatter(parsedBefore.frontmatter);
  for (const key of RECONCILE_SAFETY_KEYS) {
    if (stored?.frontmatter && Object.hasOwn(stored.frontmatter, key) && !Object.hasOwn(beforeFm, key)) {
      beforeFm[key] = stored.frontmatter[key];
    }
  }
  const targetFm = comparableFrontmatter(parsedTarget.frontmatter);
  for (const key of new Set([...Object.keys(beforeFm), ...Object.keys(targetFm)])) {
    const inBefore = Object.hasOwn(beforeFm, key);
    const inTarget = Object.hasOwn(targetFm, key);
    if (inTarget && (!inBefore || digest(beforeFm[key]) !== digest(targetFm[key]))) {
      set[key] = Object.hasOwn(targetYaml, key) ? targetYaml[key] : targetFm[key];
    } else if (inBefore && !inTarget && beforeKeys.has(key)) {
      remove.push(key);
    }
  }
  return { set, remove };
}

function verifyPreservedRoundTrip(
  spliced: string,
  nextBlock: string | null,
  filePath: string,
  parseOpts: ParseOpts | undefined,
  parsedTarget: ParsedMarkdown,
  edit: FrontmatterKeyEdit,
  stored?: Pick<Page, 'type' | 'frontmatter'> | null,
  inferred = false,
  checkHold = false,
  implicitTitleCheck?: 'matches' | 'splice',
): boolean {
  if (nextBlock !== null) {
    const checkRawYaml = parseYamlMap(nextBlock);
    if (!checkRawYaml) return false;
    if (Object.hasOwn(edit.set, 'slug') && digest(checkRawYaml.slug) !== digest(edit.set.slug)) return false;
  }
  const check = parseMarkdown(spliced, filePath, checkHold ? { ...parseOpts, validate: true } : parseOpts);
  if (checkHold && classifyImportHold(check)) return false;
  if (check.slug !== parsedTarget.slug) return false;
  const alignedCheck = { ...check, frontmatter: { ...check.frontmatter } };
  const checkType = stored && stored.type === parsedTarget.type
    ? importedFileType(alignedCheck, stored, inferred)
    : check.type;
  const checkFm = comparableFrontmatter(alignedCheck.frontmatter);
  const targetFm = comparableFrontmatter(parsedTarget.frontmatter);
  for (const key of RECONCILE_SAFETY_KEYS) {
    if (stored?.frontmatter && Object.hasOwn(stored.frontmatter, key) && !Object.hasOwn(edit.set, key) && !edit.remove.includes(key)) {
      if (!Object.hasOwn(checkFm, key) && Object.hasOwn(targetFm, key)) checkFm[key] = targetFm[key];
    }
  }
  const verifiedImplicitTitle = implicitTitleCheck === 'matches'
    && !Object.hasOwn(edit.set, 'title')
    && !coerceFrontmatterString(alignedCheck.frontmatter.title).trim();
  const actual = fileCanonical({
    ...alignedCheck,
    type: checkType,
    title: verifiedImplicitTitle ? parsedTarget.title : alignedCheck.title,
    frontmatter: checkFm,
  }, alignedCheck.tags);
  const expected = fileCanonical({ ...parsedTarget, frontmatter: targetFm }, parsedTarget.tags);
  return digest(actual) === digest(expected);
}

/**
 * #13043: splice an incoming rendered markdown target (`content`) onto an
 * existing matched file (`before`) while preserving raw YAML frontmatter and
 * LF/CRLF line endings, distinguishing absent/invalid frontmatter and cap
 * overflows from an unsafe splice refusal (`unspliceable`).
 */
export function sameTagSet(a: readonly string[], b: readonly string[]): boolean {
  const sa = [...new Set(a)].sort();
  const sb = [...new Set(b)].sort();
  return sa.length === sb.length && sa.every((t, i) => t === sb[i]);
}

export function preserveMatchedFileFrontmatterResult(
  before: string,
  content: string,
  filePath: string,
  parseOpts?: ParseOpts,
  stored?: Pick<Page, 'type' | 'frontmatter'> | null,
  inferred = false,
  implicitTitleCheck?: 'matches' | 'splice',
  opts?: { omitDbOnlyTags?: boolean },
): PreserveFrontmatterResult {
  const beforeEnv = parseFrontmatterEnvelope(before);
  const contentEnv = parseFrontmatterEnvelope(content);
  if (!beforeEnv || !contentEnv) return { kind: 'no_frontmatter' };

  if (
    beforeEnv.head === contentEnv.head
    && (beforeEnv.eol === '\n' ? !contentEnv.body.includes('\r\n') : !/(?<!\r)\n/.test(contentEnv.body))
  ) {
    return Buffer.byteLength(content, 'utf8') > PUSH_SCAN_MAX_FILE_BYTES
      ? { kind: 'over_push_scan_cap' }
      : { kind: 'preserved', content };
  }

  const beforeYaml = beforeEnv.language === 'json' ? null : parseYamlMap(beforeEnv.block);
  const targetYaml = contentEnv.language === 'json' ? null : parseYamlMap(contentEnv.block);
  if (contentEnv.language !== 'json' && !targetYaml) return { kind: 'unspliceable' };
  const strictBefore = beforeEnv.language !== 'json' && beforeYaml !== null;
  const parsedBefore = parseMarkdown(before, filePath, strictBefore || beforeEnv.language === 'json' ? parseOpts : { ...parseOpts, validate: true });
  if (
    !strictBefore
    && beforeEnv.language !== 'json'
    && (classifyImportHold(parsedBefore) || (parsedBefore.recovery && parsedBefore.recovery.status !== 'recovered'))
  ) {
    return { kind: 'invalid_before' };
  }
  const recoveredYaml = !strictBefore && beforeEnv.language !== 'json' && parsedBefore.recovery?.status === 'recovered'
    ? parseYamlMap(parsedBefore.recovery.block)
    : null;
  const parsedKeys = beforeEnv.language === 'json'
    ? new Set<string>()
    : beforeYaml !== null
      ? new Set(Object.keys(beforeYaml))
      : topLevelYamlKeys(beforeEnv.block);
  const beforeKeys = parsedKeys ?? new Set<string>([
    ...Object.keys(recoveredYaml ?? {}),
    ...Object.keys(parsedBefore.frontmatter),
    ...(parsedBefore.tags.length > 0 ? ['tags'] : []),
  ]);
  const alignedBefore = { ...parsedBefore, frontmatter: { ...parsedBefore.frontmatter } };
  const beforeType = stored
    ? importedFileType(alignedBefore, stored, inferred)
    : parsedBefore.type;
  const parsedTarget = parseMarkdown(content, filePath, parseOpts);
  const beforeHeadBytes = Buffer.byteLength(beforeEnv.head, 'utf8');
  const joinedCloseLine = beforeEnv.closeLine.endsWith('\n') ? beforeEnv.closeLine : `${beforeEnv.closeLine}${beforeEnv.eol}`;

  const tryPreserve = (
    alignedKeys: readonly ('legacy_type' | 'subtype' | 'validate')[],
    omitDbOnlyTags: boolean,
  ): PreserveFrontmatterResult => {
    const extraAligned: Record<string, unknown> = {};
    for (const key of alignedKeys) {
      if (Object.hasOwn(alignedBefore.frontmatter, key) && !Object.hasOwn(parsedBefore.frontmatter, key)) {
        extraAligned[key] = alignedBefore.frontmatter[key];
      }
    }
    const diffBefore = Object.keys(extraAligned).length > 0
      ? { ...parsedBefore, frontmatter: { ...parsedBefore.frontmatter, ...extraAligned } }
      : parsedBefore;
    const effectiveTarget = omitDbOnlyTags
      ? { ...parsedTarget, tags: parsedBefore.tags }
      : parsedTarget;
    const edit = buildFrontmatterDiff(
      beforeYaml ?? recoveredYaml,
      beforeKeys,
      targetYaml ?? {},
      diffBefore,
      beforeType,
      effectiveTarget,
      stored,
      implicitTitleCheck,
    );
    const hasFrontmatterChanges = Object.keys(edit.set).length > 0 || edit.remove.length > 0;
    if (beforeEnv.language === 'json') {
      if (hasFrontmatterChanges || parsedBefore.slug !== effectiveTarget.slug) return { kind: 'unspliceable' };
      if (beforeHeadBytes <= FRONTMATTER_HEAD_MAX_BYTES && Buffer.byteLength(beforeEnv.prefix + beforeEnv.openLine + beforeEnv.block + joinedCloseLine, 'utf8') > FRONTMATTER_HEAD_MAX_BYTES) return { kind: 'unspliceable' };
      const spliced = joinEnvelope(beforeEnv, beforeEnv.block, contentEnv.body);
      if (Buffer.byteLength(spliced, 'utf8') > PUSH_SCAN_MAX_FILE_BYTES) return { kind: 'over_push_scan_cap' };
      return verifyPreservedRoundTrip(spliced, null, filePath, parseOpts, effectiveTarget, edit, stored, inferred, false, implicitTitleCheck)
        ? { kind: 'preserved', content: spliced }
        : { kind: 'unspliceable' };
    }

    const attempt = (keyEdit: FrontmatterKeyEdit): PreserveFrontmatterResult | null => {
      if (!strictBefore && (Object.hasOwn(keyEdit.set, 'slug') || keyEdit.remove.includes('slug'))) return null;
      const nextBlock = spliceYamlBlock(beforeEnv.block, keyEdit, beforeEnv.eol);
      if (nextBlock === null) return null;
      if (beforeHeadBytes <= FRONTMATTER_HEAD_MAX_BYTES && Buffer.byteLength(beforeEnv.prefix + beforeEnv.openLine + nextBlock + joinedCloseLine, 'utf8') > FRONTMATTER_HEAD_MAX_BYTES) return null;
      const spliced = joinEnvelope(beforeEnv, nextBlock, contentEnv.body);
      if (Buffer.byteLength(spliced, 'utf8') > PUSH_SCAN_MAX_FILE_BYTES) return { kind: 'over_push_scan_cap' };
      return verifyPreservedRoundTrip(spliced, strictBefore ? nextBlock : null, filePath, parseOpts, effectiveTarget, keyEdit, stored, inferred, !strictBefore, implicitTitleCheck)
        ? { kind: 'preserved', content: spliced }
        : null;
    };

    const direct = attempt(edit);
    if (direct !== null) return direct;

    if (implicitTitleCheck !== 'matches' && (!beforeKeys.has('title') || !coerceFrontmatterString(beforeYaml?.title).trim()) && !Object.hasOwn(edit.set, 'title') && Object.hasOwn(targetYaml!, 'title')) {
      const withTitle = attempt({ set: { ...edit.set, title: targetYaml!.title }, remove: edit.remove });
      if (withTitle !== null) return withTitle;
    }
    return { kind: 'unspliceable' };
  };

  const omitTags = opts?.omitDbOnlyTags === true;
  const first = tryPreserve(['legacy_type', 'subtype'], omitTags);
  if (first.kind !== 'unspliceable') return first;
  if (
    !Object.hasOwn(parsedBefore.frontmatter, 'validate')
    && alignedBefore.frontmatter.validate === false
    && parsedTarget.frontmatter.validate === false
  ) {
    return tryPreserve(['legacy_type', 'subtype', 'validate'], omitTags);
  }
  return first;
}

/** Recursively sorts plain-object keys into PostgreSQL JSONB key order (UTF-8 byte length ascending, then UTF-8 byte order). */
export function sortJsonbKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map(sortJsonbKeys) as unknown as T;
  if (!value || typeof value !== 'object' || value instanceof Date || Object.getPrototypeOf(value) !== Object.prototype) return value;
  const out: Record<string, unknown> = {};
  const keys = Object.keys(value as Record<string, unknown>).sort((a, b) => {
    const ba = Buffer.from(a, 'utf8');
    const bb = Buffer.from(b, 'utf8');
    return ba.length !== bb.length ? ba.length - bb.length : Buffer.compare(ba, bb);
  });
  for (const key of keys) out[key] = sortJsonbKeys((value as Record<string, unknown>)[key]);
  return out as T;
}

function isJsonbRoundTripSafe(value: unknown): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0);
  if (Array.isArray(value)) return value.every(isJsonbRoundTripSafe);
  if (typeof value !== 'object' || value instanceof Date || Object.getPrototypeOf(value) !== Object.prototype) return false;
  return Object.values(value as Record<string, unknown>).every(isJsonbRoundTripSafe);
}

/**
 * True iff `headPrefix` starts with a canonical LF `serializeMarkdown` frontmatter block in PostgreSQL JSONB key order
 * with only JSONB-round-trip-safe values (no comments, no custom quoting or leading-zero formatting, no Date/NaN/Inf/-0,
 * no custom key order, no CRLF, no BOM/leading blanks, no omitted type/title, no non-strict YAML). When true, a streamed
 * withdrawal mirror has no raw YAML formatting to preserve and can emit its canonical streamed export directly.
 */
export function isCanonicalJsonbFileHead(
  headPrefix: { length: number; subarray(start?: number, end?: number): Uint8Array },
  filePath: string,
  parseOpts: ParseOpts = {},
): boolean {
  const rawHead = Buffer.from(headPrefix.subarray(0, Math.min(headPrefix.length, FRONTMATTER_HEAD_MAX_BYTES))).toString('utf8');
  const env = parseFrontmatterEnvelope(rawHead);
  if (!env || env.prefix !== '' || env.language !== '' || env.openLine !== '---\n' || env.closeLine !== '---\n' || env.eol !== '\n' || !env.body.startsWith('\n')) return false;
  const parsed = parseMarkdown(env.head + '\n', filePath, parseOpts);
  if (parsed.errors?.length || parsed.recovery) return false;
  if (!isJsonbRoundTripSafe(parsed.frontmatter)) return false;
  const orderedFm = sortJsonbKeys(slugStampedFrontmatter(filePath, parsed.frontmatter));
  const fullFrontmatter: Record<string, unknown> = { type: parsed.type, title: parsed.title, ...orderedFm };
  if (parsed.tags.length > 0) fullFrontmatter.tags = parsed.tags;
  const canonicalHead = `${stringifyDataFrontmatter('', fullFrontmatter).trim()}\n`;
  return env.head === canonicalHead;
}

export function preserveMatchedFileFrontmatter(
  before: string,
  content: string,
  filePath: string,
  parseOpts?: ParseOpts,
  stored?: Pick<Page, 'type' | 'frontmatter'> | null,
  inferred = false,
): string | null {
  const res = preserveMatchedFileFrontmatterResult(before, content, filePath, parseOpts, stored, inferred);
  return res.kind === 'preserved' ? res.content : null;
}

/**
 * #13043: preserve raw YAML frontmatter and LF/CRLF line endings on a streamed
 * segmented page write (`add_tag`, `remove_tag`, `append_page`) without
 * loading the segmented body into memory.
 */
/** Check whether a segmented file on disk has raw frontmatter bytes not already committed in Git HEAD (#8896). */
export async function segmentedFileFrontmatterUnverified(
  root: string,
  filePath: string,
  canonicalHead: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const headBytes = readFileHeadPrefix(filePath);
  if (!headBytes) return false;
  const headText = headBytes.toString('utf8');
  const env = parseFrontmatterEnvelope(headText);
  if (!env) return isTruncatedFrontmatterHead(headText, headBytes.length);
  if (env.head === canonicalHead) return false;
  return !await addsOnlyPageWrite(root, filePath, env.head, canonicalHead, signal);
}

function isTruncatedFrontmatterHead(prefix: string, totalLength: number): boolean {
  if (totalLength < FRONTMATTER_HEAD_MAX_BYTES) return false;
  const liftedOffset = leadingFenceOffset(prefix, true);
  if (liftedOffset === -1) return true;
  const lifted = prefix.slice(liftedOffset);
  const raw = lifted.startsWith('\uFEFF') ? lifted.slice(1) : lifted;
  const afterLead = raw.replace(/^(?:[\t ]*\r?\n)*/, '');
  if (!afterLead.length) return true;
  const openMatch = /^---([^\r\n]*)(?:\r?\n|$)/.exec(afterLead);
  if (!openMatch || openMatch[1]!.startsWith('-') || openMatch[1]!.trimEnd().endsWith('---')) return false;
  const lang = openMatch[1]!.trim().toLowerCase();
  return lang === '' || lang === 'yaml' || lang === 'yml' || lang === 'json';
}

function convertChunkToCrlf(chunk: Uint8Array, prevCr: boolean): { out: Uint8Array; prevCr: boolean } {
  if (!chunk.length) return { out: chunk, prevCr };
  // Byte-level LF -> CRLF: 0x0a/0x0d never occur inside multi-byte UTF-8 sequences.
  let extra = 0;
  for (let idx = 0; idx < chunk.length; idx++) {
    if (chunk[idx] === 0x0a && (idx === 0 ? !prevCr : chunk[idx - 1] !== 0x0d)) extra += 1;
  }
  const nextPrevCr = chunk[chunk.length - 1] === 0x0d;
  if (extra === 0) return { out: chunk, prevCr: nextPrevCr };
  const out = Buffer.allocUnsafe(chunk.length + extra);
  let w = 0;
  for (let idx = 0; idx < chunk.length; idx++) {
    const b = chunk[idx]!;
    if (b === 0x0a && (idx === 0 ? !prevCr : chunk[idx - 1] !== 0x0d)) out[w++] = 0x0d;
    out[w++] = b;
  }
  return { out, prevCr: nextPrevCr };
}

export async function preserveStreamedFileFrontmatter(
  engine: BrainEngine,
  before: { length: number; subarray(start?: number, end?: number): Uint8Array },
  content: StreamedFileContent,
  filePath: string,
  parseOpts?: ParseOpts,
  stored?: Pick<Page, 'type' | 'frontmatter'> | null,
  maxBytes?: number,
): Promise<
  | { kind: 'unchanged' }
  | { kind: 'preserved'; content: StreamedFileContent; unverifiedRawFrontmatter: boolean; preservedHead: string; renderedHead: string }
  | { kind: 'unspliceable' }
  | { kind: 'over_push_scan_cap' }
> {
  const prefix = Buffer.from(before.subarray(0, Math.min(before.length, FRONTMATTER_HEAD_MAX_BYTES))).toString('utf8');
  const beforeEnv = parseFrontmatterEnvelope(prefix);
  if (!beforeEnv) return isTruncatedFrontmatterHead(prefix, before.length) ? { kind: 'unspliceable' } : { kind: 'unchanged' };
  let firstChunk: string | null = null;
  for await (const chunk of content.pieces(engine)) {
    firstChunk = Buffer.from(chunk).toString('utf8');
    break;
  }
  if (!firstChunk) return { kind: 'unchanged' };
  const contentEnv = parseFrontmatterEnvelope(firstChunk);
  if (!contentEnv || contentEnv.body.trim().length > 0) return { kind: 'unchanged' };
  if (beforeEnv.head === contentEnv.head && beforeEnv.eol === '\n') return { kind: 'unchanged' };

  const implicitTitleCheck = !headHasExplicitTitle(beforeEnv.head, parseOpts)
    ? await streamedImplicitTitleCheck(engine, beforeEnv, contentEnv, content, filePath, parseOpts)
    : undefined;
  const spliced = preserveMatchedFileFrontmatterResult(
    `${beforeEnv.head}${applyEol('\nbody\n', beforeEnv.eol)}`,
    `${contentEnv.head}\nbody\n`,
    filePath,
    parseOpts,
    stored,
    false,
    implicitTitleCheck,
  );
  if (spliced.kind === 'unspliceable') return { kind: 'unspliceable' };
  if (spliced.kind === 'over_push_scan_cap') return { kind: 'over_push_scan_cap' };
  if (spliced.kind !== 'preserved') return { kind: 'unchanged' };
  const splicedEnv = parseFrontmatterEnvelope(spliced.content);
  if (!splicedEnv) return { kind: 'unchanged' };
  if (Buffer.byteLength(splicedEnv.head, 'utf8') > FRONTMATTER_HEAD_MAX_BYTES) return { kind: 'unspliceable' };
  const preservedHead = splicedEnv.head + applyEol(contentEnv.body, beforeEnv.eol);
  const eol = beforeEnv.eol;
  const wrapped = await StreamedFileContent.measure(engine, async function* (exec) {
    let first = true;
    let prevCr = preservedHead.endsWith('\r');
    for await (const chunk of content.pieces(exec)) {
      if (first) {
        first = false;
        yield preservedHead;
        continue;
      }
      if (eol === '\n') {
        yield chunk;
        continue;
      }
      if (!chunk.length) continue;
      const conv = convertChunkToCrlf(chunk, prevCr);
      prevCr = conv.prevCr;
      yield conv.out;
    }
  });
  if (maxBytes !== undefined && wrapped.bytes > maxBytes) return { kind: 'over_push_scan_cap' };
  return {
    kind: 'preserved',
    content: wrapped,
    unverifiedRawFrontmatter: splicedEnv.head !== contentEnv.head,
    preservedHead: splicedEnv.head,
    renderedHead: contentEnv.head,
  };
}

const FRONTMATTER_SPLICE_REFUSED_SUGGESTION = 'Edit the frontmatter in the canonical file directly and sync, or keep this write body-only so the raw frontmatter stays untouched.';
const FRONTMATTER_OVER_CAP_SUGGESTION = `Trim the page or convert its line endings directly so the preserved file stays at or under ${PUSH_SCAN_MAX_FILE_BYTES} bytes, then retry.`;

function headExplicitTitle(head: string, parseOpts?: ParseOpts): string {
  try {
    return coerceFrontmatterString(parseMarkdownHead(head, parseOpts).frontmatter.title).trim();
  } catch { // silent-read-ok: unparseable frontmatter head has no explicit title, so scan body conservatively
    return '';
  }
}

function headHasExplicitTitle(head: string, parseOpts?: ParseOpts): boolean {
  return headExplicitTitle(head, parseOpts).length > 0;
}

function targetTitleForHead(head: string, filePath: string, parseOpts?: ParseOpts): string {
  const explicit = headExplicitTitle(head, parseOpts);
  if (explicit) return explicit;
  return parseMarkdown(`${head}\nbody\n`, filePath, parseOpts).title.trim();
}

function stringImplicitTitleCheck(
  beforeEnv: FrontmatterEnvelope,
  contentEnv: FrontmatterEnvelope,
  filePath: string,
  parseOpts: ParseOpts | undefined,
): 'matches' | 'splice' {
  const targetTitle = targetTitleForHead(contentEnv.head, filePath, parseOpts);
  const scanner = new BodyScanner(filePath, parseOpts);
  scanner.push(Buffer.from(joinEnvelope(beforeEnv, beforeEnv.block, contentEnv.body), 'utf8'));
  const scan = scanner.finish();
  return scan.kind === 'ok' && scan.parsed.title.trim() === targetTitle ? 'matches' : 'splice';
}

async function streamedImplicitTitleCheck(
  engine: BrainEngine,
  beforeEnv: FrontmatterEnvelope,
  contentEnv: FrontmatterEnvelope,
  content: StreamedFileContent,
  filePath: string,
  parseOpts: ParseOpts | undefined,
): Promise<'matches' | 'splice'> {
  const targetTitle = targetTitleForHead(contentEnv.head, filePath, parseOpts);
  const scanner = new BodyScanner(filePath, parseOpts);
  const lead = joinEnvelope(beforeEnv, beforeEnv.block, contentEnv.body);
  scanner.push(Buffer.from(lead, 'utf8'));
  let first = true;
  let prevCr = lead.endsWith('\r');
  for await (const chunk of content.pieces(engine)) {
    if (first) {
      first = false;
      continue;
    }
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (beforeEnv.eol === '\r\n') {
      const conv = convertChunkToCrlf(bytes, prevCr);
      prevCr = conv.prevCr;
      scanner.push(conv.out);
    } else {
      scanner.push(bytes);
    }
  }
  const scan = scanner.finish();
  return scan.kind === 'ok' && scan.parsed.title.trim() === targetTitle ? 'matches' : 'splice';
}

/** Finalize a matched canonical file target: splice raw YAML/EOL on strings and streams, or refuse on unspliceable/over-cap valid YAML. */
export function preservePrefixFileFrontmatterResult(
  before: { length: number; subarray(start?: number, end?: number): Uint8Array },
  content: string,
  filePath: string,
  parseOpts?: ParseOpts,
  stored?: Pick<Page, 'type' | 'frontmatter'> | null,
): PreserveFrontmatterResult {
  const prefix = Buffer.from(before.subarray(0, Math.min(before.length, FRONTMATTER_HEAD_MAX_BYTES))).toString('utf8');
  const beforeEnv = parseFrontmatterEnvelope(prefix);
  if (!beforeEnv) return isTruncatedFrontmatterHead(prefix, before.length) ? { kind: 'unspliceable' } : { kind: 'no_frontmatter' };
  const contentEnv = parseFrontmatterEnvelope(content);
  if (!contentEnv) return { kind: 'no_frontmatter' };
  const implicitTitleCheck = !headHasExplicitTitle(beforeEnv.head, parseOpts)
    ? stringImplicitTitleCheck(beforeEnv, contentEnv, filePath, parseOpts)
    : undefined;
  const spliced = preserveMatchedFileFrontmatterResult(
    `${beforeEnv.head}${applyEol('\nbody\n', beforeEnv.eol)}`,
    `${contentEnv.head}\nbody\n`,
    filePath,
    parseOpts,
    stored,
    false,
    implicitTitleCheck,
  );
  if (spliced.kind !== 'preserved') return spliced;
  const splicedEnv = parseFrontmatterEnvelope(spliced.content);
  if (!splicedEnv) return { kind: 'no_frontmatter' };
  if (Buffer.byteLength(splicedEnv.head, 'utf8') > FRONTMATTER_HEAD_MAX_BYTES) return { kind: 'unspliceable' };
  const finalContent = splicedEnv.head + applyEol(contentEnv.body, beforeEnv.eol);
  if (Buffer.byteLength(finalContent, 'utf8') > PUSH_SCAN_MAX_FILE_BYTES) return { kind: 'over_push_scan_cap' };
  return { kind: 'preserved', content: finalContent };
}

export async function finalizeMatchedFileTarget(
  engine: BrainEngine,
  args: {
    slug: string;
    root: string;
    path: string;
    snapshot: PageSnapshot;
    before: { length: number; subarray(start?: number, end?: number): Uint8Array };
    beforeUtf8: string | null;
    beforeHash: string;
    content: string | Uint8Array | StreamedFileContent | null;
    matches: boolean;
    expectedHeadPin: GitHeadPin | undefined;
    activePack?: ParseOpts['activePack'];
    exactContent?: boolean;
    allowCanonicalFallbackForErasure?: boolean;
    keptWithoutTag?: boolean;
    clock?: ClaimPhaseClock;
  },
): Promise<{ path: string; root: string; content: string | Uint8Array | StreamedFileContent | null; expectedBeforeHash: string; expectedHeadPin?: GitHeadPin; unverifiedRawFrontmatter?: boolean; keptOmittedTag?: boolean }> {
  const { slug, root, path, snapshot, before, beforeUtf8, beforeHash, content, matches, expectedHeadPin, activePack, exactContent, allowCanonicalFallbackForErasure, keptWithoutTag, clock } = args;
  const pin = expectedHeadPin ? { expectedHeadPin } : {};
  if (matches && !exactContent && typeof content === 'string') {
    const omitDbOnlyTags = Boolean(
      keptWithoutTag
      && beforeUtf8 !== null
      && sameTagSet(parseMarkdown(content, slug, { activePack }).tags, snapshot.tags),
    );
    const res = beforeUtf8 !== null
      ? preserveMatchedFileFrontmatterResult(beforeUtf8, content, slug, { activePack }, snapshot.page, false, undefined, { omitDbOnlyTags })
      : preservePrefixFileFrontmatterResult(before, content, slug, { activePack }, snapshot.page);
    const keptOmittedTag = omitDbOnlyTags && res.kind === 'preserved';
    if (res.kind === 'unspliceable') {
      if (!allowCanonicalFallbackForErasure) {
        throw opError('source_changed', 'Cannot safely update frontmatter without rewriting raw YAML syntax or comments.', FRONTMATTER_SPLICE_REFUSED_SUGGESTION, { detail: 'frontmatter_splice_refused' });
      }
    }
    if (res.kind === 'over_push_scan_cap') {
      if (!allowCanonicalFallbackForErasure || Buffer.byteLength(content, 'utf8') > PUSH_SCAN_MAX_FILE_BYTES) {
        throw opError('request_too_large', 'Preserving raw frontmatter and line endings would exceed the pre-push secret-scan cap.', FRONTMATTER_OVER_CAP_SUGGESTION, { detail: 'frontmatter_over_push_scan_cap' });
      }
    }
    const finalContent = res.kind === 'preserved' ? res.content : content;
    return { path, root, content: finalContent, expectedBeforeHash: beforeHash, ...pin, ...(finalContent !== content ? { unverifiedRawFrontmatter: true } : {}), ...(keptOmittedTag ? { keptOmittedTag: true } : {}) };
  }
  if (matches && !exactContent && isStreamedContent(content)) {
    const streamed = await preserveStreamedFileFrontmatter(engine, before, content, slug, { activePack }, snapshot.page);
    if (streamed.kind === 'unspliceable') {
      if (!allowCanonicalFallbackForErasure) {
        throw opError('source_changed', 'Cannot safely update frontmatter without rewriting raw YAML syntax or comments.', FRONTMATTER_SPLICE_REFUSED_SUGGESTION, { detail: 'frontmatter_splice_refused' });
      }
    }
    if (streamed.kind === 'over_push_scan_cap') {
      if (!allowCanonicalFallbackForErasure) {
        throw opError('request_too_large', 'Preserving raw frontmatter and line endings would exceed the pre-push secret-scan cap.', FRONTMATTER_OVER_CAP_SUGGESTION, { detail: 'frontmatter_over_push_scan_cap' });
      }
    }
    if (streamed.kind === 'preserved') {
      const unverified = streamed.unverifiedRawFrontmatter
        && !await waitingOnWhile(clock, 'git', () => addsOnlyPageWrite(root, path, streamed.preservedHead, streamed.renderedHead, clock?.signal));
      return { path, root, content: streamed.content, expectedBeforeHash: beforeHash, ...pin, ...(unverified ? { unverifiedRawFrontmatter: true } : {}) };
    }
  }
  return { path, root, content, expectedBeforeHash: beforeHash, ...pin };
}

/**
 * #8109 / #13043: the file a write publishes over a canonical file that differs from the database only in frontmatter,
 * or null when the write must refuse as drift.
 */
export const SPLICE_REFUSED_KEYS = new Set([
  ...PROTECTED_FRONTMATTER_KEYS,
  'trust_tier',
  'transcript_import',
  'source_url',
  'clipped_at',
  'clipper',
  'dream_generated',
]);

/**
 * #13043 / #13398: strict canonical Git crash replay for a kept-import omitted-tag page.
 * Proves the pre-write parent blob matched `keptWithoutTag` and that splicing `content` onto
 * that preimage with `omitDbOnlyTags: true` reproduces `beforeUtf8` byte-for-byte.
 */
export async function matchStrictKeptImportReplay(
  root: string,
  path: string,
  slug: string,
  beforeUtf8: string,
  beforeHash: string,
  content: string,
  snapshot: PageSnapshot,
  isKeptPreimage: (candidate: string, hash: string) => Promise<boolean>,
  activePack?: ParseOpts['activePack'],
  clock?: ClaimPhaseClock,
): Promise<{ path: string; root: string; content: string; expectedBeforeHash: string; keptOmittedTag: true; unverifiedRawFrontmatter?: boolean } | null> {
  if (!sameTagSet(parseMarkdown(content, slug, { activePack }).tags, snapshot.tags)) return null;
  const preimageBytes = await waitingOnWhile(clock, 'git', () => committedParentBlobBytes(root, path, PUSH_SCAN_MAX_FILE_BYTES, clock?.signal));
  if (!preimageBytes) return null;
  const preimageRaw = preimageBytes.toString('utf8');
  if (!Buffer.from(preimageRaw, 'utf8').equals(preimageBytes)) return null;
  const candidates = beforeUtf8.includes('\r\n') && !preimageRaw.includes('\r\n')
    ? [preimageRaw, preimageRaw.replace(/\n/g, '\r\n')]
    : [preimageRaw];
  for (const candidate of candidates) {
    if (!await isKeptPreimage(candidate, sha256(candidate))) continue;
    const replayed = preserveMatchedFileFrontmatterResult(candidate, content, slug, { activePack }, snapshot.page, false, undefined, { omitDbOnlyTags: true });
    if (replayed.kind === 'preserved' && replayed.content === beforeUtf8) {
      return { path, root, content: replayed.content, expectedBeforeHash: beforeHash, keptOmittedTag: true, ...(replayed.content !== content ? { unverifiedRawFrontmatter: true } : {}) };
    }
  }
  return null;
}

export async function frontmatterDriftWrite(
  engine: BrainEngine,
  slug: string,
  fileText: string,
  snapshot: PageSnapshot,
  content: string | null,
  activePack?: ParseOpts['activePack'],
): Promise<string | null> {
  snapshot = (await materializedSnapshot(engine, snapshot))!;
  const file = parseMarkdown(fileText, slug, { activePack });
  const type = importedFileType(file, snapshot.page, false);
  const bodies = await overlayCanonicalBodies(
    engine.executeRaw.bind(engine),
    file.compiled_truth,
    file.timeline ?? '',
    snapshot.withdrawals,
    { sourceId: snapshot.page.source_id, marker: snapshot.globalPurges, withdrawalMarker: snapshot.globalWithdrawals },
  );
  const bare = (page: Parameters<typeof fileCanonical>[0], tags: string[]) =>
    digest(fileCanonical({ ...page, frontmatter: {} }, tags));
  if (!storedReadings(snapshot.page).some(page => bare({ ...file, type, ...bodies }, file.tags) === bare(page, snapshot.tags))) {
    return null;
  }
  const fileFrontmatter = comparableFrontmatter(withoutSafetyAssessments(file.frontmatter));
  const stored = comparableFrontmatter(withoutSafetyAssessments(snapshot.page.frontmatter ?? {}));
  const drifted = [...new Set([...Object.keys(fileFrontmatter), ...Object.keys(stored)])].filter(
    key => digest(fileFrontmatter[key] ?? null) !== digest(stored[key] ?? null),
  );
  if (!drifted.length || drifted.some(key => POLICY_KEYS.has(key) || protectedReconcileKey(key) || SPLICE_REFUSED_KEYS.has(key))) {
    return null;
  }
  const fileEnv = parseFrontmatterEnvelope(fileText);
  if (!fileEnv) return null;
  if (content === null) return '';
  const incoming = parseMarkdown(content, slug, { activePack });
  if (
    digest(comparableFrontmatter(withoutSafetyAssessments(incoming.frontmatter))) !== digest(stored)
    || bare({ ...incoming, compiled_truth: '', timeline: '' }, incoming.tags) !== bare({ ...snapshot.page, compiled_truth: '', timeline: '' }, snapshot.tags)
  ) {
    return null;
  }
  const contentEnv = parseFrontmatterEnvelope(content);
  if (!contentEnv) return null;
  const joinedCloseLine = fileEnv.closeLine.endsWith('\n') ? fileEnv.closeLine : `${fileEnv.closeLine}${fileEnv.eol}`;
  if (Buffer.byteLength(fileEnv.prefix + fileEnv.openLine + fileEnv.block + joinedCloseLine, 'utf8') > FRONTMATTER_HEAD_MAX_BYTES) {
    return null;
  }
  const spliced = joinEnvelope(fileEnv, fileEnv.block, contentEnv.body);
  if (Buffer.byteLength(spliced, 'utf8') > PUSH_SCAN_MAX_FILE_BYTES) return null;
  const check = parseMarkdown(spliced, slug, { activePack });
  const checkType = importedFileType(check, snapshot.page, false);
  return digest(check.frontmatter) === digest(file.frontmatter)
    && check.title.trim() === file.title.trim()
    && checkType === incoming.type
    && digest([...new Set(check.tags)].sort()) === digest([...new Set(file.tags)].sort())
    && normalizeLf(check.compiled_truth) === normalizeLf(incoming.compiled_truth)
    && normalizeLf(check.timeline ?? '') === normalizeLf(incoming.timeline ?? '')
    ? spliced
    : null;
}
