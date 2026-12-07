import { createHash } from 'node:crypto';
import { locateOutsideCode } from '../fence-scan.ts';
import { parseMarkdown, serializePageToMarkdown } from '../markdown.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { sanitizeForJsonb } from '../batch-rows.ts';
import { neutralizeOutsideText } from '../outside-content.ts';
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

/** Extract existing provider captions under `## Transcript` (never `## Transcript (Owner Attached)`), or null. */
export function extractProviderTranscript(body: string | null | undefined): string | null {
  if (!body) return null;
  const withoutOwner = stripOwnerTranscriptBlock(body);
  const lines = withoutOwner.split('\n');
  const out: string[] = [];
  let collecting = false;
  for (const line of lines) {
    if (!collecting && /^##\s+Transcript\s*$/i.test(line.trim())) {
      collecting = true;
      continue;
    }
    if (collecting && /^##\s+/.test(line.trim())) break;
    if (collecting) out.push(line);
  }
  const text = out.join('\n').trim();
  return text.length > 0 ? text : null;
}

/** Remove provider captions `## Transcript` section (everything from `## Transcript` until next `## ` heading or EOF). */
export function stripProviderTranscriptSection(body: string): string {
  const lines = body.split('\n');
  const out: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (!skipping && /^##\s+Transcript\s*$/i.test(line.trim())) {
      skipping = true;
      continue;
    }
    if (skipping && /^##\s+/.test(line.trim())) {
      skipping = false;
    }
    if (!skipping) out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Normalize raw local transcript text (VTT/SRT/plain) into a durable owner-transcript fence block. */
export function buildOwnerTranscriptBlock(rawText: string): { block: string; normalized: string; sha256: string } {
  const normalized = normalizeOwnerTranscriptText(rawText);
  const safe = neutralizeOutsideText(normalized);
  const sha256 = createHash('sha256').update(normalized, 'utf8').digest('hex');
  const block = `${OWNER_TRANSCRIPT_FENCE_START}\n${safe}\n${OWNER_TRANSCRIPT_FENCE_END}`;
  return { block, normalized, sha256 };
}

export function normalizeOwnerTranscriptText(raw: string): string {
  let text = sanitizeForJsonb(raw).replace(/\r\n?|\u2028|\u2029/g, '\n');
  // Strip WEBVTT header and cue timestamps if a VTT/SRT file was attached.
  text = text.replace(/^\uFEFF?WEBVTT[^\n]*\n+/i, '');
  const lines = text.split('\n').filter((line) => {
    const trimmed = line.trim();
    if (/^\d+$/.test(trimmed)) return false;
    if (/^\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3}\s*-->\s*\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3}/.test(trimmed)) return false;
    if (/^(NOTE|STYLE|REGION)\b/.test(trimmed)) return false;
    return true;
  });
  return lines
    .map((l) => l.replace(/<[^>]+>/g, '').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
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
