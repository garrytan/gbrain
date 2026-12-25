import { createHash } from 'node:crypto';
import { open } from 'fs/promises';
import {
  abortStreamBody,
  FileDigest,
  isStorageAlreadyExistsError,
  readBoundedStream,
  StorageAlreadyExistsError,
  StorageObjectTooLargeError,
  validateMaxBytes,
  type StorageBackend,
  type StorageConfig,
  type StorageObjectMeta,
  type UploadFileOptions,
} from '../storage.ts';

/** Size thresholds for upload method selection */
const TUS_THRESHOLD = 100 * 1024 * 1024;   // 100 MB — use TUS resumable above this
const TUS_CHUNK_SIZE = 6 * 1024 * 1024;     // 6 MB chunks for TUS uploads
const SIGNED_URL_EXPIRY = 3600;             // 1 hour
const SUPABASE_LIST_PAGE_SIZE = 1000;

interface SupabaseListItem {
  name: string;
  id?: string | null;
  updated_at?: string | null;
  created_at?: string | null;
  metadata?: { size?: number } | null;
}

function isSupabaseConflict(status: number, body: string): boolean {
  if (status === 409) return true;
  if (status !== 400) return false;
  try {
    const parsed = JSON.parse(body) as { statusCode?: string | number; error?: string; message?: string };
    if (String(parsed.statusCode) === '409') return true;
    if (parsed.error === 'Duplicate') return true;
    if (typeof parsed.message === 'string' && /already exists/i.test(parsed.message)) return true;
  } catch {
    if (/already exists/i.test(body)) return true;
  }
  return false;
}

/**
 * In the TUS 1.0.0 protocol, HTTP 409 on PATCH normally signals an Upload-Offset
 * mismatch that must fall through to the HEAD-resync retry loop. Only classify a
 * PATCH error as an already-exists object conflict when the body explicitly names
 * a duplicate/already-exists condition and does not indicate an offset mismatch.
 */
function isSupabaseTusPatchDuplicate(status: number, body: string): boolean {
  if (status !== 409 && status !== 400) return false;
  if (/offset/i.test(body)) return false;
  try {
    const parsed = JSON.parse(body) as { error?: string; message?: string };
    if (parsed.error === 'Duplicate') return true;
    if (typeof parsed.message === 'string' && /already exists/i.test(parsed.message)) return true;
  } catch {
    if (/already exists|\bduplicate\b/i.test(body)) return true;
  }
  return false;
}

/** Injectable fetch seam (same shape as github-source.ts); tests stub the network. */
export type FetchImpl = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Supabase Storage — uses the Supabase Storage REST API.
 * Auth via the service role key (not the anon key).
 *
 * Upload method auto-selected by file size:
 *   < 100 MB  → standard POST (single request)
 *   >= 100 MB → TUS resumable upload (6 MB chunks with retry)
 */
export class SupabaseStorage implements StorageBackend {
  private projectUrl: string;
  private serviceRoleKey: string;
  private bucket: string;
  private fetchImpl: FetchImpl;

  constructor(config: StorageConfig, fetchImpl: FetchImpl = fetch) {
    this.projectUrl = (config.projectUrl || '').replace(/\/+$/, '');
    this.serviceRoleKey = config.serviceRoleKey || '';
    this.bucket = config.bucket;
    this.fetchImpl = fetchImpl;
    if (!this.projectUrl || !this.serviceRoleKey) {
      throw new Error('Supabase storage requires projectUrl and serviceRoleKey in config');
    }
  }

  private url(path: string): string {
    return `${this.projectUrl}/storage/v1/object/${this.bucket}/${path}`;
  }

  private buildSafeObjectUrl(kind: 'object' | 'object/sign' | 'object/public', path: string): string {
    if (!path || path.startsWith('/') || path.endsWith('/') || /[\x00-\x1f\x7f\\]/.test(path)) {
      throw new Error(`Invalid Supabase storage object path: ${path}`);
    }
    const segments = path.split('/');
    for (const seg of segments) {
      if (!seg || seg === '.' || seg === '..') {
        throw new Error(`Path traversal blocked in Supabase storage object path: ${path}`);
      }
    }
    const encodedPath = segments.map(encodeURIComponent).join('/');
    const base = new URL(this.projectUrl);
    const basePath = base.pathname.replace(/\/+$/, '');
    const objectUrl = `${this.projectUrl}/storage/v1/${kind}/${encodeURIComponent(this.bucket)}/${encodedPath}`;
    const parsed = new URL(objectUrl);
    const expectedPathname = `${basePath}/storage/v1/${kind}/${encodeURIComponent(this.bucket)}/${encodedPath}`;
    if (
      parsed.origin !== base.origin
      || parsed.pathname !== expectedPathname
      || parsed.search !== ''
      || parsed.hash !== ''
    ) {
      throw new Error(`Path traversal blocked in Supabase storage object path: ${path}`);
    }
    return objectUrl;
  }

  private assertSafeObjectPath(path: string): string {
    return this.buildSafeObjectUrl('object', path);
  }

  private assertSafePrimitivePath(path: string): void {
    if (!path || path.startsWith('/') || path.endsWith('/') || /[\x00-\x1f\x7f\\]/.test(path)) {
      throw new Error(`Invalid Supabase storage object path: ${path}`);
    }
    if (/[#?%]/.test(path)) {
      throw new Error(`Invalid Supabase storage object path (contains unescaped URL metacharacters): ${path}`);
    }
    for (const seg of path.split('/')) {
      if (!seg || seg === '.' || seg === '..') {
        throw new Error(`Path traversal blocked in Supabase storage object path: ${path}`);
      }
    }
    const base = new URL(this.projectUrl);
    const parsed = new URL(this.url(path));
    const expectedPathname = `/storage/v1/object/${this.bucket}/${path}`;
    if (
      parsed.origin !== base.origin
      || parsed.pathname !== expectedPathname
      || parsed.search !== ''
      || parsed.hash !== ''
    ) {
      throw new Error(`Path traversal blocked in Supabase storage object path: ${path}`);
    }
  }

  private resolveSameOriginTusLocation(location: string, baseUrl: string): string {
    const expectedOrigin = new URL(this.projectUrl).origin;
    const resolved = new URL(location, baseUrl);
    if (resolved.origin !== expectedOrigin) {
      throw new Error(`Supabase TUS upload refused off-origin Location: ${resolved.origin}`);
    }
    return resolved.toString();
  }

  /**
   * Publishable and secret keys (`sb_publishable_`, `sb_secret_`) are API
   * keys, not JWTs: Supabase takes them on `apikey` only, and a JWT check on
   * `Authorization: Bearer` fails on them (#7205). Legacy JWT keys keep both.
   */
  private headers(): Record<string, string> {
    if (/^sb_(secret|publishable)_/.test(this.serviceRoleKey)) return { 'apikey': this.serviceRoleKey };
    return {
      'Authorization': `Bearer ${this.serviceRoleKey}`,
      'apikey': this.serviceRoleKey,
    };
  }

  async upload(path: string, data: Buffer, mime?: string): Promise<void> {
    if (data.length >= TUS_THRESHOLD) {
      await this.uploadTus(path, data.length, async (offset, length) => data.subarray(offset, offset + length), mime);
    } else {
      await this.uploadStandard(path, data, mime);
    }
  }

  /** Upload from disk: TUS reads each chunk from the file, so memory is bounded by the chunk size (#7427). */
  async uploadFile(path: string, filePath: string, mime?: string, sha256?: string, opts?: UploadFileOptions): Promise<void> {
    const upsert = opts?.exclusive !== true;
    this.assertSafeObjectPath(path);
    const file = await open(filePath, 'r');
    const digest = new FileDigest(filePath, sha256);
    try {
      const { size } = await file.stat();
      if (size < TUS_THRESHOLD) {
        const data = await digest.read(file, Buffer.allocUnsafe(size), size, 0);
        digest.assertMatches(size);
        await this.uploadStandard(path, data, mime, upsert);
        return;
      }
      const chunk = Buffer.allocUnsafe(TUS_CHUNK_SIZE);
      await this.uploadTus(path, size, async (offset, length) => {
        const bytes = await digest.read(file, chunk, length, offset);
        if (offset + length === size) digest.assertMatches(size);
        return bytes;
      }, mime, upsert);
    } finally {
      await file.close();
    }
  }

  async uploadExclusive(path: string, data: Buffer | Uint8Array, contentType?: string): Promise<void> {
    this.assertSafePrimitivePath(path);
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    if (buf.byteLength >= TUS_THRESHOLD) {
      await this.uploadTus(path, buf.byteLength, async (offset, length) => buf.subarray(offset, offset + length), contentType, false);
    } else {
      await this.uploadStandard(path, buf, contentType, false);
    }
  }

  /** Standard single-request upload for files < 100 MB */
  private async uploadStandard(path: string, data: Buffer, mime?: string, upsert = true): Promise<void> {
    const targetUrl = this.assertSafeObjectPath(path);
    const res = await this.fetchImpl(targetUrl, {
      method: 'POST',
      headers: {
        ...this.headers(),
        'Content-Type': mime || 'application/octet-stream',
        'x-upsert': upsert ? 'true' : 'false',
      },
      body: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) as BodyInit,
    });
    if (!res.ok) {
      const body = await res.text();
      if (!upsert && isSupabaseConflict(res.status, body)) {
        throw new StorageAlreadyExistsError(path, body || undefined);
      }
      throw new Error(`Supabase upload failed: ${res.status} ${body}`);
    }
  }

  /**
   * TUS resumable upload for files >= 100 MB.
   * Sends in 6 MB chunks with retry + exponential backoff; `readChunk` supplies
   * each chunk's bytes, from memory or from disk.
   */
  private async uploadTus(
    path: string,
    size: number,
    readChunk: (offset: number, length: number) => Promise<Buffer>,
    mime?: string,
    upsert = true,
  ): Promise<void> {
    const tusUrl = `${this.projectUrl}/storage/v1/upload/resumable`;
    const objectName = `${this.bucket}/${path}`;

    // Step 1: Create the upload session
    const createRes = await this.fetchImpl(tusUrl, {
      method: 'POST',
      redirect: 'error',
      headers: {
        ...this.headers(),
        'Tus-Resumable': '1.0.0',
        'Upload-Length': String(size),
        'Upload-Metadata': [
          `bucketName ${btoa(this.bucket)}`,
          `objectName ${btoa(path)}`,
          `contentType ${btoa(mime || 'application/octet-stream')}`,
        ].join(','),
        'x-upsert': upsert ? 'true' : 'false',
      },
    });

    if (!createRes.ok) {
      const body = await createRes.text();
      if (!upsert && isSupabaseConflict(createRes.status, body)) {
        throw new StorageAlreadyExistsError(path, body || undefined);
      }
      throw new Error(`TUS create failed: ${createRes.status} ${body}`);
    }

    const rawLocation = createRes.headers.get('Location');
    if (!rawLocation) throw new Error('TUS create did not return Location header');
    const uploadUrl = this.resolveSameOriginTusLocation(rawLocation, tusUrl);

    // Step 2: Upload chunks
    let offset = 0;
    let held: { start: number; bytes: Buffer } | null = null;
    while (offset < size) {
      let attempt = 0;
      const maxAttempts = 3;
      while (attempt < maxAttempts) {
        try {
          // On retry, check server's actual offset (TUS spec requirement)
          if (attempt > 0) {
            const headRes = await this.fetchImpl(uploadUrl, {
              method: 'HEAD',
              redirect: 'error',
              headers: { ...this.headers(), 'Tus-Resumable': '1.0.0' },
            });
            if (headRes.ok) {
              const serverOffset = headRes.headers.get('Upload-Offset');
              if (serverOffset) offset = parseInt(serverOffset, 10);
            }
          }

          const end = Math.min(offset + TUS_CHUNK_SIZE, size);
          if (held && offset < held.start) throw new Error(`TUS server offset ${offset} is behind acknowledged offset ${held.start}`);
          const heldEnd = held ? held.start + held.bytes.length : 0;
          let chunk: Buffer;
          if (held && offset < heldEnd) {
            const tail = Buffer.from(held.bytes.subarray(offset - held.start, Math.min(heldEnd, end) - held.start));
            chunk = end > heldEnd ? Buffer.concat([tail, await readChunk(heldEnd, end - heldEnd)]) : tail;
          } else {
            chunk = await readChunk(offset, end - offset);
          }
          held = { start: offset, bytes: chunk };

          const patchRes = await this.fetchImpl(uploadUrl, {
            method: 'PATCH',
            redirect: 'error',
            headers: {
              ...this.headers(),
              'Tus-Resumable': '1.0.0',
              'Upload-Offset': String(offset),
              'Content-Type': 'application/offset+octet-stream',
              'Content-Length': String(chunk.length),
            },
            body: new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength) as BodyInit,
          });

          if (!patchRes.ok) {
            const body = await patchRes.text();
            if (!upsert && isSupabaseTusPatchDuplicate(patchRes.status, body)) {
              throw new StorageAlreadyExistsError(path, body || undefined);
            }
            throw new Error(`TUS PATCH failed: ${patchRes.status} ${body}`);
          }

          const newOffset = patchRes.headers.get('Upload-Offset');
          offset = newOffset ? parseInt(newOffset, 10) : end;
          break; // Success, move to next chunk
        } catch (err) {
          if (isStorageAlreadyExistsError(err)) throw err;
          attempt++;
          if (attempt >= maxAttempts) throw err;
          // Exponential backoff: 1s, 2s, 4s
          await new Promise(r => setTimeout(r, 1000 * Math.pow(2, attempt - 1)));
        }
      }
    }
  }

  async download(path: string): Promise<Buffer> {
    const targetUrl = this.assertSafeObjectPath(path);
    const res = await this.fetchImpl(targetUrl, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`Supabase download failed: ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async hashObject(path: string): Promise<{ size: number; sha256: string }> {
    const targetUrl = this.assertSafeObjectPath(path);
    const res = await this.fetchImpl(targetUrl, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`Supabase download failed: ${res.status}`);
    const hash = createHash('sha256');
    let size = 0;
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            hash.update(value);
            size += value.byteLength;
          }
        }
      } finally {
        reader.releaseLock();
      }
      return { size, sha256: hash.digest('hex') };
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    hash.update(bytes);
    return { size: bytes.length, sha256: hash.digest('hex') };
  }

  async downloadBounded(path: string, maxBytes: number): Promise<Buffer> {
    validateMaxBytes(maxBytes);
    this.assertSafePrimitivePath(path);
    const ac = new AbortController();
    const res = await this.fetchImpl(this.url(path), {
      headers: this.headers(),
      signal: ac.signal,
    });
    if (!res.ok) {
      await abortStreamBody(res.body, () => ac.abort());
      throw new Error(`Supabase download failed: ${res.status}`);
    }
    const contentLengthHeader = res.headers.get('content-length');
    if (contentLengthHeader !== null) {
      const contentLength = Number(contentLengthHeader);
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await abortStreamBody(res.body, () => ac.abort());
        throw new StorageObjectTooLargeError(path, maxBytes, contentLength);
      }
    }
    return readBoundedStream(res.body, path, maxBytes, () => ac.abort());
  }

  async delete(path: string): Promise<void> {
    const res = await this.fetchImpl(`${this.projectUrl}/storage/v1/object/${this.bucket}`, {
      method: 'DELETE',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefixes: [path] }),
    });
    if (!res.ok && res.status !== 404) throw new Error(`Supabase delete failed: ${res.status}`);
  }

  async exists(path: string): Promise<boolean> {
    const targetUrl = this.assertSafeObjectPath(path);
    const res = await this.fetchImpl(targetUrl, {
      method: 'HEAD',
      headers: this.headers(),
    });
    if (res.ok) return true;
    if (res.status === 404 || res.status === 400) return false;
    throw new Error(`Supabase exists check failed: ${res.status}`);
  }

  async list(prefix: string): Promise<string[]> {
    const res = await this.fetchImpl(`${this.projectUrl}/storage/v1/object/list/${this.bucket}`, {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefix, limit: 1000 }),
    });
    if (!res.ok) throw new Error(`Supabase list failed: ${res.status}`);
    const items = await res.json() as { name: string }[];
    return items.map(i => `${prefix}/${i.name}`);
  }

  async listWithMeta(prefix: string, { maxPages = Infinity }: { maxPages?: number } = {}): Promise<StorageObjectMeta[]> {
    const rootPrefix = prefix.replace(/\/+$/, '');
    const results: StorageObjectMeta[] = [];
    const queue: string[] = [rootPrefix];
    const visited = new Set<string>();
    let pages = 0;

    while (queue.length > 0) {
      const currentPrefix = queue.shift()!;
      if (visited.has(currentPrefix)) continue;
      visited.add(currentPrefix);

      let offset = 0;
      const seenFolderNames = new Set<string>();
      const seenFileNames = new Set<string>();
      while (true) {
        if (++pages > maxPages) throw new Error(`Supabase listWithMeta passed its limit of ${maxPages} pages for prefix: ${prefix}`);
        const res = await this.fetchImpl(`${this.projectUrl}/storage/v1/object/list/${this.bucket}`, {
          method: 'POST',
          headers: { ...this.headers(), 'Content-Type': 'application/json' },
          body: JSON.stringify({
            prefix: currentPrefix,
            limit: SUPABASE_LIST_PAGE_SIZE,
            offset,
            sortBy: { column: 'name', order: 'asc' },
          }),
        });
        if (!res.ok) throw new Error(`Supabase listWithMeta failed: ${res.status}`);
        const items = await res.json() as SupabaseListItem[];
        if (!Array.isArray(items)) {
          throw new Error(`Supabase listWithMeta returned unexpected non-array response for prefix: ${currentPrefix}`);
        }
        if (items.length === 0) break;

        let addedInPage = 0;
        for (const item of items) {
          const cleanName = typeof item?.name === 'string' ? item.name.replace(/\/+$/, '') : '';
          if (!cleanName) continue;
          const isFolder = item.id == null && item.metadata == null;
          const seenSet = isFolder ? seenFolderNames : seenFileNames;
          if (seenSet.has(cleanName)) continue;
          seenSet.add(cleanName);
          addedInPage++;
          const fullKey = currentPrefix ? `${currentPrefix}/${cleanName}` : cleanName;
          if (isFolder) {
            if (!visited.has(fullKey)) queue.push(fullKey);
          } else {
            const size = typeof item.metadata?.size === 'number' ? item.metadata.size : undefined;
            const tsRaw = item.updated_at ?? item.created_at ?? undefined;
            const parsedTs = tsRaw ? Date.parse(tsRaw) : NaN;
            const lastModifiedMs = Number.isFinite(parsedTs) ? parsedTs : undefined;
            results.push({
              key: fullKey,
              ...(size !== undefined ? { size } : {}),
              ...(lastModifiedMs !== undefined ? { lastModifiedMs } : {}),
            });
          }
        }
        if (items.length < SUPABASE_LIST_PAGE_SIZE) break;
        if (addedInPage === 0) {
          throw new Error(`Supabase listWithMeta pagination loop at prefix: ${currentPrefix}`);
        }
        offset += items.length;
      }
    }

    results.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return results;
  }

  /** Generate a signed URL with 1-hour expiry for private bucket access */
  async getSignedUrl(path: string, expiresIn: number = SIGNED_URL_EXPIRY): Promise<string> {
    const signUrl = this.buildSafeObjectUrl('object/sign', path);
    const res = await this.fetchImpl(signUrl, {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiresIn }),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Supabase signed URL failed: ${res.status} ${body}`);
    }
    const result = await res.json() as { signedURL: string };
    // Supabase returns `signedURL` relative to the Storage API root, e.g.
    // "/object/sign/<bucket>/<path>?token=...". Prepend projectUrl + "/storage/v1"
    // (not just projectUrl) or the link 404s. Tolerate an already-absolute URL or a
    // value that already carries the /storage/v1 prefix.
    const signed = result.signedURL;
    if (/^https?:\/\//.test(signed)) return signed;
    if (signed.startsWith('/storage/v1')) return `${this.projectUrl}${signed}`;
    return `${this.projectUrl}/storage/v1${signed.startsWith('/') ? '' : '/'}${signed}`;
  }

  async getUrl(path: string): Promise<string> {
    // Try signed URL first (works for private buckets)
    try {
      return await this.getSignedUrl(path);
    } catch {
      // Fall back to public URL
      return this.buildSafeObjectUrl('object/public', path);
    }
  }
}
