/**
 * `gbrain repair timeline-comments` (#6184): clean timeline rows the
 * inline-citation parser filed from adjacent HTML comments (a section's
 * `<!-- AUTO:... END -->` marker, a materialized-row marker) and the
 * materialized bullets that wrote those comments back into the page.
 *
 * Per page, one revision-bound `put_page` drops every materialized bullet whose
 * line carries comment markup (gbrain wrote it; the user's own bullets are
 * left alone), then one coordinated transaction under the page lock fixes the
 * rows still carrying markup: a row whose summary is only markup is deleted, a
 * row with markup around real text is rewritten to the stripped text (or
 * deleted when that stripped tuple already exists on the page). Rewritten
 * rows are database-only afterwards and are rendered back as clean marked
 * bullets by the next writer. Preview first; a second apply finds nothing.
 */
import type { BrainEngine } from '../engine.ts';
import type { TimelineMarkupRow } from '../engine-members/part7b-7375-f.ts';
import { serializePageToMarkdown } from '../markdown.ts';
import { TIMELINE_COMMENT_MARKUP } from '../persistence/canonical-projections.ts';
import { withCoordinatedWrite } from '../persistence/context.ts';
import { maintenanceAttribution, maintenanceTransaction } from '../persistence/attribution.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';
import { submitPageMutation } from '../persistence/page-mutations.ts';
import { materializedMarkerHash } from '../timeline-marker.ts';
import { stripHtmlComments } from '../timeline-citations.ts';
import { SEGMENTED_SAMPLE } from './timeline.ts';
import { repairRequestId, type RepairHandler, type RepairItem, type RepairScope, type RepairCursor } from './core.ts';

type MarkupRow = TimelineMarkupRow;

const clean = (text: string) => stripHtmlComments(text).replace(/\s+/g, ' ').trim();

/** The body without materialized bullets (marker, bullet, indented detail) whose bullet line carries comment markup. */
export function dropCommentBullets(body: string): string {
  const lines = body.split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (materializedMarkerHash(lines[i]!) && i + 1 < lines.length && /^\s*[-*+]\s/.test(lines[i + 1]!) && TIMELINE_COMMENT_MARKUP.test(lines[i + 1]!)) {
      i++;
      while (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1]!) && !/^[ \t]*[-*+] /.test(lines[i + 1]!)) i++;
      continue;
    }
    kept.push(lines[i]!);
  }
  return kept.join('\n');
}

/** Rows of one page still carrying markup, fixed under the page lock: deleted, or rewritten to their stripped tuple. */
async function cleanRows(engine: BrainEngine, page: { id: number; slug: string; source_id: string }): Promise<number> {
  const run = async (tx: BrainEngine) => {
    await tx.lockPageKeys([{ sourceId: page.source_id, slug: page.slug }]);
    let fixed = 0;
    const markup = await tx.listTimelineMarkupRows({ pageId: page.id });
    // The page's own rows, read once under the page lock and counted by `(date, source, summary)`, kept current as each row is
    // deleted or rewritten, so the twin test sees what a fresh lookup would without reading the whole timeline per row.
    const tupleOf = (date: string, source: string, summary: string) => JSON.stringify([date, source, summary]);
    const tuples = new Map<number, string>();
    const counts = new Map<string, number>();
    const count = (tuple: string, by: number) => counts.set(tuple, (counts.get(tuple) ?? 0) + by);
    if (markup.length) {
      for (const r of await tx.listStoredTimelineRowsOrdered(page.id)) {
        const tuple = tupleOf(r.date, r.source, r.summary);
        tuples.set(Number(r.id), tuple);
        count(tuple, 1);
      }
    }
    for (const row of markup) {
      const next = { source: clean(row.source), summary: clean(row.summary), detail: clean(row.detail ?? '') };
      const id = Number(row.id);
      const own = tuples.get(id);
      const nextTuple = tupleOf(row.date, next.source, next.summary);
      // A twin is another row of the same tuple: the tuple's count without this row's own.
      const twin = next.summary && (counts.get(nextTuple) ?? 0) - (own === nextTuple ? 1 : 0) > 0;
      if (!next.summary || twin) {
        await tx.removeTimelineRows(page.id, [{ id: row.id, date: row.date, source: row.source, summary: row.summary, detail: row.detail, removed: false }]);
        if (own !== undefined) { count(own, -1); tuples.delete(id); }
      } else {
        await tx.rewriteTimelineRow({ id: row.id, source: next.source, summary: next.summary, detail: next.detail });
        if (own !== undefined) { count(own, -1); count(nextTuple, 1); tuples.set(id, nextTuple); }
      }
      fixed++;
    }
    return fixed;
  };
  if (!await managedPersistenceEnabled(engine)) return maintenanceTransaction(engine, run);
  const attribution = await maintenanceAttribution(engine);
  return engine.transaction(tx => withCoordinatedWrite(tx, [page.source_id], () => run(tx), attribution));
}

export const timelineCommentsRepair: RepairHandler = {
  kind: 'timeline-comments',
  async plan(engine: BrainEngine, scope: RepairScope, after: RepairCursor | null) {
    const all = await engine.listTimelineMarkupRows({ sourceIds: scope.source_ids, afterId: after?.id ?? 0 });
    const rows = all.filter(row => row.body_storage !== 'segmented');
    const segmented = [...new Map(all.filter(row => row.body_storage === 'segmented').map(row => [row.page_id, `${row.source_id}:${row.slug}`])).values()];
    const pages = await engine.listMaterializedMarkerPages(scope.source_ids, after?.id ?? 0);
    const bullets = new Map(pages.map(p => [p.id, p] as const));
    const byPage = new Map<number, { id: number; source_id: string; slug: string; rows: MarkupRow[]; bullets: boolean; chars: number }>();
    for (const page of pages) {
      const body = `${page.compiled_truth}\n${page.timeline ?? ''}`;
      if (dropCommentBullets(body) !== body) byPage.set(page.id, { id: page.id, source_id: page.source_id, slug: page.slug, rows: [], bullets: true, chars: body.length });
    }
    for (const row of rows) {
      const entry = byPage.get(row.page_id) ?? { id: row.page_id, source_id: row.source_id, slug: row.slug, rows: [], bullets: false,
        chars: (bullets.get(row.page_id)?.compiled_truth.length ?? 0) + (bullets.get(row.page_id)?.timeline?.length ?? 0) };
      entry.rows.push(row);
      byPage.set(row.page_id, entry);
    }
    const items: RepairItem[] = [...byPage.values()].sort((a, b) => a.id - b.id).map(p => ({ cursor: { phase: 0, id: p.id }, source_id: p.source_id, slug: p.slug,
      chars: p.chars, action: [p.bullets ? 'drop comment bullets' : '', p.rows.length ? `clean ${p.rows.length} row(s)` : ''].filter(Boolean).join(', ') }));
    const warnings = segmented.length ? [`segmented_pages: ${all.length - rows.length} timeline row(s) with comment markup on ${segmented.length} segmented page(s) `
      + `(${segmented.slice(0, SEGMENTED_SAMPLE).join(', ')}${segmented.length > SEGMENTED_SAMPLE ? ', …' : ''}) are left as they are: this repair rewrites a whole body as one string, `
      + 'so it does not handle segmented pages, and no command does yet.'] : [];
    return { ...(warnings.length ? { warnings } : {}), items, residuals: {
      comment_only_rows: rows.filter(r => !clean(r.summary)).length,
      comment_bearing_rows: rows.filter(r => !!clean(r.summary)).length,
      pages_with_comment_bullets: [...byPage.values()].filter(p => p.bullets).length,
      ...(segmented.length ? { segmented_pages: segmented.length, segmented_rows: all.length - rows.length } : {}),
    } };
  },
  async apply(ctx, item) {
    const snapshot = await ctx.engine.readPageSnapshot(item.slug, { sourceId: item.source_id });
    if (!snapshot) return false;
    const next = { compiled_truth: dropCommentBullets(snapshot.page.compiled_truth), timeline: dropCommentBullets(snapshot.page.timeline ?? '') };
    const rewrite = next.compiled_truth !== snapshot.page.compiled_truth || next.timeline !== (snapshot.page.timeline ?? '');
    if (rewrite) {
      await submitPageMutation(ctx, { operation: 'put_page', params: { slug: item.slug, source_id: item.source_id,
        content: serializePageToMarkdown({ ...snapshot.page, ...next }, snapshot.tags), expected_revision: snapshot.revision,
        request_id: await repairRequestId(ctx, 'timeline-comments', item, snapshot.revision) } });
    }
    const fixed = await cleanRows(ctx.engine, { id: snapshot.page.id, slug: item.slug, source_id: item.source_id });
    return rewrite || fixed > 0;
  },
};
