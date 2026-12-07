import { detectBinaryNullByte, detectBinarySignature } from '../capture-content.ts';
import {
  DocumentConversionError,
  PRIORITY_GENERIC_FORMAT,
  type ConversionBudgetLimits,
  type DocumentConverter,
  type DocumentConverterResult,
  type StreamInfo,
} from './types.ts';

const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });

const TEXT_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.json', '.html', '.htm']);
const TEXT_MIMES = new Set(['text/markdown', 'text/plain', 'application/json', 'text/html']);

/**
 * Generic UTF-8 plain-text / Markdown pass-through converter.
 * Independently enforces `detectBinarySignature` and `detectBinaryNullByte`
 * so binary containers can NEVER fall through to plain text (#4022 invariant).
 */
export class PlainTextConverter implements DocumentConverter {
  readonly id = 'plain-text';
  readonly priority = PRIORITY_GENERIC_FORMAT;

  accepts(_bytes: Buffer, info: StreamInfo, limits: ConversionBudgetLimits): boolean {
    if (!limits.allowPlainTextPassThrough) return false;
    if (info.detectedContainer !== null && info.detectedContainer !== undefined) return false;
    const ext = info.extension?.toLowerCase();
    const mime = info.mimetype?.toLowerCase();
    if (ext && TEXT_EXTENSIONS.has(ext)) return true;
    if (mime && TEXT_MIMES.has(mime)) return true;
    // Extensionless / unknown-hint text buffers allowed when no binary container was sniffed.
    if (!ext && (!mime || mime === 'unknown')) return true;
    return false;
  }

  convert(
    bytes: Buffer,
    info: StreamInfo,
    limits: ConversionBudgetLimits,
  ): DocumentConverterResult {
    if (bytes.byteLength > limits.maxInputBytes) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        `Text payload size (${bytes.byteLength} bytes) exceeds the ${limits.maxInputBytes}-byte limit.`,
        'Split the file into smaller parts before capturing or importing.',
        'text_input_size_limit',
      );
    }

    const binSig = detectBinarySignature(bytes);
    if (binSig !== null) {
      throw new DocumentConversionError(
        'document_unsupported',
        `Refusing binary ${binSig} payload in plain-text converter.`,
        'Convert the binary file with a supported document converter instead of importing it as plain text.',
        'plain_text_binary_signature',
      );
    }

    const nulOffset = detectBinaryNullByte(bytes);
    if (nulOffset !== -1) {
      throw new DocumentConversionError(
        'document_unsupported',
        `Refusing binary payload containing a NUL byte at offset ${nulOffset} in plain-text converter.`,
        'Provide a valid UTF-8 text document or a supported Office/CSV/SVG file.',
        'plain_text_nul_byte',
      );
    }

    const slice =
      bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
        ? bytes.subarray(3)
        : bytes;

    let text: string;
    try {
      text = UTF8_FATAL.decode(slice);
    } catch {
      throw new DocumentConversionError(
        'document_unreadable',
        'Input bytes are not valid UTF-8 text.',
        'Re-save the file as UTF-8 text or provide a supported document format.',
        'plain_text_invalid_utf8',
      );
    }

    const mime = info.mimetype?.toLowerCase();
    const ext = info.extension?.toLowerCase();
    const convertedFrom =
      mime && TEXT_MIMES.has(mime)
        ? mime
        : ext === '.md' || ext === '.markdown'
          ? 'text/markdown'
          : ext === '.json'
            ? 'application/json'
            : ext === '.html' || ext === '.htm'
              ? 'text/html'
              : 'text/plain';

    return {
      markdown: text,
      converterId: this.id,
      convertedFrom,
      passthrough: true,
    };
  }
}
