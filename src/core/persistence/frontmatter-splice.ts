import type { BrainEngine } from '../engine.ts';
import type { Page } from '../types.ts';
import { dumpFrontmatterYaml, FRONTMATTER_CLOSE_RE, FRONTMATTER_SCHEMA, loadBoundedYaml, stringifyDataFrontmatter } from '../data-frontmatter.ts';
import {
  classifyImportHold,
  coerceFrontmatterString,
  comparableFrontmatter,
  embeddedTitleLineValue,
  h1TitleLineValue,
  needsEmptyTimelineSentinel,
  parseMarkdown,
  parseMarkdownHead,
  slugStampedFrontmatter,
  splitBody,
  type ParsedMarkdown,
  type ParseOpts,
} from '../markdown.ts';
import { PROTECTED_FRONTMATTER_KEYS } from '../frontmatter-recovery.ts';
import { FRONTMATTER_HEAD_MAX_BYTES } from '../page-body/limits.ts';
import { PUSH_SCAN_MAX_FILE_BYTES } from '../page-size-policy.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { overlayCanonicalBodies } from '../page-state/snapshot.ts';
import { alignWithStored } from './align-stored.ts';
import { digest } from './digest.ts';
import { opError } from '../ops/contract.ts';
import { waitingOnWhile, type ClaimPhaseClock } from './claim-phase.ts';
import type { GitHeadPin } from './effect-model.ts';
import { FileBytes, isStreamedContent, readFileHeadPrefix, StreamedFileContent } from './large-file.ts';
import { addsOnlyPageWrite } from './pending-import.ts';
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
  bom: string;
  leading: string;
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
 * Split a markdown document with a leading frontmatter fence into its exact raw
 * envelope components (supporting empty frontmatter blocks, BOM, leading blank
 * lines, `---yaml`/`---yml`/`---json` tags, and LF or CRLF line endings).
 */
export function parseFrontmatterEnvelope(text: string): FrontmatterEnvelope | null {
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const raw = text.slice(bom.length);
  const leading = /^(?:[\t ]*\r?\n)*/.exec(raw)![0];
  const afterLead = raw.slice(leading.length);
  const openMatch = /^---([^\r\n]*)\r?\n/.exec(afterLead);
  if (!openMatch || openMatch[1]!.startsWith('-') || openMatch[1]!.trimEnd().endsWith('---')) return null;
  const language = openMatch[1]!.trim().toLowerCase();
  if (language !== '' && language !== 'yaml' && language !== 'yml' && language !== 'json') return null;
  const openLine = openMatch[0];
  const rest = afterLead.slice(openLine.length);
  const closeMatch = FRONTMATTER_CLOSE_RE.exec(rest);
  if (!closeMatch) return null;
  const block = rest.slice(0, closeMatch.index);
  const closeLine = closeMatch[0];
  const body = rest.slice(closeMatch.index + closeLine.length);
  const head = bom + leading + openLine + block + closeLine;
  const eol: '\n' | '\r\n' = openLine.endsWith('\r\n') ? '\r\n' : '\n';
  return { bom, leading, openLine, language, block, closeLine, head, body, eol };
}

function joinEnvelope(env: FrontmatterEnvelope, block: string, body: string): string {
  const closeLine = env.closeLine.endsWith('\n') ? env.closeLine : `${env.closeLine}${env.eol}`;
  return env.bom + env.leading + env.openLine + block + closeLine + applyEol(body, env.eol);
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
const NESTED_BLOCK_SCALAR_RE = /^([ ]*)(?:[^#:\r\n]*:|-)[ \t]+(?:(?:&[^\s,\[\]{}]+|![^\s,\[\]{}]*)[ \t]+)*[|>](?:([+-])([1-9])?|([1-9])([+-])?)?[ \t]*(?:#.*)?\r?\n?$/;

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
        const nestedBlock = NESTED_BLOCK_SCALAR_RE.exec(next);
        if (nestedBlock) {
          blockParentIndent = nestedBlock[1]!.length;
          const digit = nestedBlock[3] ?? nestedBlock[4];
          blockMinIndent = digit ? blockParentIndent + Number(digit) : -1;
        } else {
          const keyMatch = /^[ ]*(?:-[ \t]+)?(?:(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#:?,\[\]{}&*!|>'"]+(?:[ \t]+[^\s#:?,\[\]{}&*!|>'"]+)*)[ \t]*:(?=[ \t]|$)|-(?=[ \t]|$))(.*)$/.exec(next);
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
): FrontmatterKeyEdit {
  const set: Record<string, unknown> = {};
  const remove: string[] = [];

  if (beforeType !== parsedTarget.type) {
    set.type = Object.hasOwn(targetYaml, 'type') ? targetYaml.type : parsedTarget.type;
  }
  if (parsedBefore.title.trim() !== parsedTarget.title.trim()) {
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
  const actual = fileCanonical({ ...alignedCheck, type: checkType, frontmatter: checkFm }, alignedCheck.tags);
  const expected = fileCanonical({ ...parsedTarget, frontmatter: targetFm }, parsedTarget.tags);
  return digest(actual) === digest(expected);
}

/**
 * #13043: splice an incoming rendered markdown target (`content`) onto an
 * existing matched file (`before`) while preserving raw YAML frontmatter and
 * LF/CRLF line endings, distinguishing absent/invalid frontmatter and cap
 * overflows from an unsafe splice refusal (`unspliceable`).
 */
export function preserveMatchedFileFrontmatterResult(
  before: string,
  content: string,
  filePath: string,
  parseOpts?: ParseOpts,
  stored?: Pick<Page, 'type' | 'frontmatter'> | null,
  inferred = false,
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
  const diffBefore = Object.hasOwn(alignedBefore.frontmatter, 'legacy_type') && !Object.hasOwn(parsedBefore.frontmatter, 'legacy_type')
    ? { ...parsedBefore, frontmatter: { ...parsedBefore.frontmatter, legacy_type: alignedBefore.frontmatter.legacy_type } }
    : parsedBefore;
  const parsedTarget = parseMarkdown(content, filePath, parseOpts);

  const edit = buildFrontmatterDiff(
    beforeYaml ?? recoveredYaml,
    beforeKeys,
    targetYaml ?? {},
    diffBefore,
    beforeType,
    parsedTarget,
    stored,
  );
  const hasFrontmatterChanges = Object.keys(edit.set).length > 0 || edit.remove.length > 0;
  if (beforeEnv.language === 'json') {
    if (hasFrontmatterChanges || parsedBefore.slug !== parsedTarget.slug) return { kind: 'unspliceable' };
    const spliced = joinEnvelope(beforeEnv, beforeEnv.block, contentEnv.body);
    if (Buffer.byteLength(spliced, 'utf8') > PUSH_SCAN_MAX_FILE_BYTES) return { kind: 'over_push_scan_cap' };
    return verifyPreservedRoundTrip(spliced, null, filePath, parseOpts, parsedTarget, edit, stored, inferred)
      ? { kind: 'preserved', content: spliced }
      : { kind: 'unspliceable' };
  }

  const attempt = (keyEdit: FrontmatterKeyEdit): PreserveFrontmatterResult | null => {
    if (!strictBefore && (Object.hasOwn(keyEdit.set, 'slug') || keyEdit.remove.includes('slug'))) return null;
    const nextBlock = spliceYamlBlock(beforeEnv.block, keyEdit, beforeEnv.eol);
    if (nextBlock === null) return null;
    const spliced = joinEnvelope(beforeEnv, nextBlock, contentEnv.body);
    if (Buffer.byteLength(spliced, 'utf8') > PUSH_SCAN_MAX_FILE_BYTES) return { kind: 'over_push_scan_cap' };
    return verifyPreservedRoundTrip(spliced, strictBefore ? nextBlock : null, filePath, parseOpts, parsedTarget, keyEdit, stored, inferred, !strictBefore)
      ? { kind: 'preserved', content: spliced }
      : null;
  };

  const direct = attempt(edit);
  if (direct !== null) return direct;

  if ((!beforeKeys.has('title') || !coerceFrontmatterString(beforeYaml?.title).trim()) && !Object.hasOwn(edit.set, 'title') && Object.hasOwn(targetYaml!, 'title')) {
    const withTitle = attempt({ set: { ...edit.set, title: targetYaml!.title }, remove: edit.remove });
    if (withTitle !== null) return withTitle;
  }
  return { kind: 'unspliceable' };
}

/** Convenience wrapper returning the preserved string or null when not preserved. */
/** Recursively sorts plain-object keys into PostgreSQL JSONB key order (UTF-8 byte length ascending, then code-unit/byte lex). */
export function sortJsonbKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map(sortJsonbKeys) as unknown as T;
  if (!value || typeof value !== 'object' || value instanceof Date || Object.getPrototypeOf(value) !== Object.prototype) return value;
  const out: Record<string, unknown> = {};
  const keys = Object.keys(value as Record<string, unknown>).sort((a, b) => {
    const diff = Buffer.byteLength(a, 'utf8') - Buffer.byteLength(b, 'utf8');
    return diff !== 0 ? diff : (a < b ? -1 : a > b ? 1 : 0);
  });
  for (const key of keys) out[key] = sortJsonbKeys((value as Record<string, unknown>)[key]);
  return out as T;
}

/**
 * True iff `headPrefix` starts with a canonical LF `serializeMarkdown` frontmatter block in PostgreSQL JSONB key order
 * (no comments, no custom quoting or leading-zero formatting, no custom key order, no CRLF, no BOM/leading blanks,
 * no omitted type/title, no non-strict YAML). When true, a streamed withdrawal mirror has no raw YAML formatting to
 * preserve and can emit its canonical streamed export directly.
 */
export function isCanonicalJsonbFileHead(
  headPrefix: { length: number; subarray(start?: number, end?: number): Uint8Array },
  filePath: string,
  parseOpts: ParseOpts = {},
): boolean {
  const rawHead = Buffer.from(headPrefix.subarray(0, Math.min(headPrefix.length, FRONTMATTER_HEAD_MAX_BYTES))).toString('utf8');
  const env = parseFrontmatterEnvelope(rawHead);
  if (!env || env.bom !== '' || env.leading !== '' || env.language !== '' || env.openLine !== '---\n' || env.closeLine !== '---\n' || env.eol !== '\n' || !env.body.startsWith('\n')) return false;
  const parsed = parseMarkdown(env.head + '\n', filePath, parseOpts);
  if (parsed.errors?.length || parsed.recovery) return false;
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
  const env = parseFrontmatterEnvelope(headBytes.toString('utf8'));
  if (!env) return false;
  if (env.head === canonicalHead) return false;
  return !await addsOnlyPageWrite(root, filePath, env.head, canonicalHead, signal);
}

export async function preserveStreamedFileFrontmatter(
  engine: BrainEngine,
  before: { length: number; subarray(start?: number, end?: number): Uint8Array },
  content: StreamedFileContent,
  filePath: string,
  parseOpts?: ParseOpts,
  stored?: Pick<Page, 'type' | 'frontmatter'> | null,
): Promise<
  | { kind: 'unchanged' }
  | { kind: 'preserved'; content: StreamedFileContent; unverifiedRawFrontmatter: boolean; preservedHead: string; renderedHead: string }
  | { kind: 'unspliceable' }
  | { kind: 'over_push_scan_cap' }
> {
  const prefix = Buffer.from(before.subarray(0, Math.min(before.length, FRONTMATTER_HEAD_MAX_BYTES))).toString('utf8');
  const beforeEnv = parseFrontmatterEnvelope(prefix);
  if (!beforeEnv) return { kind: 'unchanged' };
  let firstChunk: string | null = null;
  for await (const chunk of content.pieces(engine)) {
    firstChunk = Buffer.from(chunk).toString('utf8');
    break;
  }
  if (!firstChunk) return { kind: 'unchanged' };
  const contentEnv = parseFrontmatterEnvelope(firstChunk);
  if (!contentEnv || contentEnv.body.trim().length > 0) return { kind: 'unchanged' };
  if (beforeEnv.head === contentEnv.head && beforeEnv.eol === '\n') return { kind: 'unchanged' };

  const needsBodyTitle = !headHasExplicitTitle(beforeEnv.head, parseOpts);
  const beforeSampleBody = needsBodyTitle ? inferBodySampleFromString(beforeEnv.body) : '\nbody\n';
  const afterSampleBody = needsBodyTitle ? await inferBodySampleFromStream(engine, content) : '\nbody\n';
  const spliced = preserveMatchedFileFrontmatterResult(
    `${beforeEnv.head}${applyEol(beforeSampleBody, beforeEnv.eol)}`,
    `${contentEnv.head}${afterSampleBody}`,
    filePath,
    parseOpts,
    stored,
  );
  if (spliced.kind === 'unspliceable') return { kind: 'unspliceable' };
  if (spliced.kind === 'over_push_scan_cap') return { kind: 'over_push_scan_cap' };
  if (spliced.kind !== 'preserved') return { kind: 'unchanged' };
  const splicedEnv = parseFrontmatterEnvelope(spliced.content);
  if (!splicedEnv) return { kind: 'unchanged' };
  const preservedHead = splicedEnv.head + applyEol(contentEnv.body, beforeEnv.eol);
  const eol = beforeEnv.eol;
  const wrapped = await StreamedFileContent.measure(engine, async function* (exec) {
    let first = true;
    let prevCr = false;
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
      // Byte-level LF -> CRLF: 0x0a/0x0d never occur inside multi-byte UTF-8 sequences.
      let extra = 0;
      for (let idx = 0; idx < chunk.length; idx++) {
        if (chunk[idx] === 0x0a && (idx === 0 ? !prevCr : chunk[idx - 1] !== 0x0d)) extra += 1;
      }
      if (extra === 0) {
        prevCr = chunk[chunk.length - 1] === 0x0d;
        yield chunk;
        continue;
      }
      const out = Buffer.allocUnsafe(chunk.length + extra);
      let w = 0;
      for (let idx = 0; idx < chunk.length; idx++) {
        const b = chunk[idx]!;
        if (b === 0x0a && (idx === 0 ? !prevCr : chunk[idx - 1] !== 0x0d)) out[w++] = 0x0d;
        out[w++] = b;
      }
      prevCr = chunk[chunk.length - 1] === 0x0d;
      yield out;
    }
  });
  if (wrapped.bytes > PUSH_SCAN_MAX_FILE_BYTES) return { kind: 'over_push_scan_cap' };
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

const BODY_TITLE_LINE_MAX_CHARS = 8192;

function headHasExplicitTitle(head: string, parseOpts?: ParseOpts): boolean {
  try {
    return coerceFrontmatterString(parseMarkdownHead(head, parseOpts).frontmatter.title).trim().length > 0;
  } catch { // silent-read-ok: unparseable frontmatter head has no explicit title, so scan body conservatively
    return false;
  }
}

function createBodyTitleScanner() {
  let openFence: string | null = null;
  let embedState: 'init' | 'in' | 'done' = 'init';
  let embeddedTitleLine: string | null = null;
  let h1Line: string | null = null;
  const feedLine = (raw: string): boolean => {
    const clean = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (embedState === 'init') {
      if (/^[ \t]*$/.test(clean)) {
        // Leading whitespace before optional embedded frontmatter fence.
      } else if (/^---[ \t]*$/.test(clean)) {
        embedState = 'in';
      } else {
        embedState = 'done';
      }
    } else if (embedState === 'in') {
      if (/^---[ \t]*$/.test(clean)) {
        embedState = 'done';
      } else if (embeddedTitleLine === null && embeddedTitleLineValue(clean) !== null) {
        embeddedTitleLine = clean.slice(0, BODY_TITLE_LINE_MAX_CHARS);
      }
    }
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(clean);
    if (openFence !== null) {
      if (fenceMatch && fenceMatch[1]![0] === openFence[0] && fenceMatch[1]!.length >= openFence.length && /^[ \t]*$/.test(fenceMatch[2]!)) {
        openFence = null;
      }
      return false;
    }
    if (fenceMatch && (fenceMatch[1]![0] !== '`' || !fenceMatch[2]!.includes('`')) && !/[\r\u2028\u2029]/.test(fenceMatch[2]!)) {
      openFence = fenceMatch[1]!;
      return false;
    }
    if (h1TitleLineValue(raw) !== null) {
      h1Line = clean.slice(0, BODY_TITLE_LINE_MAX_CHARS);
      return true;
    }
    return false;
  };
  const finish = (): string => {
    if (h1Line !== null) return `\n${h1Line}\n`;
    if (embedState === 'done' && embeddedTitleLine !== null) return `\n---\n${embeddedTitleLine}\n---\n`;
    return '\nbody\n';
  };
  return { feedLine, finish };
}

function inferBodySampleFromString(body: string): string {
  const scanner = createBodyTitleScanner();
  for (const line of body.split('\n')) {
    if (scanner.feedLine(line)) break;
  }
  return scanner.finish();
}

async function inferBodySampleFromStream(engine: BrainEngine, content: StreamedFileContent): Promise<string> {
  const scanner = createBodyTitleScanner();
  const decoder = new TextDecoder('utf-8');
  let first = true;
  let carry = '';
  for await (const chunk of content.pieces(engine)) {
    if (first) {
      first = false;
      continue;
    }
    const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let start = 0;
    for (;;) {
      const nl = text.indexOf('\n', start);
      if (nl === -1) {
        carry += text.slice(start);
        if (carry.length > BODY_TITLE_LINE_MAX_CHARS) carry = carry.slice(0, BODY_TITLE_LINE_MAX_CHARS);
        break;
      }
      const line = carry + text.slice(start, nl);
      carry = '';
      if (scanner.feedLine(line)) return scanner.finish();
      start = nl + 1;
    }
  }
  const tail = carry + decoder.decode();
  if (tail.length > 0) scanner.feedLine(tail);
  return scanner.finish();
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
  if (!beforeEnv) return { kind: 'no_frontmatter' };
  const contentEnv = parseFrontmatterEnvelope(content);
  if (!contentEnv) return { kind: 'no_frontmatter' };
  const needsBodyTitle = !headHasExplicitTitle(beforeEnv.head, parseOpts);
  const beforeSampleBody = needsBodyTitle ? inferBodySampleFromString(beforeEnv.body) : '\nbody\n';
  const afterSampleBody = needsBodyTitle ? inferBodySampleFromString(contentEnv.body) : '\nbody\n';
  const spliced = preserveMatchedFileFrontmatterResult(
    `${beforeEnv.head}${applyEol(beforeSampleBody, beforeEnv.eol)}`,
    `${contentEnv.head}${afterSampleBody}`,
    filePath,
    parseOpts,
    stored,
  );
  if (spliced.kind !== 'preserved') return spliced;
  const splicedEnv = parseFrontmatterEnvelope(spliced.content);
  if (!splicedEnv) return { kind: 'no_frontmatter' };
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
    clock?: ClaimPhaseClock;
  },
): Promise<{ path: string; root: string; content: string | Uint8Array | StreamedFileContent | null; expectedBeforeHash: string; expectedHeadPin?: GitHeadPin; unverifiedRawFrontmatter?: boolean }> {
  const { slug, root, path, snapshot, before, beforeUtf8, beforeHash, content, matches, expectedHeadPin, activePack, exactContent, clock } = args;
  const pin = expectedHeadPin ? { expectedHeadPin } : {};
  if (matches && !exactContent && typeof content === 'string') {
    const res = beforeUtf8 !== null
      ? preserveMatchedFileFrontmatterResult(beforeUtf8, content, slug, { activePack }, snapshot.page)
      : preservePrefixFileFrontmatterResult(before, content, slug, { activePack }, snapshot.page);
    if (res.kind === 'unspliceable') {
      throw opError('source_changed', 'Cannot safely update frontmatter without rewriting raw YAML syntax or comments.', FRONTMATTER_SPLICE_REFUSED_SUGGESTION, { detail: 'frontmatter_splice_refused' });
    }
    if (res.kind === 'over_push_scan_cap') {
      throw opError('request_too_large', 'Preserving raw frontmatter and line endings would exceed the pre-push secret-scan cap.', FRONTMATTER_OVER_CAP_SUGGESTION, { detail: 'frontmatter_over_push_scan_cap' });
    }
    const finalContent = res.kind === 'preserved' ? res.content : content;
    return { path, root, content: finalContent, expectedBeforeHash: beforeHash, ...pin, ...(finalContent !== content ? { unverifiedRawFrontmatter: true } : {}) };
  }
  if (matches && !exactContent && isStreamedContent(content)) {
    const streamed = await preserveStreamedFileFrontmatter(engine, before, content, slug, { activePack }, snapshot.page);
    if (streamed.kind === 'unspliceable') {
      throw opError('source_changed', 'Cannot safely update frontmatter without rewriting raw YAML syntax or comments.', FRONTMATTER_SPLICE_REFUSED_SUGGESTION, { detail: 'frontmatter_splice_refused' });
    }
    if (streamed.kind === 'over_push_scan_cap') {
      throw opError('request_too_large', 'Preserving raw frontmatter and line endings would exceed the pre-push secret-scan cap.', FRONTMATTER_OVER_CAP_SUGGESTION, { detail: 'frontmatter_over_push_scan_cap' });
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
