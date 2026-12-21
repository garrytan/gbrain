/**
 * Per-Brain-Host library catalog (`$GBRAIN_HOME/.gbrain/libraries/<library_id>/catalog.sqlite`).
 *
 * Tracks:
 * - active_snapshot_id + observed_disconnect_epoch + stored portable manifest
 * - snapshots history & pruning (default retain last K=3 full snapshot DBs)
 * - lightweight historical pin_records retained across refreshes (prohibiting silent
 *   substitution when v2 replaces v1 even after v1's FTS file is pruned!)
 * - LRU cache_entries metadata for the evictable byte-slice cache
 */
import { Database } from 'bun:sqlite';
import { existsSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { opError } from '../core/ops/contract.ts';
import type { LibraryManifest, LibraryOcrStatus, LibraryObjectFraming } from '../core/libraries/types.ts';

export const LIBRARY_LOCAL_SCHEMA_VERSION = 2;
const DEFAULT_RETAIN_SNAPSHOTS = 3;

export interface CatalogStateRow {
  schema_version: number;
  library_id: string | null;
  active_snapshot_id: string | null;
  observed_disconnect_epoch: number;
  manifest_sha256: string | null;
  manifest_json: string | null;
  consecutive_interrupts: number;
  updated_at: string;
}

export interface PinRecordRow {
  citation_id: string;
  library_slug: string;
  snapshot_id: string;
  object_key: string;
  object_sha256: string;
  version_id: string | null;
  etag: string | null;
  object_size: number;
  framing: LibraryObjectFraming;
  adapter_id: string;
  doc_canonical_key: string;
  title: string;
  doc_date: string | null;
  publication_key: string | null;
  revision_id: string | null;
  revision_timestamp: string | null;
  section_path: string | null;
  timestamp_start: string | null;
  timestamp_end: string | null;
  evidence_group: string;
  evidence_group_label: string;
  evidence_kind: string;
  text_origin: string;
  ocr_status: LibraryOcrStatus;
  ocr_engine: string | null;
  ocr_confidence: number | null;
  scan_ref: string | null;
  locator_canonical: string;
  frame_start: number;
  frame_end: number;
  inner_start: number;
  inner_end: number;
  slice_sha256: string;
  metadata_json: string;
  retained_at: string;
}

export interface SnapshotHistoryRow {
  snapshot_id: string;
  manifest_sha256: string;
  status: string;
  doc_count: number;
  bytes_indexed: number;
  created_at: string;
}

export function catalogPath(libDir: string): string {
  return join(libDir, 'catalog.sqlite');
}

export function snapshotDbPath(libDir: string, snapshotId: string): string {
  return join(libDir, 'snapshots', `${snapshotId}.sqlite`);
}

export function stagingDbPath(libDir: string, snapshotId: string): string {
  return join(libDir, 'snapshots', `${snapshotId}.staging.sqlite`);
}

export function openLibraryCatalog(libDir: string, opts?: { readonly?: boolean; libraryId?: string }): Database {
  const path = catalogPath(libDir);
  if (opts?.readonly) {
    if (!existsSync(path)) {
      throw opError('library_index_upgrade_required', `Library catalog missing at ${path}.`, 'Run gbrain library index to rebuild the local derived index.');
    }
    const db = new Database(path, { readonly: true });
    db.run('PRAGMA busy_timeout = 5000;');
    const state = db.query('SELECT schema_version FROM catalog_state WHERE id = 1').get() as { schema_version: number } | null;
    if (state && state.schema_version !== LIBRARY_LOCAL_SCHEMA_VERSION) {
      db.close();
      throw opError(
        'library_index_upgrade_required',
        `Library catalog schema v${state.schema_version} does not match expected v${LIBRARY_LOCAL_SCHEMA_VERSION}.`,
        'Run gbrain library index --rebuild on the Brain Host.',
      );
    }
    return db;
  }

  const db = new Database(path);
  db.run('PRAGMA busy_timeout = 5000;');
  db.run('PRAGMA journal_mode = WAL;');
  db.run('PRAGMA synchronous = FULL;');
  db.run(`CREATE TABLE IF NOT EXISTS catalog_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    schema_version INTEGER NOT NULL,
    library_id TEXT,
    active_snapshot_id TEXT,
    observed_disconnect_epoch INTEGER NOT NULL DEFAULT 0,
    manifest_sha256 TEXT,
    manifest_json TEXT,
    consecutive_interrupts INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );`);
  db.run(`CREATE TABLE IF NOT EXISTS snapshots (
    snapshot_id TEXT PRIMARY KEY,
    manifest_sha256 TEXT NOT NULL,
    status TEXT NOT NULL,
    doc_count INTEGER NOT NULL DEFAULT 0,
    bytes_indexed INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );`);
  db.run(`CREATE TABLE IF NOT EXISTS pin_records (
    citation_id TEXT NOT NULL,
    library_slug TEXT NOT NULL,
    snapshot_id TEXT NOT NULL,
    object_key TEXT NOT NULL,
    object_sha256 TEXT NOT NULL,
    version_id TEXT,
    etag TEXT,
    object_size INTEGER NOT NULL,
    framing TEXT NOT NULL,
    adapter_id TEXT NOT NULL,
    doc_canonical_key TEXT NOT NULL,
    title TEXT NOT NULL,
    doc_date TEXT,
    publication_key TEXT,
    revision_id TEXT,
    revision_timestamp TEXT,
    section_path TEXT,
    timestamp_start TEXT,
    timestamp_end TEXT,
    evidence_group TEXT NOT NULL,
    evidence_group_label TEXT NOT NULL,
    evidence_kind TEXT NOT NULL,
    text_origin TEXT NOT NULL,
    ocr_status TEXT NOT NULL,
    ocr_engine TEXT,
    ocr_confidence REAL,
    scan_ref TEXT,
    locator_canonical TEXT NOT NULL,
    frame_start INTEGER NOT NULL,
    frame_end INTEGER NOT NULL,
    inner_start INTEGER NOT NULL,
    inner_end INTEGER NOT NULL,
    slice_sha256 TEXT NOT NULL,
    metadata_json TEXT NOT NULL,
    retained_at TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, citation_id)
  );`);
  db.run('CREATE INDEX IF NOT EXISTS idx_pin_records_citation ON pin_records (citation_id, retained_at DESC);');
  db.run('CREATE INDEX IF NOT EXISTS idx_pin_records_snap_rev ON pin_records (snapshot_id, object_sha256, revision_id);');
  db.run(`CREATE TABLE IF NOT EXISTS cache_entries (
    cache_key TEXT PRIMARY KEY,
    size_bytes INTEGER NOT NULL,
    last_access_ms INTEGER NOT NULL
  );`);
  db.run('CREATE INDEX IF NOT EXISTS idx_cache_entries_lru ON cache_entries (last_access_ms ASC);');

  const existing = db.query('SELECT schema_version FROM catalog_state WHERE id = 1').get() as { schema_version: number } | null;
  if (!existing) {
    db.run(
      'INSERT INTO catalog_state (id, schema_version, library_id, active_snapshot_id, observed_disconnect_epoch, consecutive_interrupts, updated_at) VALUES (1, ?, ?, NULL, 0, 0, ?)',
      [LIBRARY_LOCAL_SCHEMA_VERSION, opts?.libraryId ?? null, new Date().toISOString()],
    );
  } else if (existing.schema_version !== LIBRARY_LOCAL_SCHEMA_VERSION) {
    db.close();
    throw opError(
      'library_index_upgrade_required',
      `Library catalog schema v${existing.schema_version} does not match expected v${LIBRARY_LOCAL_SCHEMA_VERSION}.`,
      'Run gbrain library index --rebuild on the Brain Host.',
    );
  }
  return db;
}

export function readCatalogState(db: Database): CatalogStateRow {
  const row = db.query('SELECT schema_version, library_id, active_snapshot_id, observed_disconnect_epoch, manifest_sha256, manifest_json, consecutive_interrupts, updated_at FROM catalog_state WHERE id = 1').get() as CatalogStateRow | null;
  if (!row) {
    throw opError('library_index_upgrade_required', 'Library catalog state row missing.', 'Run gbrain library index to rebuild.');
  }
  return row;
}

export function readCatalogManifest(db: Database): LibraryManifest | null {
  const row = readCatalogState(db);
  if (!row.manifest_json) return null;
  return JSON.parse(row.manifest_json) as LibraryManifest;
}

export function publishSnapshotInCatalog(
  db: Database,
  input: {
    libraryId: string;
    snapshotId: string;
    manifest: LibraryManifest;
    manifestSha256: string;
    disconnectEpoch: number;
    docCount: number;
    bytesIndexed: number;
    pins: readonly PinRecordRow[];
    dropHistory?: boolean;
  },
): void {
  const nowIso = new Date().toISOString();
  const tx = db.transaction(() => {
    if (input.dropHistory) {
      db.run('DELETE FROM pin_records');
      db.run('DELETE FROM snapshots');
    }
    db.run(
      `INSERT OR REPLACE INTO snapshots (snapshot_id, manifest_sha256, status, doc_count, bytes_indexed, created_at)
       VALUES (?, ?, 'active', ?, ?, ?)`,
      [input.snapshotId, input.manifestSha256, input.docCount, input.bytesIndexed, nowIso],
    );
    db.run(`UPDATE snapshots SET status = 'historical' WHERE snapshot_id != ? AND status = 'active'`, [input.snapshotId]);

    const upsertPin = db.prepare(`INSERT OR REPLACE INTO pin_records (
      citation_id, library_slug, snapshot_id, object_key, object_sha256, version_id, etag, object_size,
      framing, adapter_id, doc_canonical_key, title, doc_date, publication_key, revision_id,
      revision_timestamp, section_path, timestamp_start, timestamp_end, evidence_group,
      evidence_group_label, evidence_kind, text_origin, ocr_status, ocr_engine, ocr_confidence,
      scan_ref, locator_canonical, frame_start, frame_end, inner_start, inner_end, slice_sha256,
      metadata_json, retained_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?
    )`);
    for (const p of input.pins) {
      upsertPin.run(
        p.citation_id, p.library_slug, p.snapshot_id, p.object_key, p.object_sha256, p.version_id, p.etag, p.object_size,
        p.framing, p.adapter_id, p.doc_canonical_key, p.title, p.doc_date, p.publication_key, p.revision_id,
        p.revision_timestamp, p.section_path, p.timestamp_start, p.timestamp_end, p.evidence_group,
        p.evidence_group_label, p.evidence_kind, p.text_origin, p.ocr_status, p.ocr_engine, p.ocr_confidence,
        p.scan_ref, p.locator_canonical, p.frame_start, p.frame_end, p.inner_start, p.inner_end, p.slice_sha256,
        p.metadata_json, nowIso,
      );
    }

    db.run(
      `UPDATE catalog_state
          SET library_id = ?,
              active_snapshot_id = ?,
              observed_disconnect_epoch = ?,
              manifest_sha256 = ?,
              manifest_json = ?,
              consecutive_interrupts = 0,
              updated_at = ?
        WHERE id = 1`,
      [input.libraryId, input.snapshotId, input.disconnectEpoch, input.manifestSha256, JSON.stringify(input.manifest), nowIso],
    );
  });
  tx();
}

export function incrementCatalogInterrupts(db: Database): number {
  db.run('UPDATE catalog_state SET consecutive_interrupts = consecutive_interrupts + 1, updated_at = ? WHERE id = 1', [new Date().toISOString()]);
  return readCatalogState(db).consecutive_interrupts;
}

export function lookupPinByCitationId(db: Database, citationId: string, snapshotId?: string): PinRecordRow | null {
  const sql = snapshotId
    ? 'SELECT * FROM pin_records WHERE snapshot_id = ? AND citation_id = ?'
    : 'SELECT * FROM pin_records WHERE citation_id = ? ORDER BY retained_at DESC LIMIT 1';
  const params = snapshotId ? [snapshotId, citationId] : [citationId];
  return (db.query(sql).get(...params) as PinRecordRow | null) ?? null;
}

export function lookupPinBySnapshotAndRevision(
  db: Database,
  input: { snapshotId: string; objectSha256?: string; revisionId?: string; docCanonicalKey?: string },
): PinRecordRow[] {
  if (input.docCanonicalKey) {
    return db.query(
      'SELECT * FROM pin_records WHERE snapshot_id = ? AND doc_canonical_key = ?',
    ).all(input.snapshotId, input.docCanonicalKey) as PinRecordRow[];
  }
  if (input.objectSha256 && input.revisionId) {
    return db.query(
      'SELECT * FROM pin_records WHERE snapshot_id = ? AND object_sha256 = ? AND revision_id = ?',
    ).all(input.snapshotId, input.objectSha256, input.revisionId) as PinRecordRow[];
  }
  if (input.objectSha256) {
    return db.query(
      'SELECT * FROM pin_records WHERE snapshot_id = ? AND object_sha256 = ?',
    ).all(input.snapshotId, input.objectSha256) as PinRecordRow[];
  }
  return db.query('SELECT * FROM pin_records WHERE snapshot_id = ?').all(input.snapshotId) as PinRecordRow[];
}

export function listSnapshotHistory(db: Database): SnapshotHistoryRow[] {
  return db.query('SELECT snapshot_id, manifest_sha256, status, doc_count, bytes_indexed, created_at FROM snapshots ORDER BY created_at DESC').all() as SnapshotHistoryRow[];
}

/**
 * Prune old full snapshot SQLite files beyond keepCount while KEEPING lightweight
 * historical pin_records intact so old citations remain reopenable and immune to silent substitution!
 */
export function pruneOldSnapshotFiles(libDir: string, db: Database, keepCount = DEFAULT_RETAIN_SNAPSHOTS): string[] {
  const state = readCatalogState(db);
  const rows = listSnapshotHistory(db);
  const keep = new Set<string>();
  if (state.active_snapshot_id) keep.add(state.active_snapshot_id);
  for (const r of rows) {
    if (keep.size >= keepCount) break;
    keep.add(r.snapshot_id);
  }
  const removed: string[] = [];
  for (const r of rows) {
    if (keep.has(r.snapshot_id)) continue;
    const fp = snapshotDbPath(libDir, r.snapshot_id);
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(fp + suffix)) {
        try { unlinkSync(fp + suffix); } catch {}
      }
    }
    db.run("UPDATE snapshots SET status = 'pruned' WHERE snapshot_id = ?", [r.snapshot_id]);
    removed.push(r.snapshot_id);
  }
  return removed;
}

/** Remove all local derived files (snapshots/, catalog.sqlite, cache/) for a disconnected library; originals untouched! */
export function purgeLocalLibraryFiles(libDir: string): void {
  if (!existsSync(libDir)) return;
  for (const sub of ['snapshots', 'cache', 'logs']) {
    const p = join(libDir, sub);
    if (existsSync(p)) rmSync(p, { recursive: true, force: true });
  }
  for (const suffix of ['', '-wal', '-shm']) {
    const p = catalogPath(libDir) + suffix;
    if (existsSync(p)) {
      try { unlinkSync(p); } catch {}
    }
  }
}
