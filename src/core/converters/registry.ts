import { createHash } from 'node:crypto';
import { basename, extname } from 'node:path';
import { detectBinaryNullByte, detectBinarySignature } from '../capture-content.ts';
import { currentConversionBudget, runWithConversionBudget } from './budget.ts';
import { CsvConverter } from './csv.ts';
import { DocxConverter } from './docx.ts';
import { hasZipMagic, SafeZipReader } from './guards/zip-guard.ts';
import { HtmlConverter } from './html.ts';
import { PlainTextConverter } from './plain-text.ts';
import { PptxConverter } from './pptx.ts';
import {
  sanitizeOriginalFilename,
  serializeConvertedDocument,
  type SerializedConvertedDocument,
} from './serialize.ts';
import { SvgConverter } from './svg.ts';
import {
  DocumentConversionError,
  MIME_DOCX,
  MIME_PPTX,
  MIME_XLSX,
  PRIORITY_GENERIC_FORMAT,
  resolveConversionLimits,
  type ConversionBudgetLimits,
  type DetectedContainer,
  type DocumentConverter,
  type DocumentConverterResult,
  type OoxmlFormat,
  type StreamInfo,
} from './types.ts';
import { XlsxConverter } from './xlsx.ts';

const PDF_MAGIC = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d]); // %PDF-

const OOXML_EXT_TO_FORMAT: Readonly<Record<string, OoxmlFormat>> = {
  '.docx': 'docx',
  '.xlsx': 'xlsx',
  '.pptx': 'pptx',
};

const OOXML_MIME_TO_FORMAT: Readonly<Record<string, OoxmlFormat>> = {
  [MIME_DOCX]: 'docx',
  [MIME_XLSX]: 'xlsx',
  [MIME_PPTX]: 'pptx',
};

const BINARY_CONTAINER_EXTS = new Set(['.pdf', '.docx', '.xlsx', '.pptx']);

interface RegisteredConverter {
  readonly converter: DocumentConverter;
  readonly registrationOrder: number;
}

export interface ConvertDocumentHint {
  readonly filename?: string;
  readonly extension?: string;
  readonly mimetype?: string;
  readonly charset?: string;
  readonly originalOriginId?: string;
}

function normalizeExtension(hint: ConvertDocumentHint): string | undefined {
  const raw = hint.extension ?? (hint.filename ? extname(hint.filename) : undefined);
  if (!raw) return undefined;
  const lower = raw.trim().toLowerCase();
  if (!lower) return undefined;
  return lower.startsWith('.') ? lower : `.${lower}`;
}

function hasPdfMagic(bytes: Buffer): boolean {
  if (bytes.length < PDF_MAGIC.length) return false;
  for (let i = 0; i < PDF_MAGIC.length; i++) {
    if (bytes[i] !== PDF_MAGIC[i]) return false;
  }
  return true;
}

/**
 * Authoritative magic-byte container sniffing (spec §3.1).
 * Runs BEFORE any converter is consulted and rejects spoofed extensions or
 * corrupted/malformed containers terminally (never falling through to plain text).
 */
export function sniffStreamInfo(
  bytes: Buffer,
  hint: ConvertDocumentHint,
  limits: ConversionBudgetLimits,
): StreamInfo {
  const filename = hint.filename ? sanitizeOriginalFilename(hint.filename) : undefined;
  const extension = normalizeExtension({ ...hint, ...(filename ? { filename } : {}) });
  const mimetype = hint.mimetype?.trim().toLowerCase() || undefined;

  let detectedContainer: DetectedContainer = null;
  let binaryLabel: string | null = null;
  let ooxmlFormat: OoxmlFormat | null = null;

  if (hasPdfMagic(bytes)) {
    detectedContainer = 'pdf';
    binaryLabel = 'PDF';
    if (extension && extension !== '.pdf') {
      throw new DocumentConversionError(
        'document_unsupported',
        `File extension "${extension}" disagrees with detected PDF magic bytes (spoofed extension).`,
        'Rename the file to match its actual .pdf content before capturing or importing.',
        'spoofed_extension',
      );
    }
  } else if (hasZipMagic(bytes)) {
    detectedContainer = 'zip';
    binaryLabel = 'ZIP / Office Open XML archive';

    // Validate the ZIP container strictly BEFORE dispatching to any converter.
    // Any zip bomb, encryption, traversal, ZIP64, or corruption throws terminally here.
    const zip = SafeZipReader.open(bytes, limits);
    ooxmlFormat = zip.detectOoxmlFormat();

    if (!ooxmlFormat) {
      throw new DocumentConversionError(
        'document_unsupported',
        extension
          ? `ZIP archive claiming "${extension}" is not a recognized Office (.docx, .xlsx, .pptx) document.`
          : 'Plain ZIP archives are not supported; only standard Office (.docx, .xlsx, .pptx) files are converted.',
        'Extract supported documents from the ZIP archive and capture or import them individually.',
        extension === '.pdf' ? 'zip_disguised_as_pdf' : 'zip_not_ooxml',
      );
    }

    // Reject spoofed extensions where ZIP/OOXML magic disagrees with declared extension.
    if (extension) {
      const expectedFormat = OOXML_EXT_TO_FORMAT[extension];
      if (!expectedFormat) {
        throw new DocumentConversionError(
          'document_unsupported',
          `File extension "${extension}" disagrees with detected .${ooxmlFormat} Office archive (spoofed extension).`,
          `Rename the file with the matching .${ooxmlFormat} extension before capturing or importing.`,
          extension === '.pdf' ? 'zip_disguised_as_pdf' : 'spoofed_extension',
        );
      }
      if (expectedFormat !== ooxmlFormat) {
        throw new DocumentConversionError(
          'document_unsupported',
          `File extension "${extension}" claims .${expectedFormat} but archive contains .${ooxmlFormat} Office XML.`,
          `Rename the file with the matching .${ooxmlFormat} extension before capturing or importing.`,
          'spoofed_extension',
        );
      }
    }

    if (mimetype && OOXML_MIME_TO_FORMAT[mimetype] && OOXML_MIME_TO_FORMAT[mimetype] !== ooxmlFormat) {
      throw new DocumentConversionError(
        'document_unsupported',
        `Declared MIME type "${mimetype}" disagrees with archive .${ooxmlFormat} Office XML.`,
        'Send the matching MIME type for this Office document and retry.',
        'spoofed_mimetype',
      );
    }
  } else {
    const sig = detectBinarySignature(bytes);
    if (sig !== null) {
      detectedContainer = 'binary';
      binaryLabel = sig;
    } else if (detectBinaryNullByte(bytes) !== -1) {
      detectedContainer = 'binary';
      binaryLabel = 'binary data (NUL byte)';
    }
  }

  // If caller extension explicitly claims a binary container (.pdf, .docx, .xlsx, .pptx)
  // but magic bytes did NOT match that container, refuse terminally rather than
  // silently storing corrupted/spoofed text!
  if (extension && BINARY_CONTAINER_EXTS.has(extension)) {
    if (extension === '.pdf' && detectedContainer !== 'pdf') {
      throw new DocumentConversionError(
        'document_unreadable',
        `File "${filename ?? extension}" has a .pdf extension but does not start with valid %PDF- magic bytes.`,
        'Verify the file is a real PDF document and re-export it before capturing or importing.',
        'magic_mismatch',
      );
    }
    if (extension !== '.pdf' && detectedContainer !== 'zip') {
      throw new DocumentConversionError(
        'document_unreadable',
        `File "${filename ?? extension}" has an Office "${extension}" extension but does not start with valid ZIP magic bytes.`,
        `Verify the file is a valid ${extension} Office document (legacy binary .doc/.xls/.ppt are unsupported) and re-save it as ${extension}.`,
        'magic_mismatch',
      );
    }
  }

  return {
    ...(filename ? { filename } : {}),
    ...(extension ? { extension } : {}),
    ...(mimetype ? { mimetype } : {}),
    ...(hint.charset ? { charset: hint.charset } : {}),
    detectedContainer,
    binaryLabel,
    ooxmlFormat,
  };
}

/**
 * Priority-ordered DocumentConverter registry (spec §3.1).
 *
 * Converters are stable-sorted by ascending numeric priority:
 *  - PRIORITY_OVERRIDE (-1.0): reserved for future opt-in OCR/skillpack overrides
 *  - PRIORITY_SPECIFIC_FORMAT (0.0): DOCX, XLSX, PPTX, PDF (PR 2), SVG, CSV/TSV
 *  - PRIORITY_GENERIC_FORMAT (10.0): HTML (Choice E opt-in), PlainText
 *
 * HARD TERMINAL INVARIANT:
 * Once magic bytes recognize a container/binary signature, OR once a specific-format
 * converter (priority < PRIORITY_GENERIC_FORMAT) accepts and fails, the error is
 * TERMINAL — the registry NEVER falls through to PlainTextConverter or HtmlConverter.
 */
export class DocumentConverterRegistry {
  private readonly converters: RegisteredConverter[] = [];
  private nextOrder = 0;

  register(converter: DocumentConverter): this {
    this.converters.push({
      converter,
      registrationOrder: this.nextOrder++,
    });
    return this;
  }

  listConverters(): readonly DocumentConverter[] {
    return [...this.converters]
      .sort(
        (a, b) =>
          a.converter.priority - b.converter.priority ||
          a.registrationOrder - b.registrationOrder,
      )
      .map((r) => r.converter);
  }

  async convert(
    bytes: Buffer,
    hint: ConvertDocumentHint = {},
    limitOverrides?: Partial<ConversionBudgetLimits>,
  ): Promise<DocumentConverterResult> {
    const limits = resolveConversionLimits(limitOverrides);

    return runWithConversionBudget(limits, async (budget) => {
      if (bytes.byteLength > limits.maxInputBytes) {
        budget.trip(
          new DocumentConversionError(
            'document_limit_exceeded',
            `Document size (${bytes.byteLength} bytes) exceeds the ${limits.maxInputBytes}-byte input limit.`,
            'Split or shrink the source document so it stays under 32 MiB before capturing or importing.',
            'input_size_limit',
          ),
        );
      }

      const info = sniffStreamInfo(bytes, hint, limits);
      const ordered = this.listConverters();

      for (const converter of ordered) {
        budget.check();
        // Never dispatch a recognized binary container to generic text/HTML converters.
        if (info.detectedContainer !== null && converter.priority >= PRIORITY_GENERIC_FORMAT) {
          continue;
        }
        if (!converter.accepts(bytes, info, limits)) {
          continue;
        }

        try {
          const result = await converter.convert(bytes, info, limits);
          budget.check();
          return result;
        } catch (err) {
          currentConversionBudget()?.check();
          // HARD INVARIANT: Any error on a recognized container OR specific-format
          // converter is TERMINAL — never fall through to plain text!
          if (info.detectedContainer !== null || converter.priority < PRIORITY_GENERIC_FORMAT) {
            if (err instanceof DocumentConversionError) throw err;
            throw new DocumentConversionError(
              'document_unreadable',
              `Converter "${converter.id}" failed to read the document: ${err instanceof Error ? err.message : String(err)}`,
              'Verify the file is not corrupted and re-export it from its native application.',
              'converter_failed',
            );
          }
          if (err instanceof DocumentConversionError) throw err;
          throw new DocumentConversionError(
            'document_unreadable',
            `Failed to read document via "${converter.id}": ${err instanceof Error ? err.message : String(err)}`,
            'Verify the file is valid UTF-8 text or a supported document format.',
            'converter_failed',
          );
        }
      }

      if (info.detectedContainer === 'pdf') {
        throw new DocumentConversionError(
          'document_unsupported',
          'PDF offline conversion is not yet registered in this registry (lands in PR 2).',
          'Extract text locally (for example with pdftotext) or wait for the offline PDF converter.',
          'pdf_converter_not_registered',
        );
      }

      if (info.detectedContainer !== null) {
        throw new DocumentConversionError(
          'document_unsupported',
          `Unsupported binary format (${info.binaryLabel ?? info.detectedContainer}); refusing to fall through to plain text.`,
          'Provide a supported document (.docx, .xlsx, .pptx, .csv, .tsv, .svg, .md, or .txt).',
          'unsupported_binary_container',
        );
      }

      throw new DocumentConversionError(
        'document_unsupported',
        `No registered converter accepts "${info.filename ?? info.extension ?? info.mimetype ?? 'input'}".`,
        'Provide a supported document (.docx, .xlsx, .pptx, .csv, .tsv, .svg, .md, or .txt).',
        'no_matching_converter',
      );
    });
  }

  /**
   * Converts the document and wraps it through the canonical serializer
   * (serializer-owned outer YAML frontmatter, fence neutralization, truncation
   * visibility footer, and PAGE_MAX_BYTES verification).
   */
  async convertAndSerialize(
    bytes: Buffer,
    hint: ConvertDocumentHint = {},
    limitOverrides?: Partial<ConversionBudgetLimits>,
  ): Promise<{ result: DocumentConverterResult; serialized: SerializedConvertedDocument }> {
    const result = await this.convert(bytes, hint, limitOverrides);
    const originalSha256 = createHash('sha256').update(bytes).digest('hex');
    const serialized = serializeConvertedDocument(result, {
      originalFilename: hint.filename ? basename(hint.filename) : undefined,
      ...(hint.originalOriginId ? { originalOriginId: hint.originalOriginId } : {}),
      originalSha256,
      originalBytes: bytes.byteLength,
    });
    return { result, serialized };
  }
}

export function createDefaultDocumentConverterRegistry(): DocumentConverterRegistry {
  return new DocumentConverterRegistry()
    .register(new DocxConverter())
    .register(new XlsxConverter())
    .register(new PptxConverter())
    .register(new SvgConverter())
    .register(new CsvConverter())
    .register(new HtmlConverter())
    .register(new PlainTextConverter());
}

export const defaultDocumentConverterRegistry = createDefaultDocumentConverterRegistry();
