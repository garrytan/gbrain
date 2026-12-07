import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { PAGE_MAX_BYTES } from '../page-size-policy.ts';
import { hasProtectedBody } from '../search/safe-chunks.ts';
import {
  DocumentConversionError,
  type DocumentConverterResult,
} from './types.ts';

export interface SerializeDocumentMeta {
  /** Basename or path — serializer ALWAYS reduces to safe basename only! */
  readonly originalFilename?: string;
  /** Opaque source-scoped origin identifier (relative key or SHA-256 path digest, never an absolute path). */
  readonly originalOriginId?: string;
  /** SHA-256 hex digest of raw original input bytes. */
  readonly originalSha256: string;
  /** Byte length of raw original input bytes. */
  readonly originalBytes: number;
}

export interface SerializedConvertedDocument {
  /** Canonical immutable UTF-8 Markdown document (frontmatter + neutralized body + optional truncation footer). */
  readonly markdown: string;
  /** SHA-256 hex digest of the serialized UTF-8 Markdown bytes. */
  readonly serializedSha256: string;
  /** Exact UTF-8 byte length of the serialized Markdown. */
  readonly byteLength: number;
  /** Allowlisted serializer-owned metadata stamped into frontmatter. */
  readonly title: string;
  readonly originalFilename: string;
  readonly originalSha256: string;
  readonly originalBytes: number;
  readonly convertedFrom: string;
  readonly converterId: string;
  readonly truncated: boolean;
  readonly truncatedReason?: string;
}

/**
 * Strips any directory components, control chars, and path tricks so
 * `original_filename` in frontmatter NEVER leaks raw local absolute paths.
 */
export function sanitizeOriginalFilename(raw?: string): string {
  if (!raw || typeof raw !== 'string') return 'document';
  // Normalize Windows and POSIX separators before taking basename.
  const base = basename(raw.replace(/\\/g, '/'));
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!clean || clean === '.' || clean === '..') return 'document';
  return clean.slice(0, 255);
}

/**
 * Sanitizes a scalar YAML string (single line, no control chars, JSON-quoted
 * so YAML parsers NEVER interpret colons, newlines, or embedded keys as
 * additional frontmatter fields like visibility/readable_by/quarantine).
 */
function yamlScalar(value: string): string {
  // eslint-disable-next-line no-control-regex
  const singleLine = value.replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim();
  return JSON.stringify(singleLine);
}

function deriveSafeTitle(resultTitle: string | undefined, safeFilename: string): string {
  if (resultTitle) {
    // eslint-disable-next-line no-control-regex
    const clean = resultTitle.replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim();
    if (clean.length > 0) return clean.slice(0, 240);
  }
  const dot = safeFilename.lastIndexOf('.');
  const stem = dot > 0 ? safeFilename.slice(0, dot) : safeFilename;
  return (stem.replace(/[_-]+/g, ' ').trim() || 'Converted Document').slice(0, 240);
}

/**
 * Neutralizes YAML frontmatter delimiters and ALL reserved GBrain structured
 * fences inside extracted document text so converted bodies remain inert data:
 *  - Leading `---` / `...` lines are escaped so they can never open frontmatter
 *  - HTML comments mentioning gbrain fences (`<!--- gbrain:facts:begin -->`,
 *    `<!-- gbrain:takes:begin -->`, `<!-- gbrain:materialized ... -->`, etc.)
 *    have their comment opener escaped AND reserved `gbrain:<fence>` tokens
 *    escaped so neither `hasProtectedBody` nor near-miss fence scanners trigger!
 */
export function neutralizeExtractedMarkdownBody(rawBody: string): string {
  let body = rawBody.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  // Neutralize any HTML comment carrying gbrain directives/fences.
  body = body.replace(/<!(-{2,})(\s*gbrain\b[\s\S]*?)(-{2,})>/gi, (_m, open, inner, close) => {
    const safeInner = String(inner).replace(/gbrain:/gi, 'gbrain\\:');
    return `&lt;!${open}${safeInner}${close}&gt;`;
  });

  // Defense-in-depth: escape any remaining raw reserved gbrain fence tokens outside comments
  // (e.g. partial markers like "gbrain:facts:begin" or "gbrain:takes:begin" that could
  // trip near-miss fence scanners).
  body = body.replace(
    /\bgbrain:(facts|takes|materialized|skills|skillpack|compiled-context|owner-card|brain-first|skill-pins|ambient-writeback|writeback-contract)\b/gi,
    'gbrain\\:$1',
  );

  // Neutralize leading YAML frontmatter fence delimiters ('---' or '...') at top of body
  // so re-parsing the body standalone can never promote body text into frontmatter.
  body = body.replace(/^([ \t]*)(---+|\.\.\.)([ \t]*(?:\n|$))/, '$1\\$2$3');

  return body;
}

/**
 * Canonical serializer boundary (spec §3.3).
 *
 * Produces ONE immutable UTF-8 Markdown document with:
 *  1. Single serializer-owned YAML frontmatter containing allowlisted scalars ONLY
 *     (never merges document frontmatter; never emits slug, visibility,
 *     readable_by, quarantine, or content_flag from document text or filenames).
 *  2. Neutralized Markdown body below the closing `---`.
 *  3. Explicit `truncated: true` + `truncated_reason` frontmatter AND visible
 *     footer line (`> [Truncated: ...]`) whenever any budget truncated output.
 *  4. Final verification that output fits within `PAGE_MAX_BYTES` and contains
 *     zero active protected fence markers.
 */
export function serializeConvertedDocument(
  result: DocumentConverterResult,
  meta: SerializeDocumentMeta,
): SerializedConvertedDocument {
  const safeFilename = sanitizeOriginalFilename(meta.originalFilename);
  const title = deriveSafeTitle(result.title, safeFilename);
  const sha256Hex = meta.originalSha256.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha256Hex)) {
    throw new DocumentConversionError(
      'document_unreadable',
      'Serializer received an invalid original_sha256 digest.',
      'Recompute the raw file SHA-256 before serializing the converted document.',
      'invalid_original_sha256',
    );
  }

  const truncated = result.truncated === true;
  const truncatedReason = truncated
    ? (result.truncatedReason?.trim() || 'budget_limit')
    : undefined;

  // eslint-disable-next-line no-control-regex
  const safeOriginId = typeof meta.originalOriginId === 'string'
    ? meta.originalOriginId.replace(/[\r\n\x00-\x1f\x7f]+/g, '').trim().slice(0, 128)
    : '';

  const fmLines: string[] = [
    '---',
    `title: ${yamlScalar(title)}`,
    'type: note',
    `converted_from: ${yamlScalar(result.convertedFrom)}`,
    `converter_id: ${yamlScalar(result.converterId)}`,
    `original_filename: ${yamlScalar(safeFilename)}`,
    ...(safeOriginId ? [`original_origin_id: ${yamlScalar(safeOriginId)}`] : []),
    `original_sha256: ${yamlScalar(sha256Hex)}`,
    `original_bytes: ${Math.max(0, Math.floor(meta.originalBytes))}`,
  ];

  if (truncated) {
    fmLines.push('truncated: true');
    fmLines.push(`truncated_reason: ${yamlScalar(truncatedReason!)}`);
  }
  if (typeof result.pdfPages === 'number' && Number.isInteger(result.pdfPages) && result.pdfPages >= 0) {
    fmLines.push(`pdf_pages: ${result.pdfPages}`);
  }
  if (typeof result.pdfTextLayer === 'string' && result.pdfTextLayer.trim().length > 0) {
    fmLines.push(`pdf_text_layer: ${yamlScalar(result.pdfTextLayer.trim())}`);
  }
  fmLines.push('---');

  let body = neutralizeExtractedMarkdownBody(result.markdown).trim();
  if (body.length === 0) {
    body = `*(${safeFilename} contained no extractable text.)*`;
  }

  const footer = truncated
    ? `\n\n> [Truncated: conversion stopped at ${truncatedReason}.]`
    : '';

  const markdown = `${fmLines.join('\n')}\n\n${body}${footer}\n`;

  if (hasProtectedBody(markdown)) {
    throw new DocumentConversionError(
      'document_unreadable',
      'Serialized document body still contained a protected fence marker after neutralization.',
      'Report this serialization defect; refusing to write an un-neutralized document body.',
      'fence_neutralization_failed',
    );
  }

  const byteLength = Buffer.byteLength(markdown, 'utf8');
  if (byteLength > PAGE_MAX_BYTES) {
    throw new DocumentConversionError(
      'document_limit_exceeded',
      `Serialized Markdown document (${byteLength} bytes) exceeds PAGE_MAX_BYTES (${PAGE_MAX_BYTES} bytes).`,
      'Split the source document into smaller files before capturing or importing.',
      'serialized_page_max_bytes',
    );
  }

  const serializedSha256 = createHash('sha256').update(markdown, 'utf8').digest('hex');

  return {
    markdown,
    serializedSha256,
    byteLength,
    title,
    originalFilename: safeFilename,
    originalSha256: sha256Hex,
    originalBytes: Math.max(0, Math.floor(meta.originalBytes)),
    convertedFrom: result.convertedFrom,
    converterId: result.converterId,
    truncated,
    ...(truncatedReason ? { truncatedReason } : {}),
  };
}
