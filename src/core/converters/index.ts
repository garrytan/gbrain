export {
  DEFAULT_CONVERSION_LIMITS,
  DEFAULT_MAX_OUTPUT_BYTES,
  DocumentConversionError,
  MIME_CSV,
  MIME_DOCX,
  MIME_HTML,
  MIME_PDF,
  MIME_PPTX,
  MIME_SVG,
  MIME_TSV,
  MIME_XLSX,
  PRIORITY_GENERIC_FORMAT,
  PRIORITY_OVERRIDE,
  PRIORITY_SPECIFIC_FORMAT,
  SERIALIZER_FRONTMATTER_HEADROOM_BYTES,
  isDocumentConversionError,
  parseZipMaxRatioConfig,
  readOptionalEngineConfig,
  resolveConversionLimits,
  type ConversionBudgetLimits,
  type DetectedContainer,
  type DocumentConverter,
  type DocumentConverterResult,
  type DocumentErrorCode,
  type OoxmlFormat,
  type StreamInfo,
} from './types.ts';
export { ConversionBudget, currentConversionBudget, runWithConversionBudget } from './budget.ts';
export { BoundedMarkdownWriter, type BoundedWriterOpts, type BoundedWriterResult } from './guards/bounded-writer.ts';
export { hasZipMagic, SafeZipReader, type SafeZipEntry } from './guards/zip-guard.ts';
export {
  collectElementText,
  decodeStrictUtf8Xml,
  decodeXmlEntities,
  findChild,
  findChildren,
  getAttr,
  isXmlElement,
  parseXmlSafe,
  type SafeXmlOptions,
  type XmlElement,
} from './guards/xml-safe.ts';
export {
  assertPassiveSvg,
  extractSafeSvgText,
  looksLikeSvgXml,
  type SafeSvgExtractResult,
} from './guards/svg-guard.ts';
export {
  assertIsobmffPixelBudget,
  decodeGuardedIsobmffImage,
  DEFAULT_IMAGE_DECODE_TIMEOUT_MS,
  DEFAULT_MAX_IMAGE_DIMENSION,
  DEFAULT_MAX_IMAGE_PIXELS,
  parseMaxImagePixelsConfig,
  type ImagePixelGuardOptions,
  type IsobmffDimensionsReport,
} from './guards/image-guard.ts';
export { DocxConverter } from './docx.ts';
export { XlsxConverter } from './xlsx.ts';
export { PptxConverter } from './pptx.ts';
export { CsvConverter } from './csv.ts';
export { SvgConverter } from './svg.ts';
export { HtmlConverter } from './html.ts';
export { PlainTextConverter } from './plain-text.ts';
export {
  neutralizeExtractedMarkdownBody,
  sanitizeOriginalFilename,
  serializeConvertedDocument,
  type SerializeDocumentMeta,
  type SerializedConvertedDocument,
} from './serialize.ts';
export {
  createDefaultDocumentConverterRegistry,
  defaultDocumentConverterRegistry,
  DocumentConverterRegistry,
  sniffStreamInfo,
  type ConvertDocumentHint,
} from './registry.ts';
