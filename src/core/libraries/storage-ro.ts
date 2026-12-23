/**
 * Strict Read-Only Library Storage Wrapper, Hardened Anti-Backup-Bucket Guard,
 * and S3/B2 Error Normalizer + Secret Redactor (D1 / §4).
 *
 * Pure module under src/core/libraries/ — zero fs/env/spawn imports.
 * Physically omits upload, uploadFile, uploadExclusive, delete, and getUrl so
 * reference libraries can NEVER write to archives or mint presigned URLs.
 */
import { opError } from '../ops/contract.ts';
import { redactCredentialText } from '../creds/redact.ts';
import { stripUrlSecrets } from '../url-redact.ts';
import {
  StorageObjectTooLargeError,
  StoragePreconditionFailedError,
  StorageRangeNotSupportedError,
  type StorageBackend,
  type StorageObjectHead,
  type StorageObjectMeta,
  type StorageRangeOptions,
  type StorageRangeResult,
  type StorageStreamOptions,
  type StorageStreamResult,
} from '../storage.ts';

export interface LibraryEgressStats {
  requests: number;
  bytesRead: number;
}

export interface BackupBucketCandidate {
  bucket: string;
  endpoint?: string | null;
  store?: string | null;
  sourceLabel: string;
}

export interface LibraryTargetDescriptor {
  backend: 's3' | 'local';
  bucket?: string | null;
  endpoint?: string | null;
  prefix?: string | null;
  localPath?: string | null;
}

export const BACKUP_SENTINEL_PREFIXES = [
  'gbrain-secret-store',
  'gbrain-backup',
  '.gbrain-backup',
] as const;

/** Normalize a relative POSIX prefix (no leading/trailing slash, no .., no backslash, no NUL). */
export function normalizeLibraryPrefix(raw: string | undefined | null): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === '/') return '';
  if (trimmed.includes('\\') || trimmed.includes('\0')) {
    throw opError('library_prefix_not_allowlisted', `Invalid library prefix: ${raw}`, 'Pass a dedicated --prefix or allowlist it in libraries.allowed_prefixes.');
  }
  const stripped = trimmed.replace(/^\/+|\/+$/g, '');
  const segs = stripped.split('/');
  if (segs.some((s) => s === '' || s === '.' || s === '..')) {
    throw opError('library_prefix_not_allowlisted', `Library prefix contains disallowed path segment: ${raw}`, 'Pass a dedicated --prefix or allowlist it in libraries.allowed_prefixes.');
  }
  return segs.join('/');
}

/**
 * Enforce prefix allowlist rule:
 * - Non-empty normalized prefixes are permitted unless an explicit allowlist restricts them.
 * - Bucket root ('') is REFUSED unless explicitly allowlisted ('*' or '/') in allowedPrefixes.
 */
export function assertLibraryPrefixAllowed(prefix: string, allowedPrefixes?: readonly string[]): string {
  const norm = normalizeLibraryPrefix(prefix);
  const nonEmptyAllowed = (allowedPrefixes ?? []).map((p) => p.trim()).filter((p) => p.length > 0);
  if (norm === '') {
    if (!nonEmptyAllowed.includes('*') && !nonEmptyAllowed.includes('/')) {
      throw opError('library_prefix_not_allowlisted', 'Attaching bucket root (empty prefix) is refused unless explicitly allowlisted in libraries.allowed_prefixes.', 'Pass a dedicated --prefix or allowlist it in libraries.allowed_prefixes.');
    }
    return '';
  }
  if (allowedPrefixes !== undefined) {
    const ok = nonEmptyAllowed.some((p) => {
      if (p === '*' || p === '/') return true;
      const np = normalizeLibraryPrefix(p);
      return norm === np || norm.startsWith(`${np}/`);
    });
    if (!ok) {
      throw opError('library_prefix_not_allowlisted', `Prefix "${norm}" is outside libraries.allowed_prefixes.`, 'Pass a dedicated --prefix or allowlist it in libraries.allowed_prefixes.');
    }
  }
  return norm;
}

/** Canonicalize an S3/B2 endpoint for comparison (lowercase host, default port stripped, regional aliases normalized). */
export function canonicalizeStorageEndpoint(endpoint: string | undefined | null): string {
  if (!endpoint || endpoint.trim() === '') return 's3.amazonaws.com';
  const raw = endpoint.trim();
  try {
    const u = new URL(raw.includes('://') ? raw : `https://${raw}`);
    let host = u.hostname.toLowerCase();
    // Normalize AWS virtual/dualstack/regional aliases (s3.us-east-1.amazonaws.com, s3-us-west-2.amazonaws.com -> s3.amazonaws.com)
    if (/^s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(host) || /^s3\.dualstack\.[a-z0-9-]+\.amazonaws\.com$/.test(host)) {
      host = 's3.amazonaws.com';
    }
    const defaultPort = (u.protocol === 'https:' && u.port === '443') || (u.protocol === 'http:' && u.port === '80');
    const port = u.port && !defaultPort ? `:${u.port}` : '';
    return `${host}${port}`;
  } catch {
    return redactCredentialText(stripUrlSecrets(raw), []).toLowerCase().replace(/\/+$/, '');
  }
}

export function normalizeBucketName(bucket: string | undefined | null): string {
  return (bucket ?? '').trim().toLowerCase();
}

/**
 * Hardened anti-backup-bucket guard (D1):
 * Refuses ANY S3/B2 target whose normalized bucket name matches a GBrain backup/storage
 * bucket (ctx.config.storage, settingsStorage, secret-store backup, or restic/backup-tagged
 * storage_manifest cards) REGARDLESS of endpoint URL aliasing (path-style vs virtual-host,
 * regional aliases, default ports, or cards with no endpoint).
 */
export function assertNotBackupBucket(
  target: LibraryTargetDescriptor,
  backupCandidates: readonly BackupBucketCandidate[],
): void {
  if (target.backend !== 's3') return;
  const targetBucket = normalizeBucketName(target.bucket);
  if (!targetBucket) {
    throw opError('invalid_params', 'S3 library target requires a non-empty bucket name.', 'Check command arguments and retry.');
  }
  const targetEndpoint = canonicalizeStorageEndpoint(target.endpoint);
  for (const cand of backupCandidates) {
    const candBucket = normalizeBucketName(cand.bucket);
    if (!candBucket) continue;
    if (candBucket === targetBucket) {
      throw opError('library_backup_bucket_forbidden', `Refusing to attach bucket "${target.bucket}" (${targetEndpoint}): matches GBrain backup/storage bucket from ${cand.sourceLabel}.`, 'Point the library at a dedicated read-only reference archive outside GBrain backups and $GBRAIN_HOME.');
    }
  }
}

/** Normalize raw S3/B2/storage exceptions into typed library error codes with full SigV4 & credential redaction. */
export function normalizeLibraryStorageError(
  err: unknown,
  context: {
    credentialRef?: string | null;
    endpoint?: string | null;
    bucket?: string | null;
    secrets?: readonly string[];
  },
): Error {
  if (
    err instanceof StorageRangeNotSupportedError
    || err instanceof StoragePreconditionFailedError
    || err instanceof StorageObjectTooLargeError
  ) {
    return err;
  }
  const secrets = context.secrets ?? [];
  const scrub = (s: string) => redactCredentialText(stripUrlSecrets(s), secrets);
  const e = (err && typeof err === 'object' ? err : {}) as {
    name?: string;
    Code?: string;
    code?: string;
    message?: string;
    $metadata?: { httpStatusCode?: number; requestId?: string };
  };
  const status = e.$metadata?.httpStatusCode;
  const rawName = String(e.name ?? e.Code ?? e.code ?? '');
  const safeHost = canonicalizeStorageEndpoint(context.endpoint);
  const safeBucket = context.bucket ?? '<unknown>';
  const reqId = e.$metadata?.requestId ? ` request_id=${scrub(String(e.$metadata.requestId))}` : '';
  const refNote = context.credentialRef ? ` credential_ref=${context.credentialRef}` : '';

  if (
    status === 401 || status === 403
    || rawName === 'AccessDenied' || rawName === 'InvalidAccessKeyId'
    || rawName === 'SignatureDoesNotMatch' || rawName === 'ExpiredToken'
    || rawName === 'Forbidden'
  ) {
    return opError('library_storage_auth_failed', `Storage endpoint rejected read-only library credentials (host=${safeHost} bucket=${safeBucket} http_status=${status ?? 'auth'}${refNote}${reqId}).`, 'Verify read-only ListBucket/GetObject permissions for the configured GBRAIN_LIB_CRED_<REF>_* keypair.');
  }
  if (
    status === 429 || status === 503
    || rawName === 'SlowDown' || rawName === 'Throttling' || rawName === 'TooManyRequestsException'
  ) {
    return opError('library_storage_throttled', `Storage endpoint throttled library read (host=${safeHost} bucket=${safeBucket} http_status=${status ?? 429}${reqId}).`, 'Retry after backoff or reduce request concurrency.');
  }
  if (
    rawName === 'TimeoutError' || rawName === 'NetworkingError'
    || rawName === 'ECONNREFUSED' || rawName === 'ENOTFOUND' || rawName === 'ETIMEDOUT'
    || rawName === 'ECONNRESET' || (status !== undefined && status >= 500)
  ) {
    return opError('library_storage_unreachable', `Storage endpoint unreachable (host=${safeHost} bucket=${safeBucket} http_status=${status ?? 'network'}${reqId}).`, 'Verify endpoint reachability and retry.');
  }
  const safeMsg = scrub(e.message ?? String(err));
  return opError('library_storage_unreachable', `Storage read failed (host=${safeHost} bucket=${safeBucket}${reqId}): ${safeMsg}`, 'Verify endpoint reachability and retry.');
}

/** Library manifests record modification times in whole milliseconds; a local file reports fractions. */
function wholeMs<T extends { lastModifiedMs?: number | null }>(object: T): T {
  return typeof object.lastModifiedMs === 'number' ? { ...object, lastModifiedMs: Math.trunc(object.lastModifiedMs) } : object;
}

/**
 * Strictly read-only wrapper around a StorageBackend.
 * Physically exposes ONLY read primitives + egress counters (zero write/delete/getUrl).
 */
export class ReadOnlyLibraryStorage {
  private readonly backend: StorageBackend;
  private readonly endpoint: string | null;
  private readonly bucket: string | null;
  private readonly credentialRef: string | null;
  private readonly secrets: readonly string[];
  private requests = 0;
  private bytesRead = 0;

  constructor(
    backend: StorageBackend,
    opts?: {
      endpoint?: string | null;
      bucket?: string | null;
      credentialRef?: string | null;
      secrets?: readonly string[];
    },
  ) {
    this.backend = backend;
    this.endpoint = opts?.endpoint ?? null;
    this.bucket = opts?.bucket ?? null;
    this.credentialRef = opts?.credentialRef ?? null;
    this.secrets = opts?.secrets ?? [];
  }

  private wrapError(err: unknown): never {
    throw normalizeLibraryStorageError(err, {
      endpoint: this.endpoint,
      bucket: this.bucket,
      credentialRef: this.credentialRef,
      secrets: this.secrets,
    });
  }

  egressStats(): LibraryEgressStats {
    return { requests: this.requests, bytesRead: this.bytesRead };
  }

  async listWithMeta(prefix = '', opts?: { maxPages?: number; maxKeys?: number; includeDirectoryMarkers?: boolean; fileIdentity?: boolean }): Promise<StorageObjectMeta[]> {
    try {
      if (this.backend.listWithMeta) {
        let sawPage = false;
        const res = await this.backend.listWithMeta(prefix, {
          ...opts,
          onPage: () => {
            sawPage = true;
            this.requests++;
          },
        });
        if (!sawPage) this.requests++;
        return res.map(wholeMs);
      }
      this.requests++;
      const keys = await this.backend.list(prefix);
      return keys.map((key) => ({ key }));
    } catch (err) {
      this.wrapError(err);
    }
  }

  async headMeta(path: string, opts?: { versionId?: string }): Promise<StorageObjectHead | null> {
    this.requests++;
    try {
      if (this.backend.headMeta) {
        const head = await this.backend.headMeta(path, opts);
        return head && wholeMs(head);
      }
      const exists = await this.backend.exists(path);
      if (!exists) return null;
      return { key: path, size: 0 };
    } catch (err) {
      this.wrapError(err);
    }
  }

  async downloadBounded(path: string, maxBytes: number): Promise<Buffer> {
    this.requests++;
    try {
      const buf = this.backend.downloadBounded
        ? await this.backend.downloadBounded(path, maxBytes)
        : await this.backend.download(path);
      if (buf.byteLength > maxBytes) {
        throw new StorageObjectTooLargeError(path, maxBytes, buf.byteLength);
      }
      this.bytesRead += buf.byteLength;
      return buf;
    } catch (err) {
      this.wrapError(err);
    }
  }

  async downloadRange(
    path: string,
    start: number,
    endInclusive: number,
    maxBytes: number,
    opts?: StorageRangeOptions,
  ): Promise<StorageRangeResult> {
    this.requests++;
    try {
      if (!this.backend.downloadRange) {
        throw new StorageRangeNotSupportedError(path, 'storage backend does not implement downloadRange');
      }
      const res = await this.backend.downloadRange(path, start, endInclusive, maxBytes, opts);
      this.bytesRead += res.data.byteLength;
      return res;
    } catch (err) {
      this.wrapError(err);
    }
  }

  async downloadStream(path: string, opts?: StorageStreamOptions): Promise<StorageStreamResult> {
    if (!this.backend.downloadStream) {
      try {
        let buf: Buffer;
        if (opts?.maxBytes !== undefined) {
          buf = await this.downloadBounded(path, opts.maxBytes);
        } else {
          this.requests++;
          buf = await this.backend.download(path);
          this.bytesRead += buf.byteLength;
        }
        const start = opts?.startByte ?? 0;
        const sliced = start > 0 ? buf.subarray(start) : buf;
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new Uint8Array(sliced.buffer, sliced.byteOffset, sliced.byteLength));
            c.close();
          },
        });
        return { stream, size: sliced.byteLength };
      } catch (err) {
        this.wrapError(err);
      }
    }
    this.requests++;
    try {
      const raw = await this.backend.downloadStream(path, opts);
      const reader = raw.stream.getReader();
      const self = this;
      const counted = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              controller.close();
              return;
            }
            self.bytesRead += value.byteLength;
            controller.enqueue(value);
          } catch (err) {
            controller.error(normalizeLibraryStorageError(err, {
              credentialRef: self.credentialRef,
              endpoint: self.endpoint,
              bucket: self.bucket,
              secrets: self.secrets,
            }));
          }
        },
        async cancel(reason) {
          await reader.cancel(reason).catch(() => {});
        },
      });
      return { ...raw, stream: counted };
    } catch (err) {
      this.wrapError(err);
    }
  }

  /**
   * Probe attached bucket/prefix for GBrain backup or secret-store markers and fail closed
   * if any sentinel prefix is present.
   */
  async assertNoBackupSentinels(): Promise<void> {
    for (const marker of BACKUP_SENTINEL_PREFIXES) {
      const hits = await this.listWithMeta(marker, { maxPages: 1, maxKeys: 1, includeDirectoryMarkers: true });
      if (hits.length > 0) {
        throw opError('library_backup_bucket_forbidden', `Refusing to attach target: detected GBrain backup/secret-store sentinel prefix "${marker}/".`, 'Point the library at a dedicated read-only reference archive outside GBrain backups and $GBRAIN_HOME.');
      }
    }
  }
}
