import { createHash, randomBytes } from 'node:crypto';
import { open } from 'fs/promises';
import {
  S3Client,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  abortStreamBody,
  FileDigest,
  isStorageObjectTooLargeError,
  readBoundedStream,
  StorageAlreadyExistsError,
  StorageObjectTooLargeError,
  validateMaxBytes,
  type StorageBackend,
  type StorageConfig,
  type StorageObjectMeta,
  type UploadFileOptions,
} from '../storage.ts';

const MIN_PART_SIZE = 16 * 1024 * 1024;
const MAX_PART_SIZE = 5 * 1024 * 1024 * 1024;
const MAX_PARTS = 10_000;
/** Lifetime of a presigned GET (getUrl): one hour, as the Supabase backend's signed URL. */
const SIGNED_URL_EXPIRY_S = 3600;
const WRITE_NONCE_HEADER = 'gbrain-write-nonce';

function isS3NotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return e.name === 'NotFound' || e.name === 'NoSuchKey' || e.Code === 'NotFound' || e.Code === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404;
}

function isS3ForbiddenError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return e.name === 'Forbidden' || e.name === 'AccessDenied' || e.Code === 'Forbidden' || e.Code === 'AccessDenied' || e.$metadata?.httpStatusCode === 403;
}

function isS3PreconditionFailed(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return e.$metadata?.httpStatusCode === 412
    || e.name === 'PreconditionFailed'
    || e.Code === 'PreconditionFailed';
}

function isS3ConditionalConflict(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return e.$metadata?.httpStatusCode === 409
    || e.name === 'ConditionalRequestConflict'
    || e.Code === 'ConditionalRequestConflict';
}

function isS3NotImplementedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return e.$metadata?.httpStatusCode === 501
    || e.name === 'NotImplemented'
    || e.Code === 'NotImplemented';
}

function extractWriteNonce(metadata: Record<string, string> | undefined): string | undefined {
  if (!metadata) return undefined;
  for (const [k, v] of Object.entries(metadata)) {
    if (k.toLowerCase() === WRITE_NONCE_HEADER) return v;
  }
  return undefined;
}

function normalizeEtag(etag: string | undefined): string | undefined {
  return etag ? etag.replace(/^"|"$/g, '') : undefined;
}

function parseLastModifiedMs(value: unknown): number | undefined {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : undefined;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}

/** Multipart part size for `size` bytes within S3's limits: 5 MiB..5 GiB per part, at most 10,000 parts. */
export function multipartPartSize(size: number): number {
  const partSize = Math.max(MIN_PART_SIZE, Math.ceil(size / MAX_PARTS));
  if (partSize > MAX_PART_SIZE) throw new Error(`File too large for an S3 multipart upload: ${size} bytes`);
  return partSize;
}

/**
 * S3-compatible storage — works with AWS S3, Cloudflare R2, MinIO, etc.
 * Uses @aws-sdk/client-s3 for proper authentication and request signing.
 */
export class S3Storage implements StorageBackend {
  private client: S3Client;
  private bucket: string;

  constructor(config: StorageConfig, client?: S3Client) {
    this.bucket = config.bucket;

    // Test seam: an injected client (stub or preconfigured S3Client) is used
    // as-is — no construction, no credential validation.
    if (client) {
      this.client = client;
      return;
    }

    const region = config.region || 'us-east-1';

    if (!config.accessKeyId || !config.secretAccessKey) {
      throw new Error('S3 storage requires accessKeyId and secretAccessKey in config');
    }

    this.client = new S3Client({
      region,
      ...(config.endpoint ? {
        endpoint: config.endpoint,
        forcePathStyle: true, // Required for R2, MinIO, and custom endpoints
      } : {}),
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
    });
  }

  async upload(path: string, data: Buffer, mime?: string): Promise<void> {
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: path,
      Body: data,
      ContentType: mime || 'application/octet-stream',
    }));
  }

  /**
   * Sequential multipart upload from one reused part buffer, so memory is
   * bounded by the part size, not the file size (#7427). A file that fits in
   * one part is a single PutObject.
   */
  async uploadFile(path: string, filePath: string, mime?: string, sha256?: string, opts?: UploadFileOptions): Promise<void> {
    const exclusive = opts?.exclusive === true;
    const file = await open(filePath, 'r');
    const digest = new FileDigest(filePath, sha256);
    const target = { Bucket: this.bucket, Key: path };
    let uploadId: string | undefined;
    try {
      const { size } = await file.stat();
      const partSize = multipartPartSize(size);
      const buffer = Buffer.allocUnsafe(Math.min(size, partSize));
      if (size <= partSize) {
        const data = await digest.read(file, buffer, size, 0);
        digest.assertMatches(size);
        if (exclusive) {
          await this.uploadExclusive(path, data, mime);
        } else {
          await this.upload(path, data, mime);
        }
        return;
      }
      let preflightConfirmedAbsent = false;
      const nonce = exclusive ? randomBytes(16).toString('hex') : undefined;
      if (exclusive) {
        let alreadyExists = false;
        try {
          await this.client.send(new HeadObjectCommand(target));
          alreadyExists = true;
        } catch (err) {
          if (isS3NotFoundError(err)) {
            preflightConfirmedAbsent = true;
          } else if (!isS3ForbiddenError(err)) {
            throw err;
          }
        }
        if (alreadyExists) throw new StorageAlreadyExistsError(path);
      }
      const created = await this.client.send(new CreateMultipartUploadCommand({
        ...target,
        ContentType: mime || 'application/octet-stream',
        ...(nonce ? { Metadata: { [WRITE_NONCE_HEADER]: nonce } } : {}),
      }));
      uploadId = created.UploadId;
      if (!uploadId) throw new Error('S3 multipart upload returned no upload ID');
      const parts: { PartNumber: number; ETag: string }[] = [];
      for (let offset = 0; offset < size;) {
        const length = Math.min(partSize, size - offset);
        const PartNumber = parts.length + 1;
        const result = await this.client.send(new UploadPartCommand({
          ...target, UploadId: uploadId, PartNumber,
          Body: await digest.read(file, buffer, length, offset), ContentLength: length,
        }));
        if (!result.ETag) throw new Error(`S3 multipart part ${PartNumber} returned no ETag`);
        parts.push({ PartNumber, ETag: result.ETag });
        offset += length;
      }
      digest.assertMatches(size);
      try {
        await this.client.send(new CompleteMultipartUploadCommand({
          ...target,
          UploadId: uploadId,
          MultipartUpload: { Parts: parts },
          ...(exclusive ? { IfNoneMatch: '*' } : {}),
        }));
        uploadId = undefined;
      } catch (err) {
        if (exclusive && (isS3PreconditionFailed(err) || isS3ConditionalConflict(err))) {
          throw new StorageAlreadyExistsError(path);
        }
        if (exclusive && isS3NotImplementedError(err) && preflightConfirmedAbsent) {
          let existsNow = false;
          try {
            await this.client.send(new HeadObjectCommand(target));
            existsNow = true;
          } catch (probeErr) {
            if (!isS3NotFoundError(probeErr)) throw err;
          }
          if (existsNow) throw new StorageAlreadyExistsError(path);
          const completeRes = await this.client.send(new CompleteMultipartUploadCommand({
            ...target,
            UploadId: uploadId,
            MultipartUpload: { Parts: parts },
          }));
          uploadId = undefined;
          let headRes;
          try {
            headRes = await this.client.send(new HeadObjectCommand(target));
          } catch (headErr) {
            if (isS3NotFoundError(headErr)) {
              throw new Error(`S3 uploadFile(exclusive) verification failed: object ${path} missing on read-back; creation outcome is indeterminate`);
            }
            throw headErr;
          }
          const completeEtag = normalizeEtag(completeRes?.ETag);
          const headEtag = normalizeEtag(headRes.ETag);
          if (completeEtag && headEtag && completeEtag !== headEtag) {
            throw new StorageAlreadyExistsError(path, 'ETag mismatch on read-back; another writer won');
          }
          const storedNonce = extractWriteNonce(headRes.Metadata);
          if (storedNonce !== undefined && nonce !== undefined && storedNonce !== nonce) {
            throw new StorageAlreadyExistsError(path, 'write-nonce mismatch on read-back; another writer won');
          }
          if (headRes.ContentLength !== undefined && headRes.ContentLength !== size) {
            throw new StorageAlreadyExistsError(path, 'content length mismatch on read-back; another writer won');
          }
        } else {
          throw err;
        }
      }
    } catch (error) {
      if (uploadId) {
        // Best effort: the original failure is the one to surface.
        await this.client.send(new AbortMultipartUploadCommand({ ...target, UploadId: uploadId })).catch(() => {});
      }
      throw error;
    } finally {
      await file.close();
    }
  }

  /**
   * Create an object exclusively via `IfNoneMatch: '*'` plus write-nonce read-back verification.
   * Requires `s3:PutObject` and `s3:GetObject`; `s3:ListBucket` is optional (AWS returns 403
   * instead of 404 when HEADing a missing key without `s3:ListBucket`).
   */
  async uploadExclusive(path: string, data: Buffer | Uint8Array, contentType?: string): Promise<void> {
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const nonce = randomBytes(16).toString('hex');

    let alreadyExists = false;
    let preflightConfirmedAbsent = false;
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: path }));
      alreadyExists = true;
    } catch (err) {
      if (isS3NotFoundError(err)) {
        preflightConfirmedAbsent = true;
      } else if (!isS3ForbiddenError(err)) {
        throw err;
      }
    }
    if (alreadyExists) throw new StorageAlreadyExistsError(path);

    let putRes;
    try {
      putRes = await this.client.send(new PutObjectCommand({
        Bucket: this.bucket,
        Key: path,
        Body: body,
        ContentType: contentType || 'application/octet-stream',
        IfNoneMatch: '*',
        Metadata: { [WRITE_NONCE_HEADER]: nonce },
      }));
    } catch (err) {
      const is412 = isS3PreconditionFailed(err);
      const is409 = isS3ConditionalConflict(err);
      if (is412 || is409) {
        // An AWS SDK retry after a committed first PUT can return 412 for our own object,
        // and 409 ConditionalRequestConflict can also follow a concurrent DELETE leaving the key absent.
        let probeRes;
        try {
          probeRes = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: path }));
        } catch (probeErr) {
          if (isS3NotFoundError(probeErr) || isS3ForbiddenError(probeErr)) {
            if (is412) throw new StorageAlreadyExistsError(path);
            throw err;
          }
          throw err;
        }
        if (extractWriteNonce(probeRes.Metadata) === nonce) return;
        throw new StorageAlreadyExistsError(path);
      }
      if (isS3NotImplementedError(err) && preflightConfirmedAbsent) {
        let existsNow = false;
        try {
          await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: path }));
          existsNow = true;
        } catch (probeErr) {
          if (!isS3NotFoundError(probeErr)) throw err;
        }
        if (existsNow) throw new StorageAlreadyExistsError(path);
        putRes = await this.client.send(new PutObjectCommand({
          Bucket: this.bucket,
          Key: path,
          Body: body,
          ContentType: contentType || 'application/octet-stream',
          Metadata: { [WRITE_NONCE_HEADER]: nonce },
        }));
      } else {
        throw err;
      }
    }

    let headRes;
    try {
      headRes = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: path }));
    } catch (err) {
      if (isS3NotFoundError(err)) {
        throw new Error(`S3 uploadExclusive verification failed: object ${path} missing on read-back; creation outcome is indeterminate`);
      }
      throw err;
    }

    const putEtag = normalizeEtag(putRes?.ETag);
    const headEtag = normalizeEtag(headRes.ETag);
    const storedNonce = extractWriteNonce(headRes.Metadata);
    if (storedNonce !== undefined) {
      if (storedNonce !== nonce) {
        throw new StorageAlreadyExistsError(path, 'write-nonce mismatch on read-back; another writer won');
      }
      if (putEtag && headEtag && putEtag !== headEtag) {
        throw new StorageAlreadyExistsError(path, 'ETag mismatch on read-back; another writer won');
      }
      if (headRes.ContentLength !== undefined && headRes.ContentLength !== body.byteLength) {
        throw new StorageAlreadyExistsError(path, 'content length mismatch on read-back; another writer won');
      }
      return;
    }

    if (putEtag && headEtag && putEtag !== headEtag) {
      throw new StorageAlreadyExistsError(path, 'ETag mismatch on read-back; another writer won');
    }
    if (headRes.ContentLength !== undefined && headRes.ContentLength !== body.byteLength) {
      throw new StorageAlreadyExistsError(path, 'content length mismatch on read-back; another writer won');
    }

    const ac = new AbortController();
    let getRes;
    try {
      getRes = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: path }),
        { abortSignal: ac.signal },
      );
    } catch (err) {
      if (isS3NotFoundError(err)) {
        throw new Error(`S3 uploadExclusive verification failed: object ${path} missing during GetObject read-back; creation outcome is indeterminate`);
      }
      throw err;
    }
    const getNonce = extractWriteNonce(getRes.Metadata);
    if (getNonce !== undefined && getNonce !== nonce) {
      await abortStreamBody(getRes.Body, () => ac.abort());
      throw new StorageAlreadyExistsError(path, 'write-nonce mismatch on GetObject read-back; another writer won');
    }
    if (getRes.ContentLength !== undefined && getRes.ContentLength !== body.byteLength) {
      await abortStreamBody(getRes.Body, () => ac.abort());
      throw new StorageAlreadyExistsError(path, 'content length mismatch on GetObject read-back; another writer won');
    }
    if (!getRes.Body) {
      throw new StorageAlreadyExistsError(path, 'empty body on read-back verification');
    }
    let readBack: Buffer;
    try {
      readBack = await readBoundedStream(getRes.Body, path, body.byteLength, () => ac.abort());
    } catch (err) {
      if (isStorageObjectTooLargeError(err)) {
        throw new StorageAlreadyExistsError(path, 'read-back object larger than written payload; another writer won');
      }
      throw err;
    }
    if (Buffer.compare(readBack, body) !== 0) {
      throw new StorageAlreadyExistsError(path, 'read-back bytes mismatch; another writer won');
    }
  }

  async download(path: string): Promise<Buffer> {
    const res = await this.client.send(new GetObjectCommand({
      Bucket: this.bucket,
      Key: path,
    }));
    if (!res.Body) throw new Error(`S3 download returned empty body: ${path}`);
    return Buffer.from(await res.Body.transformToByteArray());
  }

  async downloadBounded(path: string, maxBytes: number): Promise<Buffer> {
    validateMaxBytes(maxBytes);
    const ac = new AbortController();
    const res = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: path }),
      { abortSignal: ac.signal },
    );
    if (res.ContentLength !== undefined && res.ContentLength > maxBytes) {
      await abortStreamBody(res.Body, () => ac.abort());
      throw new StorageObjectTooLargeError(path, maxBytes, res.ContentLength);
    }
    if (!res.Body) throw new Error(`S3 download returned empty body: ${path}`);
    return readBoundedStream(res.Body, path, maxBytes, () => ac.abort());
  }

  async hashObject(path: string): Promise<{ size: number; sha256: string }> {
    const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: path }));
    if (!res.Body) throw new Error(`S3 download returned empty body: ${path}`);
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of res.Body as AsyncIterable<Uint8Array>) { hash.update(chunk); size += chunk.length; }
    return { size, sha256: hash.digest('hex') };
  }

  async delete(path: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({
      Bucket: this.bucket,
      Key: path,
    }));
  }

  async exists(path: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({
        Bucket: this.bucket,
        Key: path,
      }));
      return true;
    } catch (e: any) {
      if (e.name === 'NotFound' || e.$metadata?.httpStatusCode === 404) return false;
      throw e;
    }
  }

  async list(prefix: string): Promise<string[]> {
    const res = await this.client.send(new ListObjectsV2Command({
      Bucket: this.bucket,
      Prefix: prefix,
    }));
    return (res.Contents || []).map(obj => obj.Key!).filter(Boolean);
  }

  async listWithMeta(prefix: string, { maxPages = Infinity }: { maxPages?: number } = {}): Promise<StorageObjectMeta[]> {
    const normalizedPrefix = prefix === '' ? '' : `${prefix.replace(/\/+$/, '')}/`;
    const results: StorageObjectMeta[] = [];
    const seenTokens = new Set<string>();
    let continuationToken: string | undefined;
    let pages = 0;
    do {
      if (++pages > maxPages) throw new Error(`S3 listWithMeta passed its limit of ${maxPages} pages for prefix: ${prefix}`);
      const res = await this.client.send(new ListObjectsV2Command({
        Bucket: this.bucket,
        ...(normalizedPrefix ? { Prefix: normalizedPrefix } : {}),
        ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
      }));
      for (const obj of res.Contents || []) {
        if (!obj.Key) continue;
        if (obj.Key.endsWith('/') && (obj.Size === 0 || obj.Size === undefined)) continue;
        if (normalizedPrefix && !obj.Key.startsWith(normalizedPrefix)) continue;
        const lastModifiedMs = parseLastModifiedMs(obj.LastModified);
        results.push({
          key: obj.Key,
          ...(typeof obj.Size === 'number' ? { size: obj.Size } : {}),
          ...(lastModifiedMs !== undefined ? { lastModifiedMs } : {}),
        });
      }
      if (res.IsTruncated === true && !res.NextContinuationToken) {
        throw new Error(`S3 listWithMeta truncated without NextContinuationToken for prefix: ${prefix}`);
      }
      const nextToken = res.IsTruncated !== false ? res.NextContinuationToken : undefined;
      if (nextToken) {
        if (seenTokens.has(nextToken)) {
          throw new Error(`S3 listWithMeta pagination loop: repeated ContinuationToken for prefix: ${prefix}`);
        }
        seenTokens.add(nextToken);
      }
      continuationToken = nextToken;
    } while (continuationToken);
    return results;
  }

  /** A SigV4 presigned GET for `path` that expires after SIGNED_URL_EXPIRY_S, so a private bucket's object opens from anywhere. */
  async getUrl(path: string): Promise<string> {
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.bucket, Key: path }), { expiresIn: SIGNED_URL_EXPIRY_S });
  }

  async getContentHash(path: string): Promise<string | null> {
    try {
      const res = await this.client.send(new HeadObjectCommand({
        Bucket: this.bucket,
        Key: path,
      }));
      // ETag is typically the MD5 hash (quoted), but for multipart uploads it's different
      return res.ETag?.replace(/"/g, '') || null;
    } catch {
      return null;
    }
  }
}
