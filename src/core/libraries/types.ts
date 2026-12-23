/**
 * Canonical types for Reference Libraries (Alexandria).
 *
 * Pure types module — zero filesystem, environment, or spawn dependencies.
 */

export type LibraryBackendKind = 's3' | 'local';
export type LibraryStatus = 'attached' | 'disconnected';
export type LibraryObjectFraming =
  | 'raw'
  | 'bgzf'
  | 'gzip_members'
  | 'bz2_multistream'
  | 'stream_unframed';

export type LibraryOcrStatus = 'complete' | 'partial' | 'missing_text_layer' | 'not_applicable';

export type LibraryCoverageState =
  | 'missing_issue'
  | 'unknown_inventory'
  | 'incomplete_ocr'
  | 'searched_no_match';

export type LibrarySnapshotStatus = 'active' | 'pinned_historical';

export interface LibraryRecord {
  library_id: string;
  library_slug: string;
  title: string;
  backend: LibraryBackendKind;
  endpoint: string | null;
  region: string | null;
  bucket: string | null;
  prefix: string;
  local_path: string | null;
  credential_ref: string | null;
  adapter_id: string;
  manifest_path: string | null;
  status: LibraryStatus;
  access_epoch: number;
  disconnect_epoch: number;
  active_snapshot_id: string | null;
  metadata_json: Record<string, unknown>;
  attached_at: string;
  updated_at: string;
  disconnected_at: string | null;
}

export interface LibraryGrantRecord {
  library_id: string;
  principal: string;
  granted_by: string | null;
  granted_at: string;
  revoked_at: string | null;
  revoked_by: string | null;
}

export interface LibraryProvenanceDefaults {
  text_origin: string;
  evidence_kind: string;
  evidence_group: string;
  evidence_group_label: string;
  ocr_engine?: string;
  license_note: string;
}

export interface LibraryCoverageIssueGap {
  date?: string;
  date_from?: string;
  date_to?: string;
  issue_key?: string;
  reason: string;
  nearest_available?: string[];
}

export interface LibraryUncertainItem {
  key: string;
  reason: string;
}

export interface LibraryCoverageDeclarations {
  inventory_complete: boolean;
  date_bounds?: { min_date: string; max_date: string };
  known_missing_issues?: LibraryCoverageIssueGap[];
  incomplete_ocr_issues?: LibraryCoverageIssueGap[];
  uncertain_items?: LibraryUncertainItem[];
  coverage_note?: string;
}

export interface LibraryManifestObject {
  key: string;
  size_bytes: number;
  content_sha256: string;
  framing: LibraryObjectFraming;
  media_type?: string;
  etag?: string;
  last_modified_ms?: number;
}

export interface LibraryManifest {
  schema_version: 1;
  library_slug: string;
  title: string;
  adapter_id: string;
  adapter_version: string;
  provenance_defaults: LibraryProvenanceDefaults;
  coverage_declarations: LibraryCoverageDeclarations;
  objects: LibraryManifestObject[];
  prebuilt_index_hint?: {
    note?: string;
  };
}

export interface LibraryLocator {
  mode: 'raw_bytes' | 'frame_bytes' | 'stream_prefix';
  rawStart?: number;
  rawEnd?: number;
  frameStart?: number;
  frameEnd?: number;
  innerStart?: number;
  innerEnd?: number;
  streamByteLimit?: number;
  sliceSha256_16: string;
  page?: string;
  ocrEngine?: string;
  section?: string;
  timeRange?: string;
}

export interface ParsedCitationId {
  version: 'v1';
  librarySlug: string;
  objectSha256_16: string;
  adapterId: string;
  docCanonicalKey: string;
  locatorCanonical: string;
  locator: LibraryLocator;
}

export interface LibraryDocumentInput {
  doc_canonical_key: string;
  title: string;
  body: string;
  doc_date?: string | null;
  doc_type: string;
  text_origin: string;
  evidence_kind: string;
  evidence_group: string;
  evidence_group_label: string;
  ocr_engine?: string | null;
  ocr_confidence?: number | null;
  ocr_status: LibraryOcrStatus;
  scan_ref?: string | null;
  revision_id?: string | null;
  revision_timestamp?: string | null;
  section_path?: string | null;
  timestamp_start?: string | null;
  timestamp_end?: string | null;
  publication_key?: string | null;
  locator: LibraryLocator;
  locator_canonical: string;
  frame_start: number;
  frame_end: number;
  inner_start: number;
  inner_end: number;
  slice_sha256: string;
  metadata?: Record<string, unknown>;
}

export interface LibraryPinToken {
  library_slug: string;
  snapshot_id: string;
  object_sha256: string;
  citation_id: string;
  doc_canonical_key?: string;
  publication_key?: string;
  revision_id?: string;
  grant_epoch: number;
}

export interface LibraryEvidenceItem {
  citation_id: string;
  library_slug: string;
  library_title: string;
  snapshot_id: string;
  snapshot_status: LibrarySnapshotStatus;
  title: string;
  doc_date: string | null;
  evidence_group: string;
  evidence_group_label: string;
  evidence_kind: string;
  text_origin: string;
  excerpt: string;
  quoted: 'library';
  ocr_status: LibraryOcrStatus;
  ocr_engine: string | null;
  ocr_confidence: number | null;
  ocr_limitation_note: string | null;
  scan_ref: string | null;
  revision_id: string | null;
  revision_timestamp: string | null;
  section_path: string | null;
  timestamp_start: string | null;
  timestamp_end: string | null;
  score: number;
  pin: LibraryPinToken;
  room_access?: { readable: true } | { readable: false; reason: string } | { readable: 'unknown'; reason: string };
}

export interface LibraryEvidenceGroup {
  evidence_group: string;
  label: string;
  item_count: number;
  libraries: string[];
  caveat?: string;
}

export interface LibraryCoverageNotice {
  library_slug: string;
  state: LibraryCoverageState;
  message: string;
  do_not_infer_silence: boolean;
  requested_since?: string;
  requested_until?: string;
  nearest_available?: string[];
  scan_refs?: string[];
}

export interface LibraryEvidenceBundle {
  groups: LibraryEvidenceGroup[];
  items: LibraryEvidenceItem[];
  coverage: LibraryCoverageNotice[];
  pins: LibraryPinToken[];
  degraded?: Array<{ library_slug: string; reason: string; message: string }>;
  /** Libraries whose only matches may be chance. The caller hears of them in a notice, never in the evidence. */
  maybe_related?: string[];
}

export interface LibraryAdapterDetectInput {
  keys: readonly string[];
  sampleContents?: Readonly<Record<string, Buffer>>;
}

export interface LibraryAdapterDetectResult {
  matched: boolean;
  confidence: number;
  framing: LibraryObjectFraming;
  notes?: string;
}

export interface LibraryAdapterParseObjectInput {
  librarySlug: string;
  objectKey: string;
  objectSha256: string;
  framing: LibraryObjectFraming;
  bytes: Buffer;
  provenanceDefaults?: Partial<LibraryProvenanceDefaults>;
  /** Configured uncompressed byte ceiling (avoids hardcoded 256 MiB cap in framed adapters). */
  maxUncompressedBytes?: number;
  /** Pre-scanned gzip/BGZF frames from indexer so framed objects are never decompressed twice. */
  preScannedFrames?: ReadonlyArray<{ frameStart: number; frameEnd: number; decompressed: Buffer }>;
  /** Byte offset in the full object when parsing a range-resumed slice. */
  baseByteOffset?: number;
}

export interface LibraryAdapter {
  readonly id: string;
  readonly version: string;
  readonly description: string;
  readonly defaultEvidenceGroup: string;
  readonly defaultEvidenceGroupLabel: string;
  detect(input: LibraryAdapterDetectInput): LibraryAdapterDetectResult;
  parseObject(input: LibraryAdapterParseObjectInput): LibraryDocumentInput[];
  extractSlice?(bytes: Buffer, locator: LibraryLocator): string;
}
