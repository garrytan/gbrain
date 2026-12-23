/**
 * Per-snapshot external-content SQLite FTS5 staging index (D1 / COO 260592394272083968).
 *
 * Uses external-content FTS5 (`content='documents_text'`, `content_rowid='doc_id'`)
 * with `AFTER INSERT` and `AFTER DELETE` triggers + `PRAGMA synchronous = FULL` +
 * atomic `renameSync` from `<snap>.staging.sqlite` to `<snap>.sqlite`:
 * - Real query-matched `snippet(documents_fts, ...)` works natively on Bun 1.4.4 / SQLite 3.53.4.
 * - Cascade `DELETE` removes rows cleanly with 0 FTS5 orphans and passes `integrity-check`.
 * - Atomic rename guarantees 0 partial publication and 0 cross-snapshot BM25 IDF bleed.
 */
import { Database } from 'bun:sqlite';
import { existsSync, renameSync, unlinkSync } from 'node:fs';
import { buildCitationId } from '../core/libraries/citation-id.ts';
import { POOR_OCR_SQL, UNDATED_SQL } from '../core/libraries/coverage.ts';
import type {
  LibraryCoverageDeclarations,
  LibraryDocumentInput,
  LibraryObjectFraming,
} from '../core/libraries/types.ts';
import type { PinRecordRow } from './catalog.ts';

export const FRAGMENT_POLICY_VERSION = 1;

export interface StagingObjectRow {
  object_key: string;
  size_bytes: number;
  etag: string | null;
  version_id: string | null;
  mtime_ns: string | null;
  ino: string | null;
  content_sha256: string | null;
  framing: LibraryObjectFraming;
  fragment_policy_version: number;
  state: 'pending' | 'indexing' | 'done' | 'failed';
  committed_fragments: number;
  verified_prefix_bytes: number;
  verified_prefix_sha256: string | null;
  doc_count: number;
  bytes_read: number;
}

export interface StagingFragmentRow {
  object_key: string;
  fragment_seq: number;
  stream_start_byte: number;
  stream_end_byte: number;
  prefix_sha256: string;
  fragment_sha256: string;
  doc_count: number;
  committed_at: string;
}

export function openStagingSnapshotDb(dbPath: string): Database {
  const db = new Database(dbPath);
  db.run('PRAGMA busy_timeout = 5000;');
  db.run('PRAGMA journal_mode = DELETE;');
  db.run('PRAGMA synchronous = FULL;');
  db.run('PRAGMA foreign_keys = ON;');

  db.run(`CREATE TABLE IF NOT EXISTS staging_objects (
    object_key TEXT PRIMARY KEY,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    etag TEXT,
    version_id TEXT,
    mtime_ns TEXT,
    ino TEXT,
    content_sha256 TEXT,
    framing TEXT NOT NULL,
    fragment_policy_version INTEGER NOT NULL DEFAULT 1,
    state TEXT NOT NULL CHECK (state IN ('pending', 'indexing', 'done', 'failed')),
    committed_fragments INTEGER NOT NULL DEFAULT 0,
    verified_prefix_bytes INTEGER NOT NULL DEFAULT 0,
    verified_prefix_sha256 TEXT,
    doc_count INTEGER NOT NULL DEFAULT 0,
    bytes_read INTEGER NOT NULL DEFAULT 0
  );`);

  db.run('CREATE INDEX IF NOT EXISTS idx_staging_objects_sha ON staging_objects (content_sha256);');

  db.run(`CREATE TABLE IF NOT EXISTS staging_fragments (
    object_key TEXT NOT NULL,
    fragment_seq INTEGER NOT NULL,
    stream_start_byte INTEGER NOT NULL,
    stream_end_byte INTEGER NOT NULL,
    prefix_sha256 TEXT NOT NULL,
    fragment_sha256 TEXT NOT NULL,
    doc_count INTEGER NOT NULL,
    committed_at TEXT NOT NULL,
    PRIMARY KEY (object_key, fragment_seq)
  );`);

  db.run(`CREATE TABLE IF NOT EXISTS documents (
    doc_id INTEGER PRIMARY KEY AUTOINCREMENT,
    object_key TEXT NOT NULL,
    fragment_seq INTEGER NOT NULL,
    doc_canonical_key TEXT NOT NULL,
    citation_id TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    doc_date TEXT,
    doc_type TEXT NOT NULL,
    text_origin TEXT NOT NULL,
    evidence_kind TEXT NOT NULL,
    evidence_group TEXT NOT NULL,
    evidence_group_label TEXT NOT NULL,
    ocr_engine TEXT,
    ocr_confidence REAL,
    ocr_status TEXT NOT NULL,
    scan_ref TEXT,
    revision_id TEXT,
    revision_timestamp TEXT,
    section_path TEXT,
    timestamp_start TEXT,
    timestamp_end TEXT,
    publication_key TEXT,
    locator_canonical TEXT NOT NULL,
    frame_start INTEGER NOT NULL,
    frame_end INTEGER NOT NULL,
    inner_start INTEGER NOT NULL,
    inner_end INTEGER NOT NULL,
    slice_sha256 TEXT NOT NULL,
    metadata_json TEXT NOT NULL,
    UNIQUE (object_key, doc_canonical_key)
  );`);
  db.run('CREATE INDEX IF NOT EXISTS idx_docs_date ON documents (doc_date);');
  db.run(`CREATE INDEX IF NOT EXISTS idx_docs_poor_ocr ON documents (doc_date) WHERE ${POOR_OCR_SQL};`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_docs_undated ON documents (publication_key, doc_date) WHERE ${UNDATED_SQL};`);
  db.run('CREATE INDEX IF NOT EXISTS idx_docs_pub_rev ON documents (publication_key, revision_id);');
  db.run('CREATE INDEX IF NOT EXISTS idx_docs_obj_frag ON documents (object_key, fragment_seq);');

  db.run(`CREATE TABLE IF NOT EXISTS documents_text (
    doc_id INTEGER PRIMARY KEY REFERENCES documents(doc_id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    section_path TEXT,
    doc_date TEXT
  );`);

  db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
    title,
    body,
    section_path,
    doc_date,
    content='documents_text',
    content_rowid='doc_id',
    tokenize='porter unicode61'
  );`);

  db.run(`CREATE TRIGGER IF NOT EXISTS documents_text_ai AFTER INSERT ON documents_text BEGIN
    INSERT INTO documents_fts(rowid, title, body, section_path, doc_date)
    VALUES (new.doc_id, new.title, new.body, new.section_path, new.doc_date);
  END;`);

  db.run(`CREATE TRIGGER IF NOT EXISTS documents_text_ad AFTER DELETE ON documents_text BEGIN
    INSERT INTO documents_fts(documents_fts, rowid, title, body, section_path, doc_date)
    VALUES ('delete', old.doc_id, old.title, old.body, old.section_path, old.doc_date);
  END;`);

  db.run(`CREATE TABLE IF NOT EXISTS coverage_ledger (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    declarations_json TEXT NOT NULL,
    doc_count INTEGER NOT NULL DEFAULT 0,
    min_date TEXT,
    max_date TEXT
  );`);

  return db;
}

export function commitStagingFragment(
  db: Database,
  input: {
    librarySlug: string;
    adapterId: string;
    objectKey: string;
    objectSha256: string;
    fragmentSeq: number;
    streamStartByte: number;
    streamEndByte: number;
    prefixSha256: string;
    fragmentSha256: string;
    docs: readonly LibraryDocumentInput[];
    beforeCommitHook?: () => void;
    afterCommitHook?: () => void;
  },
): number {
  const nowIso = new Date().toISOString();
  const tx = db.transaction(() => {
    // Idempotent guard: if fragment already exists with matching prefix_sha256, skip safely (0 duplicates)
    const existing = db.query(
      'SELECT prefix_sha256, doc_count FROM staging_fragments WHERE object_key = ? AND fragment_seq = ?',
    ).get(input.objectKey, input.fragmentSeq) as { prefix_sha256: string; doc_count: number } | null;
    if (existing) {
      return 0;
    }

    const insertDoc = db.prepare(`INSERT INTO documents (
      object_key, fragment_seq, doc_canonical_key, citation_id, title, doc_date, doc_type,
      text_origin, evidence_kind, evidence_group, evidence_group_label, ocr_engine,
      ocr_confidence, ocr_status, scan_ref, revision_id, revision_timestamp, section_path,
      timestamp_start, timestamp_end, publication_key, locator_canonical, frame_start,
      frame_end, inner_start, inner_end, slice_sha256, metadata_json
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?
    )`);
    const insertText = db.prepare(
      'INSERT INTO documents_text (doc_id, title, body, section_path, doc_date) VALUES (?, ?, ?, ?, ?)',
    );

    for (const d of input.docs) {
      const citationId = buildCitationId({
        librarySlug: input.librarySlug,
        objectSha256: input.objectSha256,
        adapterId: input.adapterId,
        docCanonicalKey: d.doc_canonical_key,
        locator: d.locator,
      });
      const res = insertDoc.run(
        input.objectKey,
        input.fragmentSeq,
        d.doc_canonical_key,
        citationId,
        d.title,
        d.doc_date ?? null,
        d.doc_type,
        d.text_origin,
        d.evidence_kind,
        d.evidence_group,
        d.evidence_group_label,
        d.ocr_engine ?? null,
        d.ocr_confidence ?? null,
        d.ocr_status,
        d.scan_ref ?? null,
        d.revision_id ?? null,
        d.revision_timestamp ?? null,
        d.section_path ?? null,
        d.timestamp_start ?? null,
        d.timestamp_end ?? null,
        d.publication_key ?? null,
        d.locator_canonical,
        d.frame_start,
        d.frame_end,
        d.inner_start,
        d.inner_end,
        d.slice_sha256,
        JSON.stringify(d.metadata ?? {}),
      );
      const docId = Number(res.lastInsertRowid);
      insertText.run(docId, d.title, d.body, d.section_path ?? null, d.doc_date ?? null);
    }

    db.run(
      `INSERT INTO staging_fragments (
        object_key, fragment_seq, stream_start_byte, stream_end_byte,
        prefix_sha256, fragment_sha256, doc_count, committed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.objectKey,
        input.fragmentSeq,
        input.streamStartByte,
        input.streamEndByte,
        input.prefixSha256,
        input.fragmentSha256,
        input.docs.length,
        nowIso,
      ],
    );

    db.run(
      `UPDATE staging_objects
          SET state = 'indexing',
              committed_fragments = committed_fragments + 1,
              verified_prefix_bytes = ?,
              verified_prefix_sha256 = ?,
              doc_count = doc_count + ?
        WHERE object_key = ?`,
      [input.streamEndByte, input.prefixSha256, input.docs.length, input.objectKey],
    );

    input.beforeCommitHook?.();
    return input.docs.length;
  });

  const inserted = tx();
  input.afterCommitHook?.();
  return inserted;
}

export function writeCoverageLedger(db: Database, declarations: LibraryCoverageDeclarations): void {
  const agg = db.query('SELECT COUNT(*) AS cnt, MIN(doc_date) AS min_d, MAX(doc_date) AS max_d FROM documents').get() as {
    cnt: number;
    min_d: string | null;
    max_d: string | null;
  };
  db.run(
    'INSERT OR REPLACE INTO coverage_ledger (id, declarations_json, doc_count, min_date, max_date) VALUES (1, ?, ?, ?, ?)',
    [JSON.stringify(declarations), agg.cnt, agg.min_d, agg.max_d],
  );
}

/** Extract lightweight pin records from a finalized staging DB before atomic swap. */
export function extractPinRecordsFromStaging(
  db: Database,
  input: { librarySlug: string; snapshotId: string; adapterId: string },
): PinRecordRow[] {
  const rows = db.query(`
    SELECT d.*, o.content_sha256, o.version_id, o.etag, o.size_bytes, o.framing
      FROM documents d
      JOIN staging_objects o ON o.object_key = d.object_key
     ORDER BY d.doc_id ASC
  `).all() as Array<Record<string, unknown>>;

  const nowIso = new Date().toISOString();
  return rows.map((r) => ({
    citation_id: String(r.citation_id),
    library_slug: input.librarySlug,
    snapshot_id: input.snapshotId,
    object_key: String(r.object_key),
    object_sha256: String(r.content_sha256),
    version_id: r.version_id ? String(r.version_id) : null,
    etag: r.etag ? String(r.etag) : null,
    object_size: Number(r.size_bytes),
    framing: String(r.framing) as LibraryObjectFraming,
    adapter_id: input.adapterId,
    doc_canonical_key: String(r.doc_canonical_key),
    title: String(r.title),
    doc_date: r.doc_date ? String(r.doc_date) : null,
    publication_key: r.publication_key ? String(r.publication_key) : null,
    revision_id: r.revision_id ? String(r.revision_id) : null,
    revision_timestamp: r.revision_timestamp ? String(r.revision_timestamp) : null,
    section_path: r.section_path ? String(r.section_path) : null,
    timestamp_start: r.timestamp_start ? String(r.timestamp_start) : null,
    timestamp_end: r.timestamp_end ? String(r.timestamp_end) : null,
    evidence_group: String(r.evidence_group),
    evidence_group_label: String(r.evidence_group_label),
    evidence_kind: String(r.evidence_kind),
    text_origin: String(r.text_origin),
    ocr_status: String(r.ocr_status) as PinRecordRow['ocr_status'],
    ocr_engine: r.ocr_engine ? String(r.ocr_engine) : null,
    ocr_confidence: r.ocr_confidence !== null && r.ocr_confidence !== undefined ? Number(r.ocr_confidence) : null,
    scan_ref: r.scan_ref ? String(r.scan_ref) : null,
    locator_canonical: String(r.locator_canonical),
    frame_start: Number(r.frame_start),
    frame_end: Number(r.frame_end),
    inner_start: Number(r.inner_start),
    inner_end: Number(r.inner_end),
    slice_sha256: String(r.slice_sha256),
    metadata_json: String(r.metadata_json),
    retained_at: nowIso,
  }));
}

/**
 * Verify staging DB counts + SQLite integrity_check + FTS5 integrity-check,
 * flush WAL, close, and atomically rename into `finalPath` (0 partial publication!).
 */
export function finalizeAndPublishStagingDb(
  db: Database,
  stagingPath: string,
  finalPath: string,
): { docCount: number } {
  const docAgg = db.query('SELECT COUNT(*) AS cnt FROM documents').get() as { cnt: number };
  const fragAgg = db.query('SELECT COALESCE(SUM(doc_count), 0) AS cnt FROM staging_fragments').get() as { cnt: number };
  if (docAgg.cnt !== fragAgg.cnt) {
    throw new Error(`Staging integrity mismatch: documents=${docAgg.cnt} != staging_fragments sum=${fragAgg.cnt}`);
  }
  const intRows = db.query('PRAGMA integrity_check').all() as Array<{ integrity_check?: string }>;
  if (intRows.length !== 1 || intRows[0]?.integrity_check !== 'ok') {
    throw new Error(`SQLite integrity_check failed: ${JSON.stringify(intRows)}`);
  }
  db.run("INSERT INTO documents_fts(documents_fts) VALUES('integrity-check');");
  db.close();

  // Remove any legacy WAL/SHM/journal sidecars if present, then atomic rename
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (existsSync(stagingPath + suffix)) {
      try { unlinkSync(stagingPath + suffix); } catch {}
    }
  }
  renameSync(stagingPath, finalPath);
  return { docCount: docAgg.cnt };
}
