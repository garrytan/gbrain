import { detectBinaryNullByte, detectBinarySignature } from '../capture-content.ts';
import { BoundedMarkdownWriter } from './guards/bounded-writer.ts';
import {
  DocumentConversionError,
  MIME_HTML,
  PRIORITY_GENERIC_FORMAT,
  type ConversionBudgetLimits,
  type DocumentConverter,
  type DocumentConverterResult,
  type StreamInfo,
} from './types.ts';

const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });

function decodeBasicHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

/**
 * Optional HTML-to-Markdown converter gated on `limits.allowHtmlConversion`.
 * Default OFF under approved Choice E1 so existing raw `text/html` webhooks,
 * captures, and dedup hashes stay unchanged unless opted in.
 */
export class HtmlConverter implements DocumentConverter {
  readonly id = 'html';
  readonly priority = PRIORITY_GENERIC_FORMAT;

  accepts(_bytes: Buffer, info: StreamInfo, limits: ConversionBudgetLimits): boolean {
    if (!limits.allowHtmlConversion) return false;
    if (info.detectedContainer !== null && info.detectedContainer !== undefined) return false;
    const ext = info.extension?.toLowerCase();
    const mime = info.mimetype?.toLowerCase();
    return ext === '.html' || ext === '.htm' || mime === MIME_HTML;
  }

  convert(
    bytes: Buffer,
    _info: StreamInfo,
    limits: ConversionBudgetLimits,
  ): DocumentConverterResult {
    const binSig = detectBinarySignature(bytes);
    if (binSig !== null || detectBinaryNullByte(bytes) !== -1) {
      throw new DocumentConversionError(
        'document_unsupported',
        `Refusing binary payload (${binSig ?? 'NUL byte'}) in HTML converter.`,
        'Provide valid UTF-8 HTML text rather than binary bytes.',
        'html_binary_payload',
      );
    }

    let html: string;
    try {
      html = UTF8_FATAL.decode(bytes);
    } catch {
      throw new DocumentConversionError(
        'document_unreadable',
        'HTML payload is not valid UTF-8.',
        'Re-save the HTML document as UTF-8 and retry.',
        'html_invalid_utf8',
      );
    }

    const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    const title = titleMatch ? decodeBasicHtmlEntities(titleMatch[1]!).replace(/\s+/g, ' ').trim() : undefined;

    // Strip script, style, noscript, and HTML comments cleanly.
    let stripped = html
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
      .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl, inner) => `\n${'#'.repeat(Number(lvl))} ${String(inner).replace(/<[^>]+>/g, '').trim()}\n\n`)
      .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner) => `\n- ${String(inner).replace(/<[^>]+>/g, '').trim()}`)
      .replace(/<(?:p|div|br|tr)\b[^>]*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '');

    stripped = decodeBasicHtmlEntities(stripped)
      .replace(/\r\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    const writer = new BoundedMarkdownWriter({ maxBytes: limits.maxOutputBytes, onOverflow: 'truncate' });
    writer.append(stripped || '*(Empty HTML document.)*');
    const finished = writer.finish();

    return {
      markdown: finished.markdown,
      ...(title ? { title } : {}),
      converterId: this.id,
      convertedFrom: MIME_HTML,
      truncated: finished.truncated,
      ...(finished.truncatedReason ? { truncatedReason: finished.truncatedReason } : {}),
    };
  }
}
