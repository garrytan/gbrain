/**
 * Built-in Encyclopedia / Wikipedia Revision Adapter (`wiki-revision-v1`).
 *
 * Supports BOTH raw UTF-8 JSONL and BGZF / concatenated-gzip-member framed
 * `.jsonl.gz` archives so each revision section pins an exact compressed
 * `frame_bytes` + `inner` slice verified by `slice_sha256`, enabling ONE
 * bounded HTTP 206 Range reopen of the exact pinned `revision_id`.
 */
import { createHash } from 'node:crypto';
import { formatLocatorCanonical } from '../citation-id.ts';
import { isGzipBuffer, scanGzipMemberFrames } from './gzip-frames.ts';
import type {
  LibraryAdapter,
  LibraryAdapterDetectInput,
  LibraryAdapterDetectResult,
  LibraryAdapterParseObjectInput,
  LibraryDocumentInput,
  LibraryLocator,
} from '../types.ts';

interface WikiRevisionRow {
  article_title?: string;
  title?: string;
  section?: string;
  section_path?: string;
  revision_id?: string | number;
  revision_timestamp?: string;
  doc_date?: string;
  text?: string;
  body?: string;
  doc_id?: string;
}

function parseJsonlBuffer(
  buf: Buffer,
  input: LibraryAdapterParseObjectInput,
  frameBounds: { frameStart: number; frameEnd: number } | null,
): LibraryDocumentInput[] {
  const docs: LibraryDocumentInput[] = [];
  let lineStart = 0;
  const baseOffset = input.baseByteOffset ?? 0;

  while (lineStart < buf.byteLength) {
    let nl = buf.indexOf(0x0a, lineStart);
    if (nl === -1) nl = buf.byteLength;
    const lineEndExclusive = nl > lineStart && buf[nl - 1] === 0x0d ? nl - 1 : nl;
    if (lineEndExclusive > lineStart) {
      const slice = buf.subarray(lineStart, lineEndExclusive);
      const raw = slice.toString('utf8').trim();
      if (raw.length > 0) {
        const row = JSON.parse(raw) as WikiRevisionRow;
        const articleTitle = String(row.article_title ?? row.title ?? 'Untitled');
        const sectionPath = String(row.section_path ?? row.section ?? 'Lead');
        const revisionId = row.revision_id !== undefined ? String(row.revision_id) : 'rev_unknown';
        const revisionTs = row.revision_timestamp ?? null;
        const body = String(row.text ?? row.body ?? '');
        const absPos = frameBounds
          ? `#f${baseOffset + frameBounds.frameStart}i${lineStart}`
          : `#b${baseOffset + lineStart}`;
        const docCanonicalKey = row.doc_id
          ? String(row.doc_id)
          : `${articleTitle}::${sectionPath}@${revisionId}${absPos}`;
        const sliceSha256 = createHash('sha256').update(slice).digest('hex');

        const locator: LibraryLocator = frameBounds
          ? {
              mode: 'frame_bytes',
              frameStart: frameBounds.frameStart,
              frameEnd: frameBounds.frameEnd,
              innerStart: lineStart,
              innerEnd: lineEndExclusive - 1,
              sliceSha256_16: sliceSha256.slice(0, 16),
              section: sectionPath,
            }
          : {
              mode: 'raw_bytes',
              rawStart: lineStart,
              rawEnd: lineEndExclusive - 1,
              sliceSha256_16: sliceSha256.slice(0, 16),
              section: sectionPath,
            };

        const locatorCanonical = formatLocatorCanonical(locator);
        docs.push({
          doc_canonical_key: docCanonicalKey,
          title: `${articleTitle} — ${sectionPath}`,
          body,
          doc_date: row.doc_date ?? (revisionTs ? revisionTs.slice(0, 10) : null),
          doc_type: 'encyclopedia_revision',
          text_origin: input.provenanceDefaults?.text_origin ?? 'structured_reference',
          evidence_kind: input.provenanceDefaults?.evidence_kind ?? 'modern_reference',
          evidence_group: input.provenanceDefaults?.evidence_group ?? 'modern_reference',
          evidence_group_label: input.provenanceDefaults?.evidence_group_label ?? 'Modern reference account',
          ocr_engine: null,
          ocr_confidence: null,
          ocr_status: 'not_applicable',
          scan_ref: null,
          revision_id: revisionId,
          revision_timestamp: revisionTs,
          section_path: sectionPath,
          timestamp_start: null,
          timestamp_end: null,
          publication_key: articleTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''),
          locator,
          locator_canonical: locatorCanonical,
          frame_start: frameBounds ? frameBounds.frameStart : lineStart,
          frame_end: frameBounds ? frameBounds.frameEnd : lineEndExclusive - 1,
          inner_start: frameBounds ? lineStart : 0,
          inner_end: frameBounds ? lineEndExclusive - 1 : slice.byteLength - 1,
          slice_sha256: sliceSha256,
          metadata: {
            article_title: articleTitle,
            section_path: sectionPath,
            revision_id: revisionId,
            revision_timestamp: revisionTs,
          },
        });
      }
    }
    lineStart = nl + 1;
  }
  return docs;
}

export const wikiRevisionAdapter: LibraryAdapter = {
  id: 'wiki-revision-v1',
  version: '1.0.0',
  description: 'Modern encyclopedia / Wikipedia snapshot revision adapter (raw JSONL or BGZF/concatenated gzip-member framed JSONL.gz).',
  defaultEvidenceGroup: 'modern_reference',
  defaultEvidenceGroupLabel: 'Modern reference account',

  detect(input: LibraryAdapterDetectInput): LibraryAdapterDetectResult {
    let score = 0;
    const isFramed = input.keys.some((k) => /\.(?:jsonl\.gz|ndjson\.gz|bgzf|bgz)$/i.test(k));
    if (input.keys.some((k) => /wiki|encyclopedia|reference/i.test(k))) score += 0.3;
    if (input.sampleContents) {
      for (const buf of Object.values(input.sampleContents)) {
        let probeBuf = buf;
        if (isGzipBuffer(buf)) {
          try {
            const frames = scanGzipMemberFrames(buf, { maxTotalUncompressedBytes: 2 * 1024 * 1024 });
            if (frames[0]) probeBuf = frames[0].decompressed;
          } catch {
            continue;
          }
        }
        const firstLine = probeBuf.toString('utf8', 0, Math.min(probeBuf.byteLength, 8192)).split('\n').find((l) => l.trim());
        if (!firstLine) continue;
        try {
          const obj = JSON.parse(firstLine) as Record<string, unknown>;
          if ('revision_id' in obj && ('article_title' in obj || 'section_path' in obj || 'section' in obj)) {
            score = Math.max(score, 0.95);
          }
        } catch {
          // Non-JSON sample
        }
      }
    }
    return {
      matched: score >= 0.5,
      confidence: Math.min(1, score),
      framing: isFramed ? 'gzip_members' : 'raw',
      notes: score >= 0.5 ? 'Recognized wiki revision schema' : undefined,
    };
  },

  parseObject(input: LibraryAdapterParseObjectInput): LibraryDocumentInput[] {
    if (input.framing === 'bgzf' || input.framing === 'gzip_members' || isGzipBuffer(input.bytes)) {
      const frames = input.preScannedFrames ?? scanGzipMemberFrames(input.bytes, {
        ...(input.maxUncompressedBytes ? { maxTotalUncompressedBytes: input.maxUncompressedBytes } : {}),
      });
      const all: LibraryDocumentInput[] = [];
      for (const frame of frames) {
        all.push(...parseJsonlBuffer(frame.decompressed, input, {
          frameStart: frame.frameStart,
          frameEnd: frame.frameEnd,
        }));
      }
      return all;
    }
    return parseJsonlBuffer(input.bytes, input, null);
  },

  extractSlice(sliceBytes: Buffer): string {
    const raw = sliceBytes.toString('utf8').trim();
    try {
      const row = JSON.parse(raw) as WikiRevisionRow;
      const head = row.article_title
        ? `${row.article_title} — ${row.section_path ?? row.section ?? 'Lead'} (rev ${row.revision_id ?? 'unknown'})`
        : '';
      const body = row.text ?? row.body ?? raw;
      return head ? `${head}\n\n${body}` : body;
    } catch {
      return raw;
    }
  },
};
