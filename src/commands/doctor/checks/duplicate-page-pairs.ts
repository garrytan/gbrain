/**
 * The delete advice of `content_hash_duplicates` (#2250). A pair is a top-level page and a page in a folder with the
 * same content and the same last path part: `x` and `people/x`. An import run one folder too deep leaves such a pair, and
 * so does copying a note into an archive folder. People and agents follow the printed command, and 72 hours after the
 * delete the purge takes the page and every row on it, so the command is printed only for a top-level page that holds
 * nothing its copy lacks: no file of its own, no row another page or a person put on it, no earlier version. Any other
 * pair is listed with what the top-level page holds, for the person to decide.
 */
import { existsSync, readdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { BrainEngine } from '../../../core/engine.ts';
import { DERIVED_LINK_SOURCES } from '../../../core/persistence/twin-merge.ts';
import { slugifyPath } from '../../../core/sync.ts';
import { resolvePageWriteTarget } from '../../../core/write-through.ts';

export interface DuplicatePagePair { source_id: string; bare: string; twin: string }

interface PairHoldings extends DuplicatePagePair { holds: string }

/** What the top-level page `b` holds that its copy `t` does not; rows both pages derive from the same body don't count. */
const HOLDINGS_SQL = `SELECT b.source_id, b.slug AS bare, t.slug AS twin, concat_ws(', ',
    CASE WHEN b.compiled_truth IS DISTINCT FROM t.compiled_truth OR b.timeline IS DISTINCT FROM t.timeline THEN 'different text' END,
    CASE WHEN EXISTS (SELECT 1 FROM links l WHERE (l.to_page_id = b.id AND l.from_page_id <> b.id)
        OR ((l.from_page_id = b.id OR l.origin_page_id = b.id) AND NOT (COALESCE(l.link_source, '') = ANY($2::text[]))))
      OR EXISTS (SELECT 1 FROM link_transitions r WHERE (r.to_page_id = b.id AND r.from_page_id <> b.id)
        OR ((r.from_page_id = b.id OR r.origin_page_id = b.id) AND r.producer IN ('explicit', 'manual'))) THEN 'links' END,
    CASE WHEN EXISTS (SELECT 1 FROM timeline_entries e WHERE e.event_page_id = b.id)
      OR EXISTS (SELECT 1 FROM timeline_entries e WHERE e.page_id = b.id AND NOT EXISTS (SELECT 1 FROM timeline_entries o
        WHERE o.page_id = t.id AND o.date = e.date AND md5(o.summary) = md5(e.summary) AND o.source = e.source AND o.detail = e.detail)) THEN 'timeline entries' END,
    CASE WHEN EXISTS (SELECT 1 FROM facts f WHERE f.source_id = b.source_id AND (f.entity_slug = b.slug OR f.source_markdown_slug = b.slug)
        AND NOT EXISTS (SELECT 1 FROM facts o WHERE o.source_id = f.source_id AND o.fact = f.fact AND (o.expired_at IS NULL OR f.expired_at IS NOT NULL)
          AND o.entity_slug = CASE WHEN f.entity_slug = b.slug THEN t.slug ELSE f.entity_slug END
          AND COALESCE(o.source_markdown_slug, '') = CASE WHEN f.source_markdown_slug = b.slug THEN t.slug ELSE COALESCE(f.source_markdown_slug, '') END)) THEN 'facts' END,
    CASE WHEN EXISTS (SELECT 1 FROM takes k WHERE k.page_id = b.id AND NOT EXISTS (SELECT 1 FROM takes o WHERE o.page_id = t.id AND o.row_num = k.row_num
        AND o.claim = k.claim AND o.holder = k.holder AND o.active = k.active AND o.resolved_at IS NOT DISTINCT FROM k.resolved_at)) THEN 'takes' END,
    CASE WHEN EXISTS (SELECT 1 FROM tags g WHERE g.page_id = b.id AND NOT EXISTS (SELECT 1 FROM tags o WHERE o.page_id = t.id AND o.tag = g.tag)) THEN 'tags' END,
    CASE WHEN EXISTS (SELECT 1 FROM raw_data r WHERE r.page_id = b.id AND NOT EXISTS (SELECT 1 FROM raw_data o WHERE o.page_id = t.id AND o.source = r.source AND o.data = r.data)) THEN 'raw data' END,
    CASE WHEN EXISTS (SELECT 1 FROM files a WHERE a.page_id = b.id OR (a.source_id = b.source_id AND a.page_slug = b.slug)) THEN 'attachments' END,
    CASE WHEN EXISTS (SELECT 1 FROM slug_aliases a WHERE a.source_id = b.source_id AND a.canonical_slug = b.slug)
      OR EXISTS (SELECT 1 FROM page_aliases a WHERE a.source_id = b.source_id AND a.slug = b.slug AND NOT EXISTS (SELECT 1 FROM page_aliases o
        WHERE o.source_id = a.source_id AND o.slug = t.slug AND o.alias_norm = a.alias_norm))
      OR EXISTS (SELECT 1 FROM entity_identities i WHERE i.page_id = b.id) THEN 'other names' END,
    CASE WHEN EXISTS (SELECT 1 FROM page_versions v WHERE v.page_id = b.id) THEN 'earlier versions' END) AS holds
  FROM jsonb_to_recordset($1::text::jsonb) AS v(source_id text, bare text, twin text)
  JOIN pages b ON b.source_id = v.source_id AND b.slug = v.bare AND b.deleted_at IS NULL
  JOIN pages t ON t.source_id = v.source_id AND t.slug = v.twin AND t.deleted_at IS NULL
  ORDER BY b.source_id, b.slug`;

/** The page's own file, the one a delete would remove, or that this host cannot tell. A brain without a folder has none. */
async function heldFile(engine: BrainEngine, page: DuplicatePagePair): Promise<string | null> {
  const target = await resolvePageWriteTarget(engine, page.bare, page.source_id);
  if (!target.ok) return target.skipped === 'no_repo_configured' ? null : 'files this machine cannot read';
  if (existsSync(target.filePath)) return 'its own file';
  const folder = dirname(target.filePath);
  return existsSync(folder) && readdirSync(folder).some(name => /\.mdx?$/i.test(name) && slugifyPath(name) === page.bare) ? 'its own file' : null;
}

export interface DuplicatePairAdvice { parts: string[]; details: { sample_pairs: string[]; undecided_pair_count: number; sample_undecided_pairs: string[] } }

export async function duplicatePairAdvice(engine: BrainEngine, pairs: DuplicatePagePair[], atLeast: string): Promise<DuplicatePairAdvice> {
  const rows = pairs.length === 0 ? [] : await engine.executeRaw<PairHoldings>(HOLDINGS_SQL, [JSON.stringify(pairs), DERIVED_LINK_SOURCES]);
  const removable: PairHoldings[] = [];
  const undecided: string[] = [];
  for (const row of rows) {
    const holds = [await heldFile(engine, row), row.holds].filter(Boolean).join(', ');
    if (holds) undecided.push(`${row.bare} <-> ${row.twin} (source ${row.source_id}; holds ${holds})`);
    else removable.push(row);
  }
  const parts: string[] = [];
  const samples = removable.slice(0, 5);
  const sources = [...new Set(removable.map(row => row.source_id))].sort();
  if (removable.length > 0) {
    // `gbrain delete` soft-deletes in the active source, so the command pins the pairs' source; --force because page
    // writes are revisioned and a delete naming neither --force nor --expected-revision is refused.
    const several = sources.length > 1;
    const sourceNote = several ? ` (pairs span sources ${sources.join(', ')}; run it once per pair with that pair's source)` : '';
    parts.push(
      `${atLeast}${removable.length} content-hash duplicate pair(s) detected (same content, differing slug forms — ` +
      `usually an import run from the wrong root, which drops the path prefix). ` +
      `Sample: ${samples.map(row => `${row.bare} <-> ${row.twin}${several ? ` (source ${row.source_id})` : ''}`).join('; ')}. ` +
      `Fix: GBRAIN_SOURCE=${several ? '<source-id>' : sources[0]} gbrain delete <bare-slug> --force for each pair${sourceNote}.` +
      (removable.length > samples.length ? ' Delete only the pairs named here, then run doctor again for the next ones.' : ''),
    );
  }
  if (undecided.length > 0) {
    parts.push(
      `${atLeast}${undecided.length} content-hash duplicate pair(s) whose top-level page holds something its copy does not. ` +
      `Sample: ${undecided.slice(0, 5).join('; ')}. Do not delete the top-level page: the purge 72 hours later would remove what it holds for good. ` +
      `Ask the user whether both pages should stay.`,
    );
  }
  return { parts, details: {
    sample_pairs: samples.map(row => `${row.bare} <-> ${row.twin}`),
    undecided_pair_count: undecided.length, sample_undecided_pairs: undecided.slice(0, 5),
  } };
}
