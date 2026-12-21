/**
 * Built-in Newspaper OCR Adapter (`newspaper-ocr-v1`).
 *
 * Parses UTF-8 JSONL/NDJSON historical newspaper OCR records with exact
 * raw byte bounds [rawStart, rawEnd] and slice_sha256 so cold citations reopen
 * in ONE bounded HTTP 206 Range read verified against the original bytes.
 */
import { createHash } from 'node:crypto';
import { formatLocatorCanonical } from '../citation-id.ts';
import type {
  LibraryAdapter,
  LibraryAdapterDetectInput,
  LibraryAdapterDetectResult,
  LibraryAdapterParseObjectInput,
  LibraryDocumentInput,
  LibraryLocator,
  LibraryOcrStatus,
} from '../types.ts';

interface NewspaperJsonlRow {
  issue_date?: string;
  date?: string;
  publication?: string;
  publication_key?: string;
  page?: string | number;
  column?: string | number;
  headline?: string;
  title?: string;
  text?: string;
  body?: string;
  ocr_engine?: string;
  ocr_confidence?: number;
  ocr_status?: LibraryOcrStatus;
  scan_ref?: string;
  doc_id?: string;
}

function normalizeOcrStatus(raw: unknown, confidence: number | null, text: string): LibraryOcrStatus {
  if (raw === 'complete' || raw === 'partial' || raw === 'missing_text_layer' || raw === 'not_applicable') {
    return raw;
  }
  if (!text.trim()) return 'missing_text_layer';
  if (confidence !== null && confidence < 0.75) return 'partial';
  return 'complete';
}

export const newspaperOcrAdapter: LibraryAdapter = {
  id: 'newspaper-ocr-v1',
  version: '1.0.0',
  description: 'Historical newspaper OCR JSONL/NDJSON archive adapter with page, scan_ref, and OCR quality metadata.',
  defaultEvidenceGroup: 'contemporary_newspaper',
  defaultEvidenceGroupLabel: 'Contemporary newspaper reporting',

  detect(input: LibraryAdapterDetectInput): LibraryAdapterDetectResult {
    let score = 0;
    const jsonlKeys = input.keys.filter((k) => /\.(?:jsonl|ndjson)$/i.test(k));
    if (jsonlKeys.length > 0) score += 0.25;
    if (input.keys.some((k) => /newspaper|call|chronicle|issue|ocr/i.test(k))) score += 0.25;
    if (input.sampleContents) {
      for (const buf of Object.values(input.sampleContents)) {
        const firstLine = buf.toString('utf8', 0, Math.min(buf.byteLength, 8192)).split('\n').find((l) => l.trim());
        if (!firstLine) continue;
        try {
          const obj = JSON.parse(firstLine) as Record<string, unknown>;
          if ('ocr_engine' in obj || 'scan_ref' in obj || 'issue_date' in obj || 'ocr_status' in obj) {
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
      framing: 'raw',
      notes: score >= 0.5 ? 'Recognized newspaper OCR JSONL schema' : undefined,
    };
  },

  parseObject(input: LibraryAdapterParseObjectInput): LibraryDocumentInput[] {
    const docs: LibraryDocumentInput[] = [];
    const buf = input.bytes;
    let lineStart = 0;
    let lineNum = 0;

    while (lineStart < buf.byteLength) {
      let nl = buf.indexOf(0x0a, lineStart);
      if (nl === -1) nl = buf.byteLength;
      const lineEndExclusive = nl > lineStart && buf[nl - 1] === 0x0d ? nl - 1 : nl;
      if (lineEndExclusive > lineStart) {
        const slice = buf.subarray(lineStart, lineEndExclusive);
        const textLine = slice.toString('utf8').trim();
        if (textLine.length > 0) {
          lineNum++;
          const row = JSON.parse(textLine) as NewspaperJsonlRow;
          const docDate = row.issue_date ?? row.date ?? null;
          const absByteStart = (input.baseByteOffset ?? 0) + lineStart;
          const pageStr = row.page !== undefined ? String(row.page) : String(lineNum);
          const colStr = row.column !== undefined ? `-c${row.column}` : '';
          const pubKey = (row.publication_key ?? row.publication ?? input.librarySlug)
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '') || input.librarySlug;
          const docCanonicalKey = row.doc_id
            ? String(row.doc_id)
            : row.page !== undefined
              ? `${pubKey}/${docDate ?? 'undated'}/p${pageStr}${colStr}-b${absByteStart}`
              : `${pubKey}/${docDate ?? 'undated'}/b${absByteStart}${colStr}`;
          const body = String(row.text ?? row.body ?? '');
          const title = String(
            row.headline
              ?? row.title
              ?? `${row.publication ?? input.librarySlug} (${docDate ?? 'undated'}, p.${pageStr})`,
          );
          const ocrConf = typeof row.ocr_confidence === 'number' ? row.ocr_confidence : null;
          const ocrEngine = row.ocr_engine ?? input.provenanceDefaults?.ocr_engine ?? 'ocr-unknown';
          const ocrStatus = normalizeOcrStatus(row.ocr_status, ocrConf, body);
          const sliceSha256 = createHash('sha256').update(slice).digest('hex');

          const locator: LibraryLocator = {
            mode: 'raw_bytes',
            rawStart: lineStart,
            rawEnd: lineEndExclusive - 1,
            sliceSha256_16: sliceSha256.slice(0, 16),
            page: pageStr,
            ocrEngine,
          };
          const locatorCanonical = formatLocatorCanonical(locator);
          docs.push({
            doc_canonical_key: docCanonicalKey,
            title,
            body,
            doc_date: docDate,
            doc_type: 'newspaper_article',
            text_origin: input.provenanceDefaults?.text_origin ?? 'ocr',
            evidence_kind: input.provenanceDefaults?.evidence_kind ?? 'contemporary_reporting',
            evidence_group: input.provenanceDefaults?.evidence_group ?? this.defaultEvidenceGroup,
            evidence_group_label: input.provenanceDefaults?.evidence_group_label ?? this.defaultEvidenceGroupLabel,
            ocr_engine: ocrEngine,
            ocr_confidence: ocrConf,
            ocr_status: ocrStatus,
            scan_ref: row.scan_ref ?? null,
            revision_id: null,
            revision_timestamp: null,
            section_path: row.column !== undefined ? `Page ${pageStr}, Column ${row.column}` : `Page ${pageStr}`,
            timestamp_start: null,
            timestamp_end: null,
            publication_key: pubKey,
            locator,
            locator_canonical: locatorCanonical,
            frame_start: lineStart,
            frame_end: lineEndExclusive - 1,
            inner_start: 0,
            inner_end: slice.byteLength - 1,
            slice_sha256: sliceSha256,
            metadata: {
              publication: row.publication ?? null,
              page: pageStr,
              column: row.column ?? null,
            },
          });
        }
      }
      lineStart = nl + 1;
    }

    return docs;
  },

  extractSlice(sliceBytes: Buffer): string {
    const raw = sliceBytes.toString('utf8').trim();
    try {
      const row = JSON.parse(raw) as NewspaperJsonlRow;
      const head = row.headline ?? row.title ?? '';
      const body = row.text ?? row.body ?? raw;
      return head ? `${head}\n\n${body}` : body;
    } catch {
      return raw;
    }
  },
};
