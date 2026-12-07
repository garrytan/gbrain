import { extractSafeSvgText, looksLikeSvgXml } from './guards/svg-guard.ts';
import {
  MIME_SVG,
  PRIORITY_SPECIFIC_FORMAT,
  type ConversionBudgetLimits,
  type DocumentConverter,
  type DocumentConverterResult,
  type StreamInfo,
} from './types.ts';

export class SvgConverter implements DocumentConverter {
  readonly id = 'svg';
  readonly priority = PRIORITY_SPECIFIC_FORMAT;

  accepts(bytes: Buffer, info: StreamInfo): boolean {
    if (info.detectedContainer !== null && info.detectedContainer !== undefined) return false;
    const ext = info.extension?.toLowerCase();
    const mime = info.mimetype?.toLowerCase();
    if (ext === '.svg' || mime === MIME_SVG) return true;
    // Allow content-sniffed SVG when no conflicting explicit extension is present.
    if (!ext || ext === '.xml') {
      return looksLikeSvgXml(bytes);
    }
    return false;
  }

  convert(
    bytes: Buffer,
    _info: StreamInfo,
    limits: ConversionBudgetLimits,
  ): DocumentConverterResult {
    const extracted = extractSafeSvgText(bytes, limits);
    return {
      markdown: extracted.markdown,
      ...(extracted.title ? { title: extracted.title } : {}),
      converterId: this.id,
      convertedFrom: MIME_SVG,
      truncated: extracted.truncated,
      ...(extracted.truncatedReason ? { truncatedReason: extracted.truncatedReason } : {}),
      ...(extracted.strippedActiveConstructs.length > 0
        ? { strippedActiveConstructs: extracted.strippedActiveConstructs }
        : {}),
    };
  }
}
