import { normalizeSlug } from '../utils.ts';
import { submitPageMutation } from '../persistence/page-mutations.ts';
import { MERGE_PRECONDITION_PARAMS, WRITE_REQUEST_PARAM, WRITE_WAIT_PARAM } from '../persistence/params.ts';
/**
 * Timeline operation cluster — pure move from operations.ts (v0.46.x
 * tranche 1). Op consts stay module-private; `timelineOperations` below
 * lists them in EXACTLY the order they appear in the canonical `operations`
 * array in ../operations.ts. Never import from '../operations.ts' here
 * (cycle).
 */

import { opError, type Operation, type OperationContext } from './contract.ts';
import { opTransport } from './op-fix.ts';
import { noticeMissingPage } from './missing-page.ts';
import { localFederatedScope, parseSourceIdParam, readPolicyOpts } from './context.ts';
import { resolvePreferredPageSnapshot } from './get-page-twin.ts';
import { parseSourceIdsParam, requestSourceScope, SOURCE_IDS_PARAM } from './search-source-scope.ts';
import { appliesRemoteReadPolicy, isPrivatePageForCaller, resolveExcludePrivatePages } from '../search/private-visibility.ts';
import { MIN_TRUST_PARAM, resolveReadEligibility } from '../eligibility/policy.ts';
import { stampRowTrust } from '../eligibility/stamp.ts';
import { quoteTimelineRows } from './timeline-quote.ts';
import { withScopedEngineRead } from './scoped-raw-read.ts';
import { unquoteTranscriptText } from '../search/transcript-quote.ts';
import { TIMELINE_SOURCE_MAX_BYTES } from '../timeline-citations.ts';
import {
  enforceSubagentSlugFence,
  enforceClientSlugFence,
} from './context.ts';

// --- Timeline ---

/**
 * A timeline date: a strict YYYY-MM-DD with year 1900-2199 and a real calendar day. PG DATE accepts year 5874897
 * silently, a semantic bug nobody wants. Shared by add_timeline_entry and memory_propose, which checks it before
 * anything is held.
 */
export function assertTimelineDate(ctx: Pick<OperationContext, 'transport' | 'remote'>, value: unknown): void {
  const date = String(value);
  const badDate = (message: string) => opError('invalid_params', message,
    `Nothing was written. Pass ${opTransport(ctx) === 'cli' ? 'the date argument' : '`date`'} as a strict YYYY-MM-DD calendar date (year 1900-2199), for example 2026-04-03.`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw badDate(`Invalid date format "${date}" (expected YYYY-MM-DD)`);
  const [y, m, d] = date.split('-').map(Number);
  if (y < 1900 || y > 2199 || m < 1 || m > 12 || d < 1 || d > 31) throw badDate(`Invalid date "${date}" (year 1900-2199, month 1-12, day 1-31)`);
  // Round-trip through Date to catch e.g. Feb 30.
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) throw badDate(`Invalid calendar date "${date}"`);
}


const add_timeline_entry: Operation = {
  name: 'add_timeline_entry',
  idempotent: true,
  outputRedaction: 'retrieval',
  description: 'Append a dated timeline entry (replays no-op; Timeline section needs no call). To change or remove, edit its bullet via edit_page with expected_revision.',
  params: {
    request_id: WRITE_REQUEST_PARAM,
    wait_ms: { ...WRITE_WAIT_PARAM, fullSurfaceOnly: true },
    ...MERGE_PRECONDITION_PARAMS,
    slug: { type: 'string', description: 'Page slug.', required: true },
    date: { type: 'string', required: true, description: 'YYYY-MM-DD.' },
    summary: { type: 'string', required: true, description: 'One line.' },
    detail: { type: 'string', description: 'Details.' },
    source: { type: 'string', description: 'Source slug or URL.' },
  },
  mutating: true,
  scope: 'write',
  handler: async (ctx, p) => {
    // #2778: same fail-closed slug fence as put_page. add_timeline_entry is
    // subagent-allowlisted (brain-allowlist.ts), so timeline writes must be
    // confined to the same namespace/allow-list as page writes. Runs before
    // the dry-run short-circuit so preview calls surface the same rejection.
    enforceSubagentSlugFence(ctx, p.slug as string, 'add_timeline_entry');
    enforceClientSlugFence(ctx, p.slug as string, 'add_timeline_entry');
    if (ctx.dryRun) return { dry_run: true, action: 'add_timeline_entry', slug: p.slug };
    assertTimelineDate(ctx, p.date);
    // #8377: an entry an agent copied out of a quoted read (get_timeline, chronicle) is stored without the fence, so its replay key matches; #8384: its source too.
    const unquote = (v: unknown) => typeof v === 'string' && ctx.remote !== false ? unquoteTranscriptText(v, normalizeSlug(String(p.slug))) : v;
    const source = unquote(p.source);
    const sourceBytes = typeof source === 'string' ? Buffer.byteLength(source.trim(), 'utf-8') : 0;
    if (sourceBytes > TIMELINE_SOURCE_MAX_BYTES) throw opError('invalid_params', `The timeline entry's source is ${sourceBytes} bytes; a source can be at most ${TIMELINE_SOURCE_MAX_BYTES} bytes.`,
      `Nothing was written. Pass ${opTransport(ctx) === 'cli' ? '--source' : '`source`'} as a short label or URL, and put the text in ${opTransport(ctx) === 'cli' ? 'the summary or --detail' : '`summary` or `detail`'}.`);
    return submitPageMutation(ctx, { operation: 'add_timeline_entry', params: { ...p, summary: unquote(p.summary), ...(p.detail !== undefined ? { detail: unquote(p.detail) } : {}), ...(p.source !== undefined ? { source } : {}) } });
  },
  cliHints: { name: 'timeline-add', positional: ['slug', 'date', 'summary'] },
};

const get_timeline: Operation = {
  name: 'get_timeline',
  mutating: false,
  idempotent: true,
  outputRedaction: 'retrieval',
  description: 'Get timeline entries for a page, optionally filtered by date window. To change or remove an entry, edit its bullet in the page\'s Timeline section with edit_page (expected_revision from get_page include_content:true): the row follows the page.',
  params: {
    slug: { type: 'string', required: true, description: 'Slug of the page whose timeline entries to return.' },
    after: { type: 'string', description: 'Return entries on or after this date (YYYY-MM-DD)' },
    before: { type: 'string', description: 'Return entries on or before this date (YYYY-MM-DD)' },
    since: { type: 'string', description: 'Alias for after; accepted for agent callers' },
    until: { type: 'string', description: 'Alias for before; accepted for agent callers' },
    limit: { type: 'number', description: 'Maximum number of timeline entries to return' },
    min_trust: MIN_TRUST_PARAM,
    source_id: { type: 'string', description: 'Read only this source.' },
    source_ids: SOURCE_IDS_PARAM,
  },
  handler: async (ctx, p) => {
    // #9920: a malformed window date or limit is the caller's input, never a database internal_error.
    for (const field of ['after', 'before', 'since', 'until'] as const) {
      const value = p[field];
      if (typeof value !== 'string') continue;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
        throw opError('invalid_params', `get_timeline: ${field} "${value}" is not a YYYY-MM-DD calendar date.`,
          `Pass ${opTransport(ctx) === 'cli' ? `--${field}` : `\`${field}\``} as a date such as 2026-04-03.`);
      }
    }
    if (typeof p.limit === 'number' && (!Number.isInteger(p.limit) || p.limit < 0)) {
      throw opError('invalid_params', `get_timeline: limit ${p.limit} is not a positive whole number.`, 'Pass limit as a whole number of 1 or more, or omit it for the default of 100.');
    }
    // #2200: route through sourceScopeOpts so a federated grant reaches the
    // engine via TimelineOpts.sourceIds; scalar/unset unchanged.
    // GST-1158 E1: source_id / source_ids narrow inside the grant, as search does.
    const sourceIdParam = parseSourceIdParam(p.source_id, 'get_timeline');
    const sourceIds = parseSourceIdsParam(ctx, 'get_timeline', p.source_ids);
    const named = sourceIdParam !== undefined || sourceIds !== undefined ? await requestSourceScope(ctx, sourceIdParam, sourceIds) : undefined;
    if (named?.sourceIds?.length === 0) return [];
    let targetSlug = p.slug as string;
    let resolvedScope = named;
    // #12126: on an unqualified local read over federated sources, resolve the
    // single preferred page the same way get_page does (exact slug before alias,
    // anchor source first, fresher proven twin) and read that page's timeline.
    if (named === undefined && ctx.remote === false) {
      const fedScope = localFederatedScope(ctx);
      if (fedScope.sourceIds && fedScope.sourceIds.length > 1 && typeof ctx.engine.readPageSnapshot === 'function') {
        const excludePrivate = await resolveExcludePrivatePages(ctx.engine, ctx.remote);
        const rawSlug = p.slug as string;
        const snapshot = await resolvePreferredPageSnapshot(ctx, rawSlug, {
          snapshot: await ctx.engine.readPageSnapshot(rawSlug, { includeDeleted: false, excludePrivate, ...fedScope, resolveAlias: true }),
          sourceIdParam: undefined,
          sourceOpts: fedScope,
          includeDeleted: false,
          excludePrivate,
          minTrust: p.min_trust,
        });
        let page = snapshot?.page ?? null;
        if (page && excludePrivate && isPrivatePageForCaller(page)) page = null;
        if (!page) return [];
        targetSlug = page.slug;
        resolvedScope = { sourceId: page.source_id };
      } else {
        resolvedScope = fedScope;
      }
    }
    const scope = await readPolicyOpts(ctx, resolvedScope);
    // #4352 remediation: a `visibility: private` page's timeline reads
    // exactly like a missing page's ([]) for untrusted callers — no
    // existence oracle.
    const after = typeof p.after === 'string' ? p.after : typeof p.since === 'string' ? p.since : undefined;
    const before = typeof p.before === 'string' ? p.before : typeof p.until === 'string' ? p.until : undefined;
    const limit = typeof p.limit === 'number' ? p.limit : undefined;
    const eligibility = await resolveReadEligibility(ctx, { minTrust: p.min_trust });
    const entries = await ctx.engine.getTimeline(targetSlug, {
      ...scope,
      ...(appliesRemoteReadPolicy(ctx.remote) ? { excludeDiary: true } : {}),
      ...(after ? { after } : {}),
      ...(before ? { before } : {}),
      ...(limit !== undefined ? { limit } : {}),
      eligibility,
    });
    await noticeMissingPage(ctx, entries, targetSlug, scope);
    const stamped = await withScopedEngineRead(ctx.engine, scope, tx => stampRowTrust(tx, 'timeline_entries', entries, e => (e as { id: number }).id));
    return quoteTimelineRows(ctx, targetSlug, stamped, scope);
  },
  scope: 'read',
  cliHints: { name: 'timeline', positional: ['slug'] },
};


// Ops in EXACTLY the canonical `operations` array order.
export const timelineOperations: Operation[] = [add_timeline_entry, get_timeline];
