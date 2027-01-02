/**
 * #12126: federated source resolution and multi-source local read helpers for
 * the `gbrain recall` CLI (non-verb arms: entity, --grep, --since, --session,
 * --supersessions, --since-last-run, bare). Keeps single-source reads on the
 * direct fast path and matches the `recall` operation's federated scope.
 */
import { EARLIEST_FACT_EVENT_TIME } from '../core/facts/event-time.ts';
import { clampSearchLimit, MAX_SEARCH_LIMIT, type BrainEngine, type FactRow } from '../core/engine.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import {
  readRecallCursor,
  readUnpinnedRecallCursor,
  type CursorVariant,
  type RecallCursor,
} from '../core/recall-cursor-state.ts';
import { resolveEntitySlug, resolveEntitySlugWithSource } from '../core/entities/resolve.ts';
import type { EntityCandidate } from '../core/facts/question-recall.ts';
import { oldestSavedPage } from '../core/facts/saved-page.ts';
import { localFederatedSourceIds, resolveSourceWithTier } from '../core/source-resolver.ts';
import type { ParsedFlags, RecallRouting } from './recall.ts';

export const AMBIGUOUS_ENTITY_SUGGESTION = 'These are different entities in different sources. Pass source_id to read one, or link them with entity_identity_link if they are the same.';

const SOURCE_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

export async function resolveRecallSourceScope(
  engine: BrainEngine,
  flagValue: string,
  thinClient: boolean,
  sourceExplicit: boolean,
  routing: RecallRouting,
): Promise<{ sourceId: string; sourceIds: string[]; pinned: boolean }> {
  if (thinClient) {
    if (sourceExplicit || flagValue !== 'default') return { sourceId: flagValue, sourceIds: [flagValue], pinned: true };
    const env = Object.hasOwn(routing, 'env') ? routing.env : process.env.GBRAIN_SOURCE;
    const pinnedEnv = Boolean(env && env.length > 0 && SOURCE_ID_RE.test(env));
    const id = pinnedEnv ? env! : 'default';
    return { sourceId: id, sourceIds: [id], pinned: pinnedEnv };
  }
  let resolved: Awaited<ReturnType<typeof resolveSourceWithTier>>;
  try {
    resolved = await resolveSourceWithTier(
      engine,
      sourceExplicit || flagValue !== 'default' ? flagValue : null,
      routing.cwd,
      { env: routing.env },
    );
  } catch (err) {
    rethrowCapabilityRefusal(err);
    process.stderr.write(
      `[recall] source not registered: ${flagValue}. Falling back to literal value.\n`,
    );
    return {
      sourceId: flagValue,
      sourceIds: [flagValue],
      pinned: true,
    };
  }
  const pinned = resolved.tier === 'flag' || resolved.tier === 'env' || resolved.tier === 'dotfile';
  const federated = await localFederatedSourceIds(engine, resolved.source_id, resolved.tier).catch(err => {
    rethrowCapabilityRefusal(err);
    return undefined;
  });
  const sourceIds = federated && federated.length > 1 ? federated : [resolved.source_id];
  return { sourceId: resolved.source_id, sourceIds, pinned };
}

/** Rows of equal time go by when they were saved, and then stay in the order of their list: the query compares microseconds, which a Date has lost. */
export function mergeNewestFacts(
  lists: FactRow[][],
  limit: number,
  keyOf: (r: FactRow) => Date | string | null | undefined,
): FactRow[] {
  const capped = clampSearchLimit(limit, 50, MAX_SEARCH_LIMIT);
  if (lists.length === 1) return lists[0]!.slice(0, capped);
  const time = (r: FactRow) => {
    const v = keyOf(r);
    return (v instanceof Date ? v.getTime() : v ? Date.parse(String(v)) : 0) || 0;
  };
  return lists.flat().sort((a, b) => time(b) - time(a) || b.created_at.getTime() - a.created_at.getTime()).slice(0, capped);
}

export interface RecallLocalHelpers {
  entityFactSlugs: (engine: BrainEngine, sourceId: string, slug: string, named: string) => Promise<string[]>;
  entityTextFallbackApplies: (flags: ParsedFlags, matched: number) => boolean;
  noteEntityTextFallback: (entity: string, matched: number) => void;
  splitMayMatch: (engine: BrainEngine, sourceId: string, names: string[]) => Promise<boolean>;
  entitySplitApplies: (flags: ParsedFlags) => boolean;
  entitySplitSpans: (positional: string) => Array<{ name: string; topic: string }>;
  noteEntitySplit: (positional: string, name: string, slug: string, topic: string, n: number) => void;
  rankByTopic: (rows: FactRow[], topic: string) => FactRow[];
  onAmbiguousEntity?: (candidates: EntityCandidate[]) => void;
  rowFilter?: (rows: FactRow[]) => FactRow[];
}

export async function listRowsLocalFederated(
  engine: BrainEngine,
  flags: ParsedFlags,
  sourceIds: string[],
  resolvedSince: Date | null,
  helpers: RecallLocalHelpers,
  /** Skips rows of each session, window or unfiltered read; an entity or supersession read takes none. */
  offset = 0,
): Promise<FactRow[]> {
  if (flags.supersessions) {
    const lists = await Promise.all(sourceIds.map(src => engine.listSupersessions(src, {
      since: resolvedSince ?? undefined,
      limit: flags.limit,
      eligibility: {},
    })));
    return mergeNewestFacts(lists, flags.limit, r => r.expired_at ?? r.valid_until ?? r.created_at);
  }
  const windowEventTime = !flags.sinceLastRun;
  const windowIncludeUndated = flags.today || flags.sinceLastRun;
  if (flags.entity) {
    const perSource = await Promise.all(sourceIds.map(async src => {
      const slug = (await resolveEntitySlug(engine, src, flags.entity!)) ?? flags.entity!;
      const slugs = await helpers.entityFactSlugs(engine, src, slug, flags.entity!);
      const lists = await Promise.all(slugs.map(entitySlug => resolvedSince
        ? engine.listFactsSince(src, resolvedSince, {
            eventTime: windowEventTime,
            includeUndated: windowIncludeUndated,
            entitySlug,
            sessionId: flags.sessionId || undefined,
            activeOnly: !flags.includeExpired,
            limit: flags.limit,
            grep: flags.grep ?? undefined,
            excludeAuditRows: true,
            eligibility: {},
          })
        : engine.listFactsByEntity(src, entitySlug, {
            sessionId: flags.sessionId || undefined,
            activeOnly: !flags.includeExpired,
            limit: flags.limit,
            grep: flags.grep ?? undefined,
            excludeAuditRows: true,
            eligibility: {},
          })));
      const filteredLists = helpers.rowFilter ? lists.map(l => helpers.rowFilter!(l)) : lists;
      return { slug, lists: filteredLists, rows: filteredLists.flat() };
    }));
    if (sourceIds.length > 1) {
      const { unlinkedNamesakes } = await import('../core/facts/question-recall.ts');
      const ambiguous = await unlinkedNamesakes(engine, perSource.map(p => p.rows.map(r => ({ ...r, entity_slug: p.slug }))));
      if (ambiguous) {
        helpers.onAmbiguousEntity?.(ambiguous);
        return [];
      }
    }
    const filter = (rs: FactRow[]) => (helpers.rowFilter ? helpers.rowFilter(rs) : rs);
    const rows = mergeNewestFacts(
      perSource.flatMap(p => p.lists),
      flags.limit,
      resolvedSince && !windowEventTime ? r => r.created_at : r => r.valid_from ?? r.created_at,
    );
    if (helpers.entityTextFallbackApplies(flags, rows.length)) {
      const textLists = await Promise.all(sourceIds.map(src => engine.listFactsSince(src, resolvedSince ?? EARLIEST_FACT_EVENT_TIME, {
        eventTime: resolvedSince ? windowEventTime : true,
        includeUndated: !resolvedSince || windowIncludeUndated,
        activeOnly: !flags.includeExpired,
        limit: flags.limit,
        grep: flags.entity!.toLowerCase(),
        excludeAuditRows: true,
        eligibility: {},
      })));
      const textRows = filter(mergeNewestFacts(
        textLists,
        flags.limit,
        resolvedSince && !windowEventTime ? r => r.created_at : r => r.valid_from ?? r.created_at,
      ));
      if (textRows.length > 0) {
        helpers.noteEntityTextFallback(flags.entity, textRows.length);
        return textRows;
      }
    }
    return rows;
  }
  if (flags.sessionId) {
    const lists = await Promise.all(sourceIds.map(src => resolvedSince
      ? engine.listFactsSince(src, resolvedSince, {
          eventTime: windowEventTime,
          includeUndated: windowIncludeUndated,
          sessionId: flags.sessionId!,
          activeOnly: !flags.includeExpired,
          limit: flags.limit,
          offset,
          grep: flags.grep ?? undefined,
          excludeAuditRows: true,
          eligibility: {},
        })
      : engine.listFactsBySession(src, flags.sessionId!, {
          activeOnly: !flags.includeExpired,
          limit: flags.limit,
          offset,
          grep: flags.grep ?? undefined,
          excludeAuditRows: true,
          eligibility: {},
        })));
    const sessionRows = mergeNewestFacts(lists, flags.limit, resolvedSince && windowEventTime ? r => r.valid_from ?? r.created_at : r => r.created_at);
    return helpers.rowFilter ? helpers.rowFilter(sessionRows) : sessionRows;
  }
  if (resolvedSince) {
    const lists = await Promise.all(sourceIds.map(src => engine.listFactsSince(src, resolvedSince, {
      eventTime: windowEventTime,
      includeUndated: windowIncludeUndated,
      activeOnly: !flags.includeExpired,
      limit: flags.limit,
      offset,
      grep: flags.grep ?? undefined,
      excludeAuditRows: true,
      eligibility: {},
    })));
    const sinceRows = mergeNewestFacts(lists, flags.limit, windowEventTime ? r => r.valid_from ?? r.created_at : r => r.created_at);
    return helpers.rowFilter ? helpers.rowFilter(sinceRows) : sinceRows;
  }
  const lists = await Promise.all(sourceIds.map(src => engine.listFactsSince(src, EARLIEST_FACT_EVENT_TIME, {
    eventTime: true,
    includeUndated: true,
    activeOnly: !flags.includeExpired,
    limit: flags.limit,
    offset,
    grep: flags.grep ?? undefined,
    excludeAuditRows: true,
    eligibility: {},
  })));
  return mergeNewestFacts(lists, flags.limit, r => r.valid_from ?? r.created_at);
}

export async function fetchCursorPageFederated(
  engine: BrainEngine,
  flags: ParsedFlags,
  sourceIds: string[],
  cursor: RecallCursor,
  helpers: Pick<RecallLocalHelpers, 'entityFactSlugs' | 'entityTextFallbackApplies' | 'noteEntityTextFallback' | 'onAmbiguousEntity'>,
): Promise<FactRow[]> {
  const limit = clampSearchLimit(flags.limit, 50, MAX_SEARCH_LIMIT);
  const after = cursor.resumeAfter ?? { createdAt: cursor.since.toISOString(), id: 0 };
  const page = (src: string, narrow: { entitySlug?: string; grep?: string }) => engine.listFactsKeyset(src, after, {
    activeOnly: !flags.includeExpired,
    limit,
    excludeAuditRows: true,
    eligibility: {},
    grep: flags.grep ?? undefined,
    sessionId: flags.sessionId || undefined,
    ...narrow,
  });
  if (!flags.entity) {
    return oldestSavedPage((await Promise.all(sourceIds.map(src => page(src, {})))).flat(), limit);
  }
  const perSource = await Promise.all(sourceIds.map(async src => {
    const slug = (await resolveEntitySlug(engine, src, flags.entity!)) ?? flags.entity!;
    const slugs = await helpers.entityFactSlugs(engine, src, slug, flags.entity!);
    const rows = (await Promise.all(slugs.map(entitySlug => page(src, { entitySlug })))).flat();
    return { slug, rows };
  }));
  if (sourceIds.length > 1) {
    const { unlinkedNamesakes } = await import('../core/facts/question-recall.ts');
    const ambiguous = await unlinkedNamesakes(engine, perSource.map(p => p.rows.map(r => ({ ...r, entity_slug: p.slug }))));
    if (ambiguous) {
      helpers.onAmbiguousEntity?.(ambiguous);
      return [];
    }
  }
  const byEntity = oldestSavedPage(perSource.flatMap(p => p.rows), limit);
  if (!helpers.entityTextFallbackApplies(flags, byEntity.length)) return byEntity;
  const byText = oldestSavedPage((await Promise.all(sourceIds.map(src => page(src, { grep: flags.entity!.toLowerCase() })))).flat(), limit);
  if (byText.length === 0) return byEntity;
  helpers.noteEntityTextFallback(flags.entity, byText.length);
  return byText;
}

export async function entitySplitLocalFederated(
  engine: BrainEngine,
  flags: ParsedFlags,
  sourceIds: string[],
  resolvedSince: Date | null,
  fetchFor: (srcIds: string[], splitFlags: ParsedFlags) => Promise<FactRow[]>,
  helpers: RecallLocalHelpers,
): Promise<FactRow[]> {
  if (!helpers.entitySplitApplies(flags)) return [];
  const spans = helpers.entitySplitSpans(flags.entity!);
  const names = spans.map(s => s.name);
  const matchingSources = (await Promise.all(sourceIds.map(async src => (await helpers.splitMayMatch(engine, src, names)) ? src : null)))
    .filter((s): s is string => s !== null);
  if (matchingSources.length === 0) return [];
  for (const span of spans) {
    const hits: Array<{ src: string; slug: string }> = [];
    for (const src of matchingSources) {
      const resolved = await resolveEntitySlugWithSource(engine, src, span.name);
      if (resolved && resolved.source !== 'fallback_slugify') hits.push({ src, slug: resolved.slug });
    }
    if (hits.length === 0) continue;
    const perHit = await Promise.all(hits.map(h => fetchFor([h.src], { ...flags, entity: h.slug, entityExplicit: true })));
    if (hits.length > 1) {
      const { unlinkedNamesakes } = await import('../core/facts/question-recall.ts');
      const ambiguous = await unlinkedNamesakes(engine, perHit.map((hitRows, i) => hitRows.map(r => ({ ...r, entity_slug: hits[i]!.slug }))));
      if (ambiguous) {
        helpers.onAmbiguousEntity?.(ambiguous);
        return [];
      }
    }
    const rows = mergeNewestFacts(perHit, flags.limit, r => r.valid_from ?? r.created_at);
    if (!rows.length) continue;
    helpers.noteEntitySplit(flags.entity!, span.name, hits[0]!.slug, span.topic, rows.length);
    return helpers.rankByTopic(rows, span.topic);
  }
  return [];
}

export async function countUnconsolidatedFederated(engine: BrainEngine, sourceIds: string[]): Promise<number> {
  const counts = await Promise.all(sourceIds.map(src => engine.countUnconsolidatedFacts(src)));
  return counts.reduce((a, b) => a + b, 0);
}

/**
 * Stable cursor key for `--since-last-run` / `--watch`: multi-source federated
 * runs use `${sourceId}.fed` (no membership hash, so adding/archiving a source
 * never resets saved recall history), keeping pinned single-source runs isolated.
 */
export function recallCursorKey(sourceId: string, sourceIds: readonly string[]): string {
  const unique = new Set(sourceIds);
  return unique.size > 1 ? `${sourceId}.fed` : sourceId;
}

/**
 * Read the cursor for a local recall scope. On first federated run after upgrade
 * (`${sourceId}.fed` absent), falls back read-only to legacy `${sourceId}` once
 * unless that file was written by an explicitly pinned single-source run.
 */
export function readFederatedRecallCursor(
  sourceId: string,
  sourceIds: readonly string[],
  variant: CursorVariant,
): RecallCursor | null {
  const key = recallCursorKey(sourceId, sourceIds);
  const existing = readRecallCursor(key, variant);
  if (existing || key === sourceId) return existing;
  return readUnpinnedRecallCursor(sourceId, variant);
}
