import { open } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { hasZipMagic } from '../core/converters/guards/zip-guard.ts';
import { looksLikeSvgXml } from '../core/converters/guards/svg-guard.ts';
import { defaultDocumentConverterRegistry } from '../core/converters/index.ts';
import {
  DEFAULT_CONVERSION_LIMITS,
  DocumentConversionError,
  type ConversionBudgetLimits,
} from '../core/converters/types.ts';

const HEAD_SNIFF_BYTES = 8 * 1024;

export const CAPTURE_CONVERTIBLE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.docx',
  '.xlsx',
  '.pptx',
  '.csv',
  '.tsv',
  '.svg',
]);

export interface CaptureFilePrepared {
  readonly converted: true;
  readonly markdown: string;
  readonly originalSha256: string;
  readonly converterId: string;
  readonly truncated: boolean;
  readonly truncatedReason?: string;
}

export interface CaptureFilePassthrough {
  readonly converted: false;
  readonly size: number;
}

export type CaptureFileOutcome = CaptureFilePrepared | CaptureFilePassthrough;

export function shouldConvertCaptureFile(head: Buffer, filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  if (CAPTURE_CONVERTIBLE_EXTENSIONS.has(ext)) return true;
  if (hasZipMagic(head)) return true;
  if ((!ext || ext === '.xml') && looksLikeSvgXml(head)) return true;
  return false;
}

export type CaptureLimitResolver =
  | Partial<ConversionBudgetLimits>
  | (() => Promise<Partial<ConversionBudgetLimits> | undefined> | Partial<ConversionBudgetLimits> | undefined);

export async function prepareLocalCaptureFile(
  filePath: string,
  limitOverrides?: CaptureLimitResolver,
  onDocumentBytes?: (bytes: Buffer) => void,
): Promise<CaptureFileOutcome> {
  const handle = await open(filePath, 'r');
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      return { converted: false, size: st.size };
    }

    const headLen = Math.min(HEAD_SNIFF_BYTES, st.size);
    const headBuf = Buffer.alloc(headLen);
    let headRead = 0;
    while (headRead < headLen) {
      const { bytesRead } = await handle.read(headBuf, headRead, headLen - headRead, headRead);
      if (bytesRead <= 0) break;
      headRead += bytesRead;
    }
    const head = headBuf.subarray(0, headRead);

    if (!shouldConvertCaptureFile(head, filePath)) {
      return { converted: false, size: st.size };
    }

    const resolvedLimits = typeof limitOverrides === 'function' ? await limitOverrides() : limitOverrides;
    const maxInputBytes = resolvedLimits?.maxInputBytes ?? DEFAULT_CONVERSION_LIMITS.maxInputBytes;

    if (st.size > maxInputBytes) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        `Document "${basename(filePath)}" is ${st.size} bytes, exceeding the ${maxInputBytes}-byte converter limit.`,
        'Split or shrink the file so it stays under 32 MiB before capturing.',
        'input_size_limit',
      );
    }

    const chunks: Buffer[] = [head];
    let totalRead = head.byteLength;
    const chunkBuf = Buffer.alloc(64 * 1024);
    let pos = headRead;
    for (;;) {
      const { bytesRead } = await handle.read(chunkBuf, 0, chunkBuf.length, pos);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
      if (totalRead > maxInputBytes) {
        throw new DocumentConversionError(
          'document_limit_exceeded',
          `Document "${basename(filePath)}" grew past the ${maxInputBytes}-byte converter limit during read.`,
          'Split or shrink the file so it stays under 32 MiB before capturing.',
          'input_size_limit',
        );
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
      pos += bytesRead;
    }

    const fullBytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalRead);
    onDocumentBytes?.(fullBytes);
    const { result, serialized } = await defaultDocumentConverterRegistry.convertAndSerialize(
      fullBytes,
      {
        filename: basename(filePath),
        extension: extname(filePath).toLowerCase(),
      },
      resolvedLimits,
    );

    return {
      converted: true,
      markdown: serialized.markdown,
      originalSha256: serialized.originalSha256,
      converterId: result.converterId,
      truncated: serialized.truncated,
      ...(serialized.truncatedReason ? { truncatedReason: serialized.truncatedReason } : {}),
    };
  } finally {
    await handle.close();
  }
}
