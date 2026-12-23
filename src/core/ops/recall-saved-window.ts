/**
 * recall's `since_by: "saved"` arm: the facts saved since a position, whatever day they are about. A reader that keeps
 * a position (a thin client's `gbrain recall --since-last-run`) cannot use the event-time window: a fact saved after
 * the position about an earlier day is outside it, and the next position is past it. Rows come oldest page first; a full
 * page returns `resume_after`, which the caller passes back as `since` and `after_fact_id`.
 */
import type { OperationContext } from './contract.ts';
import { verbError } from './contract.ts';
import type { FactRow, RecallFactReadOpts } from '../engine.ts';
import { resolveEntitySlug } from '../entities/resolve.ts';
import { namesakesOrMerge, unlinkedNamesakes, type EntityCandidate } from '../facts/question-recall.ts';
import { oldestSavedPage, resumeAfterPage, type SavedPoint } from '../facts/saved-page.ts';
import { factEntitySlugs } from '../mentions/siblings.ts';
import { appliesRemoteReadPolicy } from '../search/private-visibility.ts';

const MICROSECOND_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/** The window start when the call asks for save time, else null. A combination that could not apply it is refused. */
export function savedWindowStart(p: Record<string, unknown>, since: Date | null, question: string | null): SavedPoint | null {
  const after = p.after_fact_id;
  const refuse = (message: string, suggestion: string) => verbError('invalid_params', `recall: ${message}`, suggestion);
  if (p.since_by !== 'saved') {
    if (after !== undefined && after !== null) throw refuse('after_fact_id needs since_by "saved".', 'Pass since, since_by "saved" and after_fact_id together, as resume_after gave them.');
    return null;
  }
  if (!since || question !== null || p.supersessions === true) {
    throw refuse('since_by "saved" needs since, and does not combine with question or supersessions.', 'Pass since, or drop since_by.');
  }
  if (p.max_chars !== undefined || p.budget_tokens !== undefined) {
    throw refuse('since_by "saved" does not combine with max_chars or budget_tokens: they would cut facts that the next page then skips.', 'Pass a smaller limit instead.');
  }
  if (after !== undefined && after !== null && (!Number.isSafeInteger(after) || (after as number) < 0)) {
    throw refuse('after_fact_id must be a fact id.', 'Pass resume_after.after_fact_id of the previous page unchanged.');
  }
  const raw = String(p.since).trim();
  return { createdAt: MICROSECOND_ISO.test(raw) ? raw : since.toISOString(), id: (after as number | undefined) ?? 0 };
}

export interface SavedWindow {
  rows: FactRow[];
  ambiguousEntity: EntityCandidate[] | null;
  mergedSources: [string, string] | null;
  /** What the response adds: the window it applied, when it was read, and where the next page starts. */
  fields: { since_by: 'saved'; read_at: string; resume_after?: { since: string; after_fact_id: number } };
}

export async function readSavedWindow(ctx: OperationContext, sources: string[], start: SavedPoint, limit: number, entity: string | null, opts: RecallFactReadOpts): Promise<SavedWindow> {
  const read_at = new Date().toISOString();
  const perSource = await Promise.all(sources.map(async src => {
    const slug = entity ? (await resolveEntitySlug(ctx.engine, src, entity, { excludePrivate: opts.excludePrivate })) ?? entity : undefined;
    const slugs = slug ? await factEntitySlugs(ctx.engine, src, slug, { excludePrivate: appliesRemoteReadPolicy(ctx.remote) }).catch(() => [slug]) : [undefined];
    const rows = (await Promise.all(slugs.map(entitySlug => ctx.engine.listFactsKeyset(src, start, { ...opts, limit, entitySlug })))).flat();
    return { slug, rows };
  }));
  const clash = await namesakesOrMerge(ctx, entity
    ? await unlinkedNamesakes(ctx.engine, perSource.map(s => s.rows.map(r => ({ source_id: r.source_id, entity_slug: s.slug ?? r.entity_slug })))) : null);
  const rows = clash.ambiguousEntity ? [] : oldestSavedPage(perSource.flatMap(s => s.rows), limit);
  const next = resumeAfterPage(rows, limit);
  return { rows, ...clash, fields: { since_by: 'saved', read_at, ...(next ? { resume_after: { since: next.createdAt, after_fact_id: next.id } } : {}) } };
}
