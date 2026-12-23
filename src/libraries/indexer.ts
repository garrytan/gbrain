/**
 * DBA-free Library Inspector (D1) & Crash-Safe Fragment/Frame Indexer (D1 / Clarification #1).
 *
 * Key guarantees:
 * - `inspectLibraryTarget` shows all 4 D1 preview sections (contents/formats, sample parsed
 *   records & preview cit:v1 IDs, coverage/gaps/incomplete OCR/uncertain items, storage/time/
 *   request/egress estimates with explicit 'unknown' for unmeasurable billing + resume multiplier).
 * - `indexLibrary` supports:
 *   1. In-bucket `library.manifest.json`, local `--manifest <path>`, or manifest-free streaming
 *      (single-pass content SHA-256 + synthesized manifest saved in catalog.sqlite).
 *   2. Unchanged-rerun no-op (compares manifest/etag/(size,mtimeNs,ino) -> 0 objects indexed, 0 bytes read).
 *   3. Framed Range resume (`raw`, `bgzf`, `gzip_members`, `bz2_multistream`) resuming from last
 *      committed frame boundary with 0 repeated egress.
 *   4. Nonseekable `stream_unframed` prefix-verified replay (verifies `prefix_sha256` per committed
 *      fragment; detects upstream mutation fail-closed with `library_stream_prefix_mismatch` exit 3).
 *   5. Hard circuit breakers (`maxEgressBytes`, `maxRequests`, `maxUncompressedBytes`, `maxIndexBytes`,
 *      gzip-bomb ratio 100:1) halting cleanly with exit 11 (switching to ask_user exit 3 after 3 failures).
 *   6. Test-only fault-injection seam (`midFragment`, `beforeFragmentCommit`, `afterFragmentCommit`)
 *      proving 0 duplicates, 0 orphans, and 0 partial publication across crashes.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { clearLibraryCache } from './cache.ts';
import { opError } from '../core/ops/contract.ts';
import { StorageObjectTooLargeError, type StorageObjectMeta } from '../core/storage.ts';
import { buildCitationId, formatLocatorCanonical } from '../core/libraries/citation-id.ts';
import {
  computeManifestSha256,
  computeSnapshotId,
  inferObjectFraming,
  synthesizeManifestFromObjects,
  validateLibraryManifest,
} from '../core/libraries/manifest.ts';
import type { ReadOnlyLibraryStorage } from '../core/libraries/storage-ro.ts';
import { isGzipBuffer, scanGzipMemberFrames } from '../core/libraries/adapters/gzip-frames.ts';
import { BUILTIN_LIBRARY_ADAPTERS } from '../core/libraries/adapters/builtin.ts';
import type {
  LibraryDocumentInput,
  LibraryManifest,
  LibraryManifestObject,
  LibraryObjectFraming,
  LibraryRecord,
} from '../core/libraries/types.ts';
import type { AsyncLibraryAdapter } from './adapter-ipc.ts';
import { wrapBuiltinAdapter } from './adapter-ipc.ts';
import {
  catalogPath,
  incrementCatalogInterrupts,
  openLibraryCatalog,
  pruneOldSnapshotFiles,
  publishSnapshotInCatalog,
  readCatalogManifest,
  readCatalogState,
  snapshotDbPath,
  stagingDbPath,
} from './catalog.ts';
import { ensurePrivateLibraryDir, withLibraryFileLock } from './fs-guard.ts';
import {
  commitStagingFragment,
  extractPinRecordsFromStaging,
  finalizeAndPublishStagingDb,
  FRAGMENT_POLICY_VERSION,
  openStagingSnapshotDb,
  writeCoverageLedger,
} from './staging-index.ts';

export const DEFAULT_MAX_EGRESS_BYTES = 512 * 1024 * 1024;
export const DEFAULT_MAX_REQUESTS = 5_000;
export const DEFAULT_MAX_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024;
export const DEFAULT_MAX_INDEX_BYTES = 1024 * 1024 * 1024;
const DEFAULT_FRAGMENT_DOCS = 2;

export interface InspectLibraryResult {
  schema_version: 1;
  contents: {
    object_count: number;
    total_bytes: number;
    has_manifest: boolean;
    recognized_adapter: { id: string; version: string; confidence: number; framing: LibraryObjectFraming } | null;
    unrecognized_files: string[];
  };
  samples: Array<{
    object_key: string;
    title: string;
    doc_date: string | null;
    evidence_group_label: string;
    citation_id: string;
    excerpt_preview: string;
  }>;
  coverage: {
    inventory_complete: boolean | 'unknown';
    date_bounds: { min_date: string; max_date: string } | null;
    known_missing_issues: number;
    incomplete_ocr_issues: number;
    uncertain_items: number;
    note: string;
  };
  estimates: {
    estimated_index_disk_bytes: number;
    estimated_processing_seconds: number;
    estimated_requests: number;
    estimated_egress_bytes: number;
    nonseekable_resume_egress_note: string;
    provider_egress_cost_usd: 'unknown';
    compressed_expansion_ratio: number | 'unknown';
  };
}

export async function inspectLibraryTarget(input: {
  storage: ReadOnlyLibraryStorage;
  adapters?: readonly AsyncLibraryAdapter[];
  localManifestPath?: string | null;
  sampleLimit?: number;
  librarySlugHint?: string;
}): Promise<InspectLibraryResult> {
  const sampleLimit = Math.max(0, Math.min(20, input.sampleLimit ?? 3));
  const allEntries = await input.storage.listWithMeta('');
  const dataEntries = allEntries.filter((e) => e.key !== 'library.manifest.json');
  const hasInBucketManifest = allEntries.some((e) => e.key === 'library.manifest.json');

  let manifest: LibraryManifest | null = null;
  if (input.localManifestPath) {
    if (!existsSync(input.localManifestPath)) {
      throw opError(
        'invalid_params',
        `Explicit library manifest file not found: ${input.localManifestPath}`,
        'Check the --manifest path or omit --manifest to inspect in-bucket or manifest-free archives.',
      );
    }
    manifest = validateLibraryManifest(JSON.parse(readFileSync(input.localManifestPath, 'utf8')));
  } else if (hasInBucketManifest) {
    const raw = await input.storage.downloadBounded('library.manifest.json', 8 * 1024 * 1024);
    manifest = validateLibraryManifest(JSON.parse(raw.toString('utf8')));
  }

  const adapters: AsyncLibraryAdapter[] = [
    ...(input.adapters ?? []),
    ...BUILTIN_LIBRARY_ADAPTERS.map(wrapBuiltinAdapter),
  ];

  // Download small sample bytes from first 2 data objects for format detection + sample preview
  const sampleContents: Record<string, Buffer> = {};
  for (const entry of dataEntries.slice(0, 2)) {
    try {
      sampleContents[entry.key] = await input.storage.downloadBounded(entry.key, 2 * 1024 * 1024);
    } catch {
      // Skip oversized sample object; rely on key/manifest detection
    }
  }

  let bestAdapter: AsyncLibraryAdapter | null = null;
  let bestConfidence = 0;
  let bestFraming: LibraryObjectFraming = 'raw';

  if (manifest) {
    bestAdapter = adapters.find((a) => a.id === manifest!.adapter_id) ?? null;
    bestConfidence = bestAdapter ? 1 : 0;
    bestFraming = manifest.objects[0]?.framing ?? 'raw';
  } else {
    const keys = dataEntries.map((e) => e.key);
    for (const adapter of adapters) {
      const det = await adapter.detect({ keys, sampleContents });
      if (det.matched && det.confidence > bestConfidence) {
        bestAdapter = adapter;
        bestConfidence = det.confidence;
        bestFraming = det.framing;
      }
    }
  }

  const samples: InspectLibraryResult['samples'] = [];
  const slugForPreview = manifest?.library_slug ?? input.librarySlugHint ?? 'preview-library';
  if (bestAdapter && sampleLimit > 0) {
    for (const [key, buf] of Object.entries(sampleContents)) {
      if (samples.length >= sampleLimit) break;
      try {
        const sha = createHash('sha256').update(buf).digest('hex');
        const framing = manifest?.objects.find((o) => o.key === key)?.framing ?? inferObjectFraming(key);
        const docs = await bestAdapter.parseObject({
          librarySlug: slugForPreview,
          objectKey: key,
          objectSha256: sha,
          framing,
          bytes: buf,
          provenanceDefaults: manifest?.provenance_defaults,
        });
        for (const d of docs) {
          if (samples.length >= sampleLimit) break;
          samples.push({
            object_key: key,
            title: d.title,
            doc_date: d.doc_date ?? null,
            evidence_group_label: d.evidence_group_label,
            citation_id: buildCitationId({
              librarySlug: slugForPreview,
              objectSha256: sha,
              adapterId: bestAdapter.id,
              docCanonicalKey: d.doc_canonical_key,
              locator: d.locator,
            }),
            excerpt_preview: d.body.slice(0, 180),
          });
        }
      } catch {
        // Unparseable sample is listed below
      }
    }
  }

  const totalBytes = dataEntries.reduce((sum, e) => sum + (e.size ?? 0), 0);
  const hasCompressed = dataEntries.some((e) => /\.(?:gz|bgzf|bgz|bz2)$/i.test(e.key));
  const hasUnframedStream = manifest?.objects.some((o) => o.framing === 'stream_unframed') ?? false;
  // External-content FTS5 stores documents_text + FTS5 inverted index (~2.4x uncompressed text size)
  const estimatedExpansion = hasCompressed ? 3.5 : 1;
  const estimatedIndexDiskBytes = Math.max(65_536, Math.round(totalBytes * estimatedExpansion * 2.4));
  const unrecognizedFiles = manifest
    ? dataEntries.filter((e) => !manifest!.objects.some((o) => o.key === e.key)).map((e) => e.key)
    : (bestAdapter ? [] : dataEntries.map((e) => e.key));

  return {
    schema_version: 1,
    contents: {
      object_count: dataEntries.length,
      total_bytes: totalBytes,
      has_manifest: manifest !== null,
      recognized_adapter: bestAdapter
        ? { id: bestAdapter.id, version: bestAdapter.version, confidence: bestConfidence, framing: bestFraming }
        : null,
      unrecognized_files: unrecognizedFiles,
    },
    samples,
    coverage: manifest
      ? {
          inventory_complete: manifest.coverage_declarations.inventory_complete,
          date_bounds: manifest.coverage_declarations.date_bounds ?? null,
          known_missing_issues: manifest.coverage_declarations.known_missing_issues?.length ?? 0,
          incomplete_ocr_issues: manifest.coverage_declarations.incomplete_ocr_issues?.length ?? 0,
          uncertain_items: manifest.coverage_declarations.uncertain_items?.length ?? 0,
          note: manifest.coverage_declarations.coverage_note ?? 'Manifest coverage declarations loaded.',
        }
      : {
          inventory_complete: 'unknown',
          date_bounds: null,
          known_missing_issues: 0,
          incomplete_ocr_issues: 0,
          uncertain_items: unrecognizedFiles.length,
          note: 'No library.manifest.json present; indexing will synthesize a portable manifest with inventory_complete=false (unknown_inventory outside indexed files).',
        },
    estimates: {
      estimated_index_disk_bytes: estimatedIndexDiskBytes,
      estimated_processing_seconds: Math.max(1, Math.ceil(totalBytes / (4 * 1024 * 1024))),
      estimated_requests: dataEntries.length + 2,
      estimated_egress_bytes: totalBytes,
      nonseekable_resume_egress_note: hasUnframedStream
        ? 'Contains stream_unframed objects: mid-stream crash resume replays from byte 0 (up to (1 + retries)x object size egress).'
        : 'All objects support byte/frame-aligned resume with zero repeated egress for committed frames.',
      provider_egress_cost_usd: 'unknown',
      compressed_expansion_ratio: hasCompressed ? 'unknown' : 1,
    },
  };
}

export interface IndexFaultInjection {
  point: 'midFragment' | 'beforeFragmentCommit' | 'afterFragmentCommit';
  onFragmentSeq: number;
  trigger: () => never;
}

export interface IndexLibraryOptions {
  gbrainHome: string;
  library: LibraryRecord;
  storage: ReadOnlyLibraryStorage;
  adapter: AsyncLibraryAdapter;
  localManifestPath?: string | null;
  dryRun?: boolean;
  rebuild?: boolean;
  dropHistory?: boolean;
  maxEgressBytes?: number;
  maxRequests?: number;
  maxUncompressedBytes?: number;
  maxIndexBytes?: number;
  fragmentSizeDocs?: number;
  /** Re-check live DB attached/disconnect_epoch before each fragment commit & publish. */
  checkStillAttached?: () => Promise<{ attached: boolean; disconnectEpoch: number }>;
  /** Update libraries.active_snapshot_id in DB upon publish. */
  onPublished?: (snapshotId: string, metadataPatch: Record<string, unknown>) => Promise<void>;
  /** Test-only deterministic crash seam for D1 nonseekable recovery verification. */
  faultInjection?: IndexFaultInjection;
}

export interface IndexLibraryResult {
  status: 'indexed' | 'up_to_date' | 'dry_run';
  library_slug: string;
  snapshot_id: string;
  objects_total: number;
  objects_indexed: number;
  documents_indexed: number;
  bytes_read: number;
  requests: number;
  reused_fragments: number;
  pruned_snapshots: string[];
  /** Files of an archive without a manifest in which the adapter found no records, such as a README (at most MAX_FILES_WITHOUT_RECORDS). */
  files_without_records?: string[];
}

async function readStreamChunks(
  stream: ReadableStream<Uint8Array>,
  opts: {
    maxBytes: number;
    onChunk?: (chunk: Uint8Array, totalBytes: number) => void;
  },
): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > opts.maxBytes) {
        await reader.cancel().catch(() => {});
        throw opError(
          'library_index_interrupted',
          `Library egress cap exceeded (${total} > ${opts.maxBytes} bytes).`,
          'Raise --max-egress-bytes or re-run indexing to continue from the last committed checkpoint.',
          { reason: 'egress_cap' },
        );
      }
      chunks.push(Buffer.from(value));
      opts.onChunk?.(value, total);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/**
 * Index or refresh a reference library into an isolated per-snapshot external-content
 * FTS5 SQLite DB, publishing atomically via renameSync + catalog.sqlite pointer flip.
 */

interface StagingObjectRow {
  object_key: string;
  etag: string | null;
  version_id: string | null;
  mtime_ns: string | null;
  ino: string | null;
  content_sha256: string | null;
  state: string;
  committed_fragments: number;
  verified_prefix_bytes: number;
  verified_prefix_sha256: string | null;
  fragment_policy_version: number;
  size_bytes: number;
  framing: LibraryObjectFraming;
}

interface StagingTargetObject {
  key: string;
  expectedSha256?: string;
  expectedSize?: number;
  framing: LibraryObjectFraming;
  /** What this run's listing says about it, for an archive without a manifest. */
  listed?: StorageObjectMeta;
}

/** The manifest schema takes no more uncertain items than this. */
const MAX_FILES_WITHOUT_RECORDS = 500;
const ARCHIVE_FILE_RE = /\.(?:jsonl|ndjson)(?:\.\w+)?$|\.(?:gz|bgzf|bgz|bz2)$/i;
const DETECT_SAMPLE_BYTES = 2 * 1024 * 1024;
/** macOS writes a "._name" file with this header next to each file it copies to another disk. */
const APPLE_DOUBLE_MAGIC = Buffer.from([0x00, 0x05, 0x16, 0x07]);

interface IndexerBudgetState {
  netNewBytes: number;
  totalUncompressed: number;
  objectsIndexed: number;
  docsInserted: number;
  reusedFragments: number;
}

function purgeEpochDriftedLocalArtifacts(
  libDir: string,
  catalogDb: ReturnType<typeof openLibraryCatalog>,
  target: { libraryId: string; disconnectEpoch: number },
): void {
  clearLibraryCache(libDir, catalogDb);
  const snapsDir = join(libDir, 'snapshots');
  if (existsSync(snapsDir)) {
    for (const name of readdirSync(snapsDir)) {
      if (name.includes('.sqlite')) {
        try { unlinkSync(join(snapsDir, name)); } catch {}
      }
    }
  }
  const nowIso = new Date().toISOString();
  const resetTx = catalogDb.transaction(() => {
    catalogDb.run('DELETE FROM pin_records');
    catalogDb.run('DELETE FROM snapshots');
    catalogDb.run(
      `UPDATE catalog_state
          SET library_id = ?,
              active_snapshot_id = NULL,
              observed_disconnect_epoch = ?,
              manifest_sha256 = NULL,
              manifest_json = NULL,
              consecutive_interrupts = 0,
              updated_at = ?
        WHERE id = 1`,
      [target.libraryId, target.disconnectEpoch, nowIso],
    );
  });
  resetTx();
}

function purgeOrphanSnapshotFiles(libDir: string, keepSnapshotId: string): void {
  const snapsDir = join(libDir, 'snapshots');
  if (!existsSync(snapsDir)) return;
  const keepPrefix = `${keepSnapshotId}.sqlite`;
  for (const name of readdirSync(snapsDir)) {
    if (name === keepPrefix || name === `${keepPrefix}-wal` || name === `${keepPrefix}-shm`) continue;
    if (name.includes('.sqlite')) {
      try { unlinkSync(join(snapsDir, name)); } catch {}
    }
  }
}

function checkUnchangedRerun(input: {
  opts: IndexLibraryOptions;
  libDir: string;
  catalogDb: ReturnType<typeof openLibraryCatalog>;
  manifest: LibraryManifest | null;
  dataListed: Array<{ key: string; size?: number; etag?: string; lastModifiedMs?: number }>;
  startEgress: { bytesRead: number; requests: number };
}): IndexLibraryResult | null {
  const { opts, libDir, catalogDb, manifest, dataListed, startEgress } = input;
  const catState = readCatalogState(catalogDb);
  if (
    opts.rebuild
    || opts.dropHistory
    || !catState.active_snapshot_id
    || catState.library_id !== opts.library.library_id
    || catState.observed_disconnect_epoch !== opts.library.disconnect_epoch
    || opts.library.active_snapshot_id !== catState.active_snapshot_id
  ) {
    return null;
  }
  const activeSnapPath = snapshotDbPath(libDir, catState.active_snapshot_id);
  if (!existsSync(activeSnapPath)) return null;

  if (manifest) {
    const candidateSnapId = computeSnapshotId(manifest.objects);
    if (candidateSnapId === catState.active_snapshot_id && computeManifestSha256(manifest) === catState.manifest_sha256) {
      const delta = opts.storage.egressStats();
      return {
        status: 'up_to_date',
        library_slug: opts.library.library_slug,
        snapshot_id: candidateSnapId,
        objects_total: manifest.objects.length,
        objects_indexed: 0,
        documents_indexed: 0,
        bytes_read: delta.bytesRead - startEgress.bytesRead,
        requests: delta.requests - startEgress.requests,
        reused_fragments: 0,
        pruned_snapshots: [],
      };
    }
    return null;
  }

  const prevManifest = readCatalogManifest(catalogDb);
  if (
    prevManifest
    && prevManifest.adapter_id === opts.adapter.id
    && prevManifest.objects.length === dataListed.length
  ) {
    const allMetaMatch = prevManifest.objects.every((mo, idx) => {
      const listed = dataListed[idx];
      if (!listed || listed.key !== mo.key) return false;
      if (listed.size === undefined || listed.size !== mo.size_bytes) return false;
      // Some stores list times in milliseconds and give whole seconds for a single object, so an equal ETag decides.
      if (mo.etag && mo.etag === listed.etag) return true;
      const hasMtimeMatch = Boolean(
        mo.last_modified_ms !== undefined
        && listed.lastModifiedMs !== undefined
        && mo.last_modified_ms === listed.lastModifiedMs,
      );
      if (mo.etag && listed.etag && mo.etag !== listed.etag) return false;
      if (mo.last_modified_ms !== undefined && listed.lastModifiedMs !== undefined && mo.last_modified_ms !== listed.lastModifiedMs) return false;
      return hasMtimeMatch;
    });
    if (allMetaMatch) {
      const delta = opts.storage.egressStats();
      return {
        status: 'up_to_date',
        library_slug: opts.library.library_slug,
        snapshot_id: catState.active_snapshot_id,
        objects_total: dataListed.length,
        objects_indexed: 0,
        documents_indexed: 0,
        bytes_read: delta.bytesRead - startEgress.bytesRead,
        requests: delta.requests - startEgress.requests,
        reused_fragments: 0,
        pruned_snapshots: [],
      };
    }
  }
  return null;
}

function getStagingObjectRow(
  stagingDb: ReturnType<typeof openStagingSnapshotDb>,
  objectKey: string,
): StagingObjectRow | null {
  return stagingDb.query('SELECT * FROM staging_objects WHERE object_key = ?').get(objectKey) as StagingObjectRow | null;
}

function hasStagingObjectIdentityDiverged(
  stObj: StagingObjectRow,
  head: { size: number; etag?: string; versionId?: string; mtimeNs?: string; ino?: string },
): boolean {
  const sizeChanged = stObj.size_bytes !== head.size;
  const etagChanged = Boolean((stObj.etag || head.etag) && stObj.etag !== head.etag);
  const versionChanged = Boolean((stObj.version_id || head.versionId) && stObj.version_id !== head.versionId);
  const mtimeChanged = Boolean((stObj.mtime_ns || head.mtimeNs) && stObj.mtime_ns !== head.mtimeNs);
  const inoChanged = Boolean((stObj.ino || head.ino) && stObj.ino !== head.ino);
  const hasIdentityToken = Boolean(head.etag || head.versionId || (head.mtimeNs && head.ino));
  return sizeChanged || etagChanged || versionChanged || mtimeChanged || inoChanged || !hasIdentityToken;
}

/** Whether this run's listing already shows that an indexed object is unchanged, which saves a request for each one. */
function isUnchangedInListing(stObj: StagingObjectRow, listed: StorageObjectMeta | undefined): listed is StorageObjectMeta & { size: number } {
  if (!listed || listed.size !== stObj.size_bytes) return false;
  if (stObj.etag || listed.etag) return stObj.etag === listed.etag;
  return Boolean(listed.mtimeNs && listed.ino) && stObj.mtime_ns === listed.mtimeNs && stObj.ino === listed.ino;
}

/** Whether the text is a single JSON value over several lines, such as a settings file, and not one record per line. */
function isOneDocument(text: string): boolean {
  if (!text.includes('\n')) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether a file the adapter could not read was only kept beside the archive, such as a README or a .DS_Store.
 * A file named like archive data, one that starts with a record, or one the adapter recognises is damaged instead.
 */
async function isKeptBesideArchive(adapter: AsyncLibraryAdapter, key: string, bytes: Buffer): Promise<boolean> {
  if (bytes.subarray(0, 4).equals(APPLE_DOUBLE_MAGIC)) return true;
  if (ARCHIVE_FILE_RE.test(key) || isGzipBuffer(bytes)) return false;
  const text = bytes.toString('utf8').trim();
  if (text.startsWith('{') && !isOneDocument(text)) return false;
  const sample = bytes.subarray(0, DETECT_SAMPLE_BYTES);
  return !(await adapter.detect({ keys: [key], sampleContents: { [key]: sample } })).matched;
}

/** Files without records, not counting copies of a file whose records are indexed. */
function filesWithoutRecords(stagingDb: ReturnType<typeof openStagingSnapshotDb>): string[] {
  return (stagingDb.query(
    `SELECT object_key FROM staging_objects
      WHERE doc_count = 0 AND content_sha256 NOT IN (SELECT content_sha256 FROM staging_objects WHERE doc_count > 0)
      ORDER BY object_key LIMIT ?`,
  ).all(MAX_FILES_WITHOUT_RECORDS) as Array<{ object_key: string }>).map((r) => r.object_key);
}

function shiftAndGroupStagingDocuments(
  parsedDocs: LibraryDocumentInput[],
  framing: StagingTargetObject['framing'],
  resumeStartByte: number,
  fragDocs: number,
): LibraryDocumentInput[][] {
  const adjustedDocs: LibraryDocumentInput[] = resumeStartByte > 0
    ? parsedDocs.map((d) => {
        const shiftedLoc = d.locator.mode === 'raw_bytes'
          ? { ...d.locator, rawStart: d.locator.rawStart! + resumeStartByte, rawEnd: d.locator.rawEnd! + resumeStartByte }
          : d.locator.mode === 'frame_bytes'
            ? { ...d.locator, frameStart: d.locator.frameStart! + resumeStartByte, frameEnd: d.locator.frameEnd! + resumeStartByte }
            : d.locator;
        return {
          ...d,
          locator: shiftedLoc,
          locator_canonical: formatLocatorCanonical(shiftedLoc),
          frame_start: d.frame_start + resumeStartByte,
          frame_end: d.frame_end + resumeStartByte,
        };
      })
    : parsedDocs;

  // Group docs into frame-aligned batches so multi-document gzip/BGZF frames are NEVER split
  // across fragments (verified_prefix_bytes only advances past frame_end once ALL docs in that frame commit!).
  const batches: LibraryDocumentInput[][] = [];
  const hasFramedDocs = framing === 'gzip_members' || framing === 'bgzf'
    || adjustedDocs.some((d) => d.locator.mode === 'frame_bytes');
  if (hasFramedDocs) {
    const frameGroups: LibraryDocumentInput[][] = [];
    for (const d of adjustedDocs) {
      const prev = frameGroups[frameGroups.length - 1];
      const sameOrOverlappingFrame = Boolean(
        prev && (
          (prev[0]!.frame_start === d.frame_start && prev[0]!.frame_end === d.frame_end)
          || (d.locator.mode === 'frame_bytes' && prev[0]!.locator.mode === 'frame_bytes' && d.frame_start <= prev[prev.length - 1]!.frame_end)
        ),
      );
      if (sameOrOverlappingFrame) {
        prev!.push(d);
      } else {
        frameGroups.push([d]);
      }
    }
    let cur: LibraryDocumentInput[] = [];
    for (const g of frameGroups) {
      if (cur.length > 0 && cur.length + g.length > fragDocs) {
        batches.push(cur);
        cur = [...g];
      } else {
        cur.push(...g);
      }
      if (cur.length >= fragDocs) {
        batches.push(cur);
        cur = [];
      }
    }
    if (cur.length > 0) batches.push(cur);
  } else {
    for (let i = 0; i < adjustedDocs.length; i += fragDocs) {
      batches.push(adjustedDocs.slice(i, i + fragDocs));
    }
  }
  return batches;
}

async function downloadAndValidateObjectBytes(input: {
  storage: IndexLibraryOptions['storage'];
  target: StagingTargetObject;
  head: { size: number; etag?: string; versionId?: string };
  resumeStartByte: number;
  maxEgressBytes: number;
  maxUncompressedBytes: number;
  sPath: string;
  state: IndexerBudgetState;
  checkBreakers: (dbPath: string, netNewBytes: number, totalUncompressed: number, upcomingRequests?: number) => void;
}): Promise<{
  fullBytes: Buffer;
  objSha256: string;
  preScannedFrames: Array<{ frameStart: number; frameEnd: number; decompressed: Buffer }> | undefined;
  remainingUncompressed: number;
}> {
  const { storage, target, head, resumeStartByte, maxEgressBytes, maxUncompressedBytes, sPath, state, checkBreakers } = input;
  checkBreakers(sPath, state.netNewBytes, state.totalUncompressed, 1);
  const remainingEgress = maxEgressBytes - state.netNewBytes;
  if (remainingEgress <= 0) {
    throw opError(
      'library_index_interrupted',
      `Egress cap exhausted before downloading "${target.key}" (${state.netNewBytes} >= ${maxEgressBytes} bytes).`,
      'Re-run indexing to resume from committed checkpoints.',
      { reason: 'egress_cap' },
    );
  }
  const plannedRemainingBytes = Math.max(0, head.size - resumeStartByte);
  if (plannedRemainingBytes > remainingEgress) {
    throw opError(
      'library_index_interrupted',
      `Object "${target.key}" requires ${plannedRemainingBytes} bytes, exceeding remaining egress cap (${remainingEgress} bytes).`,
      'Raise --max-egress-bytes or resume indexing in a new pass with sufficient egress budget.',
      { reason: 'egress_cap' },
    );
  }
  let fullBytes: Buffer;
  try {
    const streamRes = await storage.downloadStream(target.key, {
      ...(resumeStartByte > 0 ? { startByte: resumeStartByte } : {}),
      ...(head.etag ? { ifMatch: head.etag } : {}),
      ...(head.versionId ? { versionId: head.versionId } : {}),
      maxBytes: remainingEgress + 1,
    });
    fullBytes = await readStreamChunks(streamRes.stream, { maxBytes: remainingEgress });
  } catch (err) {
    if (err instanceof StorageObjectTooLargeError || (err as { code?: string })?.code === 'storage_object_too_large' || (err as { code?: string })?.code === 'library_slice_too_large') {
      throw opError(
        'library_index_interrupted',
        `Egress cap exceeded while streaming "${target.key}" (limit ${maxEgressBytes} bytes).`,
        'Re-run indexing to resume from committed checkpoints.',
        { reason: 'egress_cap' },
      );
    }
    throw err;
  }
  state.netNewBytes += fullBytes.byteLength;
  checkBreakers(sPath, state.netNewBytes, state.totalUncompressed);

  let objSha256: string;
  if (resumeStartByte === 0) {
    objSha256 = createHash('sha256').update(fullBytes).digest('hex');
    if (target.expectedSha256 && objSha256 !== target.expectedSha256) {
      throw opError(
        'library_stream_prefix_mismatch',
        `Content SHA-256 of "${target.key}" (${objSha256.slice(0, 12)}) does not match manifest (${target.expectedSha256.slice(0, 12)}).`,
        'Verify whether the archive file changed and rebuild if expected.',
      );
    }
  } else {
    if (fullBytes.byteLength !== head.size - resumeStartByte) {
      throw opError(
        'library_stream_prefix_mismatch',
        `Resumed range read of "${target.key}" returned ${fullBytes.byteLength} bytes, expected ${head.size - resumeStartByte}.`,
        'Review the archive change and run gbrain library index --rebuild to stage a fresh candidate snapshot.',
      );
    }
    objSha256 = target.expectedSha256!;
  }

  let preScannedFrames: Array<{ frameStart: number; frameEnd: number; decompressed: Buffer }> | undefined;
  const remainingUncompressed = Math.max(0, maxUncompressedBytes - state.totalUncompressed);
  if (isGzipBuffer(fullBytes)) {
    try {
      const frames = scanGzipMemberFrames(fullBytes, {
        maxRatio: 100,
        maxTotalUncompressedBytes: remainingUncompressed,
      });
      for (const f of frames) state.totalUncompressed += f.decompressed.byteLength;
      preScannedFrames = frames;
    } catch (err) {
      throw opError(
        'library_index_interrupted',
        `Compressed object "${target.key}" rejected by decompression safety cap: ${(err as Error).message}`,
        'Inspect the archive object for abnormal compression ratio.',
        { reason: 'gzip_bomb' },
      );
    }
  } else {
    state.totalUncompressed += fullBytes.byteLength;
  }
  checkBreakers(sPath, state.netNewBytes, state.totalUncompressed);
  return { fullBytes, objSha256, preScannedFrames, remainingUncompressed };
}

async function indexSingleStagingObject(input: {
  opts: IndexLibraryOptions;
  stagingDb: ReturnType<typeof openStagingSnapshotDb>;
  sPath: string;
  target: StagingTargetObject;
  manifest: LibraryManifest | null;
  fragDocs: number;
  maxEgressBytes: number;
  maxUncompressedBytes: number;
  state: IndexerBudgetState;
  synthesizedObjects: LibraryManifestObject[];
  checkAttached: () => Promise<number>;
  checkBreakers: (dbPath: string, netNewBytes: number, totalUncompressed: number, upcomingRequests?: number) => void;
}): Promise<void> {
  const {
    opts, stagingDb, sPath, target, manifest, fragDocs,
    maxEgressBytes, maxUncompressedBytes, state, synthesizedObjects, checkAttached, checkBreakers,
  } = input;

  await checkAttached();
  let stObj = getStagingObjectRow(stagingDb, target.key);
  if (stObj && stObj.state === 'done') {
    if (target.expectedSha256) {
      if (stObj.content_sha256 === target.expectedSha256) {
        synthesizedObjects.push({
          key: target.key,
          size_bytes: stObj.size_bytes,
          content_sha256: stObj.content_sha256!,
          framing: target.framing,
          ...(stObj.etag ? { etag: stObj.etag } : {}),
        });
        state.reusedFragments += stObj.committed_fragments;
        return;
      }
    } else {
      let doneHead: { size: number; etag?: string; lastModifiedMs?: number } | null;
      if (isUnchangedInListing(stObj, target.listed)) {
        doneHead = target.listed;
      } else {
        checkBreakers(sPath, state.netNewBytes, state.totalUncompressed, 1);
        const fresh = await opts.storage.headMeta(target.key);
        checkBreakers(sPath, state.netNewBytes, state.totalUncompressed);
        doneHead = fresh && !hasStagingObjectIdentityDiverged(stObj, fresh) ? fresh : null;
      }
      if (!doneHead) {
        throw opError(
          'library_stream_prefix_mismatch',
          `Upstream object "${target.key}" changed, disappeared, or lacks identity token during manifest-free resume.`,
          'Review the archive change and run gbrain library index --rebuild to stage a fresh candidate snapshot.',
        );
      }
      synthesizedObjects.push({
        key: target.key,
        size_bytes: doneHead.size,
        content_sha256: stObj.content_sha256!,
        framing: target.framing,
        ...(doneHead.etag ? { etag: doneHead.etag } : {}),
        ...(doneHead.lastModifiedMs !== undefined ? { last_modified_ms: doneHead.lastModifiedMs } : {}),
      });
      state.reusedFragments += stObj.committed_fragments;
      return;
    }
  }

  checkBreakers(sPath, state.netNewBytes, state.totalUncompressed, 1);
  const head = await opts.storage.headMeta(target.key);
  checkBreakers(sPath, state.netNewBytes, state.totalUncompressed);
  if (!head) {
    throw opError('library_storage_unreachable', `Archive object missing during index: ${target.key}`, 'Verify archive objects match the manifest.');
  }

  if (stObj && stObj.committed_fragments > 0 && hasStagingObjectIdentityDiverged(stObj, head)) {
    throw opError(
      'library_stream_prefix_mismatch',
      `Upstream object "${target.key}" changed or lacks identity token mid-resume (size/ETag/VersionId/mtime/ino diverged from committed staging fragments).`,
      'Review the archive change and run gbrain library index --rebuild to stage a fresh candidate snapshot.',
    );
  }

  if (!stObj) {
    stagingDb.run(
      `INSERT INTO staging_objects (
        object_key, size_bytes, etag, version_id, mtime_ns, ino, content_sha256,
        framing, fragment_policy_version, state, committed_fragments,
        verified_prefix_bytes, verified_prefix_sha256, doc_count, bytes_read
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'indexing', 0, 0, NULL, 0, 0)`,
      [
        target.key, head.size, head.etag ?? null, head.versionId ?? null,
        head.mtimeNs ?? null, head.ino ?? null, target.expectedSha256 ?? null,
        target.framing, FRAGMENT_POLICY_VERSION,
      ],
    );
    stObj = getStagingObjectRow(stagingDb, target.key)!;
  } else if (stObj.committed_fragments === 0) {
    stagingDb.run(
      `UPDATE staging_objects
          SET size_bytes = ?, etag = ?, version_id = ?, mtime_ns = ?, ino = ?, content_sha256 = ?, state = 'indexing'
        WHERE object_key = ?`,
      [
        head.size, head.etag ?? null, head.versionId ?? null,
        head.mtimeNs ?? null, head.ino ?? null, target.expectedSha256 ?? null,
        target.key,
      ],
    );
    stObj = getStagingObjectRow(stagingDb, target.key)!;
  }

  const existingFrags = stagingDb.query(
    'SELECT fragment_seq, stream_start_byte, stream_end_byte, prefix_sha256, doc_count FROM staging_fragments WHERE object_key = ? ORDER BY fragment_seq ASC',
  ).all(target.key) as Array<{
    fragment_seq: number;
    stream_start_byte: number;
    stream_end_byte: number;
    prefix_sha256: string;
    doc_count: number;
  }>;

  const canRangeResume =
    target.framing !== 'stream_unframed'
    && existingFrags.length > 0
    && (stObj.verified_prefix_bytes ?? 0) > 0
    && Boolean(target.expectedSha256);

  const resumeStartByte = canRangeResume ? stObj.verified_prefix_bytes : 0;
  if (canRangeResume && resumeStartByte >= head.size) {
    stagingDb.run(
      "UPDATE staging_objects SET state = 'done', content_sha256 = ?, size_bytes = ? WHERE object_key = ?",
      [target.expectedSha256!, head.size, target.key],
    );
    synthesizedObjects.push({
      key: target.key,
      size_bytes: head.size,
      content_sha256: target.expectedSha256!,
      framing: target.framing,
      ...(head.etag ? { etag: head.etag } : {}),
      ...(head.lastModifiedMs !== undefined ? { last_modified_ms: head.lastModifiedMs } : {}),
    });
    state.reusedFragments += stObj.committed_fragments;
    return;
  }

  const { fullBytes, objSha256, preScannedFrames, remainingUncompressed } = await downloadAndValidateObjectBytes({
    storage: opts.storage,
    target,
    head,
    resumeStartByte,
    maxEgressBytes,
    maxUncompressedBytes,
    sPath,
    state,
    checkBreakers,
  });

  // A citation names the file's content, not its path, so the records of an exact copy are already indexed.
  const isCopy = stagingDb.query(
    'SELECT 1 FROM staging_objects WHERE content_sha256 = ? AND object_key <> ? AND doc_count > 0 LIMIT 1',
  ).get(objSha256, target.key) !== null;
  stagingDb.run('UPDATE staging_objects SET content_sha256 = ? WHERE object_key = ?', [objSha256, target.key]);

  let parsedDocs: LibraryDocumentInput[] = [];
  if (!isCopy) {
    try {
      parsedDocs = await opts.adapter.parseObject({
        librarySlug: opts.library.library_slug,
        objectKey: target.key,
        objectSha256: objSha256,
        framing: target.framing,
        bytes: fullBytes,
        provenanceDefaults: manifest?.provenance_defaults,
        maxUncompressedBytes: remainingUncompressed || maxUncompressedBytes,
        preScannedFrames,
        baseByteOffset: resumeStartByte,
      });
    } catch (err) {
      if (manifest || !await isKeptBesideArchive(opts.adapter, target.key, fullBytes)) {
        if ((err as { code?: string }).code) throw err;
        throw new Error(`Could not read the records in "${target.key}": ${(err as Error).message}`, { cause: err });
      }
    }
  }

  const batches = shiftAndGroupStagingDocuments(parsedDocs, target.framing, resumeStartByte, fragDocs);

  let fragIdx = resumeStartByte > 0 ? existingFrags.length : 0;
  for (const batch of batches) {
    const streamStartByte = batch[0]!.frame_start;
    const streamEndByte = batch[batch.length - 1]!.frame_end + 1;
    const prefixEndLocal = Math.min(fullBytes.byteLength, Math.max(0, streamEndByte - resumeStartByte));
    const prefixSha256 = resumeStartByte === 0
      ? createHash('sha256').update(fullBytes.subarray(0, prefixEndLocal)).digest('hex')
      : createHash('sha256').update(stObj.verified_prefix_sha256 ?? '').update(fullBytes.subarray(0, prefixEndLocal)).digest('hex');
    const fragSha256 = createHash('sha256').update(batch.map((b) => b.slice_sha256).join(':')).digest('hex');

    const prior = existingFrags.find((f) => f.fragment_seq === fragIdx);
    if (prior) {
      if (prior.prefix_sha256 !== prefixSha256) {
        throw opError(
          'library_stream_prefix_mismatch',
          `Verified stream prefix mismatch on "${target.key}" fragment ${fragIdx} during resume (upstream bytes changed).`,
          'Run gbrain library index --rebuild to stage a clean candidate snapshot.',
        );
      }
      state.reusedFragments++;
      fragIdx++;
      continue;
    }

    if (opts.faultInjection && opts.faultInjection.point === 'midFragment' && opts.faultInjection.onFragmentSeq === fragIdx) {
      opts.faultInjection.trigger();
    }

    await checkAttached();
    const insertedNow = commitStagingFragment(stagingDb, {
      librarySlug: opts.library.library_slug,
      adapterId: opts.adapter.id,
      objectKey: target.key,
      objectSha256: objSha256,
      fragmentSeq: fragIdx,
      streamStartByte,
      streamEndByte,
      prefixSha256,
      fragmentSha256: fragSha256,
      docs: batch,
      beforeCommitHook: opts.faultInjection && opts.faultInjection.point === 'beforeFragmentCommit' && opts.faultInjection.onFragmentSeq === fragIdx
        ? opts.faultInjection.trigger
        : undefined,
      afterCommitHook: opts.faultInjection && opts.faultInjection.point === 'afterFragmentCommit' && opts.faultInjection.onFragmentSeq === fragIdx
        ? opts.faultInjection.trigger
        : undefined,
    });
    state.docsInserted += insertedNow;
    fragIdx++;
    checkBreakers(sPath, state.netNewBytes, state.totalUncompressed);
  }

  stagingDb.run(
    "UPDATE staging_objects SET state = 'done', content_sha256 = ?, size_bytes = ?, etag = ?, version_id = ?, mtime_ns = ?, ino = ?, bytes_read = bytes_read + ? WHERE object_key = ?",
    [objSha256, head.size, head.etag ?? null, head.versionId ?? null, head.mtimeNs ?? null, head.ino ?? null, fullBytes.byteLength, target.key],
  );
  synthesizedObjects.push({
    key: target.key,
    size_bytes: head.size,
    content_sha256: objSha256,
    framing: target.framing,
    ...(head.etag ? { etag: head.etag } : {}),
    ...(head.lastModifiedMs !== undefined ? { last_modified_ms: head.lastModifiedMs } : {}),
  });
  state.objectsIndexed++;
}

async function indexLibraryLocked(opts: IndexLibraryOptions, libDir: string): Promise<IndexLibraryResult> {
  const maxEgressBytes = opts.maxEgressBytes ?? DEFAULT_MAX_EGRESS_BYTES;
  const maxRequests = opts.maxRequests ?? DEFAULT_MAX_REQUESTS;
  const maxUncompressedBytes = opts.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES;
  const maxIndexBytes = opts.maxIndexBytes ?? DEFAULT_MAX_INDEX_BYTES;
  const fragDocs = Math.max(1, opts.fragmentSizeDocs ?? DEFAULT_FRAGMENT_DOCS);
  const startEgress = opts.storage.egressStats();

  const checkAttached = async () => {
    if (!opts.checkStillAttached) return opts.library.disconnect_epoch;
    const live = await opts.checkStillAttached();
    if (!live.attached || live.disconnectEpoch !== opts.library.disconnect_epoch) {
      throw opError(
        'library_index_interrupted',
        `Library "${opts.library.library_slug}" was disconnected while indexing; aborting before publish.`,
        'Reattach the library before indexing again.',
        { reason: 'concurrent_disconnect' },
      );
    }
    return live.disconnectEpoch;
  };

  const checkBreakers = (dbPath: string, netNewBytes: number, totalUncompressed: number, upcomingRequests = 0) => {
    const cur = opts.storage.egressStats();
    const deltaReq = cur.requests - startEgress.requests;
    if (deltaReq + upcomingRequests > maxRequests) {
      throw opError('library_index_interrupted', `Request cap exceeded (${deltaReq + upcomingRequests} > ${maxRequests}).`, 'Re-run indexing to resume from committed checkpoints.', { reason: 'request_cap' });
    }
    if (netNewBytes > maxEgressBytes) {
      throw opError('library_index_interrupted', `Egress cap exceeded (${netNewBytes} > ${maxEgressBytes} bytes).`, 'Re-run indexing to resume from committed checkpoints.', { reason: 'egress_cap' });
    }
    if (totalUncompressed > maxUncompressedBytes) {
      throw opError('library_index_interrupted', `Uncompressed byte cap exceeded (${totalUncompressed} > ${maxUncompressedBytes}).`, 'Raise --max-uncompressed-bytes if this corpus is expected.', { reason: 'uncompressed_cap' });
    }
    if (existsSync(dbPath) && statSync(dbPath).size > maxIndexBytes) {
      throw opError('library_index_interrupted', `Index disk cap exceeded (${statSync(dbPath).size} > ${maxIndexBytes}).`, 'Raise --max-index-bytes if this corpus is expected.', { reason: 'index_size_cap' });
    }
  };

  await checkAttached();

  const catalogDb = openLibraryCatalog(libDir, { libraryId: opts.library.library_id });
  const handleInterruptError = (err: unknown): never => {
    const interruptReason = (err as { reason?: string })?.reason;
    if (
      (err as { code?: string })?.code === 'library_index_interrupted'
      && interruptReason !== 'concurrent_disconnect'
      && existsSync(catalogPath(libDir))
    ) {
      const count = incrementCatalogInterrupts(catalogDb);
      if (count >= 3) {
        throw opError(
          'library_stream_prefix_mismatch',
          `Library indexing stopped cleanly ${count} consecutive times (${(err as Error).message}); manual review required before retrying.`,
          'Inspect archive limits and caps with the user before running another index pass.',
        );
      }
    }
    throw err;
  };
  try {
    const allListed = await opts.storage.listWithMeta('', { maxPages: Math.max(1, maxRequests), fileIdentity: true });
    const dataListed = allListed
      .filter((e) => e.key !== 'library.manifest.json')
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

    let manifest: LibraryManifest | null = null;
    let manifestBytesRead = 0;
    if (opts.localManifestPath) {
      if (!existsSync(opts.localManifestPath)) {
        throw opError(
          'invalid_params',
          `Explicit library manifest file not found: ${opts.localManifestPath}`,
          'Check the --manifest path or re-attach with a valid manifest path.',
        );
      }
      manifest = validateLibraryManifest(JSON.parse(readFileSync(opts.localManifestPath, 'utf8')));
    } else if (allListed.some((e) => e.key === 'library.manifest.json')) {
      try {
        checkBreakers('', 0, 0, 1);
        const raw = await opts.storage.downloadBounded('library.manifest.json', Math.min(8 * 1024 * 1024, Math.max(1, maxEgressBytes)));
        manifestBytesRead = raw.byteLength;
        manifest = validateLibraryManifest(JSON.parse(raw.toString('utf8')));
      } catch (err) {
        throw handleInterruptError(err);
      }
    }

    if (manifest && manifest.library_slug !== opts.library.library_slug) {
      throw opError(
        'library_id_mismatch',
        `Manifest library_slug "${manifest.library_slug}" does not match attached library "${opts.library.library_slug}".`,
        'Attach using the canonical manifest library_slug.',
      );
    }

    const unchanged = checkUnchangedRerun({ opts, libDir, catalogDb, manifest, dataListed, startEgress });
    if (unchanged) return unchanged;

    if (opts.dryRun) {
      const delta = opts.storage.egressStats();
      return {
        status: 'dry_run',
        library_slug: opts.library.library_slug,
        snapshot_id: manifest ? computeSnapshotId(manifest.objects) : 'snap_pending_manifest_free',
        objects_total: manifest ? manifest.objects.length : dataListed.length,
        objects_indexed: 0,
        documents_indexed: 0,
        bytes_read: delta.bytesRead - startEgress.bytesRead,
        requests: delta.requests - startEgress.requests,
        reused_fragments: 0,
        pruned_snapshots: [],
      };
    }

    const initialState = readCatalogState(catalogDb);
    const initialDisconnectEpoch = initialState.observed_disconnect_epoch;
    const initialEpochDrift = (initialState.library_id !== null && initialState.library_id !== opts.library.library_id)
      || initialDisconnectEpoch !== opts.library.disconnect_epoch;
    const stagingKey = manifest ? computeSnapshotId(manifest.objects) : `staging_${opts.library.library_slug}`;
    const sPath = stagingDbPath(libDir, stagingKey);
    if (initialEpochDrift) {
      purgeEpochDriftedLocalArtifacts(libDir, catalogDb, {
        libraryId: opts.library.library_id,
        disconnectEpoch: opts.library.disconnect_epoch,
      });
    } else if (opts.rebuild) {
      for (const suffix of ['', '-wal', '-shm']) {
        if (existsSync(sPath + suffix)) {
          try { unlinkSync(sPath + suffix); } catch {}
        }
      }
    }

    const stagingDb = openStagingSnapshotDb(sPath);
    const state: IndexerBudgetState = { netNewBytes: manifestBytesRead, totalUncompressed: 0, objectsIndexed: 0, docsInserted: 0, reusedFragments: 0 };
    const synthesizedObjects: LibraryManifestObject[] = [];

    try {
      checkBreakers(sPath, state.netNewBytes, state.totalUncompressed);
      const targetObjects: StagingTargetObject[] = manifest
        ? manifest.objects.map((o) => ({ key: o.key, expectedSha256: o.content_sha256, expectedSize: o.size_bytes, framing: o.framing }))
        : dataListed.map((e) => ({ key: e.key, expectedSize: e.size, framing: inferObjectFraming(e.key), listed: e }));

      if (!manifest) {
        const targetKeys = new Set(targetObjects.map((t) => t.key));
        const stagedKeys = (stagingDb.query('SELECT object_key FROM staging_objects').all() as Array<{ object_key: string }>)
          .map((r) => r.object_key)
          .filter((k) => !targetKeys.has(k));
        if (stagedKeys.length > 0) {
          const pruneTx = stagingDb.transaction((keys: string[]) => {
            for (const k of keys) {
              // A copy of this file has no records of its own, so it has to be read again.
              stagingDb.run(
                'DELETE FROM staging_objects WHERE doc_count = 0 AND content_sha256 = (SELECT content_sha256 FROM staging_objects WHERE object_key = ?)',
                [k],
              );
              stagingDb.run('DELETE FROM documents WHERE object_key = ?', [k]);
              stagingDb.run('DELETE FROM staging_fragments WHERE object_key = ?', [k]);
              stagingDb.run('DELETE FROM staging_objects WHERE object_key = ?', [k]);
            }
          });
          pruneTx(stagedKeys);
        }
      }

      for (const target of targetObjects) {
        await indexSingleStagingObject({
          opts, stagingDb, sPath, target, manifest, fragDocs,
          maxEgressBytes, maxUncompressedBytes, state, synthesizedObjects, checkAttached, checkBreakers,
        });
      }

      const withoutRecords = manifest ? [] : filesWithoutRecords(stagingDb);
      if (withoutRecords.length > 0 && !stagingDb.query('SELECT 1 FROM documents LIMIT 1').get()) {
        throw opError(
          'library_adapter_not_found',
          `The adapter "${opts.adapter.id}" found no records in any of the ${synthesizedObjects.length} files in "${opts.library.library_slug}", starting with "${withoutRecords[0]}".`,
          'Check the adapter with gbrain library inspect, then disconnect the library and attach it with the right one.',
        );
      }
      const finalManifest: LibraryManifest = manifest ?? synthesizeManifestFromObjects({
        librarySlug: opts.library.library_slug,
        title: opts.library.title,
        adapterId: opts.adapter.id,
        adapterVersion: opts.adapter.version,
        provenanceDefaults: {
          text_origin: 'archive',
          evidence_kind: 'reference',
          evidence_group: opts.adapter.defaultEvidenceGroup,
          evidence_group_label: opts.adapter.defaultEvidenceGroupLabel,
          license_note: 'Manifest synthesized from read-only corpus during single-pass indexing.',
        },
        objects: synthesizedObjects,
        inventoryComplete: false,
        uncertainItems: withoutRecords.map((key) => ({ key, reason: 'The adapter found no records in this file, so it cannot be searched.' })),
      });

      const finalSnapshotId = computeSnapshotId(finalManifest.objects);
      const manifestSha256 = computeManifestSha256(finalManifest);
      writeCoverageLedger(stagingDb, finalManifest.coverage_declarations);
      const pins = extractPinRecordsFromStaging(stagingDb, {
        librarySlug: opts.library.library_slug,
        snapshotId: finalSnapshotId,
        adapterId: opts.adapter.id,
      });

      const liveDisconnectEpoch = await checkAttached();
      const epochChanged = initialEpochDrift || initialDisconnectEpoch !== liveDisconnectEpoch;
      const { docCount } = finalizeAndPublishStagingDb(stagingDb, sPath, snapshotDbPath(libDir, finalSnapshotId));

      if (epochChanged) {
        clearLibraryCache(libDir, catalogDb);
      }
      publishSnapshotInCatalog(catalogDb, {
        libraryId: opts.library.library_id,
        snapshotId: finalSnapshotId,
        manifest: finalManifest,
        manifestSha256,
        disconnectEpoch: liveDisconnectEpoch,
        docCount,
        bytesIndexed: state.netNewBytes,
        pins,
        dropHistory: Boolean(opts.dropHistory || epochChanged),
      });

      const pruned = pruneOldSnapshotFiles(libDir, catalogDb);
      if (epochChanged || opts.dropHistory) {
        purgeOrphanSnapshotFiles(libDir, finalSnapshotId);
      }
      if (opts.onPublished) {
        await opts.onPublished(finalSnapshotId, {
          doc_count: docCount,
          manifest_sha256: manifestSha256,
          indexed_at: new Date().toISOString(),
        });
      }

      const endEgress = opts.storage.egressStats();
      return {
        status: 'indexed',
        library_slug: opts.library.library_slug,
        snapshot_id: finalSnapshotId,
        objects_total: finalManifest.objects.length,
        objects_indexed: state.objectsIndexed,
        documents_indexed: state.docsInserted,
        bytes_read: endEgress.bytesRead - startEgress.bytesRead,
        requests: endEgress.requests - startEgress.requests,
        reused_fragments: state.reusedFragments,
        pruned_snapshots: pruned,
        ...(withoutRecords.length > 0 ? { files_without_records: withoutRecords } : {}),
      };
    } catch (err) {
      try { stagingDb.close(); } catch {}
      throw handleInterruptError(err);
    }
  } finally {
    catalogDb.close();
    if (opts.checkStillAttached && existsSync(libDir)) {
      try {
        const live = await opts.checkStillAttached();
        if (!live.attached) {
          rmSync(libDir, { recursive: true, force: true });
        }
      } catch { // silent-read-ok: best-effort post-close cleanup check on disconnect
      }
    }
  }
}

export async function indexLibrary(opts: IndexLibraryOptions): Promise<IndexLibraryResult> {
  const libDir = ensurePrivateLibraryDir(opts.gbrainHome, opts.library.library_id);
  return withLibraryFileLock(libDir, () => indexLibraryLocked(opts, libDir));
}
