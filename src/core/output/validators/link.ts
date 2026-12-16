/**
 * link validator — brain-internal markdown links and wikilinks point to pages
 * readable by the caller.
 *
 * Scans compiled_truth + timeline for `[text](path)` markdown links AND
 * `[[wikilink]]` references (reusing link-extraction.ts resolvers and
 * UTF-16-safe maskRanges with strictly linear O(n) line scanners).
 *
 * Privacy invariant (zero existence oracle): when `excludePrivate` or
 * `canReadQuarantined === false` is set, private/quarantined targets the caller
 * cannot read produce the exact same unavailable finding as a nonexistent slug.
 */

import { lacksRawSql } from '../../engine-capabilities.ts';
import {
  isGlobalBasenameEnabled,
  normalizeBasename,
  pageRelativeMarkdownSlugs,
  resolveMarkdownLinkSlug,
} from '../../link-extraction.ts';
import { loadLinkSourcePolicy } from '../../link-reconciliation.ts';
import { maskRanges } from '../../mask-ranges.ts';
import { isQuarantined } from '../../quarantine.ts';
import { isPrivatePageForCaller } from '../../search/private-visibility.ts';
import { escapeLikePattern } from '../../search/sql-ranking.ts';
import { slugifyPath } from '../../sync.ts';
import { normalizeSlug } from '../../utils.ts';
import type { PageValidator, PageValidationContext, ValidationFinding } from '../writer.ts';

export const DANGLING_LINK_TARGET_CAP = 50;

/** Necessary lexical check for markdown `[label](dest)` or `[[wikilink]]` syntax. */
export function mayContainInternalLink(text: string): boolean {
  return text.includes('[[') || text.includes('](');
}
export const DANGLING_LINK_SCAN_MAX_CHARS = 512 * 1024;
export const DANGLING_LINK_TARGET_MAX_CHARS = 200;
/** Exact qualified-wikilink source-prefix grammar shared with link-extraction.ts (lowercase alnum + hyphen, <=32 chars). */
export const QUALIFIED_WIKILINK_SOURCE_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

export interface ExtractedInternalLink {
  /** Canonical target slug reported when unavailable (fragment/query/alias stripped, length-clamped). */
  target: string;
  /** Ordered candidate slugs to check for existence (e.g. page-relative .md before root fallback). */
  candidates: string[];
  /** Explicit source qualification from `[[source:slug]]`, when present. */
  explicitSourceId?: string;
  /** Link syntax in the authored markdown. */
  syntax: 'markdown' | 'wikilink';
  /** 1-based line number of the first occurrence in the scanned body. */
  line: number;
  /** True for bare `[[name]]` wikilinks eligible for `link_resolution.global_basename`. */
  needsResolution?: true;
  /** Normalized basename for `global_basename` matching when `needsResolution` is true. */
  basename?: string;
  /** Slugified dir-qualified suffix for Obsidian path-suffix matching (`[[dir/sub]]` -> `<prefix>/dir/sub`). */
  dirPathSuffix?: string;
  /** All occurrences of this unique target on the page (for validator line reporting). */
  occurrences: Array<{ line: number; syntax: 'markdown' | 'wikilink'; href?: string }>;
}

export interface ExtractedBodyLinks {
  /** Unique internal link targets in first-seen order (capped when `maxUniqueTargets` is finite). */
  targets: ExtractedInternalLink[];
  /** Total unique internal targets observed before stopping. */
  totalUniqueTargets: number;
  /** True when unique targets or scanned bytes hit the configured cap. */
  targetsCapped: boolean;
  /** Non-brain refs (mailto:, tel:, #anchor, etc.) for writer_lint warnings. */
  nonBrainRefs: Array<{ raw: string; line: number }>;
  /** Unresolvable markdown link paths for writer_lint warnings. */
  unresolvableRefs: Array<{ raw: string; line: number }>;
}

function clampTarget(target: string): string {
  return target.length <= DANGLING_LINK_TARGET_MAX_CHARS
    ? target
    : target.slice(0, DANGLING_LINK_TARGET_MAX_CHARS);
}

/** Key by explicit source + exact ordered candidate list so distinct relative vs root refs never union. */
function targetDedupKey(candidates: readonly string[], explicitSourceId?: string, needsResolution?: boolean): string {
  return `${explicitSourceId ?? ''}\0${needsResolution ? 'b' : 'e'}\0${candidates.join('\x1f')}`;
}

/** Strictly O(n) single-pass CommonMark inline-code span finder (UTF-16 offsets). */
function findInlineCodeRanges(line: string): Array<[number, number]> {
  const len = line.length;
  const runs: Array<{ start: number; len: number }> = [];
  const byLen = new Map<number, number[]>();
  let i = 0;
  while (i < len) {
    if (line.charCodeAt(i) !== 96 /* ` */) { i++; continue; }
    const start = i;
    while (i < len && line.charCodeAt(i) === 96) i++;
    const runLen = i - start;
    const runIdx = runs.length;
    runs.push({ start, len: runLen });
    let list = byLen.get(runLen);
    if (!list) { list = []; byLen.set(runLen, list); }
    list.push(runIdx);
  }
  if (runs.length < 2) return [];

  const ranges: Array<[number, number]> = [];
  const cursor = new Map<number, number>();
  let r = 0;
  while (r < runs.length) {
    const opener = runs[r]!;
    const list = byLen.get(opener.len)!;
    let pos = cursor.get(opener.len) ?? 0;
    while (pos < list.length && list[pos]! <= r) pos++;
    cursor.set(opener.len, pos);
    if (pos < list.length) {
      const closeIdx = list[pos]!;
      const closer = runs[closeIdx]!;
      ranges.push([opener.start, closer.start + closer.len]);
      cursor.set(opener.len, pos + 1);
      r = closeIdx + 1;
    } else {
      r++;
    }
  }
  return ranges;
}

interface ScannedMarkdownLink {
  start: number;
  end: number;
  isImage: boolean;
  rawDest: string;
}

/**
 * Strictly O(n) single-pass markdown link scanner for `[label](dest)` (and
 * `![alt](dest)` so image spans can be skipped). Never backtracks even on
 * adversarial lines full of unclosed brackets. Supports one level of `[[...]]`
 * inside labels without quadratic rescans.
 */
function scanMarkdownLinksLinear(line: string): ScannedMarkdownLink[] {
  const out: ScannedMarkdownLink[] = [];
  const len = line.length;
  let i = 0;
  while (i < len) {
    const open = line.indexOf('[', i);
    if (open === -1) break;
    // Skip `[[wikilink]]` openers — those are handled by the wikilink pass.
    if (open + 1 < len && line.charCodeAt(open + 1) === 91 /* [ */) {
      i = open + 2;
      continue;
    }
    const isImage = open > 0 && line.charCodeAt(open - 1) === 33 /* ! */;
    let j = open + 1;
    let nestedDepth = 0;
    let closeBracket = -1;
    while (j < len) {
      const ch = line.charCodeAt(j);
      if (ch === 91 /* [ */) {
        // Allow `[[...]]` inside a markdown link label; otherwise restart at the newer `[`.
        if (j + 1 < len && line.charCodeAt(j + 1) === 91) {
          nestedDepth++;
          j += 2;
          continue;
        }
        break;
      }
      if (ch === 93 /* ] */) {
        if (nestedDepth > 0 && j + 1 < len && line.charCodeAt(j + 1) === 93) {
          nestedDepth--;
          j += 2;
          continue;
        }
        if (nestedDepth === 0) {
          closeBracket = j;
          break;
        }
        break;
      }
      j++;
    }
    if (closeBracket === -1 || closeBracket === open + 1) {
      i = j > open ? j : open + 1;
      continue;
    }
    if (closeBracket + 1 >= len || line.charCodeAt(closeBracket + 1) !== 40 /* ( */) {
      i = closeBracket + 1;
      continue;
    }
    const closeParen = line.indexOf(')', closeBracket + 2);
    if (closeParen === -1) {
      // No closing ')' exists anywhere in the rest of this line; no subsequent markdown link can close.
      break;
    }
    const rawDest = line.slice(closeBracket + 2, closeParen);
    const start = isImage ? open - 1 : open;
    const end = closeParen + 1;
    out.push({ start, end, isImage, rawDest });
    i = end;
  }
  return out;
}

function stripEscapedPipeTail(raw: string): string {
  const idx = raw.indexOf('\\|');
  return (idx === -1 ? raw : raw.slice(0, idx)).trim();
}

interface ScannedWikilink {
  slug: string;
  explicitSourceId?: string;
  needsResolution: boolean;
}

/**
 * Strictly O(n) single-pass wikilink scanner mirroring link-extraction.ts passes
 * 2a, 2b, and 2c (`[[source:path|display]]`, `[[dir/slug|display]]`, `[[bare-name]]`)
 * without regex backtracking on adversarial bracket runs, and skipping external URLs
 * wrapped in wikilinks (`[[https://...]]`).
 */
function scanWikilinksLinear(line: string): ScannedWikilink[] {
  const out: ScannedWikilink[] = [];
  const len = line.length;
  let i = 0;
  while (i < len) {
    const open = line.indexOf('[[', i);
    if (open === -1) break;
    let innerStart = open + 2;
    const close = line.indexOf(']]', innerStart);
    if (close === -1) break;
    let nextOpen = line.indexOf('[[', innerStart);
    while (nextOpen !== -1 && nextOpen < close) {
      innerStart = nextOpen + 2;
      nextOpen = line.indexOf('[[', innerStart);
    }
    const rawInner = line.slice(innerStart, close);
    i = close + 2;
    if (rawInner.includes('[') || rawInner.includes(']')) continue;
    const pipeIdx = rawInner.indexOf('|');
    const targetRaw = stripEscapedPipeTail((pipeIdx === -1 ? rawInner : rawInner.slice(0, pipeIdx)).trim());
    if (!targetRaw) continue;
    if (targetRaw.includes('://') || /^(?:mailto|tel|data|javascript|sms|geo):/i.test(targetRaw)) continue;

    const colonIdx = targetRaw.indexOf(':');
    if (colonIdx > 0) {
      const prefix = targetRaw.slice(0, colonIdx);
      const rest = targetRaw.slice(colonIdx + 1).trim();
      if (QUALIFIED_WIKILINK_SOURCE_RE.test(prefix) && rest && !rest.includes('://')) {
        const slug = rest.endsWith('.md') ? rest.slice(0, -3) : rest;
        if (slug) {
          out.push({ slug, explicitSourceId: prefix, needsResolution: false });
          continue;
        }
      }
      // Non-source prefix (e.g. a title with ':' or credential-like string): never classify as
      // explicitSourceId; treat as an ordinary unqualified target so output redaction scans it.
    }

    let slug = targetRaw;
    if (slug.endsWith('.md')) slug = slug.slice(0, -3);
    if (!slug) continue;
    out.push({ slug, needsResolution: !slug.includes('/') });
  }
  return out;
}

function wikilinkCandidates(
  slug: string,
  needsResolution?: boolean,
): { target: string; candidates: string[]; basename?: string; dirPathSuffix?: string } | null {
  const trimmed = slug.trim();
  if (!trimmed) return null;
  // Strip any #heading or ?query from wikilink target before normalization.
  const withoutFrag = trimmed.split('#')[0]!.split('?')[0]!.trim();
  if (!withoutFrag) return null;
  if (needsResolution && !withoutFrag.includes('/')) {
    const basename = normalizeBasename(withoutFrag);
    const candidates = [...new Set([
      normalizeSlug(withoutFrag),
      slugifyPath(withoutFrag),
      basename,
    ].filter(Boolean))];
    if (candidates.length === 0) return null;
    const target = clampTarget(slugifyPath(withoutFrag) || basename || normalizeSlug(withoutFrag));
    return { target, candidates, ...(basename ? { basename } : {}) };
  }
  const norm = normalizeSlug(withoutFrag);
  const slugified = withoutFrag.includes('/') ? slugifyPath(withoutFrag) : '';
  const candidates = [...new Set([norm, slugified].filter(Boolean))];
  if (candidates.length === 0) return null;
  const dirPathSuffix = slugified.includes('/') ? slugified : undefined;
  return { target: clampTarget(norm || slugified), candidates, ...(dirPathSuffix ? { dirPathSuffix } : {}) };
}

/**
 * Extract internal `[text](path)` and `[[wikilink]]` targets from a page body,
 * skipping fenced code blocks, inline backtick spans, external URLs, and images.
 * Reuses link-extraction.ts resolvers and UTF-16-safe maskRanges.
 *
 * `maxUniqueTargets` defaults to `Infinity` so strict pre-commit `linkValidator`
 * checks every link. Advisory callers pass `DANGLING_LINK_TARGET_CAP` and
 * `DANGLING_LINK_SCAN_MAX_CHARS` for bounded O(n) scanning.
 */
export function extractInternalLinkTargets(
  pageSlug: string,
  body: string,
  opts: { maxUniqueTargets?: number; maxChars?: number } = {},
): ExtractedBodyLinks {
  const cap = opts.maxUniqueTargets ?? Number.POSITIVE_INFINITY;
  const maxChars = opts.maxChars ?? Number.POSITIVE_INFINITY;
  const byKey = new Map<string, ExtractedInternalLink>();
  const allSeenKeys = new Set<string>();
  const nonBrainRefs: Array<{ raw: string; line: number }> = [];
  const unresolvableRefs: Array<{ raw: string; line: number }> = [];
  let targetsCapped = false;
  let scanBody = body;
  if (Number.isFinite(maxChars) && body.length > maxChars) {
    scanBody = body.slice(0, maxChars);
    targetsCapped = true;
  }

  const recordTarget = (entry: {
    target: string;
    candidates: string[];
    explicitSourceId?: string;
    syntax: 'markdown' | 'wikilink';
    line: number;
    href?: string;
    needsResolution?: true;
    basename?: string;
    dirPathSuffix?: string;
  }): boolean => {
    const key = targetDedupKey(entry.candidates, entry.explicitSourceId, entry.needsResolution);
    const existing = byKey.get(key);
    if (existing) {
      existing.occurrences.push({ line: entry.line, syntax: entry.syntax, ...(entry.href ? { href: entry.href } : {}) });
      return false;
    }
    allSeenKeys.add(key);
    if (byKey.size >= cap) {
      targetsCapped = true;
      return true;
    }
    byKey.set(key, {
      target: entry.target,
      candidates: [...entry.candidates],
      ...(entry.explicitSourceId ? { explicitSourceId: entry.explicitSourceId } : {}),
      syntax: entry.syntax,
      line: entry.line,
      ...(entry.needsResolution ? { needsResolution: true as const } : {}),
      ...(entry.basename ? { basename: entry.basename } : {}),
      ...(entry.dirPathSuffix ? { dirPathSuffix: entry.dirPathSuffix } : {}),
      occurrences: [{ line: entry.line, syntax: entry.syntax, ...(entry.href ? { href: entry.href } : {}) }],
    });
    return false;
  };

  for (const { cleanedLine, line } of iterateNonCodeLines(scanBody)) {

    const mdLinks = scanMarkdownLinksLinear(cleanedLine);
    const maskSpans: Array<[number, number]> = [];
    let stopEarly = false;

    for (const link of mdLinks) {
      // Mask every markdown link (and image) span before the wikilink pass so
      // wikilinks inside markdown labels never spawn stray generic refs.
      maskSpans.push([link.start, link.end]);
      if (link.isImage) continue;

      const rawTarget = link.rawDest.trim();
      if (!rawTarget) continue;

      const classification = classifyTarget(rawTarget);
      if (classification === 'external') continue;
      if (classification === 'non-brain') {
        nonBrainRefs.push({ raw: rawTarget, line });
        continue;
      }
      // Reject oversized or bracket-corrupted destinations before delegating to link-extraction regexes.
      if (rawTarget.length > 1024 || rawTarget.includes('[') || rawTarget.includes(']') || rawTarget.includes('(')) {
        continue;
      }

      const rootSlug = resolveMarkdownLinkSlug(pageSlug, rawTarget);
      const candidates = [...new Set([
        ...pageRelativeMarkdownSlugs(pageSlug, rawTarget),
        ...(rootSlug ? [rootSlug] : []),
        // The slugified form link extraction also offers for a target with whitespace (`people/Alice%20Smith.md` -> people/alice-smith).
        ...(rootSlug && /\s/.test(rootSlug) && slugifyPath(rootSlug) ? [slugifyPath(rootSlug)] : []),
      ])];
      if (candidates.length === 0) {
        unresolvableRefs.push({ raw: rawTarget, line });
        continue;
      }

      const canonicalTarget = clampTarget(rootSlug ?? candidates[0]!);
      if (recordTarget({
        target: canonicalTarget,
        candidates,
        syntax: 'markdown',
        line,
        href: clampTarget(rawTarget),
      })) {
        stopEarly = true;
        break;
      }
    }
    if (stopEarly) break;

    if (cleanedLine.includes('[[')) {
      const wikilinkLine = maskSpans.length > 0 ? maskRanges(cleanedLine, maskSpans) : cleanedLine;
      if (wikilinkLine.includes('[[')) {
        for (const ref of scanWikilinksLinear(wikilinkLine)) {
          const built = wikilinkCandidates(ref.slug, ref.needsResolution);
          if (!built) continue;
          if (recordTarget({
            target: built.target,
            candidates: built.candidates,
            ...(ref.explicitSourceId ? { explicitSourceId: ref.explicitSourceId } : {}),
            syntax: 'wikilink',
            line,
            ...(ref.needsResolution ? { needsResolution: true as const } : {}),
            ...(built.basename ? { basename: built.basename } : {}),
            ...(built.dirPathSuffix ? { dirPathSuffix: built.dirPathSuffix } : {}),
          })) {
            stopEarly = true;
            break;
          }
        }
      }
    }
    if (stopEarly) break;
  }

  return {
    targets: [...byKey.values()],
    totalUniqueTargets: allSeenKeys.size,
    targetsCapped,
    nonBrainRefs,
    unresolvableRefs,
  };
}

export const linkValidator: PageValidator = {
  id: 'link',
  async validate(context: PageValidationContext): Promise<ValidationFinding[]> {
    const findings: ValidationFinding[] = [];
    const body = `${context.compiledTruth}\n${context.timeline}`;
    const extracted = extractInternalLinkTargets(context.slug, body);

    for (const ref of extracted.nonBrainRefs) {
      findings.push({
        slug: context.slug,
        validator: 'link',
        severity: 'warning',
        line: ref.line,
        message: `Non-brain reference: ${ref.raw}`,
      });
    }
    for (const ref of extracted.unresolvableRefs) {
      findings.push({
        slug: context.slug,
        validator: 'link',
        severity: 'warning',
        line: ref.line,
        message: `Unresolvable relative link path: ${ref.raw}`,
      });
    }

    if (context.skipTargetLookup) return findings;

    const excludePrivate = context.excludePrivate === true;
    const canReadQuarantined = context.canReadQuarantined !== false;
    const restricted = excludePrivate || !canReadQuarantined || typeof context.isTargetAvailable === 'function';
    const checkAvailability = async (slug: string, explicitSourceId?: string): Promise<boolean> => {
      if (context.isTargetAvailable) {
        return context.isTargetAvailable(slug, explicitSourceId);
      }
      const lookupOpts = explicitSourceId
        ? { sourceId: explicitSourceId, excludePrivate }
        : context.sourceIds?.length
          ? { sourceIds: context.sourceIds, excludePrivate }
          : context.sourceId
            ? { sourceId: context.sourceId, excludePrivate }
            : { excludePrivate };
      const page = await context.engine.getPage(slug, lookupOpts);
      if (!page) return false;
      if (excludePrivate && isPrivatePageForCaller(page)) return false;
      if (!canReadQuarantined && isQuarantined(page.frontmatter)) return false;
      return true;
    };

    const selfSlug = normalizeSlug(context.slug);
    const cache = new Map<string, boolean>();
    const checkCached = async (slug: string, explicitSourceId?: string): Promise<boolean> => {
      const k = `${explicitSourceId ?? ''}\0${slug}`;
      const hit = cache.get(k);
      if (hit !== undefined) return hit;
      const ok = await checkAvailability(slug, explicitSourceId);
      cache.set(k, ok);
      return ok;
    };

    const hasBare = extracted.targets.some(t => t.needsResolution && t.basename);
    const globalBasename = hasBare
      ? await isGlobalBasenameEnabled(context.engine).catch(() => false) // silent-read-ok: default global_basename off when config is unreadable
      : false;
    const originSourceId = context.sourceId ?? context.sourceIds?.[0] ?? 'default';
    const defaultSources = context.sourceIds?.length
      ? context.sourceIds
      : [originSourceId];
    const crossSources = await resolveValidatorCrossSources(context, originSourceId, defaultSources);
    const isSqlEngine = !lacksRawSql(context.engine) && typeof context.engine.findPages === 'function';

    for (const item of extracted.targets) {
      const isSelf = !item.explicitSourceId && item.candidates.includes(selfSlug);
      let found = isSelf;
      if (!found) {
        for (const candidate of item.candidates) {
          if (await checkCached(candidate, item.explicitSourceId)) {
            found = true;
            break;
          }
        }
      }
      if (!found && !item.explicitSourceId && crossSources.length > 0) {
        outerCross: for (const src of crossSources) {
          for (const candidate of item.candidates) {
            if (await checkCached(candidate, src)) {
              found = true;
              break outerCross;
            }
          }
        }
      }
      if (!found && typeof context.engine.resolveSlugWithAliasDetailed === 'function') {
        const aliasSources = item.explicitSourceId
          ? [item.explicitSourceId]
          : [...defaultSources, ...crossSources];
        for (const candidate of item.candidates) {
          const alias = await context.engine.resolveSlugWithAliasDetailed(candidate, aliasSources, { excludePrivate }).catch(() => null); // silent-read-ok: pre-migration engines without slug_aliases fall through cleanly
          if (alias && await checkCached(alias.canonical_slug, alias.source_id)) {
            found = true;
            break;
          }
        }
      }
      if (!found && item.dirPathSuffix) {
        const suffixSources = item.explicitSourceId ? [item.explicitSourceId] : defaultSources;
        found = await hasValidatorSuffixMatch(context.engine, suffixSources, item.dirPathSuffix, 'dirPathSuffix', {
          isSqlEngine, excludePrivate, canReadQuarantined, checkCached,
        });
      }
      if (!found && globalBasename && item.needsResolution && item.basename) {
        const baseSources = item.explicitSourceId ? [item.explicitSourceId] : defaultSources;
        found = await hasValidatorSuffixMatch(context.engine, baseSources, item.basename, 'basename', {
          isSqlEngine, excludePrivate, canReadQuarantined, checkCached,
        });
      }
      if (!found) {
        for (const occ of item.occurrences) {
          findings.push({
            slug: context.slug,
            validator: 'link',
            severity: 'error',
            line: occ.line,
            message: restricted
              ? `Target unavailable: ${item.target}`
              : `Dangling wikilink to ${item.target}${occ.href ? ` (href: ${occ.href})` : ' (page does not exist)'}`,
          });
        }
      }
    }

    return findings;
  },
};

async function resolveValidatorCrossSources(
  context: PageValidationContext,
  originSourceId: string,
  defaultSources: readonly string[],
): Promise<string[]> {
  if (typeof context.engine.getConfig !== 'function') return [];
  const policy = await loadLinkSourcePolicy(context.engine, originSourceId).catch(() => null); // silent-read-ok: cross-source fallback defaults off when policy is unreadable
  if (!policy || (!policy.allowCrossSource && !policy.crossSource)) return [];
  const allowedSet = context.sourceIds?.length ? new Set(context.sourceIds) : null;
  const seen = new Set(defaultSources);
  const out: string[] = [];
  if (policy.defaultSourceId && !seen.has(policy.defaultSourceId) && (!allowedSet || allowedSet.has(policy.defaultSourceId))) {
    seen.add(policy.defaultSourceId);
    out.push(policy.defaultSourceId);
  }
  if (policy.crossSource && typeof context.engine.listAllSources === 'function') {
    const sources = await context.engine.listAllSources().catch(() => []); // silent-read-ok: degrade to default-source fallback if sources cannot be listed
    const others = sources
      .filter(s => !seen.has(s.id) && (!allowedSet || allowedSet.has(s.id)))
      .map(s => s.id)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const id of others) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

async function hasValidatorSuffixMatch(
  engine: PageValidationContext['engine'],
  sources: readonly string[],
  suffix: string,
  mode: 'basename' | 'dirPathSuffix',
  opts: {
    isSqlEngine: boolean;
    excludePrivate: boolean;
    canReadQuarantined: boolean;
    checkCached: (slug: string, explicitSourceId?: string) => Promise<boolean>;
  },
): Promise<boolean> {
  const matches = (slug: string): boolean => mode === 'basename'
    ? normalizeBasename(slug.split('/').pop() ?? slug) === suffix
    : slug.toLowerCase().endsWith(`/${suffix}`);
  const findUntrusted = opts.excludePrivate || !opts.canReadQuarantined
    ? { excludePrivate: opts.excludePrivate, ...(opts.canReadQuarantined ? { includeQuarantined: true } : {}) }
    : undefined;
  for (const src of sources) {
    if (opts.isSqlEngine && typeof engine.findPages === 'function') {
      const found = await engine.findPages({
        pattern: { kind: 'glob', like: `%/${escapeLikePattern(suffix)}`, lead: '' },
        sourceId: src,
        limit: 25,
        untrusted: findUntrusted,
        excludeSlugPrefixes: [],
      });
      for (const r of found.rows) {
        if (matches(r.slug) && await opts.checkCached(r.slug, src)) return true;
      }
    } else if (typeof engine.slugsEndingIn === 'function') {
      const slugs = await engine.slugsEndingIn(src, suffix);
      for (const s of slugs) {
        if (matches(s) && await opts.checkCached(s, src)) return true;
      }
    }
  }
  return false;
}

function* iterateNonCodeLines(content: string): Generator<{ cleanedLine: string; line: number }> {
  const lines = content.split('\n');
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trimStart();

    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const run = fenceMatch[1]!;
      if (!inFence) {
        inFence = true;
        fenceChar = run[0]!;
        fenceLen = run.length;
        continue;
      }
      if (run[0] === fenceChar && run.length >= fenceLen && trimmed.slice(run.length).trim() === '') {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        continue;
      }
    }

    if (inFence) continue;

    const codeRanges = findInlineCodeRanges(rawLine);
    const cleanedLine = codeRanges.length > 0 ? maskRanges(rawLine, codeRanges) : rawLine;
    yield { cleanedLine, line: i + 1 };
  }
}

export function isExternalUrl(href: string): boolean {
  return /^https?:\/\//i.test(href);
}

export function isNonBrainRef(href: string): boolean {
  return /^(mailto:|tel:|javascript:|data:|#)/i.test(href);
}

export function normalizeToSlug(href: string): string | null {
  let s = href.trim();
  while (/^\.\.?\/+/.test(s)) s = s.replace(/^\.\.?\/+/, '');
  s = s.replace(/^\/+/g, '');
  s = s.replace(/\.md$/i, '');
  if (!/^[a-z0-9][a-z0-9\-]*(\/[a-z0-9][a-z0-9\-]*)+$/i.test(s)) return null;
  return s.toLowerCase();
}

function classifyTarget(rawTarget: string): 'external' | 'non-brain' | 'internal' {
  if (isExternalUrl(rawTarget) || rawTarget.startsWith('//')) return 'external';
  if (isNonBrainRef(rawTarget) || /^(sms|geo):/i.test(rawTarget)) return 'non-brain';
  if (/^[a-z][a-z0-9+.-]*:/i.test(rawTarget)) return 'external';
  return 'internal';
}
