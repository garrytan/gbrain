/**
 * Atomic, race-free cold citation reopening (D2 / D4 / D5 / Eng F4).
 *
 * - Validates strict `cit:v1:` syntax first (exit 2 on malformed ID).
 * - Resolves `pin_records` from `catalog.sqlite` opened READONLY (no SQLITE_BUSY write locks
 *   on concurrent `library_cite` calls) and verifies `observed_disconnect_epoch === expectedDisconnectEpoch`.
 * - On cache miss: executes ONE conditional `downloadRange` (`Range`, `IfMatch`, `VersionId`)
 *   requiring HTTP 206 + exact Content-Range, decompressing only the pinned gzip/BGZF frame
 *   in RAM with bounded ratio+size caps, and verifies `sha256(slice) === pin.slice_sha256`.
 * - Enforces `assertStillAuthorized()` BEFORE writing any bytes to the local slice cache,
 *   coordinating cache writes under `withLibraryFileLock` so concurrent `disconnect` never
 *   leaves orphaned plaintext excerpts on disk.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { opError } from '../core/ops/contract.ts';
import {
  StorageObjectTooLargeError,
  StoragePreconditionFailedError,
  StorageRangeNotSupportedError,
} from '../core/storage.ts';
import { parseCitationId } from '../core/libraries/citation-id.ts';
import { fenceLibraryExcerpt } from '../core/libraries/envelope.ts';
import { sanitizeLibraryMetaField, sanitizeNullableLibraryMeta } from '../core/libraries/render.ts';
import { decompressSingleGzipFrame, isGzipBuffer, scanGzipMemberFrames } from '../core/libraries/adapters/gzip-frames.ts';
import type { ReadOnlyLibraryStorage } from '../core/libraries/storage-ro.ts';
import type { LibrarySnapshotStatus } from '../core/libraries/types.ts';
import type { AsyncLibraryAdapter } from './adapter-ipc.ts';
import {
  DEFAULT_LIBRARY_CACHE_MAX_BYTES,
  readCachedSlice,
  writeCachedSlice,
} from './cache.ts';
import { catalogPath, lookupPinByCitationId, openLibraryCatalog, readCatalogState } from './catalog.ts';
import { resolveLibraryDir, withLibraryFileLock } from './fs-guard.ts';

export const DEFAULT_REOPEN_MAX_BYTES = 64 * 1024;
export const DEFAULT_REOPEN_STREAM_MAX_BYTES = 4 * 1024 * 1024;

export interface ReopenCitationResult {
  citation_id: string;
  library_slug: string;
  snapshot_id: string;
  snapshot_status: LibrarySnapshotStatus;
  verified: true;
  from_cache: boolean;
  bytes_fetched: number;
  title: string;
  doc_date: string | null;
  evidence_group: string;
  evidence_group_label: string;
  ocr_status: string;
  ocr_engine: string | null;
  ocr_confidence: number | null;
  scan_ref: string | null;
  revision_id: string | null;
  revision_timestamp: string | null;
  section_path: string | null;
  timestamp_start: string | null;
  timestamp_end: string | null;
  locator_canonical: string;
  excerpt: string;
  quoted: 'library';
}

function mapReopenStorageError(err: unknown, objectKey: string): never {
  if (err instanceof StoragePreconditionFailedError) {
    throw opError(
      'citation_snapshot_drifted',
      `Upstream object "${objectKey}" changed or vanished since indexing (${err.message}).`,
      'Run a scoped query to obtain a fresh citation for the current snapshot.',
    );
  }
  if (err instanceof StorageRangeNotSupportedError) {
    throw opError(
      'library_range_not_supported',
      `Storage backend refused bounded HTTP 206 Range read for "${objectKey}": ${err.message}`,
      'Verify the storage endpoint supports RFC 7233 Range requests.',
    );
  }
  if (err instanceof StorageObjectTooLargeError) {
    throw opError(
      'library_slice_too_large',
      `Pinned slice for "${objectKey}" exceeded configured reopen byte cap (${err.message}).`,
      'Raise libraries.reopen_max_bytes or libraries.reopen_stream_max_bytes if legitimate.',
    );
  }
  throw err;
}

export async function reopenLibraryCitation(input: {
  gbrainHome: string;
  libraryId: string;
  citationId: string;
  storage: ReadOnlyLibraryStorage;
  adapter?: AsyncLibraryAdapter | null;
  expectedDisconnectEpoch?: number;
  maxRangeBytes?: number;
  maxStreamBytes?: number;
  cacheMaxBytes?: number;
  /** Pre-delivery live revocation re-check hook (D3 Layer 2). */
  assertStillAuthorized?: () => Promise<void>;
}): Promise<ReopenCitationResult> {
  const parsed = parseCitationId(input.citationId);
  if (!parsed) {
    throw opError(
      'invalid_params',
      `Malformed citation ID: "${input.citationId}" (expected cit:v1:<library_slug>:<object_sha256_16>:<adapter_id>:<doc_key>#<locator>).`,
      'Pass a valid cit:v1 citation ID returned by a library search.',
    );
  }

  const libDir = resolveLibraryDir(input.gbrainHome, input.libraryId);
  let state;
  let pin;
  let cachedBytes: Buffer | null = null;
  const maxRangeBytes = input.maxRangeBytes ?? DEFAULT_REOPEN_MAX_BYTES;
  const maxStreamBytes = input.maxStreamBytes ?? DEFAULT_REOPEN_STREAM_MAX_BYTES;
  let cacheKey = '';

  let roCatalogDb;
  try {
    roCatalogDb = openLibraryCatalog(libDir, { readonly: true });
  } catch {
    throw opError('library_citation_not_found', 'No authorized reference library citation matched that ID.', 'Run library_list or repeat your search.');
  }

  try {
    state = readCatalogState(roCatalogDb);
    if (
      state.library_id !== input.libraryId
      || !state.active_snapshot_id
      || (input.expectedDisconnectEpoch !== undefined
        && state.observed_disconnect_epoch !== input.expectedDisconnectEpoch)
    ) {
      throw opError('library_citation_not_found', 'No authorized reference library citation matched that ID.', 'Run library_list or repeat your search.');
    }
    pin = lookupPinByCitationId(roCatalogDb, input.citationId);
    if (!pin) {
      throw opError('library_citation_not_found', 'No authorized reference library citation matched that ID.', 'Run library_list or repeat your search.');
    }
    cacheKey = `${pin.library_slug}:${pin.object_sha256}:${pin.locator_canonical}`;
    cachedBytes = readCachedSlice(libDir, null, cacheKey, pin.slice_sha256);
  } finally {
    roCatalogDb.close();
  }

  const snapshotStatus: LibrarySnapshotStatus =
    state.active_snapshot_id === pin.snapshot_id ? 'active' : 'pinned_historical';

  let sliceBytes = cachedBytes;
  const fromCache = sliceBytes !== null;
  let bytesFetched = 0;

  if (!sliceBytes) {
    const loc = parsed.locator;
    try {
      if (loc.mode === 'raw_bytes') {
        const range = await input.storage.downloadRange(
          pin.object_key,
          pin.frame_start,
          pin.frame_end,
          maxRangeBytes,
          {
            ...(pin.etag ? { ifMatch: pin.etag } : {}),
            ...(pin.version_id ? { versionId: pin.version_id } : {}),
          },
        );
        if (range.totalSize !== pin.object_size) {
          throw opError(
            'citation_snapshot_drifted',
            `Object "${pin.object_key}" size changed (pinned=${pin.object_size}, live=${range.totalSize}).`,
            'Run a scoped query to obtain a fresh citation for the current snapshot.',
          );
        }
        sliceBytes = range.data;
        bytesFetched = range.data.byteLength;
      } else if (loc.mode === 'frame_bytes') {
        const range = await input.storage.downloadRange(
          pin.object_key,
          pin.frame_start,
          pin.frame_end,
          maxRangeBytes,
          {
            ...(pin.etag ? { ifMatch: pin.etag } : {}),
            ...(pin.version_id ? { versionId: pin.version_id } : {}),
          },
        );
        if (range.totalSize !== pin.object_size) {
          throw opError(
            'citation_snapshot_drifted',
            `Framed object "${pin.object_key}" size changed (pinned=${pin.object_size}, live=${range.totalSize}).`,
            'Run a scoped query to obtain a fresh citation for the current snapshot.',
          );
        }
        bytesFetched = range.data.byteLength;
        let decompressed: Buffer;
        try {
          const maxFrameUncompressed = Math.min(maxRangeBytes * 100, Math.max(maxStreamBytes, 4 * 1024 * 1024));
          decompressed = decompressSingleGzipFrame(range.data, {
            maxRatio: 100,
            maxTotalUncompressedBytes: maxFrameUncompressed,
          });
        } catch (err) {
          throw opError(
            'citation_snapshot_drifted',
            `Failed to decompress pinned frame for "${pin.object_key}": ${(err as Error).message}`,
            'Run a scoped query to obtain a fresh citation.',
          );
        }
        if (pin.inner_end >= decompressed.byteLength) {
          throw opError(
            'citation_snapshot_drifted',
            `Pinned inner slice [${pin.inner_start}..${pin.inner_end}] out of bounds for decompressed frame (${decompressed.byteLength} bytes).`,
            'Run a scoped query to obtain a fresh citation.',
          );
        }
        sliceBytes = decompressed.subarray(pin.inner_start, pin.inner_end + 1);
      } else {
        const bounded = await input.storage.downloadBounded(pin.object_key, maxStreamBytes);
        bytesFetched = bounded.byteLength;
        let payload = bounded;
        if (isGzipBuffer(bounded)) {
          try {
            const frames = scanGzipMemberFrames(bounded, {
              maxRatio: 100,
              maxTotalUncompressedBytes: maxStreamBytes,
            });
            payload = Buffer.concat(frames.map((f) => f.decompressed));
          } catch (err) {
            throw opError(
              'citation_snapshot_drifted',
              `Failed to decompress pinned stream for "${pin.object_key}": ${(err as Error).message}`,
              'Run a scoped query to obtain a fresh citation.',
            );
          }
        }
        if (pin.inner_end >= payload.byteLength) {
          throw opError('citation_snapshot_drifted', 'Pinned stream slice out of bounds.', 'Run a scoped query to obtain a fresh citation.');
        }
        sliceBytes = payload.subarray(pin.inner_start, pin.inner_end + 1);
      }
    } catch (err) {
      mapReopenStorageError(err, pin.object_key);
    }

    // Mandatory cryptographic slice digest verification BEFORE caching or serving!
    const actualSha = createHash('sha256').update(sliceBytes).digest('hex');
    if (actualSha !== pin.slice_sha256) {
      throw opError(
        'citation_snapshot_drifted',
        `Slice SHA-256 mismatch for citation ${input.citationId} (pinned=${pin.slice_sha256.slice(0, 12)}, live=${actualSha.slice(0, 12)}).`,
        'Run a scoped query to obtain a fresh citation for the current snapshot.',
      );
    }
  }

  // Extract clean human text via adapter if available
  let extractedText: string;
  if (input.adapter?.extractSlice) {
    extractedText = await input.adapter.extractSlice(sliceBytes, parsed.locator);
  } else {
    extractedText = sliceBytes.toString('utf8').trim();
  }

  // D3 Layer 2: Pre-delivery revocation check BEFORE writing any slice cache or returning evidence!
  if (input.assertStillAuthorized) {
    await input.assertStillAuthorized();
  }

  // Best-effort locked cache write AFTER live authorization succeeded (never leaves residue after
  // concurrent disconnect and never fails a verified reopen on SQLITE_BUSY cache bookkeeping).
  if (!fromCache && existsSync(catalogPath(libDir))) {
    const bytesToCache = sliceBytes;
    await withLibraryFileLock(libDir, async () => {
      if (!existsSync(catalogPath(libDir))) return;
      if (input.assertStillAuthorized) {
        await input.assertStillAuthorized();
      }
      const rwDb = openLibraryCatalog(libDir);
      try {
        const freshState = readCatalogState(rwDb);
        if (
          freshState.library_id !== input.libraryId
          || !freshState.active_snapshot_id
          || (input.expectedDisconnectEpoch !== undefined
            && freshState.observed_disconnect_epoch !== input.expectedDisconnectEpoch)
        ) {
          return;
        }
        writeCachedSlice(libDir, rwDb, cacheKey, bytesToCache, input.cacheMaxBytes ?? DEFAULT_LIBRARY_CACHE_MAX_BYTES);
      } finally {
        rwDb.close();
      }
    }, { timeoutMs: 0 }).catch(() => { // silent-read-ok: best-effort local excerpt cache write after verified reopen
    });
  }

  const fenced = fenceLibraryExcerpt({
    librarySlug: pin.library_slug,
    citationId: pin.citation_id,
    text: extractedText,
  });

  return {
    citation_id: pin.citation_id,
    library_slug: pin.library_slug,
    snapshot_id: pin.snapshot_id,
    snapshot_status: snapshotStatus,
    verified: true,
    from_cache: fromCache,
    bytes_fetched: bytesFetched,
    title: sanitizeLibraryMetaField(pin.title) || 'Untitled',
    doc_date: sanitizeNullableLibraryMeta(pin.doc_date),
    evidence_group: sanitizeLibraryMetaField(pin.evidence_group) || 'reference',
    evidence_group_label: sanitizeLibraryMetaField(pin.evidence_group_label) || 'Reference',
    ocr_status: pin.ocr_status,
    ocr_engine: sanitizeNullableLibraryMeta(pin.ocr_engine),
    ocr_confidence: pin.ocr_confidence,
    scan_ref: sanitizeNullableLibraryMeta(pin.scan_ref),
    revision_id: sanitizeNullableLibraryMeta(pin.revision_id),
    revision_timestamp: sanitizeNullableLibraryMeta(pin.revision_timestamp),
    section_path: sanitizeNullableLibraryMeta(pin.section_path),
    timestamp_start: sanitizeNullableLibraryMeta(pin.timestamp_start),
    timestamp_end: sanitizeNullableLibraryMeta(pin.timestamp_end),
    locator_canonical: pin.locator_canonical,
    excerpt: fenced,
    quoted: 'library',
  };
}
