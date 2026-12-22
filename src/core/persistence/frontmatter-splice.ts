import type { BrainEngine } from '../engine.ts';
import type { Page } from '../types.ts';
import { dumpFrontmatterYaml, FRONTMATTER_CLOSE_RE, FRONTMATTER_SCHEMA, loadBoundedYaml } from '../data-frontmatter.ts';
import {
  classifyImportHold,
  comparableFrontmatter,
  needsEmptyTimelineSentinel,
  parseMarkdown,
  splitBody,
  type ParsedMarkdown,
  type ParseOpts,
} from '../markdown.ts';
import { PROTECTED_FRONTMATTER_KEYS } from '../frontmatter-recovery.ts';
import { PUSH_SCAN_MAX_FILE_BYTES } from '../page-size-policy.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { overlayCanonicalBodies } from '../page-state/snapshot.ts';
import { alignWithStored } from './align-stored.ts';
import { digest } from './digest.ts';
import { POLICY_KEYS } from './reconcile-additive.ts';
import { protectedReconcileKey } from './reconcile-merge.ts';
import { RECONCILE_SAFETY_KEYS, withoutSafetyAssessments } from './reconcile-safety.ts';
import { materializedSnapshot } from './segmented-apply.ts';

const normalizeLf = (text: string): string => text.replace(/\r\n/g, '\n');
const applyEol = (text: string, eol: '\n' | '\r\n'): string => (eol === '\r\n' ? text.replace(/\r?\n/g, '\r\n') : text);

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

/**
 * Split a markdown document with a leading frontmatter fence into its exact raw
 * envelope components (supporting empty frontmatter blocks, BOM, leading blank
 * lines, `---yaml`/`---yml`/`---json` tags, and LF or CRLF line endings).
 */
function parseFrontmatterEnvelope(text: string): FrontmatterEnvelope | null {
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

function hasYamlAnchor(spanLines: string[]): boolean {
  for (const line of spanLines) {
    const noStrings = line.replace(/"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'/g, '');
    const noComment = noStrings.replace(/(?:^|[ \t])#.*$/, '');
    if (/(?:^|[\s,\[{])&[^\s,\[\]{}]+/.test(noComment)) return true;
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

function scanTopLevelSpans(lines: string[]): TopLevelSpan[] | null {
  const spans: TopLevelSpan[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (/^[ \t]*\r?\n$/.test(line) || line.startsWith('#')) {
      i += 1;
      continue;
    }
    if (/^(?:%|---(?:[ \t]|\r?\n|$)|\.\.\.(?:[ \t]|\r?\n|$)|[\[{]|\?(?:[ \t]|\r?\n|$))/.test(line)) {
      return null;
    }
    const parsed = parseTopLevelKeyLine(line);
    if (!parsed) return null;
    const allowZeroIndentSeq = /^[ \t]*(?:#.*)?$/.test(parsed.rest.replace(/\r?\n$/, ''));
    let lastContent = i;
    let j = i + 1;
    while (j < lines.length) {
      const next = lines[j]!;
      if (/^[ \t]*\r?\n$/.test(next)) {
        j += 1;
        continue;
      }
      if (/^[ \t]/.test(next)) {
        lastContent = j;
        j += 1;
        continue;
      }
      if (allowZeroIndentSeq && /^-(?:[ \t]|\r?\n|$)/.test(next)) {
        lastContent = j;
        j += 1;
        continue;
      }
      break;
    }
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
  if (Object.hasOwn(targetYaml, 'slug')) {
    if (!beforeYaml || !Object.hasOwn(beforeYaml, 'slug') || digest(beforeYaml.slug) !== digest(targetYaml.slug)) {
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
 * existing matched file (`before`) while preserving the existing file's raw
 * YAML frontmatter (comments, formatting, quoting, numeric precision, leading
 * zeros, version strings, bare dates, empty frontmatter blocks) and LF/CRLF
 * line endings. Unchanged frontmatter keeps the raw head verbatim; changed keys
 * are spliced cleanly at top-level key spans. Fails closed (returns null) if
 * the splice cannot be verified by round-trip parsing.
 */
export function preserveMatchedFileFrontmatter(
  before: string,
  content: string,
  filePath: string,
  parseOpts?: ParseOpts,
  stored?: Pick<Page, 'type' | 'frontmatter'> | null,
  inferred = false,
): string | null {
  const beforeEnv = parseFrontmatterEnvelope(before);
  const contentEnv = parseFrontmatterEnvelope(content);
  if (!beforeEnv || !contentEnv) return null;

  if (beforeEnv.head === contentEnv.head && (beforeEnv.eol === '\n' || !/(?<!\r)\n/.test(contentEnv.body))) {
    return content;
  }

  const beforeYaml = beforeEnv.language === 'json' ? null : parseYamlMap(beforeEnv.block);
  const targetYaml = contentEnv.language === 'json' ? null : parseYamlMap(contentEnv.block);
  if (contentEnv.language !== 'json' && !targetYaml) return null;
  // Non-strict YAML that parseMarkdown still reads (e.g. unquoted colons #3708 or recovered brackets #5988)
  // keeps strictBefore=false and relies on validated parseMarkdown round-trip + zero import-hold verification.
  const strictBefore = beforeEnv.language !== 'json' && beforeYaml !== null;
  const beforeKeys = beforeEnv.language === 'json'
    ? new Set<string>()
    : beforeYaml !== null
      ? new Set(Object.keys(beforeYaml))
      : topLevelYamlKeys(beforeEnv.block) ?? new Set<string>();

  const parsedBefore = parseMarkdown(before, filePath, strictBefore || beforeEnv.language === 'json' ? parseOpts : { ...parseOpts, validate: true });
  if (!strictBefore && beforeEnv.language !== 'json' && classifyImportHold(parsedBefore)) return null;
  const alignedBefore = { ...parsedBefore, frontmatter: { ...parsedBefore.frontmatter } };
  const beforeType = stored
    ? importedFileType(alignedBefore, stored, inferred)
    : parsedBefore.type;
  const diffBefore = Object.hasOwn(alignedBefore.frontmatter, 'legacy_type') && !Object.hasOwn(parsedBefore.frontmatter, 'legacy_type')
    ? { ...parsedBefore, frontmatter: { ...parsedBefore.frontmatter, legacy_type: alignedBefore.frontmatter.legacy_type } }
    : parsedBefore;
  const parsedTarget = parseMarkdown(content, filePath, parseOpts);

  const edit = buildFrontmatterDiff(
    beforeYaml,
    beforeKeys,
    targetYaml ?? {},
    diffBefore,
    beforeType,
    parsedTarget,
    stored,
  );
  const hasFrontmatterChanges = Object.keys(edit.set).length > 0 || edit.remove.length > 0;
  if (beforeEnv.language === 'json') {
    if (hasFrontmatterChanges || parsedBefore.slug !== parsedTarget.slug) return null;
    const spliced = joinEnvelope(beforeEnv, beforeEnv.block, contentEnv.body);
    return verifyPreservedRoundTrip(spliced, null, filePath, parseOpts, parsedTarget, edit, stored, inferred)
      ? spliced
      : null;
  }

  const attempt = (keyEdit: FrontmatterKeyEdit): string | null => {
    if (!strictBefore && (Object.hasOwn(keyEdit.set, 'slug') || keyEdit.remove.includes('slug'))) return null;
    const nextBlock = spliceYamlBlock(beforeEnv.block, keyEdit, beforeEnv.eol);
    if (nextBlock === null) return null;
    const spliced = joinEnvelope(beforeEnv, nextBlock, contentEnv.body);
    return verifyPreservedRoundTrip(spliced, strictBefore ? nextBlock : null, filePath, parseOpts, parsedTarget, keyEdit, stored, inferred, !strictBefore)
      ? spliced
      : null;
  };

  const direct = attempt(edit);
  if (direct !== null) return direct;

  // If the original file omitted `title:` (relying on an H1 heading) and the new body removed or changed that H1,
  // explicitly splicing `title:` keeps round-trip title parity while preserving the rest of the raw frontmatter.
  if (!beforeKeys.has('title') && !Object.hasOwn(edit.set, 'title') && Object.hasOwn(targetYaml!, 'title')) {
    return attempt({ set: { ...edit.set, title: targetYaml!.title }, remove: edit.remove });
  }
  return null;
}

/**
 * #8109 / #13043: the file a write publishes over a canonical file that differs from the database only in frontmatter,
 * or null when the write must refuse as drift. The file and the database must agree on everything but frontmatter
 * (body, timeline, title, type and tags, as `fileMatchesSnapshot` compares them), no drifted key may be a policy,
 * protected, access, lineage or trust-lowering key, and the write must leave the stored frontmatter unchanged. The
 * file then keeps its own frontmatter block (including empty blocks and CRLF line endings) and takes the write's body,
 * so neither side's frontmatter is lost; the drift stays for reconcile.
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
