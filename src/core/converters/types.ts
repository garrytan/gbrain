import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { OperationError, type OpErrorOpts } from '../ops/contract.ts';
import { PAGE_MAX_BYTES } from '../page-size-policy.ts';

/** Priority tier reserved for future opt-in OCR / skillpack overrides. */
export const PRIORITY_OVERRIDE = -1.0;
/** Priority tier for specific document formats (DOCX, XLSX, PPTX, PDF, SVG, CSV/TSV). */
export const PRIORITY_SPECIFIC_FORMAT = 0.0;
/** Priority tier for generic text/markup fallbacks (HTML when opted in, PlainText). */
export const PRIORITY_GENERIC_FORMAT = 10.0;

/** Headroom left below PAGE_MAX_BYTES for serializer-owned frontmatter and truncation footer. */
export const SERIALIZER_FRONTMATTER_HEADROOM_BYTES = 65_536;

/** Hard ceiling for serialized Markdown body bytes before frontmatter/footer. */
export const DEFAULT_MAX_OUTPUT_BYTES = PAGE_MAX_BYTES - SERIALIZER_FRONTMATTER_HEADROOM_BYTES;

export type DocumentErrorCode =
  | 'document_limit_exceeded'
  | 'document_encrypted'
  | 'document_unreadable'
  | 'document_unsupported'
  | 'svg_active_content';

export type DetectedContainer = 'zip' | 'pdf' | 'binary' | null;
export type OoxmlFormat = 'docx' | 'xlsx' | 'pptx';

export interface StreamInfo {
  /** Basename only (never a raw local absolute path). */
  readonly filename?: string;
  /** Lowercase extension with leading dot (e.g. '.docx'). */
  readonly extension?: string;
  /** Caller-provided MIME hint (never trusted over magic bytes). */
  readonly mimetype?: string;
  /** Optional charset hint. */
  readonly charset?: string;
  /** Magic-byte container classification computed by the registry before dispatch. */
  readonly detectedContainer?: DetectedContainer;
  /** Human-readable binary label when detected by detectBinarySignature. */
  readonly binaryLabel?: string | null;
  /** OOXML format identified strictly from validated ZIP central directory. */
  readonly ooxmlFormat?: OoxmlFormat | null;
}

export interface ConversionBudgetLimits {
  readonly maxInputBytes: number;
  readonly maxMemberBytes: number;
  readonly maxTotalDecompressedBytes: number;
  readonly maxEntries: number;
  readonly maxCompressionRatio: number;
  readonly ratioGraceBytes: number;
  readonly maxXmlNodes: number;
  readonly maxXmlDepth: number;
  readonly maxXmlAttributes: number;
  readonly maxXmlTextBytes: number;
  readonly maxSvgBytes: number;
  readonly maxSvgNodes: number;
  readonly maxSvgDepth: number;
  readonly maxSheets: number;
  readonly maxRowsPerSheet: number;
  readonly maxColsPerSheet: number;
  readonly maxCsvRows: number;
  readonly maxCsvCols: number;
  readonly maxOutputBytes: number;
  /** Choice E1 default: false (preserve existing raw text/html behavior unless explicitly opted in). */
  readonly allowHtmlConversion: boolean;
  readonly allowPlainTextPassThrough: boolean;
}

export const DEFAULT_CONVERSION_LIMITS: ConversionBudgetLimits = {
  maxInputBytes: 32 * 1024 * 1024,
  maxMemberBytes: 16 * 1024 * 1024,
  maxTotalDecompressedBytes: 64 * 1024 * 1024,
  maxEntries: 5_000,
  maxCompressionRatio: 200.0,
  ratioGraceBytes: 1 * 1024 * 1024,
  maxXmlNodes: 250_000,
  maxXmlDepth: 64,
  maxXmlAttributes: 128,
  maxXmlTextBytes: 32 * 1024 * 1024,
  maxSvgBytes: 5 * 1024 * 1024,
  maxSvgNodes: 50_000,
  maxSvgDepth: 64,
  maxSheets: 50,
  maxRowsPerSheet: 10_000,
  maxColsPerSheet: 100,
  maxCsvRows: 10_000,
  maxCsvCols: 100,
  maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
  allowHtmlConversion: false,
  allowPlainTextPassThrough: true,
};

export function resolveConversionLimits(
  overrides?: Partial<ConversionBudgetLimits>,
): ConversionBudgetLimits {
  const merged = { ...DEFAULT_CONVERSION_LIMITS, ...overrides };
  const cappedOutput = Math.min(
    Math.max(1024, merged.maxOutputBytes),
    DEFAULT_MAX_OUTPUT_BYTES,
  );
  return {
    ...merged,
    maxOutputBytes: cappedOutput,
  };
}

/**
 * Parses DB config `ingestion.zip_max_ratio` safely, returning the default 200.0
 * when unset or invalid.
 */
export async function readOptionalEngineConfig(
  engine: { getConfig: (key: string) => Promise<string | null> },
  setting: 'ingestion.zip_max_ratio' | 'ingestion.max_image_pixels',
): Promise<string | null> {
  try {
    return await engine.getConfig(setting);
  // silent-read-ok: optional converter tuning key falls back to safe default when config storage is unavailable
  } catch (err) {
    rethrowCapabilityRefusal(err);
    return null;
  }
}

export function parseZipMaxRatioConfig(raw: string | null | undefined): number {
  if (!raw) return DEFAULT_CONVERSION_LIMITS.maxCompressionRatio;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 10_000) {
    return DEFAULT_CONVERSION_LIMITS.maxCompressionRatio;
  }
  return parsed;
}

export class DocumentConversionError extends OperationError {
  readonly docReason?: string;

  constructor(
    code: DocumentErrorCode,
    message: string,
    suggestion: string,
    reason?: string,
    opts?: OpErrorOpts,
  ) {
    super(code, message, suggestion, opts?.docs);
    this.name = 'DocumentConversionError';
    this.contractVersion = 1;
    this.docReason = reason;
    if (reason !== undefined) this.reason = reason;
    else if (opts?.reason !== undefined) this.reason = opts.reason;
    if (opts?.why !== undefined) this.why = opts.why;
    if (opts?.fix !== undefined) this.fix = opts.fix;
    if (opts?.detail !== undefined) this.detail = opts.detail;
  }
}

export function isDocumentConversionError(err: unknown): err is DocumentConversionError {
  return err instanceof DocumentConversionError;
}

export interface DocumentConverterResult {
  readonly markdown: string;
  readonly title?: string;
  readonly converterId: string;
  readonly convertedFrom: string;
  readonly truncated?: boolean;
  readonly truncatedReason?: string;
  /** True for plain-text pass-through converters where raw text is preserved. */
  readonly passthrough?: boolean;
  /** Extra allowlisted metadata (e.g. stripped active SVG constructs). */
  readonly strippedActiveConstructs?: readonly string[];
  readonly pdfPages?: number;
  readonly pdfTextLayer?: string;
}

export interface DocumentConverter {
  readonly id: string;
  readonly priority: number;
  accepts(bytes: Buffer, info: StreamInfo, limits: ConversionBudgetLimits): boolean;
  convert(
    bytes: Buffer,
    info: StreamInfo,
    limits: ConversionBudgetLimits,
  ): Promise<DocumentConverterResult> | DocumentConverterResult;
}

export const MIME_DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const MIME_XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const MIME_PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
export const MIME_CSV = 'text/csv';
export const MIME_TSV = 'text/tab-separated-values';
export const MIME_SVG = 'image/svg+xml';
export const MIME_HTML = 'text/html';
export const MIME_PDF = 'application/pdf';
