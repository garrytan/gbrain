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
  chanceMatches,
  evaluateLibraryRelevance,
  type InconclusiveSearch,
  MAX_CHANCE_MATCHES,
  MIN_PASSAGES_FOR_CHANCE,
  POOR_OCR_SQL,
  UNDATED_SQL,
} from '../core/libraries/coverage.ts';
import { hasUnsplitScript, indexHasUnsplitScript } from './unsplit-script.ts';
import type { LibraryCoverageDeclarations } from '../core/libraries/types.ts';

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
  /** The question's words may stand together here by chance, so the passage is offered instead of quoted. */
  by_chance?: true;
}

/** First bytes the child writes, once it can search. The parent's search deadline starts here, not at spawn. */
export const SEARCH_CHILD_READY = '\n';

export interface SearchChildResult {
  hits: RawFtsHitRow[];
  inWindowIncompleteOcr: Array<{ doc_date: string | null; scan_ref: string | null; ocr_status: string }>;
  unverifiedInScope?: { uncertain_items?: number; undated_documents: number };
  /** Set when nothing matched and that doesn't mean the words are absent. */
  inconclusive?: InconclusiveSearch;
  declarationsJson: string | null;
}

/** Sorts after any time of day, so an `until` date includes timestamps on that day. */
const endOfDay = (until: string): string => `${until.slice(0, 10)}~`;

/**
 * How many passages would hold the same words of the question by chance, per hit. Undefined when the question or the
 * library is too small to tell. The index counts the words, so they are split and stemmed the way the search does it.
 */
function chanceByDoc(db: Database, terms: readonly string[], docIds: readonly number[]): Map<number, number> | undefined {
  const passages = (db.query('SELECT COUNT(*) AS n FROM documents').get() as { n: number }).n;
  if (passages < MIN_PASSAGES_FOR_CHANCE || terms.length < 2 || docIds.length === 0) return undefined;
  const count = db.query('SELECT COUNT(*) AS n FROM documents_fts WHERE documents_fts MATCH ?');
  const holds = db.query('SELECT rowid AS id FROM documents_fts WHERE documents_fts MATCH ? AND rowid IN (SELECT value FROM json_each(?))');
  const ids = JSON.stringify(docIds);
  const words = terms.map((t) => {
    const match = `"${t.replace(/"/g, '""')}"`;
    return {
      share: (count.get(match) as { n: number }).n / passages,
      docs: new Set((holds.all(match, ids) as Array<{ id: number }>).map((r) => r.id)),
    };
  });
  return new Map(docIds.map((id) => [id, chanceMatches(passages, words.map((w) => ({ share: w.share, found: w.docs.has(id) })))]));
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
      params.push(endOfDay(req.until));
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
      if (querySignals && !req.explicitScope && querySignals.quotedPhrases.length === 0) {
        const passed = hits.filter((h) => h.relevance?.passed);
        const chance = chanceByDoc(db, querySignals.meaningfulTerms, passed.map((h) => h.doc_id));
        for (const h of passed) if ((chance?.get(h.doc_id) ?? 0) > MAX_CHANCE_MATCHES) h.by_chance = true;
      }
    }

    let inWindowIncompleteOcr: Array<{ doc_date: string | null; scan_ref: string | null; ocr_status: string }> = [];
    let unverifiedInScope: SearchChildResult['unverifiedInScope'];
    let inconclusive: InconclusiveSearch | undefined;
    const dated = Boolean(req.since || req.until);
    const zeroMatch = req.explicitScope === true && !hits.some((h) => h.relevance?.passed !== false);
    if (dated || zeroMatch) {
      const windowSql = ['1 = 1'];
      const scopeParams: string[] = [];
      if (req.since) { windowSql.push('doc_date >= ?'); scopeParams.push(req.since.slice(0, 10)); }
      if (req.until) { windowSql.push('doc_date <= ?'); scopeParams.push(endOfDay(req.until)); }
      let scopeSql = windowSql.join(' AND ');
      if (dated && zeroMatch) scopeSql = `(${UNDATED_SQL} OR (${scopeSql}))`;
      if (req.publicationKey) { scopeSql += ' AND publication_key = ?'; scopeParams.push(req.publicationKey); }
      inWindowIncompleteOcr = db.query(
        `SELECT doc_date, scan_ref, ocr_status FROM documents
          WHERE ${POOR_OCR_SQL} AND ${scopeSql} LIMIT 20`,
      ).all(...scopeParams) as typeof inWindowIncompleteOcr;

      if (zeroMatch) {
        if (hits.length > 0) inconclusive = 'left_out';
        else if (hasUnsplitScript(req.rawQuery ?? req.ftsQuery) || indexHasUnsplitScript(db)) inconclusive = 'unsplit_script';
        else if (req.ftsQuery.trim() === '') inconclusive = 'no_searchable_word';
        const declared = covRow && (JSON.parse(covRow.declarations_json) as LibraryCoverageDeclarations).uncertain_items;
        const keys = [...new Set((declared ?? []).map((u) => u.key))];
        const placed = keys.length === 0 ? [] : db.query(
          `SELECT object_key, MAX(CASE WHEN ${scopeSql} THEN 1 ELSE 0 END) AS in_scope
             FROM documents WHERE object_key IN (SELECT value FROM json_each(?)) GROUP BY object_key`,
        ).all(...scopeParams, JSON.stringify(keys)) as Array<{ object_key: string; in_scope: number }>;
        const undated = !dated ? 0 : (db.query(
          `SELECT COUNT(*) AS n FROM documents WHERE ${UNDATED_SQL}${req.publicationKey ? ' AND publication_key = ?' : ''}`,
        ).get(...(req.publicationKey ? [req.publicationKey] : [])) as { n: number }).n;
        unverifiedInScope = {
          ...(covRow ? { uncertain_items: keys.length - placed.filter((p) => !p.in_scope).length } : {}),
          undated_documents: undated,
        };
      }
    }

    return {
      hits,
      inWindowIncompleteOcr,
      ...(unverifiedInScope ? { unverifiedInScope } : {}),
      ...(inconclusive ? { inconclusive } : {}),
      declarationsJson: covRow?.declarations_json ?? null,
    };
  } finally {
    db.close();
  }
}

export async function runSearchChildSubprocess(): Promise<void> {
  await Bun.write(Bun.stdout, SEARCH_CHILD_READY);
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
