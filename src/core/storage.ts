import { closeSync, openSync, readSync } from 'fs';
import type { FileHandle } from 'fs/promises';
import { createHash } from 'crypto';
import { embeddedSettingsRecord } from './embedded-engine.ts';

/**
 * StorageBackend — pluggable interface for binary file storage.
 *
 * GBrain is agnostic about where files live. The setup skill picks
 * the backend (Supabase Storage or S3/R2/MinIO), gbrain doesn't care.
 */

export interface StorageObjectMeta {
  key: string;
  size?: number;
  lastModifiedMs?: number;
  etag?: string;
  versionId?: string;
  mtimeNs?: string;
  ino?: string;
}

export interface StorageObjectHead {
  key: string;
  size: number;
  etag?: string;
  versionId?: string;
  lastModifiedMs?: number;
  contentType?: string;
  mtimeNs?: string;
  ino?: string;
}

export interface StorageRangeOptions {
  versionId?: string;
  ifMatch?: string;
}

export interface StorageRangeResult {
  data: Buffer;
  totalSize: number;
  contentRangeStart: number;
  contentRangeEnd: number;
  etag?: string;
  versionId?: string;
}

export interface StorageStreamOptions {
  startByte?: number;
  versionId?: string;
  ifMatch?: string;
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface StorageStreamResult {
  stream: ReadableStream<Uint8Array>;
  size?: number;
  etag?: string;
  versionId?: string;
}

export interface UploadFileOptions {
  /** Refuse to overwrite an existing object (fails closed with StorageAlreadyExistsError). */
  exclusive?: boolean;
}

export interface StorageBackend {
  upload(path: string, data: Buffer, mime?: string): Promise<void>;
  /**
   * Upload a file from disk with memory bounded independently of its size (#7427). With `sha256`, bytes that differ
   * from it are refused before anything is published, so a stored object is never replaced by them.
   * With `opts.exclusive`, fails closed with `StorageAlreadyExistsError` instead of overwriting an existing key.
   */
  uploadFile(path: string, filePath: string, mime?: string, sha256?: string, opts?: UploadFileOptions): Promise<void>;
  /**
   * Create a new object only if `path` does not already exist; fails with `StorageAlreadyExistsError`
   * (`code: 'storage_already_exists'`) when the destination already exists or a concurrent writer won.
   * On S3-compatible providers that silently ignore `IfNoneMatch: '*'`, read-back verification provides
   * best-effort conflict detection (and requires read permission on the written key). A non-conflict
   * transport error leaves creation outcome indeterminate; callers should inspect the key or use
   * incarnation-unique paths before retrying.
   */
  uploadExclusive?(path: string, data: Buffer | Uint8Array, contentType?: string): Promise<void>;
  download(path: string): Promise<Buffer>;
  /**
   * Download an object while enforcing `maxBytes` as a streaming cap before buffering the full payload in memory.
   * Throws `StorageObjectTooLargeError` (`code: 'storage_object_too_large'`) if the object exceeds `maxBytes`.
   */
  downloadBounded?(path: string, maxBytes: number): Promise<Buffer>;
  delete(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  list(prefix: string): Promise<string[]>;
  /**
   * Recursively list objects under `prefix` with optional size and last-modified timestamp (ms since epoch),
   * paginating through all results and respecting slash boundaries so `prefix` never matches sibling prefixes.
   * `fileIdentity` adds what `headMeta` gives for a local file: `mtimeNs` and `ino`.
   */
  listWithMeta?(prefix: string, opts?: { maxPages?: number; maxKeys?: number; includeDirectoryMarkers?: boolean; fileIdentity?: boolean; onPage?: () => void }): Promise<StorageObjectMeta[]>;
  /** Read object metadata without downloading body bytes; returns null when object does not exist. */
  headMeta?(path: string, opts?: { versionId?: string }): Promise<StorageObjectHead | null>;
  /**
   * Read an inclusive byte range [start, endInclusive] bounded by maxBytes.
   * On S3 backends, requires HTTP 206 Partial Content with matching Content-Range (refuses 200 full body
   * with StorageRangeNotSupportedError and 412/404 with StoragePreconditionFailedError).
   */
  downloadRange?(
    path: string,
    start: number,
    endInclusive: number,
    maxBytes: number,
    opts?: StorageRangeOptions,
  ): Promise<StorageRangeResult>;
  /** Open a streaming read from startByte (default 0) with optional version/etag pinning and abort support. */
  downloadStream?(path: string, opts?: StorageStreamOptions): Promise<StorageStreamResult>;
  getUrl(path: string): Promise<string>;
  /** Size and SHA-256 of a stored object, streamed; a backend without it is hashed from one download (hashStoredObject). */
  hashObject?(path: string): Promise<{ size: number; sha256: string }>;
}

export class StorageAlreadyExistsError extends Error {
  readonly code = 'storage_already_exists' as const;
  readonly path: string;

  constructor(path: string, detail?: string) {
    super(detail ? `Storage object already exists: ${path} (${detail})` : `Storage object already exists: ${path}`);
    this.name = 'StorageAlreadyExistsError';
    this.path = path;
  }
}

export function isStorageAlreadyExistsError(err: unknown): err is StorageAlreadyExistsError {
  return err instanceof StorageAlreadyExistsError
    || (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'storage_already_exists');
}

export class StorageObjectTooLargeError extends Error {
  readonly code = 'storage_object_too_large' as const;
  readonly path: string;
  readonly maxBytes: number;
  readonly actualBytes?: number;

  constructor(path: string, maxBytes: number, actualBytes?: number) {
    super(
      actualBytes !== undefined
        ? `Storage object ${path} exceeds maxBytes limit of ${maxBytes} bytes (got ${actualBytes} bytes)`
        : `Storage object ${path} exceeds maxBytes limit of ${maxBytes} bytes`,
    );
    this.name = 'StorageObjectTooLargeError';
    this.path = path;
    this.maxBytes = maxBytes;
    this.actualBytes = actualBytes;
  }
}

export function isStorageObjectTooLargeError(err: unknown): err is StorageObjectTooLargeError {
  return err instanceof StorageObjectTooLargeError
    || (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'storage_object_too_large');
}

export class StorageNotPrivateError extends Error {
  readonly code = 'storage_not_private' as const;
  readonly path: string;

  constructor(path: string, reason: string) {
    super(`Storage path is not private (${path}): ${reason}`);
    this.name = 'StorageNotPrivateError';
    this.path = path;
  }
}

export function isStorageNotPrivateError(err: unknown): err is StorageNotPrivateError {
  return err instanceof StorageNotPrivateError
    || (typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'storage_not_private');
}

export class StorageRangeNotSupportedError extends Error {
  readonly code = 'library_range_not_supported' as const;
  readonly path: string;

  constructor(path: string, detail?: string) {
    super(detail ? `Storage range read not supported for ${path}: ${detail}` : `Storage range read not supported for ${path}`);
    this.name = 'StorageRangeNotSupportedError';
    this.path = path;
  }
}

export class StoragePreconditionFailedError extends Error {
  readonly code = 'citation_snapshot_drifted' as const;
  readonly path: string;

  constructor(path: string, detail?: string) {
    super(detail ? `Storage object precondition failed for ${path}: ${detail}` : `Storage object precondition failed for ${path}`);
    this.name = 'StoragePreconditionFailedError';
    this.path = path;
  }
}

export function validateMaxBytes(maxBytes: number): void {
  if (!Number.isFinite(maxBytes) || maxBytes < 0 || !Number.isInteger(maxBytes)) {
    throw new RangeError(`maxBytes must be a non-negative integer, got ${maxBytes}`);
  }
}

export function validateByteRange(path: string, start: number, endInclusive: number, maxBytes: number): number {
  validateMaxBytes(maxBytes);
  if (!Number.isInteger(start) || !Number.isInteger(endInclusive) || start < 0 || endInclusive < start) {
    throw new RangeError(`Invalid byte range [${start}, ${endInclusive}] for ${path}`);
  }
  const length = endInclusive - start + 1;
  if (length > maxBytes) {
    throw new StorageObjectTooLargeError(path, maxBytes, length);
  }
  return length;
}

async function cancelReaderSafe(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try {
    await reader.cancel();
  } catch {
    // Best-effort cancel before throwing StorageObjectTooLargeError.
  }
}

async function closeIteratorSafe(iter: AsyncIterator<unknown>): Promise<void> {
  if (typeof iter.return !== 'function') return;
  try {
    await iter.return();
  } catch {
    // Best-effort iterator close before throwing StorageObjectTooLargeError.
  }
}

function destroyStreamSafe(body: unknown): void {
  if (body && typeof body === 'object' && typeof (body as { destroy?: unknown }).destroy === 'function') {
    try {
      (body as { destroy: () => void }).destroy();
    } catch {
      // Best-effort destroy before throwing StorageObjectTooLargeError.
    }
  }
}

export async function abortStreamBody(body: unknown, onAbort?: () => void): Promise<void> {
  onAbort?.();
  if (body && typeof body === 'object' && typeof (body as { cancel?: unknown }).cancel === 'function') {
    try {
      const p = (body as { cancel: () => Promise<void> | void }).cancel();
      if (p && typeof (p as Promise<void>).catch === 'function') {
        void (p as Promise<void>).catch(() => {});
      }
    } catch {
      // Best-effort cancel on over-cap body.
    }
  } else {
    destroyStreamSafe(body);
  }
}

/**
 * Consume a Web ReadableStream, Node Readable / AsyncIterable, or Uint8Array while enforcing
 * `maxBytes` strictly before buffering the full payload into memory. Aborts/destroys the stream
 * immediately on cap breach and throws `StorageObjectTooLargeError`.
 */
export async function readBoundedStream(
  body: unknown,
  path: string,
  maxBytes: number,
  onAbort?: () => void,
): Promise<Buffer> {
  validateMaxBytes(maxBytes);
  if (body == null) return Buffer.alloc(0);
  if (body instanceof Uint8Array) {
    if (body.byteLength > maxBytes) {
      onAbort?.();
      throw new StorageObjectTooLargeError(path, maxBytes, body.byteLength);
    }
    return Buffer.from(body);
  }
  let streamBody: unknown = body;
  if (
    typeof streamBody === 'object'
    && typeof (streamBody as ReadableStream<Uint8Array>).getReader !== 'function'
    && !(Symbol.asyncIterator in (streamBody as object))
    && typeof (streamBody as { transformToWebStream?: unknown }).transformToWebStream === 'function'
  ) {
    streamBody = (streamBody as { transformToWebStream: () => ReadableStream<Uint8Array> }).transformToWebStream();
  }
  if (typeof streamBody === 'object' && streamBody !== null && typeof (streamBody as ReadableStream<Uint8Array>).getReader === 'function') {
    const reader = (streamBody as ReadableStream<Uint8Array>).getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          onAbort?.();
          void cancelReaderSafe(reader);
          throw new StorageObjectTooLargeError(path, maxBytes, total);
        }
        // Copy accepted chunk so producer-reused buffers cannot corrupt earlier chunks.
        chunks.push(Buffer.from(value));
      }
      return Buffer.concat(chunks, total);
    } catch (err) {
      if (!isStorageObjectTooLargeError(err)) {
        onAbort?.();
        void cancelReaderSafe(reader);
      }
      throw err;
    } finally {
      reader.releaseLock();
    }
  }
  if (typeof streamBody === 'object' && streamBody !== null && Symbol.asyncIterator in streamBody) {
    const iter = (streamBody as AsyncIterable<Uint8Array | string>)[Symbol.asyncIterator]();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const step = await iter.next();
        if (step.done) break;
        const raw = step.value;
        const rawLen = typeof raw === 'string' ? Buffer.byteLength(raw) : raw.byteLength;
        if (rawLen === 0) continue;
        total += rawLen;
        if (total > maxBytes) {
          onAbort?.();
          destroyStreamSafe(streamBody);
          void closeIteratorSafe(iter);
          throw new StorageObjectTooLargeError(path, maxBytes, total);
        }
        // Copy accepted chunk after cap check so over-cap chunks never allocate and reused buffers cannot alias.
        chunks.push(typeof raw === 'string' ? Buffer.from(raw) : Buffer.from(raw));
      }
      return Buffer.concat(chunks, total);
    } catch (err) {
      if (!isStorageObjectTooLargeError(err)) {
        onAbort?.();
        destroyStreamSafe(streamBody);
        void closeIteratorSafe(iter);
      }
      throw err;
    }
  }
  onAbort?.();
  throw new Error(`Unsupported non-streamable body for bounded download: ${path}`);
}

export interface StorageConfig {
  backend: 's3' | 'supabase' | 'local';
  bucket: string;
  region?: string;
  endpoint?: string;
  // S3 credentials
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  // Supabase credentials
  projectUrl?: string;
  serviceRoleKey?: string;
  // Local; without it, the storage folder inside the gbrain folder
  localPath?: string;
  privateMode?: boolean;
}

/**
 * Create a StorageBackend from config. With `readOnly`, opening a local folder changes nothing on disk.
 */
export async function createStorage(config: StorageConfig, opts?: { readOnly?: boolean }): Promise<StorageBackend> {
  switch (config.backend) {
    case 's3': {
      const { S3Storage } = await import('./storage/s3.ts');
      return new S3Storage(config);
    }
    case 'supabase': {
      const { SupabaseStorage } = await import('./storage/supabase.ts');
      return new SupabaseStorage(config);
    }
    case 'local': {
      if (!config.localPath) {
        const { defaultStorageFolder, openDefaultStorage } = await import('./storage/default-folder.ts');
        if (config.privateMode) throw new StorageNotPrivateError(defaultStorageFolder(), 'privateMode requires an explicit non-world-writable localPath');
        return openDefaultStorage(opts?.readOnly === true);
      }
      const { LocalStorage } = await import('./storage/local.ts');
      return new LocalStorage(config.localPath, { privateMode: Boolean(config.privateMode), readOnly: opts?.readOnly === true });
    }
    default:
      throw new Error(`Unknown storage backend: ${config.backend}`);
  }
}

/** SHA-256 of a file read in fixed-size chunks, so large originals are never held in memory. */
export function hashStorageFile(filePath: string): string {
  const fd = openSync(filePath, 'r');
  try {
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let length: number;
    while ((length = readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      hash.update(chunk.subarray(0, length));
    }
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

/** The store an engine opened from settings keeps its files in (settings.storage under its prefix); undefined for any other engine or with no settings.storage. */
export async function settingsStorage(engine: object): Promise<StorageBackend | undefined> {
  const settings = embeddedSettingsRecord(engine)?.storage;
  if (!settings) return undefined;
  const { prefix, ...config } = settings;
  return prefixedStorage(await createStorage({ bucket: '', ...config }), prefix);
}

/**
 * `backend` with every object key under `<prefix>/`; list() returns keys without it. No prefix returns `backend` itself.
 * A key with an empty, `.` or `..` segment (a leading `/` included) is refused, so no key reaches outside the prefix.
 */
export function prefixedStorage(backend: StorageBackend, prefix: string | undefined): StorageBackend {
  if (!prefix) return backend;
  const key = (path: string, listing = false) => {
    if (path.includes('\\') || path.includes('\0')) {
      throw new Error(`Path traversal blocked: ${path} resolves outside storage prefix ${prefix}`);
    }
    const segments = listing && path === '' ? [] : path.split('/');
    if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
      throw new Error(`Path traversal blocked: ${path} resolves outside storage prefix ${prefix}`);
    }
    return `${prefix}/${path}`;
  };
  return {
    upload: async (path, data, mime) => backend.upload(key(path), data, mime),
    uploadFile: async (path, filePath, mime, sha256, opts) => backend.uploadFile(key(path), filePath, mime, sha256, opts),
    ...(backend.uploadExclusive
      ? {
          uploadExclusive: async (path: string, data: Buffer | Uint8Array, contentType?: string) =>
            backend.uploadExclusive!(key(path), data, contentType),
        }
      : {}),
    download: async path => backend.download(key(path)),
    ...(backend.downloadBounded
      ? { downloadBounded: async (path: string, maxBytes: number) => backend.downloadBounded!(key(path), maxBytes) }
      : {}),
    delete: async path => backend.delete(key(path)),
    exists: async path => backend.exists(key(path)),
    list: async listPrefix => (await backend.list(key(listPrefix, true))).map(path => path.slice(prefix.length + 1)),
    ...(backend.listWithMeta
      ? {
          listWithMeta: async (listPrefix: string, opts?: { maxPages?: number; maxKeys?: number; includeDirectoryMarkers?: boolean; fileIdentity?: boolean; onPage?: () => void }) => {
            const normalizedInput = listPrefix.endsWith('/') && !listPrefix.startsWith('/')
              ? listPrefix.slice(0, -1)
              : listPrefix;
            const entries = await backend.listWithMeta!(key(normalizedInput, true), opts);
            const strip = `${prefix}/`;
            return entries.map(entry => {
              if (!entry.key.startsWith(strip)) {
                throw new Error(`Storage backend returned key outside prefix ${prefix}: ${entry.key}`);
              }
              return { ...entry, key: entry.key.slice(strip.length) };
            });
          },
        }
      : {}),
    ...(backend.headMeta
      ? {
          headMeta: async (path: string, opts?: { versionId?: string }) => {
            const head = await backend.headMeta!(key(path), opts);
            if (!head) return null;
            const strip = `${prefix}/`;
            return { ...head, key: head.key.startsWith(strip) ? head.key.slice(strip.length) : path };
          },
        }
      : {}),
    ...(backend.downloadRange
      ? {
          downloadRange: async (
            path: string,
            start: number,
            endInclusive: number,
            maxBytes: number,
            opts?: StorageRangeOptions,
          ) => backend.downloadRange!(key(path), start, endInclusive, maxBytes, opts),
        }
      : {}),
    ...(backend.downloadStream
      ? {
          downloadStream: async (path: string, opts?: StorageStreamOptions) =>
            backend.downloadStream!(key(path), opts),
        }
      : {}),
    getUrl: async path => backend.getUrl(key(path)),
    ...(backend.hashObject ? { hashObject: async (path: string) => backend.hashObject!(key(path)) } : {}),
  };
}

export async function hashStoredObject(storage: StorageBackend, path: string): Promise<{ size: number; sha256: string }> {
  if (storage.hashObject) return storage.hashObject(path);
  const bytes = await storage.download(path);
  return { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/**
 * Stream-hash an existing stored object and check whether its size and SHA-256
 * match the caller's bytes. Any read/probe failure fails closed (false) so an
 * unverified object is never adopted.
 */
export async function storedObjectMatchesHash(
  storage: StorageBackend,
  path: string,
  expectedSha256: string,
  expectedSize: number,
): Promise<boolean> {
  try {
    const stored = await hashStoredObject(storage, path);
    return stored.size === expectedSize && stored.sha256 === expectedSha256;
  } catch { // silent-read-ok: probe failure fails closed so an unverified existing object is never adopted
    return false;
  }
}

/** Upload a file under the hash the caller recorded; a file that changed since then is refused before it is published. */
export async function uploadUnchangedFile(
  storage: StorageBackend,
  path: string,
  filePath: string,
  sha256: string,
  mime?: string,
  opts?: UploadFileOptions,
): Promise<void> {
  await storage.uploadFile(path, filePath, mime, sha256, opts);
}

export function fileChangedDuringUpload(filePath: string): Error {
  return Object.assign(new Error(`${filePath} changed during the upload, so its bytes no longer match the hash taken before it; nothing was stored or recorded. Upload it again once it stops changing.`), { code: 'file_changed_during_upload' });
}

/**
 * Hashes the bytes a backend reads from a file in order (re-reads of a retried range count once), so the backend can
 * refuse before its publishing step when they differ from the hash the caller recorded.
 */
export class FileDigest {
  private readonly hash = createHash('sha256');
  private hashed = 0;

  constructor(private readonly filePath: string, private readonly expected?: string) {}

  async read(file: FileHandle, buffer: Buffer, length: number, position: number): Promise<Buffer> {
    const bytes = await readFileRange(file, buffer, length, position);
    if (position <= this.hashed && position + length > this.hashed) {
      this.hash.update(bytes.subarray(this.hashed - position));
      this.hashed = position + length;
    }
    return bytes;
  }

  assertMatches(size: number): void {
    if (this.expected !== undefined && (this.hashed !== size || this.hash.copy().digest('hex') !== this.expected)) throw fileChangedDuringUpload(this.filePath);
  }
}

/** Read exactly `length` bytes at `position` into the start of `buffer`. */
export async function readFileRange(file: FileHandle, buffer: Buffer, length: number, position: number): Promise<Buffer> {
  for (let filled = 0; filled < length;) {
    const { bytesRead } = await file.read(buffer, filled, length - filled, position + filled);
    if (!bytesRead) throw new Error('File shrank during upload');
    filled += bytesRead;
  }
  return buffer.subarray(0, length);
}
