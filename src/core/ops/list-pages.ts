/**
 * Thin op module for `list_pages` (GST-7094): keeps `gbrain list` off the
 * heavier `ops/pages.ts` page-body/CRUD import graph while preserving the exact
 * canonical `operations` order and behavior.
 */
import { clampSearchLimit } from '../engine.ts';
import { LIST_PAGES_DESCRIPTION } from '../operations-descriptions.ts';
import { resolveExcludePrivatePages } from '../search/private-visibility.ts';
import { isDatetimeInputError } from '../utils.ts';
import { parseSourceIdParam } from './context.ts';
import type { Operation } from './contract.ts';
import { listPagesPagination, listingTruncatedNotice, unusedTypeNotice } from './list-pages-pagination.ts';
import { invalidParam, readFix } from './op-fix.ts';
import { parseSourceIdsParam, requestSourceScope, SOURCE_IDS_PARAM } from './search-source-scope.ts';
import { alsoPrefixes } from './slug-params.ts';
import { WHERE_PARAM, whereOpParam } from './where-param.ts';

const LIST_PAGES_SORT_VALUES = ['updated_desc', 'updated_asc', 'created_desc', 'slug'] as const;
type ListPagesSort = typeof LIST_PAGES_SORT_VALUES[number];

const list_pages: Operation = {
  name: 'list_pages',
  idempotent: true,
  outputRedaction: 'retrieval',
  description: LIST_PAGES_DESCRIPTION,
  params: {
    type: { type: 'string', description: 'Page type.' },
    tag: { type: 'string', description: 'Tag.' },
    limit: { type: 'number', description: 'Remote max 100.' },
    offset: {
      type: 'number', description: 'Rows to skip.', fullSurfaceOnly: true,
    },
    updated_after: {
      type: 'string',
      description: 'ISO time.',
    },
    updated_after_slug: {
      type: 'string',
      description: "Last row's slug (with updated_after).",
    },
    sort: {
      type: 'string', description: 'Default updated_desc.',
      enum: [...LIST_PAGES_SORT_VALUES],
    },
    include_deleted: { type: 'boolean', description: 'Include soft-deleted pages.', fullSurfaceOnly: true },
    slug_prefix: { type: 'string', description: "Literal slug prefix, e.g. 'deals/'.", fullSurfaceOnly: true },
    where: WHERE_PARAM,
    source_id: {
      type: 'string',
      description: "One source, or '__all__'.",
    },
    source_ids: { ...SOURCE_IDS_PARAM, fullSurfaceOnly: true },
  },
  handler: async (ctx, p) => {
    const rawSort = p.sort as string | undefined;
    let sort = rawSort && (LIST_PAGES_SORT_VALUES as readonly string[]).includes(rawSort)
      ? (rawSort as ListPagesSort)
      : undefined;
    const updatedAfter = typeof p.updated_after === 'string' ? p.updated_after : undefined;
    const updatedAfterSlug = typeof p.updated_after_slug === 'string' ? p.updated_after_slug : undefined;
    if (updatedAfterSlug !== undefined && updatedAfter === undefined) {
      throw invalidParam(ctx, 'list_pages', 'updated_after', "list_pages: updated_after_slug requires updated_after (the cursor row's updated_at_iso).", { def: list_pages.params.updated_after, example: '2026-08-11T00:00:00.000000Z' });
    }
    const updatedAfterKeyset = updatedAfter !== undefined && updatedAfterSlug !== undefined
      ? { updatedAt: updatedAfter, slug: updatedAfterSlug }
      : undefined;
    if (updatedAfterKeyset) sort = 'updated_asc';
    const sourceIdParam = parseSourceIdParam(p.source_id, 'list_pages', { allowAll: true });
    const scope = await requestSourceScope(ctx, sourceIdParam, parseSourceIdsParam(ctx, 'list_pages', p.source_ids));
    const excludePrivate = await resolveExcludePrivatePages(ctx.engine, ctx.remote);
    const requestedLimit = p.limit as number | undefined;
    const isLocal = ctx.remote === false;
    const limit = isLocal
      ? clampSearchLimit(requestedLimit, 50, Number.MAX_SAFE_INTEGER)
      : clampSearchLimit(requestedLimit, 50, 100);
    if (!isLocal && requestedLimit !== undefined && Number.isFinite(requestedLimit) && requestedLimit > limit) {
      ctx.logger.warn(`[gbrain] Warning: list limit clamped from ${requestedLimit} to ${limit}; use offset to paginate`);
    }
    const requestedOffset = p.offset as number | undefined;
    const offset =
      requestedOffset !== undefined && Number.isFinite(requestedOffset) && requestedOffset > 0
        ? Math.floor(requestedOffset)
        : undefined;
    const tag = typeof p.tag === 'string' && ctx.remote !== false
      ? (await import('../search/transcript-quote.ts')).unquoteAnyTranscriptText(p.tag)
      : p.tag as string;
    const rows = scope.sourceIds?.length === 0 ? [] : await ctx.engine.listPages({
      type: p.type as any,
      tag,
      limit: limit + 1,
      offset,
      includeDeleted: (p.include_deleted as boolean) === true,
      updated_after: updatedAfterKeyset ? undefined : updatedAfter,
      updatedAfterKeyset,
      sort,
      excludePrivate,
      listColumnsOnly: true,
      where: whereOpParam(ctx, 'list_pages', p.where),
      ...(typeof p.slug_prefix === 'string' && p.slug_prefix ? { slugPrefix: p.slug_prefix, ...alsoPrefixes('slugPrefixAlso', p.slug_prefix) } : {}),
      ...scope,
    }).catch((e: unknown) => {
      if (updatedAfter === undefined || !isDatetimeInputError(e)) throw e;
      throw invalidParam(ctx, 'list_pages', 'updated_after', 'list_pages: updated_after is not a date or timestamp the database can read.', {
        def: list_pages.params.updated_after, example: '2026-08-11T00:00:00Z',
        fix: readFix('Lists pages updated after a well-formed ISO timestamp.', { argv: ['gbrain', 'list', '--updated-after', '2026-08-11T00:00:00Z', '--limit', '1'],
          mcp: { tool: 'list_pages', arguments: { updated_after: '2026-08-11T00:00:00Z', limit: 1 } } }),
      });
    });
    const truncated = rows.length > limit;
    const pages = truncated ? rows.slice(0, limit) : rows;
    if (truncated && isLocal && (requestedLimit === undefined || requestedLimit > limit)) {
      console.error(
        `[list_pages] output truncated at ${limit} rows (default 50). ` +
        `Pass an explicit limit, page through with ` +
        `updated_after=<last row's updated_at_iso> + ` +
        `updated_after_slug=<last row's slug>, or narrow with type/tag.`,
      );
    }
    const pagination = listPagesPagination({ truncated, limit, requestedLimit, offset, sort, last: pages[pages.length - 1] });
    ctx.emitResponseMeta?.('pagination', pagination);
    const truncatedNotice = isLocal ? null : listingTruncatedNotice(pagination, p);
    if (truncatedNotice) ctx.emitNotice?.(truncatedNotice);
    if (pages.length === 0 && typeof p.type === 'string' && p.type) {
      const notice = unusedTypeNotice(p.type, await (await import('./stats-by.ts')).visiblePageTypes(ctx, scope).catch(() => null));
      if (notice) ctx.emitNotice?.(notice);
    }
    return pages.map(pg => ({
      slug: pg.slug,
      source_id: pg.source_id,
      type: pg.type,
      title: pg.title,
      updated_at: pg.updated_at,
      updated_at_iso: pg.updated_at_iso,
      ...(pg.deleted_at ? { deleted_at: pg.deleted_at } : {}),
    }));
  },
  scope: 'read', mutating: false,
  cliHints: { name: 'list' },
};

export const listPagesOperations: Operation[] = [list_pages];
