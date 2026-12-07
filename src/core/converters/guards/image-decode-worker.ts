export const IMAGE_DECODE_WORKER_VERSION = 1;

export interface ImageDecodeWorkerRequest {
  readonly ext: '.heic' | '.heif' | '.avif';
  readonly bytes: Uint8Array;
  readonly maxPixels: number;
  readonly maxDimension: number;
}

export interface ImageDecodeWorkerSuccess {
  readonly ok: true;
  readonly pngBytes: Uint8Array;
  readonly width: number;
  readonly height: number;
}

export interface ImageDecodeWorkerFailure {
  readonly ok: false;
  readonly code: 'document_limit_exceeded' | 'document_unreadable';
  readonly reason: string;
  readonly message: string;
}

export type ImageDecodeWorkerResponse = ImageDecodeWorkerSuccess | ImageDecodeWorkerFailure;

/**
 * Decodes HEIC/HEIF/AVIF bytes via WASM, verifies post-decode RGBA dimensions
 * strictly against pixel and dimension ceilings BEFORE PNG encoding, and returns
 * re-encoded PNG bytes.
 */
export async function decodeIsobmffToPng(
  req: ImageDecodeWorkerRequest,
): Promise<ImageDecodeWorkerResponse> {
  try {
    let rgba: Uint8Array;
    let width: number;
    let height: number;

    if (req.ext === '.heic' || req.ext === '.heif') {
      const heicDecode = (await import('heic-decode')).default;
      const decoded = await heicDecode({ buffer: Buffer.from(req.bytes) });
      width = decoded.width;
      height = decoded.height;
      rgba = new Uint8Array(decoded.data);
    } else {
      const avifWasmModule = await import('@jsquash/avif/codec/dec/avif_dec.wasm', {
        with: { type: 'file' },
      });
      const avifMod = await import('@jsquash/avif/decode.js');
      const wasmAB = await Bun.file((avifWasmModule as { default: string }).default).arrayBuffer();
      const wasmModule = await WebAssembly.compile(wasmAB);
      await avifMod.init(wasmModule);
      const inputAB = req.bytes.buffer.slice(
        req.bytes.byteOffset,
        req.bytes.byteOffset + req.bytes.byteLength,
      ) as ArrayBuffer;
      const decoded = await avifMod.default(inputAB);
      if (!decoded) {
        return {
          ok: false,
          code: 'document_unreadable',
          reason: 'avif_decode_null',
          message: 'AVIF decoder returned null.',
        };
      }
      width = decoded.width;
      height = decoded.height;
      rgba = new Uint8Array(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength);
    }

    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      return {
        ok: false,
        code: 'document_unreadable',
        reason: 'image_invalid_decoded_dims',
        message: `Decoded image reported invalid dimensions (${width}x${height}).`,
      };
    }

    const pixels = width * height;
    if (width > req.maxDimension || height > req.maxDimension) {
      return {
        ok: false,
        code: 'document_limit_exceeded',
        reason: 'image_dimension_limit',
        message: `Decoded image dimensions (${width}x${height}) exceed max dimension ${req.maxDimension}.`,
      };
    }
    if (pixels > req.maxPixels) {
      return {
        ok: false,
        code: 'document_limit_exceeded',
        reason: 'image_pixel_limit',
        message: `Decoded image pixel count (${pixels}) exceeds max pixels ${req.maxPixels}.`,
      };
    }

    const expectedRgbaBytes = pixels * 4;
    if (rgba.byteLength !== expectedRgbaBytes) {
      return {
        ok: false,
        code: 'document_unreadable',
        reason: 'image_rgba_size_mismatch',
        message: `Decoded RGBA buffer size (${rgba.byteLength}) does not match ${width}x${height}x4.`,
      };
    }

    const encodePng = (await import('@jsquash/png/encode.js')).default;
    const pngBytes = await encodePng({
      data: new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength),
      width,
      height,
    });
    return {
      ok: true,
      pngBytes: new Uint8Array(pngBytes),
      width,
      height,
    };
  } catch (err) {
    return {
      ok: false,
      code: 'document_unreadable',
      reason: 'image_decode_failed',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

// Attach worker listener ONLY when running inside a dedicated Worker thread.
const isDedicatedWorker =
  typeof Bun !== 'undefined' &&
  !Bun.isMainThread &&
  typeof self !== 'undefined' &&
  typeof (self as unknown as { postMessage?: unknown }).postMessage === 'function';

if (isDedicatedWorker) {
  const workerSelf = self as unknown as {
    onmessage: ((ev: MessageEvent<ImageDecodeWorkerRequest>) => void) | null;
    postMessage(msg: ImageDecodeWorkerResponse, transfer?: Transferable[]): void;
  };
  workerSelf.onmessage = async (ev: MessageEvent<ImageDecodeWorkerRequest>) => {
    const res = await decodeIsobmffToPng(ev.data);
    if (res.ok) {
      const ab = res.pngBytes.buffer;
      workerSelf.postMessage(res, ab instanceof ArrayBuffer ? [ab] : []);
    } else {
      workerSelf.postMessage(res);
    }
  };
}
