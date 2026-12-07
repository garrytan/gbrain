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

    const pngWasmModule = await import('@jsquash/png/codec/pkg/squoosh_png_bg.wasm', {
      with: { type: 'file' },
    });
    const pngMod = await import('@jsquash/png/encode.js');
    const pngWasmAB = await Bun.file((pngWasmModule as { default: string }).default).arrayBuffer();
    await pngMod.init(await WebAssembly.compile(pngWasmAB));
    const pngBytes = await pngMod.default({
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

export interface SubprocessDecodeHeader {
  readonly ext: '.heic' | '.heif' | '.avif';
  readonly maxPixels: number;
  readonly maxDimension: number;
  readonly testDelayMs?: number;
}

export function encodeSubprocessDecodeRequest(
  req: ImageDecodeWorkerRequest & { readonly testDelayMs?: number },
): Buffer {
  const headerBuf = Buffer.from(
    JSON.stringify({
      ext: req.ext,
      maxPixels: req.maxPixels,
      maxDimension: req.maxDimension,
      ...(typeof req.testDelayMs === 'number' ? { testDelayMs: req.testDelayMs } : {}),
    }),
    'utf8',
  );
  const frame = Buffer.allocUnsafe(4 + headerBuf.byteLength + req.bytes.byteLength);
  frame.writeUInt32BE(headerBuf.byteLength, 0);
  headerBuf.copy(frame, 4);
  Buffer.from(req.bytes.buffer, req.bytes.byteOffset, req.bytes.byteLength).copy(
    frame,
    4 + headerBuf.byteLength,
  );
  return frame;
}

export function encodeSubprocessDecodeResponse(res: ImageDecodeWorkerResponse): Buffer {
  if (res.ok) {
    const headerBuf = Buffer.from(
      JSON.stringify({ ok: true, width: res.width, height: res.height }),
      'utf8',
    );
    const frame = Buffer.allocUnsafe(4 + headerBuf.byteLength + res.pngBytes.byteLength);
    frame.writeUInt32BE(headerBuf.byteLength, 0);
    headerBuf.copy(frame, 4);
    Buffer.from(res.pngBytes.buffer, res.pngBytes.byteOffset, res.pngBytes.byteLength).copy(
      frame,
      4 + headerBuf.byteLength,
    );
    return frame;
  }
  const headerBuf = Buffer.from(
    JSON.stringify({ ok: false, code: res.code, reason: res.reason, message: res.message }),
    'utf8',
  );
  const frame = Buffer.allocUnsafe(4 + headerBuf.byteLength);
  frame.writeUInt32BE(headerBuf.byteLength, 0);
  headerBuf.copy(frame, 4);
  return frame;
}

export function decodeSubprocessDecodeResponse(frame: Buffer): ImageDecodeWorkerResponse {
  if (frame.byteLength < 4) {
    return {
      ok: false,
      code: 'document_unreadable',
      reason: 'image_subprocess_malformed',
      message: 'Image decode subprocess returned an empty or truncated response.',
    };
  }
  const headerLen = frame.readUInt32BE(0);
  if (headerLen === 0 || 4 + headerLen > frame.byteLength) {
    return {
      ok: false,
      code: 'document_unreadable',
      reason: 'image_subprocess_malformed',
      message: 'Image decode subprocess returned a malformed header frame.',
    };
  }
  const header = JSON.parse(frame.subarray(4, 4 + headerLen).toString('utf8')) as
    | { ok: true; width: number; height: number }
    | { ok: false; code: 'document_limit_exceeded' | 'document_unreadable'; reason: string; message: string };
  if (header.ok) {
    return {
      ok: true,
      width: header.width,
      height: header.height,
      pngBytes: new Uint8Array(frame.subarray(4 + headerLen)),
    };
  }
  return header;
}

/**
 * Isolated killable subprocess entrypoint invoked via GBRAIN_INTERNAL_IMAGE_DECODE=1
 * from compiled binaries (and tests). Reads one framed request from stdin and
 * writes one framed response to stdout.
 */
export async function runImageDecodeSubprocess(): Promise<void> {
  const raw = Buffer.from(await Bun.stdin.bytes());
  if (raw.byteLength < 4) {
    await Bun.write(Bun.stdout, encodeSubprocessDecodeResponse({
      ok: false,
      code: 'document_unreadable',
      reason: 'image_subprocess_malformed',
      message: 'Image decode subprocess received truncated input.',
    }));
    return;
  }
  const headerLen = raw.readUInt32BE(0);
  if (headerLen === 0 || 4 + headerLen > raw.byteLength) {
    await Bun.write(Bun.stdout, encodeSubprocessDecodeResponse({
      ok: false,
      code: 'document_unreadable',
      reason: 'image_subprocess_malformed',
      message: 'Image decode subprocess received invalid header length.',
    }));
    return;
  }
  const header = JSON.parse(raw.subarray(4, 4 + headerLen).toString('utf8')) as SubprocessDecodeHeader;
  if (typeof header.testDelayMs === 'number' && header.testDelayMs > 0 && header.testDelayMs <= 60_000) {
    await new Promise((r) => setTimeout(r, header.testDelayMs));
  }
  const bytes = new Uint8Array(raw.subarray(4 + headerLen));
  const res = await decodeIsobmffToPng({
    ext: header.ext,
    bytes,
    maxPixels: header.maxPixels,
    maxDimension: header.maxDimension,
  });
  await Bun.write(Bun.stdout, encodeSubprocessDecodeResponse(res));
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
