/**
 * Deterministic entity views (GST-4444): find_conflicts (CLI `gbrain conflicts`) and entity_timeline (CLI
 * `gbrain entity-timeline`). Zero LLM, derived on read from pages, facts and timeline rows (core/entity-views.ts),
 * with paragraph-level citations. Remote callers read through their page and fact read gates.
 */
import type { Operation, OperationContext } from './contract.ts';
import { opError } from './contract.ts';
import { opTransport } from './op-fix.ts';
import { normalizeSlugPrefix, parseSourceIdParam, slugOutsideCallerFence, sourceScopeOpts } from './context.ts';
import { requestSourceScope } from './search-source-scope.ts';
import type { ViewReadOpts } from '../entity-views.ts';

const flag = (ctx: OperationContext, name: string) => (opTransport(ctx) === 'cli' ? `--${name.replace(/_/g, '-')}` : `\`${name}\``);

async function readOpts(ctx: OperationContext, op: string, p: Record<string, unknown>): Promise<ViewReadOpts | null> {
  const sourceIdParam = parseSourceIdParam(p.source_id, op);
  const scope = sourceIdParam !== undefined ? await requestSourceScope(ctx, sourceIdParam, undefined) : sourceScopeOpts(ctx);
  if (scope.sourceIds?.length === 0) return null;
  const { resolveExcludePrivatePages, worldOnlyFacts } = await import('../search/private-visibility.ts');
  const boundPrefixes = ctx.auth?.boundSlugPrefixes;
  const subagentFenced = ctx.viaSubagent === true;
  const fenced = Boolean(boundPrefixes) || subagentFenced;
  const escLike = (s: string) => s.replace(/[\\%_]/g, '\\$&');
  let allowedSlugLike: string[] | null = null;
  if (boundPrefixes && !subagentFenced) {
    allowedSlugLike = boundPrefixes.flatMap((bp) => {
      const base = normalizeSlugPrefix(bp);
      if (base === '') return [];
      return base.endsWith('/') ? [`${escLike(base)}%`] : [escLike(base), `${escLike(base)}/%`];
    });
  } else if (subagentFenced && !boundPrefixes) {
    const allow = ctx.allowedSlugPrefixes;
    if (allow && allow.length > 0 && allow.every(p => !p.replace(/\/\*$/, '').includes('*'))) {
      allowedSlugLike = allow.map(p => (p.endsWith('/*') ? `${escLike(p.slice(0, -1))}%` : escLike(p)));
    } else if (!allow || allow.length === 0) {
      allowedSlugLike = [`${escLike(`wiki/agents/${ctx.subagentId}/`)}%`];
    }
  }
  return {
    sourceIds: scope.sourceIds ?? (scope.sourceId ? [scope.sourceId] : null),
    worldOnlyFacts: worldOnlyFacts(ctx.remote),
    excludePrivate: await resolveExcludePrivatePages(ctx.engine, ctx.remote),
    ...(await viewSourceMentionPolicy(ctx)),
    ...(fenced ? { pageAllowed: (slug: string) => !slugOutsideCallerFence(ctx, slug), allowedSlugLike } : {}),
  };
}

/**
 * The hidden-source-mention rule get_timeline applies (timeline-quote.ts sourceMentionPolicy), for the timeline view:
 * a remote caller, or a local one reading with a member's policy, never gets an entry whose source it cannot read.
 * The view reads through raw SQL, so it applies the conjunct on every engine that serves it.
 */
async function viewSourceMentionPolicy(ctx: OperationContext): Promise<Pick<ViewReadOpts, 'hideSourceMentions' | 'sourceMentionFloor'>> {
  if (ctx.remote === false && ctx.applyRemoteReadPolicy !== true) return {};
  const { remoteReadPolicyPart } = await import('../persistence/page-visibility.ts');
  const { resolveReadEligibility } = await import('../eligibility/policy.ts');
  const { currentCallerAccess } = await import('../search/private-visibility.ts');
  const { floor } = await resolveReadEligibility({ engine: ctx.engine, auth: { minTrust: currentCallerAccess().minTrust } });
  return { hideSourceMentions: await remoteReadPolicyPart(ctx.engine), ...(floor ? { sourceMentionFloor: floor } : {}) };
}

function slugParam(ctx: OperationContext, op: string, p: Record<string, unknown>): string {
  const slug = typeof p.slug === 'string' ? p.slug.trim() : '';
  if (!slug) throw opError('invalid_params', `${op}: slug is required.`, `Pass the entity page slug as ${opTransport(ctx) === 'cli' ? 'the first argument' : '\`slug\`'}, for example companies/acme-example.`);
  return slug;
}

function limitParam(ctx: OperationContext, op: string, value: unknown, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw opError('invalid_params', `${op}: limit ${String(value)} is not a whole number of 1 or more.`, `Pass ${flag(ctx, 'limit')} as a whole number from 1 to ${max}, or omit it.`);
  }
  return value;
}

function dateParam(ctx: OperationContext, op: string, field: string, value: unknown): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw opError('invalid_params', `${op}: ${field} "${String(value)}" is not a YYYY-MM-DD calendar date.`, `Pass ${flag(ctx, field)} as a date such as 2026-04-03.`);
  }
  return value;
}

const find_conflicts: Operation = {
  name: 'find_conflicts',
  mutating: false,
  idempotent: true,
  outputRedaction: 'retrieval',
  description: 'Zero-LLM conflict view of one entity: attributes where notes or facts give 2+ values, newest first with page#paragraph or fact citations. Call before stating a disputed fact. Paid judge: find_contradictions.',
  params: {
    slug: { type: 'string', required: true, description: 'Entity page slug, e.g. companies/acme-example.' },
    source_id: { type: 'string', description: 'Read only this source.', fullSurfaceOnly: true },
    limit: { type: 'number', description: 'Max conflicts (default 20, max 100).', fullSurfaceOnly: true },
  },
  scope: 'read',
  annotations: { title: 'find_conflicts (zero LLM)', readOnlyHint: true },
  handler: async (ctx, p) => {
    const slug = slugParam(ctx, 'find_conflicts', p);
    const limit = limitParam(ctx, 'find_conflicts', p.limit, 100);
    const opts = await readOpts(ctx, 'find_conflicts', p);
    const { entityConflicts } = await import('../entity-views.ts');
    const view = opts ? await entityConflicts(ctx.engine, slug, { ...opts, ...(limit !== undefined ? { limit } : {}) })
      : { found: false, entity: null, conflicts: [], scanned: { pages: 0, paragraphs: 0, facts: 0 }, truncated: false };
    return { protocol_version: 1, slug, ...view };
  },
  cliHints: { name: 'conflicts', positional: ['slug'] },
};

const entity_timeline: Operation = {
  name: 'entity_timeline',
  mutating: false,
  idempotent: true,
  outputRedaction: 'retrieval',
  description: 'Zero-LLM dated history of one entity: timeline entries, mentions on other pages, and dated facts (superseded/ended marked), oldest first with citations. One page only: get_timeline.',
  params: {
    slug: { type: 'string', required: true, description: 'Entity page slug, e.g. people/alice-example.' },
    after: { type: 'string', description: 'Events on or after YYYY-MM-DD.' },
    before: { type: 'string', description: 'Events on or before YYYY-MM-DD.' },
    source_id: { type: 'string', description: 'Read only this source.', fullSurfaceOnly: true },
    limit: { type: 'number', description: 'Max events, newest kept (default 50, max 200).', fullSurfaceOnly: true },
  },
  scope: 'read',
  annotations: { title: 'entity_timeline (zero LLM)', readOnlyHint: true },
  handler: async (ctx, p) => {
    const slug = slugParam(ctx, 'entity_timeline', p);
    const limit = limitParam(ctx, 'entity_timeline', p.limit, 200);
    const after = dateParam(ctx, 'entity_timeline', 'after', p.after);
    const before = dateParam(ctx, 'entity_timeline', 'before', p.before);
    const opts = await readOpts(ctx, 'entity_timeline', p);
    const { entityTimeline } = await import('../entity-views.ts');
    const view = opts ? await entityTimeline(ctx.engine, slug, { ...opts, ...(limit !== undefined ? { limit } : {}), ...(after ? { after } : {}), ...(before ? { before } : {}) })
      : { found: false, entity: null, events: [], truncated: false };
    return { protocol_version: 1, slug, ...view };
  },
  cliHints: { name: 'entity-timeline', positional: ['slug'] },
};

export const viewsOperations: Operation[] = [find_conflicts, entity_timeline];
