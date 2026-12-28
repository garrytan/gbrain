import { DocumentConversionError } from '../types.ts';
import { fileURLToPath } from 'node:url';
import { bunSpawn } from '../../spawn.ts';
import {
  decodeSubprocessDecodeResponse,
  encodeSubprocessDecodeRequest,
  IMAGE_DECODE_WORKER_VERSION,
  type ImageDecodeWorkerRequest,
  type ImageDecodeWorkerResponse,
} from './image-decode-worker.ts';

/** Default pixel ceiling: 268,402,689 px (16384 x 16384, matching sharp's default).
 *  Allows 48.8M px iPhone HEIF Max (8064x6048) and 50/108/200MP Android photos,
 *  while blocking 30k x 30k (900M px = 3.6 GB RGBA) pixel bombs before allocation. */
export const DEFAULT_MAX_IMAGE_PIXELS = 268_402_689;
export const DEFAULT_MAX_IMAGE_DIMENSION = 32_768;
export const DEFAULT_IMAGE_DECODE_TIMEOUT_MS = 15_000;

const MAX_ISOBMFF_BOXES = 4_096;
const MAX_ISOBMFF_DEPTH = 16;

const HEIF_AVIF_BRANDS = new Set([
  'heic',
  'heix',
  'hevc',
  'hevx',
  'heim',
  'heis',
  'hevm',
  'hevs',
  'mif1',
  'msf1',
  'avif',
  'avis',
]);

const SEQUENCE_ONLY_BRANDS = new Set(['avis', 'msf1']);

export interface ImagePixelGuardOptions {
  readonly maxPixels?: number;
  readonly maxDimension?: number;
  readonly timeoutMs?: number;
  /** Test seam: force the killable subprocess path (and optional delay) even outside a compiled binary. @internal */
  readonly _subprocess?: {
    readonly force?: boolean;
    readonly execArgv?: readonly string[];
    readonly testDelayMs?: number;
  };
}

export interface IsobmffDimensionsReport {
  readonly majorBrand: string;
  readonly compatibleBrands: readonly string[];
  readonly primaryItemId: number | null;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly maxPixels: number;
  readonly ispeCount: number;
  readonly gridCount: number;
}

/**
 * Parses DB config `ingestion.max_image_pixels` safely, defaulting to
 * 268,402,689 px when unset or invalid.
 */
export function parseMaxImagePixelsConfig(raw: string | null | undefined): number {
  if (!raw) return DEFAULT_MAX_IMAGE_PIXELS;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 1024 || parsed > 2_000_000_000) {
    return DEFAULT_MAX_IMAGE_PIXELS;
  }
  return parsed;
}

interface IsoBox {
  readonly type: string;
  readonly start: number;
  readonly payloadStart: number;
  readonly end: number;
}

function readUIntBE(buf: Buffer, offset: number, size: number): number {
  if (size === 0) return 0;
  if (offset + size > buf.length) {
    throw new DocumentConversionError(
      'document_unreadable',
      'ISOBMFF container truncated while reading integer field.',
      'Verify the HEIC/AVIF file is complete and re-export it.',
      'isobmff_truncated',
    );
  }
  if (size === 1) return buf.readUInt8(offset);
  if (size === 2) return buf.readUInt16BE(offset);
  if (size === 4) return buf.readUInt32BE(offset);
  if (size === 8) {
    const big = buf.readBigUInt64BE(offset);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        'ISOBMFF 64-bit integer exceeds safe bounds.',
        'Re-export the image with standard dimensions and container headers.',
        'isobmff_overflow',
      );
    }
    return Number(big);
  }
  throw new DocumentConversionError(
    'document_unreadable',
    `Invalid ISOBMFF field size ${size}.`,
    'Verify the HEIC/AVIF file is valid and re-export it.',
    'isobmff_bad_field_size',
  );
}

function iterBoxes(
  buf: Buffer,
  start: number,
  end: number,
  counter: { count: number },
  depth: number,
): IsoBox[] {
  if (depth > MAX_ISOBMFF_DEPTH) {
    throw new DocumentConversionError(
      'document_limit_exceeded',
      `ISOBMFF box nesting exceeded ${MAX_ISOBMFF_DEPTH} levels.`,
      'Re-export the HEIC/AVIF file cleanly without deeply nested container boxes.',
      'isobmff_depth_limit',
    );
  }
  const boxes: IsoBox[] = [];
  let pos = start;
  while (pos < end) {
    if (pos + 8 > end) {
      throw new DocumentConversionError(
        'document_unreadable',
        'ISOBMFF box header is truncated.',
        'Verify the HEIC/AVIF file is complete and re-export it.',
        'isobmff_truncated_box',
      );
    }
    counter.count++;
    if (counter.count > MAX_ISOBMFF_BOXES) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        `ISOBMFF box count exceeded ${MAX_ISOBMFF_BOXES}.`,
        'Simplify or re-export the HEIC/AVIF image before importing.',
        'isobmff_box_limit',
      );
    }
    const rawSize = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('latin1');
    let boxEnd: number;
    let payloadStart: number;
    if (rawSize === 0) {
      boxEnd = end;
      payloadStart = pos + 8;
    } else if (rawSize === 1) {
      if (pos + 16 > end) {
        throw new DocumentConversionError(
          'document_unreadable',
          `ISOBMFF extended-size box "${type}" is truncated.`,
          'Verify the HEIC/AVIF file is complete and re-export it.',
          'isobmff_truncated_box',
        );
      }
      const extSize = readUIntBE(buf, pos + 8, 8);
      if (extSize < 16 || pos + extSize > end) {
        throw new DocumentConversionError(
          'document_unreadable',
          `ISOBMFF extended-size box "${type}" has invalid bounds.`,
          'Verify the HEIC/AVIF file is complete and re-export it.',
          'isobmff_invalid_box_size',
        );
      }
      boxEnd = pos + extSize;
      payloadStart = pos + 16;
    } else {
      if (rawSize < 8 || pos + rawSize > end) {
        throw new DocumentConversionError(
          'document_unreadable',
          `ISOBMFF box "${type}" declares size ${rawSize} outside parent bounds.`,
          'Verify the HEIC/AVIF file is complete and re-export it.',
          'isobmff_invalid_box_size',
        );
      }
      boxEnd = pos + rawSize;
      payloadStart = pos + 8;
    }
    boxes.push({ type, start: pos, payloadStart, end: boxEnd });
    pos = boxEnd;
  }
  return boxes;
}

interface IlocExtent {
  readonly offset: number;
  readonly length: number;
}
interface IlocEntry {
  readonly constructionMethod: number;
  readonly baseOffset: number;
  readonly extents: readonly IlocExtent[];
}

function parseIloc(buf: Buffer, box: IsoBox): Map<number, IlocEntry> {
  const out = new Map<number, IlocEntry>();
  if (box.payloadStart + 8 > box.end) return out;
  const version = buf.readUInt8(box.payloadStart);
  let pos = box.payloadStart + 4;
  const b0 = buf.readUInt8(pos++);
  const b1 = buf.readUInt8(pos++);
  const offsetSize = (b0 >> 4) & 0x0f;
  const lengthSize = b0 & 0x0f;
  const baseOffsetSize = (b1 >> 4) & 0x0f;
  const indexSize = version === 1 || version === 2 ? b1 & 0x0f : 0;

  const validSizes = new Set([0, 4, 8]);
  if (!validSizes.has(offsetSize) || !validSizes.has(lengthSize) || !validSizes.has(baseOffsetSize) || !validSizes.has(indexSize)) {
    throw new DocumentConversionError(
      'document_unreadable',
      'ISOBMFF iloc box declares unsupported integer sizes.',
      'Re-export the HEIC/AVIF image cleanly.',
      'isobmff_invalid_iloc',
    );
  }

  const itemCount = version < 2 ? readUIntBE(buf, pos, 2) : readUIntBE(buf, pos, 4);
  pos += version < 2 ? 2 : 4;
  if (itemCount > 4096) {
    throw new DocumentConversionError(
      'document_limit_exceeded',
      `ISOBMFF iloc declares ${itemCount} items, exceeding the 4,096-item safety cap.`,
      'Re-export the image as a standard single-frame HEIC/AVIF file.',
      'isobmff_item_limit',
    );
  }

  for (let i = 0; i < itemCount; i++) {
    const itemId = version < 2 ? readUIntBE(buf, pos, 2) : readUIntBE(buf, pos, 4);
    pos += version < 2 ? 2 : 4;
    let constructionMethod = 0;
    if (version === 1 || version === 2) {
      constructionMethod = readUIntBE(buf, pos, 2) & 0x0f;
      pos += 2;
    }
    pos += 2; // data_reference_index
    const baseOffset = readUIntBE(buf, pos, baseOffsetSize);
    pos += baseOffsetSize;
    const extentCount = readUIntBE(buf, pos, 2);
    pos += 2;
    if (extentCount > 256) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        `ISOBMFF iloc item ${itemId} declares ${extentCount} extents.`,
        'Re-export the image as a standard single-frame HEIC/AVIF file.',
        'isobmff_extent_limit',
      );
    }
    const extents: IlocExtent[] = [];
    for (let e = 0; e < extentCount; e++) {
      if ((version === 1 || version === 2) && indexSize > 0) pos += indexSize;
      const offset = readUIntBE(buf, pos, offsetSize);
      pos += offsetSize;
      const length = readUIntBE(buf, pos, lengthSize);
      pos += lengthSize;
      extents.push({ offset, length });
    }
    out.set(itemId, { constructionMethod, baseOffset, extents });
  }
  return out;
}

function readItemPayload(
  buf: Buffer,
  entry: IlocEntry,
  idatBox: IsoBox | null,
  maxBytes: number,
): Buffer | null {
  if (entry.extents.length === 0) return null;
  if (entry.constructionMethod !== 0 && entry.constructionMethod !== 1) return null;
  const parts: Buffer[] = [];
  let total = 0;
  for (const ext of entry.extents) {
    if (ext.length > maxBytes || total + ext.length > maxBytes) return null;
    const base = entry.constructionMethod === 1 ? (idatBox ? idatBox.payloadStart : -1) : 0;
    if (base < 0) return null;
    const start = base + entry.baseOffset + ext.offset;
    const end = start + ext.length;
    if (start < 0 || end > buf.length || (idatBox && entry.constructionMethod === 1 && end > idatBox.end)) {
      return null;
    }
    parts.push(buf.subarray(start, end));
    total += ext.length;
  }
  return Buffer.concat(parts);
}

/**
 * Container-aware ISOBMFF (HEIC/HEIF/AVIF) pixel-bomb guard.
 * Inspects ftyp, meta, pitm, iinf/infe, iref/dimg, iloc/idat, iprp/ipco/ispe/ipma,
 * and derived grid descriptors BEFORE any WASM RGBA allocation occurs.
 */
export function assertIsobmffPixelBudget(
  buf: Buffer,
  opts: ImagePixelGuardOptions = {},
): IsobmffDimensionsReport {
  const maxPixels = opts.maxPixels ?? DEFAULT_MAX_IMAGE_PIXELS;
  const maxDimension = opts.maxDimension ?? DEFAULT_MAX_IMAGE_DIMENSION;

  if (buf.byteLength < 12) {
    throw new DocumentConversionError(
      'document_unreadable',
      'HEIC/AVIF container is truncated (shorter than 12 bytes).',
      'Verify the image file is complete and re-export it.',
      'isobmff_truncated',
    );
  }

  const counter = { count: 0 };
  const topBoxes = iterBoxes(buf, 0, buf.length, counter, 0);
  const ftyp = topBoxes.find((b) => b.type === 'ftyp');
  if (!ftyp || ftyp.end - ftyp.payloadStart < 8) {
    throw new DocumentConversionError(
      'document_unreadable',
      'HEIC/AVIF file is missing a valid ISOBMFF ftyp header box.',
      'Verify the file is a valid HEIC, HEIF, or AVIF image.',
      'isobmff_missing_ftyp',
    );
  }

  const majorBrand = buf.subarray(ftyp.payloadStart, ftyp.payloadStart + 4).toString('latin1');
  const compatibleBrands: string[] = [];
  for (let p = ftyp.payloadStart + 8; p + 4 <= ftyp.end; p += 4) {
    compatibleBrands.push(buf.subarray(p, p + 4).toString('latin1'));
  }

  const allBrands = [majorBrand, ...compatibleBrands];
  if (!allBrands.some((b) => HEIF_AVIF_BRANDS.has(b))) {
    throw new DocumentConversionError(
      'document_unsupported',
      `ISOBMFF brand "${majorBrand}" is not a recognized HEIC/HEIF/AVIF image brand.`,
      'Convert the file to PNG, JPEG, WebP, HEIC, or AVIF before importing.',
      'isobmff_unknown_brand',
    );
  }

  // Reject unbounded multi-frame image sequences (avis / msf1 with moov track) before WASM decode.
  const hasMoov = topBoxes.some((b) => b.type === 'moov');
  if (hasMoov && SEQUENCE_ONLY_BRANDS.has(majorBrand)) {
    throw new DocumentConversionError(
      'document_unsupported',
      `Animated/multi-image ISOBMFF sequence ("${majorBrand}") is not supported for single-image import.`,
      'Export a single still frame (PNG, JPEG, WebP, or single-frame HEIC/AVIF) before importing.',
      'isobmff_sequence_unsupported',
    );
  }

  const meta = topBoxes.find((b) => b.type === 'meta');
  if (!meta || meta.end - meta.payloadStart < 4) {
    throw new DocumentConversionError(
      'document_unreadable',
      'HEIC/AVIF image is missing a valid meta container box.',
      'Verify the image is intact and re-export it.',
      'isobmff_missing_meta',
    );
  }

  // ISO meta is a FullBox (4-byte version+flags prefix before child boxes).
  const metaChildren = iterBoxes(buf, meta.payloadStart + 4, meta.end, counter, 1);

  let primaryItemId: number | null = null;
  const itemTypes = new Map<number, string>();
  const dimgRefs = new Map<number, number[]>();
  const ispeByPropIndex = new Map<number, { width: number; height: number }>();
  const allIspes: Array<{ width: number; height: number }> = [];
  const itemProps = new Map<number, number[]>();
  let ilocEntries = new Map<number, IlocEntry>();
  let idatBox: IsoBox | null = null;

  for (const child of metaChildren) {
    if (child.type === 'pitm' && child.end - child.payloadStart >= 6) {
      const version = buf.readUInt8(child.payloadStart);
      primaryItemId =
        version === 0
          ? readUIntBE(buf, child.payloadStart + 4, 2)
          : readUIntBE(buf, child.payloadStart + 4, 4);
    } else if (child.type === 'idat') {
      idatBox = child;
    } else if (child.type === 'iloc') {
      ilocEntries = parseIloc(buf, child);
    } else if (child.type === 'iinf' && child.end - child.payloadStart >= 6) {
      const version = buf.readUInt8(child.payloadStart);
      const headerOff = version === 0 ? 6 : 8;
      if (child.payloadStart + headerOff <= child.end) {
        const infeBoxes = iterBoxes(buf, child.payloadStart + headerOff, child.end, counter, 2);
        for (const infe of infeBoxes) {
          if (infe.type !== 'infe' || infe.end - infe.payloadStart < 12) continue;
          const v = buf.readUInt8(infe.payloadStart);
          if (v === 2 && infe.end - infe.payloadStart >= 12) {
            const id = buf.readUInt16BE(infe.payloadStart + 4);
            const itemType = buf.subarray(infe.payloadStart + 8, infe.payloadStart + 12).toString('latin1');
            itemTypes.set(id, itemType);
          } else if (v === 3 && infe.end - infe.payloadStart >= 14) {
            const id = buf.readUInt32BE(infe.payloadStart + 4);
            const itemType = buf.subarray(infe.payloadStart + 10, infe.payloadStart + 14).toString('latin1');
            itemTypes.set(id, itemType);
          }
        }
      }
    } else if (child.type === 'iref' && child.end - child.payloadStart >= 4) {
      const version = buf.readUInt8(child.payloadStart);
      const idSize = version === 0 ? 2 : 4;
      const refBoxes = iterBoxes(buf, child.payloadStart + 4, child.end, counter, 2);
      for (const rb of refBoxes) {
        if (rb.type !== 'dimg') continue;
        if (rb.end - rb.payloadStart < idSize + 2) continue;
        const fromId = readUIntBE(buf, rb.payloadStart, idSize);
        const refCount = readUIntBE(buf, rb.payloadStart + idSize, 2);
        const targets: number[] = [];
        let p = rb.payloadStart + idSize + 2;
        for (let r = 0; r < refCount && p + idSize <= rb.end; r++) {
          targets.push(readUIntBE(buf, p, idSize));
          p += idSize;
        }
        dimgRefs.set(fromId, targets);
      }
    } else if (child.type === 'iprp') {
      const iprpChildren = iterBoxes(buf, child.payloadStart, child.end, counter, 2);
      for (const ip of iprpChildren) {
        if (ip.type === 'ipco') {
          const props = iterBoxes(buf, ip.payloadStart, ip.end, counter, 3);
          for (let idx = 0; idx < props.length; idx++) {
            const prop = props[idx]!;
            if (prop.type === 'ispe') {
              if (prop.end - prop.payloadStart < 12) {
                throw new DocumentConversionError(
                  'document_unreadable',
                  'ISOBMFF ispe spatial-extents box is truncated.',
                  'Verify the HEIC/AVIF image is intact and re-export it.',
                  'isobmff_truncated_ispe',
                );
              }
              const width = buf.readUInt32BE(prop.payloadStart + 4);
              const height = buf.readUInt32BE(prop.payloadStart + 8);
              ispeByPropIndex.set(idx + 1, { width, height });
              allIspes.push({ width, height });
            }
          }
        } else if (ip.type === 'ipma' && ip.end - ip.payloadStart >= 8) {
          const version = buf.readUInt8(ip.payloadStart);
          const flags =
            (buf.readUInt8(ip.payloadStart + 1) << 16) |
            (buf.readUInt8(ip.payloadStart + 2) << 8) |
            buf.readUInt8(ip.payloadStart + 3);
          const entryCount = buf.readUInt32BE(ip.payloadStart + 4);
          let p = ip.payloadStart + 8;
          const idSize = version < 1 ? 2 : 4;
          const assocSize = (flags & 1) !== 0 ? 2 : 1;
          for (let e = 0; e < entryCount && p + idSize + 1 <= ip.end; e++) {
            const itemId = readUIntBE(buf, p, idSize);
            p += idSize;
            const assocCount = buf.readUInt8(p++);
            const propList = itemProps.get(itemId) ?? [];
            for (let a = 0; a < assocCount && p + assocSize <= ip.end; a++) {
              const rawAssoc = readUIntBE(buf, p, assocSize);
              p += assocSize;
              const propIdx = assocSize === 2 ? rawAssoc & 0x7fff : rawAssoc & 0x7f;
              propList.push(propIdx);
            }
            itemProps.set(itemId, propList);
          }
        }
      }
    }
  }

  if (allIspes.length === 0) {
    throw new DocumentConversionError(
      'document_unreadable',
      'HEIC/AVIF container declares no ispe image spatial extents; refusing to decode unbounded dimensions.',
      'Re-export the image with standard HEIC/AVIF headers or convert it to PNG/JPEG.',
      'image_missing_dimensions',
    );
  }

  let observedMaxWidth = 0;
  let observedMaxHeight = 0;
  let observedMaxPixels = 0;

  const checkDim = (width: number, height: number, context: string): void => {
    if (width === 0 || height === 0) {
      throw new DocumentConversionError(
        'document_unreadable',
        `HEIC/AVIF ${context} declares zero dimension (${width}x${height}).`,
        'Verify the image is intact and re-export it.',
        'image_zero_dimensions',
      );
    }
    if (width > maxDimension || height > maxDimension) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        `HEIC/AVIF ${context} dimensions (${width}x${height}) exceed the ${maxDimension}-pixel edge limit.`,
        'Resize the image before importing, or adjust ingestion.max_image_pixels if appropriate.',
        'image_dimension_limit',
      );
    }
    const pixels = width * height;
    if (pixels > maxPixels) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        `HEIC/AVIF ${context} pixel count (${width}x${height} = ${pixels} px) exceeds the ${maxPixels}-pixel safety cap.`,
        'Resize the image before importing, or raise ingestion.max_image_pixels via gbrain config set.',
        'image_pixel_limit',
      );
    }
    observedMaxWidth = Math.max(observedMaxWidth, width);
    observedMaxHeight = Math.max(observedMaxHeight, height);
    observedMaxPixels = Math.max(observedMaxPixels, pixels);
  };

  for (const ispe of allIspes) {
    checkDim(ispe.width, ispe.height, 'ispe header');
  }

  // Inspect derived 'grid' items: verify grid descriptor output_width/output_height
  // AND total tile coverage (rows * cols * tile dimensions) BEFORE WASM decode.
  let gridCount = 0;
  for (const [itemId, itemType] of itemTypes.entries()) {
    if (itemType !== 'grid') continue;
    gridCount++;

    const tiles = dimgRefs.get(itemId) ?? [];
    let tilePixelsSum = 0;
    let maxTileW = 0;
    let maxTileH = 0;
    for (const tileId of tiles) {
      for (const propIdx of itemProps.get(tileId) ?? []) {
        const ispe = ispeByPropIndex.get(propIdx);
        if (ispe) {
          maxTileW = Math.max(maxTileW, ispe.width);
          maxTileH = Math.max(maxTileH, ispe.height);
          tilePixelsSum += ispe.width * ispe.height;
        }
      }
    }
    if (tilePixelsSum > maxPixels) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        `HEIC/AVIF derived grid item ${itemId} references tiles totaling ${tilePixelsSum} pixels, exceeding the ${maxPixels}-pixel safety cap.`,
        'Resize the image before importing, or raise ingestion.max_image_pixels via gbrain config set.',
        'image_grid_pixel_limit',
      );
    }

    const loc = ilocEntries.get(itemId);
    if (loc) {
      const payload = readItemPayload(buf, loc, idatBox, 64);
      if (payload && payload.length >= 8) {
        const flags = payload.readUInt8(1);
        const rows = payload.readUInt8(2) + 1;
        const cols = payload.readUInt8(3) + 1;
        const fieldBytes = ((flags & 1) + 1) * 2;
        if (payload.length >= 4 + fieldBytes * 2) {
          const outW = readUIntBE(payload, 4, fieldBytes);
          const outH = readUIntBE(payload, 4 + fieldBytes, fieldBytes);
          checkDim(outW, outH, `derived grid item ${itemId}`);
          if (maxTileW > 0 && maxTileH > 0) {
            const gridCanvasW = cols * maxTileW;
            const gridCanvasH = rows * maxTileH;
            if (gridCanvasW * gridCanvasH > maxPixels) {
              throw new DocumentConversionError(
                'document_limit_exceeded',
                `HEIC/AVIF derived grid item ${itemId} expands to ${cols}x${rows} tiles (${gridCanvasW}x${gridCanvasH} = ${gridCanvasW * gridCanvasH} px), exceeding the ${maxPixels}-pixel safety cap.`,
                'Resize the image before importing, or raise ingestion.max_image_pixels via gbrain config set.',
                'image_grid_pixel_limit',
              );
            }
          }
        }
      }
    }
  }

  return {
    majorBrand,
    compatibleBrands,
    primaryItemId,
    maxWidth: observedMaxWidth,
    maxHeight: observedMaxHeight,
    maxPixels: observedMaxPixels,
    ispeCount: allIspes.length,
    gridCount,
  };
}

/**
 * Decodes HEIC/HEIF/AVIF bytes after enforcing ISOBMFF container pixel bounds,
 * inside an isolated killable Bun Worker with a parent-owned wall-clock timeout
 * and post-decode RGBA verification before PNG encoding.
 */
export async function decodeGuardedIsobmffImage(
  ext: '.heic' | '.heif' | '.avif',
  buf: Buffer,
  opts: ImagePixelGuardOptions = {},
): Promise<{ buf: Buffer; mime: 'image/png'; width: number; height: number }> {
  const maxPixels = opts.maxPixels ?? DEFAULT_MAX_IMAGE_PIXELS;
  const maxDimension = opts.maxDimension ?? DEFAULT_MAX_IMAGE_DIMENSION;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_IMAGE_DECODE_TIMEOUT_MS;

  // Stage 1: Container-aware pre-decode pixel-bomb guard (zero WASM allocation!).
  assertIsobmffPixelBudget(buf, { maxPixels, maxDimension });

  // Ensure worker module symbol is referenced statically.
  void IMAGE_DECODE_WORKER_VERSION;

  const req: ImageDecodeWorkerRequest = {
    ext,
    bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
    maxPixels,
    maxDimension,
  };

  let res: ImageDecodeWorkerResponse;
  const isCompiledBinary = /[\\/](\$bunfs|~BUN)[\\/]/.test(import.meta.url);
  const useSubprocess = opts._subprocess?.force === true || isCompiledBinary || typeof Worker === 'undefined';

  if (!useSubprocess) {
    res = await new Promise<ImageDecodeWorkerResponse>((resolvePromise, rejectPromise) => {
      let settled = false;
      const worker = new Worker(new URL('./image-decode-worker.ts', import.meta.url));
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        worker.terminate();
        rejectPromise(
          new DocumentConversionError(
            'document_limit_exceeded',
            `HEIC/AVIF decode exceeded the ${timeoutMs}ms worker timeout and was terminated.`,
            'Re-export the image as PNG or JPEG and import that copy instead.',
            'image_decode_timeout',
          ),
        );
      }, timeoutMs);
      if (typeof (timer as { unref?: () => void }).unref === 'function') {
        (timer as { unref?: () => void }).unref!();
      }

      worker.onmessage = (ev: MessageEvent<ImageDecodeWorkerResponse>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.terminate();
        resolvePromise(ev.data);
      };
      worker.onerror = (err: ErrorEvent) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.terminate();
        rejectPromise(
          new DocumentConversionError(
            'document_unreadable',
            `Isolated image decode worker failed: ${err.message || 'unknown worker error'}`,
            'Verify the HEIC/AVIF file is not corrupted and re-export it.',
            'image_worker_error',
          ),
        );
      };
      // Copy into transferable buffer so caller's buffer stays intact.
      const copy = new Uint8Array(req.bytes);
      worker.postMessage({ ...req, bytes: copy }, [copy.buffer]);
    });
  } else {
    // Compiled single-binary (or non-Worker) killable subprocess path:
    // enforces the exact same wall-clock timeout with SIGKILL isolation so
    // a slow HEIC/AVIF decode can NEVER hang the shipped CLI or worker.
    const cmd: string[] = opts._subprocess?.execArgv
      ? [...opts._subprocess.execArgv]
      : isCompiledBinary
        ? [process.execPath]
        : [process.execPath, fileURLToPath(new URL('../../../cli.ts', import.meta.url))];

    const frame = encodeSubprocessDecodeRequest({
      ...req,
      ...(typeof opts._subprocess?.testDelayMs === 'number'
        ? { testDelayMs: opts._subprocess.testDelayMs }
        : {}),
    });

    const proc = bunSpawn(cmd, {
      env: { GBRAIN_INTERNAL_IMAGE_DECODE: '1' },
      stdin: frame,
      stdout: 'pipe',
      stderr: 'pipe',
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill('SIGKILL');
      } catch {
        // Process already exited.
      }
    }, timeoutMs);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref?: () => void }).unref!();
    }

    try {
      const [stdoutArr, stderrText, exitCode] = await Promise.all([
        new Response(proc.stdout).arrayBuffer(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      clearTimeout(timer);
      if (timedOut) {
        throw new DocumentConversionError(
          'document_limit_exceeded',
          `HEIC/AVIF decode exceeded the ${timeoutMs}ms subprocess timeout and was terminated.`,
          'Re-export the image as PNG or JPEG and import that copy instead.',
          'image_decode_timeout',
        );
      }
      if (exitCode !== 0) {
        throw new DocumentConversionError(
          'document_unreadable',
          `Isolated image decode subprocess exited with code ${exitCode}${stderrText.trim() ? `: ${stderrText.trim().slice(0, 200)}` : ''}.`,
          'Verify the HEIC/AVIF file is not corrupted and re-export it.',
          'image_worker_error',
        );
      }
      res = decodeSubprocessDecodeResponse(Buffer.from(stdoutArr));
    } catch (err) {
      clearTimeout(timer);
      if (timedOut) {
        throw new DocumentConversionError(
          'document_limit_exceeded',
          `HEIC/AVIF decode exceeded the ${timeoutMs}ms subprocess timeout and was terminated.`,
          'Re-export the image as PNG or JPEG and import that copy instead.',
          'image_decode_timeout',
        );
      }
      throw err;
    }
  }

  if (!res.ok) {
    throw new DocumentConversionError(
      res.code,
      res.message,
      res.code === 'document_limit_exceeded'
        ? 'Resize the image before importing, or raise ingestion.max_image_pixels via gbrain config set.'
        : 'Verify the HEIC/AVIF image is valid and re-export it.',
      res.reason,
    );
  }

  return {
    buf: Buffer.from(res.pngBytes),
    mime: 'image/png',
    width: res.width,
    height: res.height,
  };
}
