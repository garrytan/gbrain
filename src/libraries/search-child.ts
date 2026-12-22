/**
 * Standalone SIGKILL-able FTS5 query child helper.
 *
 * Live Round 2 Opus 5.5 probe proved Bun's Worker.terminate() does NOT interrupt
 * an in-progress native bun:sqlite C step. Running timed FTS5 queries in a
 * SIGKILL-able child process guarantees hard wall-clock preemption with zero
 * zombie CPU burn on gbrain serve --http.
 */
import { Database } from 'bun:sqlite';
import {
  buildBoundedFts5Query,
  evaluateLibraryRelevance,
} from '../core/libraries/coverage.ts';

interface SearchChildReq {
  snapshotDbPath: string;
  ftsQuery: string;
  rawQuery?: string;
  explicitScope?: boolean;
  since?: string | null;
  until?: string | null;
  publicationKey?: string | null;
  limit: number;
}

export interface RawFtsHitRow {
  doc_id: number;
  object_key: string;
  doc_canonical_key: string;
  citation_id: string;
  title: string;
  body: string;
  snippet_text: string;
  doc_date: string | null;
  text_origin: string;
  evidence_kind: string;
  evidence_group: string;
  evidence_group_label: string;
  ocr_engine: string | null;
  ocr_confidence: number | null;
  ocr_status: string;
  scan_ref: string | null;
  revision_id: string | null;
  revision_timestamp: string | null;
  section_path: string | null;
  timestamp_start: string | null;
  timestamp_end: string | null;
  publication_key: string | null;
  object_sha256: string;
  bm25_rank: number;
  relevance?: ReturnType<typeof evaluateLibraryRelevance>;
}

export interface SearchChildResult {
  hits: RawFtsHitRow[];
  inWindowIncompleteOcr: Array<{ doc_date: string | null; scan_ref: string | null; ocr_status: string }>;
  declarationsJson: string | null;
}

export function executeSnapshotFtsQuerySync(req: SearchChildReq): SearchChildResult {
  const db = new Database(req.snapshotDbPath, { readonly: true });
  db.run('PRAGMA busy_timeout = 5000;');
  try {
    const covRow = db.query('SELECT declarations_json FROM coverage_ledger WHERE id = 1').get() as { declarations_json: string } | null;

    const whereParts: string[] = [];
    const params: Array<string | number> = [req.ftsQuery];
    if (req.since) {
      whereParts.push('d.doc_date >= ?');
      params.push(req.since.slice(0, 10));
    }
    if (req.until) {
      whereParts.push('d.doc_date <= ?');
      params.push(req.until.slice(0, 10));
    }
    if (req.publicationKey) {
      whereParts.push('d.publication_key = ?');
      params.push(req.publicationKey);
    }
    const extraWhere = whereParts.length > 0 ? ' AND ' + whereParts.join(' AND ') : '';
    params.push(Math.max(1, Math.min(50, req.limit)));

    let hits: RawFtsHitRow[] = [];
    if (req.ftsQuery.trim().length > 0) {
      const rawHits = db.query(`
        SELECT d.doc_id, d.object_key, d.doc_canonical_key, d.citation_id, d.title,
               t.body,
               snippet(documents_fts, 1, '[', ']', '...', 24) AS snippet_text,
               d.doc_date, d.text_origin, d.evidence_kind, d.evidence_group, d.evidence_group_label,
               d.ocr_engine, d.ocr_confidence, d.ocr_status, d.scan_ref,
               d.revision_id, d.revision_timestamp, d.section_path,
               d.timestamp_start, d.timestamp_end, d.publication_key,
               o.content_sha256 AS object_sha256,
               bm25(documents_fts, 2.0, 1.0, 0.8, 0.5) AS bm25_rank
          FROM documents_fts
          JOIN documents d ON d.doc_id = documents_fts.rowid
          JOIN documents_text t ON t.doc_id = d.doc_id
          JOIN staging_objects o ON o.object_key = d.object_key
         WHERE documents_fts MATCH ?${extraWhere}
         ORDER BY bm25_rank ASC
         LIMIT ?
      `).all(...params) as RawFtsHitRow[];
      const querySignals = req.rawQuery !== undefined ? buildBoundedFts5Query(req.rawQuery) : null;
      hits = rawHits.map((h) => ({
        ...h,
        ...(querySignals
          ? {
              relevance: evaluateLibraryRelevance(
                querySignals,
                { title: h.title, body: h.body, bm25Rank: h.bm25_rank },
                { explicitScope: req.explicitScope === true },
              ),
            }
          : {}),
        body: h.body.length > 512 ? h.body.slice(0, 512) : h.body,
      }));
    }

    let inWindowIncompleteOcr: Array<{ doc_date: string | null; scan_ref: string | null; ocr_status: string }> = [];
    if (req.since || req.until || req.explicitScope) {
      const ocrWhere: string[] = ["ocr_status IN ('partial', 'missing_text_layer')"];
      const ocrParams: string[] = [];
      if (req.since) { ocrWhere.push('doc_date >= ?'); ocrParams.push(req.since.slice(0, 10)); }
      if (req.until) { ocrWhere.push('doc_date <= ?'); ocrParams.push(req.until.slice(0, 10)); }
      inWindowIncompleteOcr = db.query(
        `SELECT doc_date, scan_ref, ocr_status FROM documents WHERE ${ocrWhere.join(' AND ')} LIMIT 20`,
      ).all(...ocrParams) as typeof inWindowIncompleteOcr;
    }

    return {
      hits,
      inWindowIncompleteOcr,
      declarationsJson: covRow?.declarations_json ?? null,
    };
  } finally {
    db.close();
  }
}

export async function runSearchChildSubprocess(): Promise<void> {
  const raw = await new Response(Bun.stdin.stream()).text();
  const req = JSON.parse(raw.trim()) as SearchChildReq;
  try {
    const res = executeSnapshotFtsQuerySync(req);
    await Bun.write(Bun.stdout, JSON.stringify({ ok: true, result: res }) + '\n');
  } catch (err) {
    await Bun.write(Bun.stdout, JSON.stringify({ ok: false, error: (err as Error).message }) + '\n');
    process.exit(1);
  }
}

if (import.meta.main) {
  await runSearchChildSubprocess();
}
