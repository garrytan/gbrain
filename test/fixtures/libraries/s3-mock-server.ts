/**
 * Hermetic S3-compatible mock StorageBackend for proving real HTTP 206 Range,
 * If-Match, multipart ETag, and non-206 refusal without any external network
 * or cloud spend ($0).
 */
import { createHash } from 'node:crypto';
import type {
  StorageBackend,
  StorageObjectHead,
  StorageObjectMeta,
  StorageRangeOptions,
  StorageRangeResult,
  StorageStreamOptions,
  StorageStreamResult,
  UploadFileOptions,
} from '../../../src/core/storage.ts';
import {
  StoragePreconditionFailedError,
  StorageRangeNotSupportedError,
} from '../../../src/core/storage.ts';

export interface MockS3Object {
  data: Buffer;
  etag: string;
  versionId?: string;
  contentType?: string;
}

export class CountingMockS3Storage implements StorageBackend {
  public objects = new Map<string, MockS3Object>();
  public rangeCalls: Array<{ key: string; start: number; end: number; ifMatch?: string; versionId?: string }> = [];
  public streamCalls: Array<{ key: string; startByte?: number }> = [];
  public downloadCalls: string[] = [];
  public headCalls: string[] = [];
  public listCalls = 0;
  public bytesSent = 0;
  /** Fault toggle: simulate a broken server ignoring Range and returning 200 full body. */
  public forceStatus200OnRange = false;

  putObject(key: string, data: Buffer, opts?: { etag?: string; versionId?: string; contentType?: string }): void {
    const etag = opts?.etag ?? `"${createHash('md5').update(data).digest('hex')}-2"`;
    this.objects.set(key, {
      data: Buffer.from(data),
      etag,
      versionId: opts?.versionId,
      contentType: opts?.contentType ?? 'application/octet-stream',
    });
  }

  async upload(_path: string, _data: Buffer, _mime?: string): Promise<void> {
    throw new Error('READ_ONLY_VIOLATION: upload must never be called on reference library storage');
  }
  async uploadFile(_path: string, _filePath: string, _mime?: string, _sha256?: string, _opts?: UploadFileOptions): Promise<void> {
    throw new Error('READ_ONLY_VIOLATION: uploadFile must never be called on reference library storage');
  }
  async download(key: string): Promise<Buffer> {
    this.downloadCalls.push(key);
    const obj = this.objects.get(key);
    if (!obj) throw new Error(`NoSuchKey: ${key}`);
    this.bytesSent += obj.data.byteLength;
    return Buffer.from(obj.data);
  }
  async exists(key: string): Promise<boolean> {
    return this.objects.has(key);
  }
  async delete(_key: string): Promise<void> {
    throw new Error('READ_ONLY_VIOLATION: delete must never be called on reference library storage');
  }
  async list(prefix: string): Promise<string[]> {
    this.listCalls++;
    const p = prefix ?? '';
    return [...this.objects.keys()].filter((k) => k.startsWith(p)).sort();
  }
  async listWithMeta(prefix: string): Promise<StorageObjectMeta[]> {
    this.listCalls++;
    const p = prefix ?? '';
    return [...this.objects.entries()]
      .filter(([k]) => k.startsWith(p))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, obj]) => ({ key, size: obj.data.byteLength, etag: obj.etag, ...(obj.versionId ? { versionId: obj.versionId } : {}) }));
  }
  async headMeta(key: string): Promise<StorageObjectHead | null> {
    this.headCalls.push(key);
    const obj = this.objects.get(key);
    if (!obj) return null;
    return {
      key,
      size: obj.data.byteLength,
      etag: obj.etag,
      ...(obj.versionId ? { versionId: obj.versionId } : {}),
      contentType: obj.contentType,
    };
  }
  async downloadRange(
    key: string,
    start: number,
    endInclusive: number,
    maxBytes: number,
    opts?: StorageRangeOptions,
  ): Promise<StorageRangeResult> {
    this.rangeCalls.push({ key, start, end: endInclusive, ifMatch: opts?.ifMatch, versionId: opts?.versionId });
    const obj = this.objects.get(key);
    if (!obj) throw new Error(`NoSuchKey: ${key}`);
    if (this.forceStatus200OnRange) {
      throw new StorageRangeNotSupportedError(
        key,
        `S3 Range download failed for ${key}: expected HTTP 206 Partial Content, got HTTP 200`,
      );
    }
    if (opts?.ifMatch && opts.ifMatch !== obj.etag) {
      throw new StoragePreconditionFailedError(key, `PreconditionFailed (412) for ${key}: ETag mismatch`);
    }
    if (opts?.versionId && opts.versionId !== obj.versionId) {
      throw new StoragePreconditionFailedError(key, `NoSuchVersion (404) for ${key}`);
    }
    const clampedEnd = Math.min(endInclusive, obj.data.byteLength - 1);
    const slice = Buffer.from(obj.data.subarray(start, clampedEnd + 1));
    if (slice.byteLength > maxBytes) {
      throw new Error(`Range slice exceeded maxBytes (${slice.byteLength} > ${maxBytes})`);
    }
    this.bytesSent += slice.byteLength;
    return {
      data: slice,
      contentRangeStart: start,
      contentRangeEnd: clampedEnd,
      totalSize: obj.data.byteLength,
      etag: obj.etag,
      ...(obj.versionId ? { versionId: obj.versionId } : {}),
    };
  }
  async downloadStream(
    key: string,
    opts?: StorageStreamOptions,
  ): Promise<StorageStreamResult> {
    this.streamCalls.push({ key, startByte: opts?.startByte });
    const obj = this.objects.get(key);
    if (!obj) throw new Error(`NoSuchKey: ${key}`);
    if (opts?.ifMatch && opts.ifMatch !== obj.etag) {
      throw new StoragePreconditionFailedError(key, `PreconditionFailed (412) for ${key}`);
    }
    const start = opts?.startByte ?? 0;
    const slice = Buffer.from(obj.data.subarray(start));
    this.bytesSent += slice.byteLength;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(slice));
        controller.close();
      },
    });
    return {
      stream,
      size: slice.byteLength,
      etag: obj.etag,
      ...(obj.versionId ? { versionId: obj.versionId } : {}),
    };
  }
  async getUrl(key: string): Promise<string> {
    return `s3://mock-reference-bucket/${key}`;
  }
}
