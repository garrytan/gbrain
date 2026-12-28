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

/** Where a record's bytes sit: in the object, or in the decompressed text of the gzip members `frame` spans. */
interface RecordPlace { start: number; frame: { start: number; end: number } | null }

function parseRow(slice: Buffer): WikiRevisionRow | null {
  const raw = slice.toString('utf8').trim();
  return raw ? JSON.parse(raw) as WikiRevisionRow : null;
}

function toDocument(row: WikiRevisionRow, slice: Buffer, place: RecordPlace, input: LibraryAdapterParseObjectInput): LibraryDocumentInput {
  const baseOffset = input.baseByteOffset ?? 0;
  const end = place.start + slice.byteLength - 1;
  const articleTitle = String(row.article_title ?? row.title ?? 'Untitled');
  const sectionPath = String(row.section_path ?? row.section ?? 'Lead');
  const revisionId = row.revision_id !== undefined ? String(row.revision_id) : 'rev_unknown';
  const revisionTs = row.revision_timestamp ?? null;
  const body = String(row.text ?? row.body ?? '');
  const absPos = place.frame
    ? `#f${baseOffset + place.frame.start}i${place.start}`
    : `#b${baseOffset + place.start}`;
  const docCanonicalKey = row.doc_id
    ? String(row.doc_id)
    : `${articleTitle}::${sectionPath}@${revisionId}${absPos}`;
  const sliceSha256 = createHash('sha256').update(slice).digest('hex');

  const locator: LibraryLocator = place.frame
    ? {
        mode: 'frame_bytes',
        frameStart: place.frame.start,
        frameEnd: place.frame.end,
        innerStart: place.start,
        innerEnd: end,
        sliceSha256_16: sliceSha256.slice(0, 16),
        section: sectionPath,
      }
    : {
        mode: 'raw_bytes',
        rawStart: place.start,
        rawEnd: end,
        sliceSha256_16: sliceSha256.slice(0, 16),
        section: sectionPath,
      };

  const locatorCanonical = formatLocatorCanonical(locator);
  return {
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
    frame_start: place.frame ? place.frame.start : place.start,
    frame_end: place.frame ? place.frame.end : end,
    inner_start: place.frame ? place.start : 0,
    inner_end: place.frame ? end : slice.byteLength - 1,
    slice_sha256: sliceSha256,
    metadata: {
      article_title: articleTitle,
      section_path: sectionPath,
      revision_id: revisionId,
      revision_timestamp: revisionTs,
    },
  };
}

function trimLine(buf: Buffer, start: number, end: number): Buffer {
  return buf.subarray(start, end > start && buf[end - 1] === 0x0d ? end - 1 : end);
}

function parseRawJsonl(buf: Buffer, input: LibraryAdapterParseObjectInput): LibraryDocumentInput[] {
  const docs: LibraryDocumentInput[] = [];
  for (let start = 0; start < buf.byteLength;) {
    const nl = buf.indexOf(0x0a, start);
    const slice = trimLine(buf, start, nl === -1 ? buf.byteLength : nl);
    const row = parseRow(slice);
    if (row) docs.push(toDocument(row, slice, { start, frame: null }, input));
    if (nl === -1) break;
    start = nl + 1;
  }
  return docs;
}

/** False for a record cut off by the end of its gzip member; a cut JSON object never parses. */
function isWholeRecord(tail: Buffer): boolean {
  try {
    parseRow(tail);
    return true;
  } catch {
    return false;
  }
}

/** Block compressors such as bgzip cut at a byte count, so a record can start in one gzip member and end in a later one. */
function parseFramedJsonl(
  frames: ReadonlyArray<{ frameStart: number; frameEnd: number; decompressed: Buffer }>,
  input: LibraryAdapterParseObjectInput,
): LibraryDocumentInput[] {
  const docs: LibraryDocumentInput[] = [];
  let cut: { bytes: Buffer; frameStart: number; start: number } | null = null;
  for (const [i, frame] of frames.entries()) {
    const buf = frame.decompressed;
    const isLast = i === frames.length - 1;
    for (let start = 0; start < buf.byteLength;) {
      const nl = buf.indexOf(0x0a, start);
      const piece = buf.subarray(start, nl === -1 ? buf.byteLength : nl);
      const line: Buffer = cut ? Buffer.concat([cut.bytes, piece]) : piece;
      const place: RecordPlace = { start: cut?.start ?? start, frame: { start: cut?.frameStart ?? frame.frameStart, end: frame.frameEnd } };
      if (nl === -1 && !isLast && !isWholeRecord(line)) {
        cut = { bytes: line, frameStart: place.frame!.start, start: place.start };
        break;
      }
      cut = null;
      const slice = trimLine(line, 0, line.byteLength);
      const row = parseRow(slice);
      if (row) docs.push(toDocument(row, slice, place, input));
      if (nl === -1) break;
      start = nl + 1;
    }
  }
  if (cut) throw new Error('The archive ends in the middle of a record');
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
      return parseFramedJsonl(frames, input);
    }
    return parseRawJsonl(input.bytes, input);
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
