import { createHash } from 'node:crypto';
import { locateOutsideCode, protectedRegions, type FencePair } from '../fence-scan.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END } from '../facts-fence.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../takes-fence.ts';
import { LINKS_FENCE_BEGIN, LINKS_FENCE_END } from '../links-fence.ts';
import { POLICY_FENCE_BEGIN, POLICY_FENCE_END } from '../policy/fence.ts';
import { parseMarkdown, serializePageToMarkdown } from '../markdown.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { sanitizeForJsonb } from '../batch-rows.ts';
import { neutralizeOutsideText } from '../outside-content.ts';
import { captionTurns, isCaptionFile } from './captions.ts';
import { plainTextFromHtml, stripHtmlTags } from './outside-html.ts';
import type { Page } from '../types.ts';

export const OWNER_TRANSCRIPT_FENCE_START = '<!-- gbrain:owner-transcript:start -->';
export const OWNER_TRANSCRIPT_FENCE_END = '<!-- gbrain:owner-transcript:end -->';

const OWNER_TRANSCRIPT_HEADING = '## Transcript (Owner Attached)';

/** Locate a complete owner-transcript fence outside fenced code blocks, or null. */
export function extractOwnerTranscriptFence(body: string | null | undefined): string | null {
  if (!body) return null;
  const { beginIdx, endIdx } = locateOutsideCode(body, OWNER_TRANSCRIPT_FENCE_START, OWNER_TRANSCRIPT_FENCE_END);
  if (beginIdx === -1 || endIdx === -1 || endIdx < beginIdx) return null;
  return body.slice(beginIdx, endIdx + OWNER_TRANSCRIPT_FENCE_END.length);
}

export function hasOwnerTranscriptFence(body: string | null | undefined): boolean {
  return extractOwnerTranscriptFence(body) !== null;
}

/** Remove an existing owner-transcript heading + fence block before inserting a replacement. */
export function stripOwnerTranscriptBlock(body: string): string {
  const { beginIdx, endIdx } = locateOutsideCode(body, OWNER_TRANSCRIPT_FENCE_START, OWNER_TRANSCRIPT_FENCE_END);
  if (beginIdx === -1 || endIdx === -1 || endIdx < beginIdx) return body;
  const before = body.slice(0, beginIdx).replace(/\n*##\s+Transcript(?:\s*\(Owner Attached\))?\s*$/i, '').trimEnd();
  const after = body.slice(endIdx + OWNER_TRANSCRIPT_FENCE_END.length).trimStart();
  return [before, after].filter(Boolean).join('\n\n');
}

/** Every gbrain fence a provider-captions section must never swallow: its rows are not caption text. */
const PROTECTED_FENCE_PAIRS: readonly FencePair[] = [
  { begin: FACTS_FENCE_BEGIN, end: FACTS_FENCE_END },
  { begin: TAKES_FENCE_BEGIN, end: TAKES_FENCE_END },
  { begin: LINKS_FENCE_BEGIN, end: LINKS_FENCE_END },
  { begin: POLICY_FENCE_BEGIN, end: POLICY_FENCE_END },
  { begin: OWNER_TRANSCRIPT_FENCE_START, end: OWNER_TRANSCRIPT_FENCE_END },
];

const PROTECTED_FENCE_MARKER_RE = /<!--+\s*gbrain:/i;
const PROVIDER_TRANSCRIPT_HEADING_RE = /^##\s+Transcript\s*$/i;

interface ProviderTranscriptSpan {
  /** Offset of the `## Transcript` heading line. */
  start: number;
  /** Offset of the first line under the heading. */
  contentStart: number;
  /** Where the captions stop: the next `## ` heading, a protected fence, a stray gbrain marker, or the end of the body. */
  end: number;
  /** A gbrain marker that pairs with no fence sits at or after `end`: what the section holds cannot be told apart from fence rows. */
  ambiguous: boolean;
}

/**
 * The provider-captions section of a body, searched from `from`. A fence added on the brain (facts, takes, links,
 * policy, owner transcript) may follow the captions with no heading of its own, so the section ends at the first
 * protected fence as well as at the next heading, and a heading inside a fence is never the section's start.
 */
function providerTranscriptSpan(body: string, from = 0): ProviderTranscriptSpan | null {
  const { regions, truncatedAt } = protectedRegions(body, PROTECTED_FENCE_PAIRS);
  const limit = truncatedAt === -1 ? body.length : truncatedAt;
  let start = -1;
  let contentStart = -1;
  let offset = 0;
  for (const line of body.split('\n')) {
    const lineStart = offset;
    const lineEnd = lineStart + line.length;
    offset = lineEnd + 1;
    if (lineEnd < from) continue;
    if (lineStart >= limit) break;
    const region = regions.find((r) => r.start <= lineEnd && r.end > lineStart);
    if (start === -1) {
      if (!region && lineEnd <= limit && PROVIDER_TRANSCRIPT_HEADING_RE.test(line.trim())) {
        start = lineStart;
        contentStart = Math.min(offset, body.length);
      }
      continue;
    }
    if (region) return { start, contentStart, end: Math.max(contentStart, Math.min(region.start, limit)), ambiguous: false };
    if (PROTECTED_FENCE_MARKER_RE.test(line)) return { start, contentStart, end: lineStart, ambiguous: true };
    if (/^##\s+/.test(line.trim())) return { start, contentStart, end: lineStart, ambiguous: false };
  }
  if (start === -1) return null;
  return { start, contentStart, end: Math.max(contentStart, Math.min(body.length, limit)), ambiguous: truncatedAt !== -1 };
}

/**
 * Extract existing provider captions under `## Transcript` (never `## Transcript (Owner Attached)`), or null.
 * Rows of a facts, takes, links, policy or owner-transcript fence are never caption text, heading or not; a section
 * that runs into an unpaired gbrain marker is not reused at all.
 */
export function extractProviderTranscript(body: string | null | undefined): string | null {
  if (!body) return null;
  const span = providerTranscriptSpan(body);
  if (!span || span.ambiguous) return null;
  const text = body.slice(span.contentStart, span.end).trim();
  return text.length > 0 ? text : null;
}

/**
 * Remove every provider captions `## Transcript` section: from the heading to the next `## ` heading, the first
 * gbrain fence or marker, or EOF. A fence that follows the captions stays in the body.
 */
export function stripProviderTranscriptSection(body: string): string {
  let out = body;
  for (let from = 0; ;) {
    const span = providerTranscriptSpan(out, from);
    if (!span) break;
    out = out.slice(0, span.start) + out.slice(span.end);
    from = span.start;
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

/** Normalize raw local transcript text (VTT/SRT/plain) into a durable owner-transcript fence block. */
export function buildOwnerTranscriptBlock(rawText: string): { block: string; normalized: string; sha256: string } {
  const normalized = normalizeOwnerTranscriptText(rawText);
  const safe = neutralizeOutsideText(normalized);
  const sha256 = createHash('sha256').update(normalized, 'utf8').digest('hex');
  const block = `${OWNER_TRANSCRIPT_FENCE_START}\n${safe}\n${OWNER_TRANSCRIPT_FENCE_END}`;
  return { block, normalized, sha256 };
}

/** A caption file without its timings and with the speakers it names; a text file line by line, without its tags. */
export function normalizeOwnerTranscriptText(raw: string): string {
  const text = sanitizeForJsonb(raw).replace(/\r\n?|\u2028|\u2029/g, '\n');
  const spoken = isCaptionFile(text)
    ? captionTurns(text).map(({ speaker, lines }) => `${speaker ? `${plainTextFromHtml(speaker)}: ` : ''}${plainTextFromHtml(lines.join('\n'))}`).join('\n\n')
    : text.replace(/^\uFEFF/, '').split('\n').map(line => stripHtmlTags(line).trim()).join('\n');
  return spoken.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Carry an existing page's owner-attached transcript fence into a fresh connector render:
 * strips provider captions so the owner-attached fence always takes strict precedence,
 * and pins `transcript_status: owner_attached` in frontmatter.
 */
export function carryOwnerTranscriptFence(
  existing: Page | null,
  markdown: string,
  relPath: string,
): string {
  if (!existing || isSegmentedPage(existing)) return markdown;
  const storedFence = extractOwnerTranscriptFence(existing.compiled_truth);
  if (!storedFence) return markdown;
  const parsed = parseMarkdown(markdown, relPath);
  if (hasOwnerTranscriptFence(parsed.compiled_truth)) return markdown;
  const cleaned = stripProviderTranscriptSection(parsed.compiled_truth);
  const combined = [cleaned, `${OWNER_TRANSCRIPT_HEADING}\n\n${storedFence}`].filter(Boolean).join('\n\n');
  const frontmatter: Record<string, unknown> = {
    ...parsed.frontmatter,
    transcript_status: 'owner_attached',
  };
  return serializePageToMarkdown(
    {
      ...existing,
      ...parsed,
      frontmatter,
      compiled_truth: combined,
      type: parsed.typeExplicit ? parsed.type : existing.type,
    },
    parsed.tags,
  );
}
