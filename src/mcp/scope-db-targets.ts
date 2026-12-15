import type { BrainEngine } from '../core/engine.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import type { Page } from '../core/types.ts';
import type { PageSnapshot } from '../core/page-state/types.ts';
import { isOwnerOnlySourceConfig } from '../core/access/owner-only.ts';
import { decodeDeepResearchId } from '../core/deep-research-id.ts';
import { heldRowsForCaller } from '../core/eligibility/fence-overlay.ts';
import type { TrustFields } from '../core/eligibility/labels.ts';
import { inspectSlugLineAnchor } from '../core/line-anchors.ts';
import { isSegmentedPage } from '../core/page-body/page-shape.ts';
import { isQuarantined } from '../core/quarantine.ts';
import { sanitizeRemoteBody } from '../core/remote-body.ts';
import { findPrivateOnlySlugs, isPrivatePage, isPrivatePageForCaller } from '../core/search/private-visibility.ts';
import { pageTrustForRead, projectFetchText, projectGetPage, resolvePageQuoteFlags } from '../core/ops/get-page-projection.ts';
import { resolvePreferredPageSnapshot } from '../core/ops/get-page-twin.ts';
import type { OperationContext } from '../core/ops/contract.ts';
import { computeExcerptSha256 } from './audit-receipts.ts';

const INLINE_BODY_BYTES_KEY = 'mcp.inline_body_bytes';
const DEFAULT_INLINE_BODY_BYTES = 256 * 1024;
const PARTIAL_GET_PAGE_KEYS = ['lines', 'bytes', 'around_chunk_id', 'cursor', 'grep', 'section', 'outline_from'] as const;

export interface ScopedDbResourceState {
  exists: boolean;
  namespace_id?: string;
  source_id?: string;
  slug?: string;
  resolved_slug?: string;
  owner_only?: boolean;
  participants?: readonly string[];
  revision?: string;
  sha256?: string;
}

/** Resolve active non-archived DB sources for a scoped grant, enforcing isOwnerOnlySourceConfig unless allowOwnerOnly. */
export async function filterScopedEngineSources(
  engine: BrainEngine,
  sources: ReadonlySet<string>,
  allowOwnerOnly: boolean,
): Promise<string[]> {
  const list = [...sources];
  if (list.length === 0) return [];
  const rows = await engine.listActiveSourceConfigs();
  const active = new Map<string, boolean>();
  for (const row of rows) {
    if (row.archived) continue;
    active.set(row.id, isOwnerOnlySourceConfig(row.config));
  }
  return list.filter(id => active.has(id) && (allowOwnerOnly || active.get(id) === false));
}

function explicitTargetSources(params: Record<string, unknown>, liveSources: readonly string[]): string[] {
  if (typeof params.source_id === 'string') return [params.source_id];
  if (Array.isArray(params.source_ids)) return params.source_ids.filter((s): s is string => typeof s === 'string');
  return [...liveSources];
}

async function checkScopedPageEligible(
  engine: BrainEngine,
  page: Page,
  minTrust: unknown,
): Promise<{ trust: TrustFields } | null> {
  if (page.deleted_at != null) return null;
  if (isPrivatePage(page) || isPrivatePageForCaller(page)) return null;
  if (isQuarantined(page.frontmatter as Record<string, unknown> | null)) return null;
  try {
    const readable = await pageTrustForRead({ engine }, page, minTrust);
    return readable ? { trust: readable.trust } : null;
  } catch (err) { // silent-read-ok: fail-closed target eligibility treats unreadable trust rows as denied
    rethrowCapabilityRefusal(err);
    return null;
  }
}

async function resolveInlineBodyCap(engine: BrainEngine, config?: Record<string, unknown>): Promise<number> {
  try {
    const n = Number(await engine.getConfig(INLINE_BODY_BYTES_KEY));
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  } catch (err) { // silent-read-ok: absent or unreadable inline_body_bytes config falls back to DEFAULT_INLINE_BODY_BYTES
    rethrowCapabilityRefusal(err);
  }
  const file = Number((config?.mcp as Record<string, unknown> | undefined)?.inline_body_bytes);
  return Number.isFinite(file) && file > 0 ? Math.floor(file) : DEFAULT_INLINE_BODY_BYTES;
}

function isPartialGetPageRequest(params: Record<string, unknown>, hasAnchor: boolean): boolean {
  if (hasAnchor) return true;
  if (params.body === 'window' || params.body === 'outline' || params.body === 'none') return true;
  for (const k of PARTIAL_GET_PAGE_KEYS) {
    if (params[k] !== undefined && params[k] !== null && params[k] !== '') return true;
  }
  return false;
}

async function computeStep4PageSha256(
  engine: BrainEngine,
  snap: PageSnapshot,
  trust: TrustFields,
  toolName: 'get_page' | 'fetch',
  params: Record<string, unknown>,
  hasAnchor: boolean,
  config?: Record<string, unknown>,
): Promise<string | undefined> {
  if (!('expected_sha256' in params) || params.expected_sha256 === undefined) return undefined;
  if (isSegmentedPage(snap.page)) return undefined;
  if (toolName === 'get_page' && isPartialGetPageRequest(params, hasAnchor)) return undefined;

  const omitRows = await heldRowsForCaller(engine, true, {
    sourceId: snap.page.source_id,
    slug: snap.page.slug,
    compiled_truth: snap.page.compiled_truth,
    timeline: snap.page.timeline,
  });
  const sanitizeOpts = { includeWithdrawn: true, keepMaterializedMarkers: true, omitRows };
  const visibleBody: Page = {
    ...snap.page,
    compiled_truth: sanitizeRemoteBody(snap.page.compiled_truth, sanitizeOpts),
    timeline: sanitizeRemoteBody(snap.page.timeline ?? '', sanitizeOpts),
  };
  const bodySize = Buffer.byteLength(visibleBody.compiled_truth ?? '', 'utf8') + Buffer.byteLength(visibleBody.timeline ?? '', 'utf8');
  if (bodySize > await resolveInlineBodyCap(engine, config)) return undefined;

  const quoteFlags = await resolvePageQuoteFlags({ engine, remote: true, thinClient: false }, snap.page, trust);
  if (toolName === 'fetch') {
    const text = projectFetchText(visibleBody, snap.tags, null, trust, quoteFlags.quote, quoteFlags.neutralize);
    return computeExcerptSha256(text);
  }
  const includeContent = params.include_content === true;
  const projected = projectGetPage(visibleBody, {
    revision: snap.revision,
    tags: snap.tags,
    includeContent,
    contentOnly: params.content_only === true,
    quarantined: null,
    trust,
    ...quoteFlags,
    remote: true,
  });
  if (includeContent && typeof (projected as { content?: unknown }).content === 'string') {
    return computeExcerptSha256((projected as { content: string }).content);
  }
  if (typeof (projected as { compiled_truth?: unknown }).compiled_truth === 'string') {
    return computeExcerptSha256((projected as { compiled_truth: string }).compiled_truth);
  }
  return undefined;
}

/**
 * DB-first Step 4 live target verification BEFORE Step 5 and BEFORE budget.consumeRead.
 * Covers the strict 4-tool Level 1 read scope: get_page & fetch (search & query enforce eligibility in SQL).
 * Computes Step-4 sha256 on whole inline reads so 409 DRIFT rejects before consuming read budget.
 */
export async function resolveScopedDbTarget(
  engine: BrainEngine,
  toolName: string,
  params: Record<string, unknown>,
  grant: { namespace_id: string },
  liveSources: readonly string[],
  liveSet: ReadonlySet<string>,
  config?: Record<string, unknown>,
): Promise<{ checked: boolean; resource: ScopedDbResourceState | null }> {
  const readSnap = async (slug: string, targetSources: string[], sourceIdParam: string | undefined) => {
    let s = await engine.readPageSnapshot(slug, { sourceIds: targetSources, excludePrivate: true, resolveAlias: true, includeDeleted: false });
    if (s && sourceIdParam === undefined && targetSources.length >= 2) {
      const twinCtx = {
        engine, remote: true, config: config ?? {}, sourceId: targetSources[0],
        auth: { allowedSources: [...targetSources] }, dryRun: false, logger: { info() {}, warn() {}, error() {} },
      } as unknown as OperationContext;
      s = await resolvePreferredPageSnapshot(twinCtx, slug, {
        snapshot: s, sourceIdParam, sourceOpts: { sourceIds: targetSources },
        includeDeleted: false, excludePrivate: true, minTrust: params.min_trust,
      });
    }
    return s;
  };

  if (toolName === 'get_page') {
    if (typeof params.slug !== 'string' || params.slug.trim().length === 0) return { checked: true, resource: null };
    const anchor = inspectSlugLineAnchor(params.slug);
    const targetSources = explicitTargetSources(params, liveSources);
    const sourceIdParam = typeof params.source_id === 'string' ? params.source_id : undefined;

    let snap = anchor.kind !== 'none' ? await readSnap(params.slug, targetSources, sourceIdParam) : null;
    let isLineAnchor = false;
    let baseSlug = params.slug;
    if (!snap) {
      if (anchor.kind === 'invalid') return { checked: true, resource: null };
      if (anchor.kind === 'anchor') {
        baseSlug = anchor.anchor.baseSlug;
        isLineAnchor = true;
      }
      snap = await readSnap(baseSlug, targetSources, sourceIdParam);
    }
    if (snap) {
      const eligible = await checkScopedPageEligible(engine, snap.page, params.min_trust);
      if (!eligible) return { checked: true, resource: null };
      const sha256 = await computeStep4PageSha256(engine, snap, eligible.trust, 'get_page', params, isLineAnchor, config);
      return {
        checked: true,
        resource: {
          exists: true,
          namespace_id: grant.namespace_id,
          source_id: snap.page.source_id,
          slug: snap.page.slug,
          revision: snap.revision,
          ...(sha256 !== undefined ? { sha256 } : {}),
        },
      };
    }

    if (params.fuzzy === true) {
      let candidates = await engine.resolveSlugs(baseSlug, { sourceIds: targetSources, excludePrivate: true });
      if (candidates.length > 0) {
        const hidden = await findPrivateOnlySlugs(engine, candidates, { sourceIds: targetSources }, { includeDeleted: false });
        candidates = candidates.filter(c => !hidden.has(c));
      }
      const twinCtx = sourceIdParam === undefined && targetSources.length >= 2
        ? ({ engine, remote: true, config: config ?? {}, sourceId: targetSources[0], auth: { allowedSources: [...targetSources] }, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext)
        : null;
      const eligibleMatches: Array<{ snap: PageSnapshot; trust: TrustFields }> = [];
      for (const cand of candidates) {
        let cSnap = await engine.readPageSnapshot(cand, { sourceIds: targetSources, excludePrivate: true, includeDeleted: false });
        if (cSnap && twinCtx) {
          cSnap = await resolvePreferredPageSnapshot(twinCtx, cand, {
            snapshot: cSnap, sourceIdParam, sourceOpts: { sourceIds: targetSources },
            includeDeleted: false, excludePrivate: true, minTrust: params.min_trust,
          });
        }
        if (!cSnap) continue;
        const readable = await checkScopedPageEligible(engine, cSnap.page, params.min_trust);
        if (readable) eligibleMatches.push({ snap: cSnap, trust: readable.trust });
        if (eligibleMatches.length > 1) break;
      }
      if (eligibleMatches.length === 1) {
        const { snap: cSnap, trust } = eligibleMatches[0]!;
        const sha256 = await computeStep4PageSha256(engine, cSnap, trust, 'get_page', params, anchor.kind === 'anchor', config);
        return {
          checked: true,
          resource: {
            exists: true,
            namespace_id: grant.namespace_id,
            source_id: cSnap.page.source_id,
            slug: cSnap.page.slug,
            ...(candidates.length > 1 ? { resolved_slug: cSnap.page.slug } : {}),
            revision: cSnap.revision,
            ...(sha256 !== undefined ? { sha256 } : {}),
          },
        };
      }
    }
    return { checked: true, resource: null };
  }

  if (toolName === 'fetch') {
    if (typeof params.id !== 'string' || params.id.trim().length === 0) return { checked: true, resource: null };
    let decoded: ReturnType<typeof decodeDeepResearchId>;
    try { decoded = decodeDeepResearchId(params.id); } catch { return { checked: true, resource: null }; }
    let snap: PageSnapshot | null = null;
    try {
      if (decoded) {
        if (!liveSet.has(decoded.sourceId)) return { checked: true, resource: null };
        snap = await engine.readPageSnapshot(decoded.slug, {
          sourceId: decoded.sourceId, excludePrivate: true, resolveAlias: true, requireLiveSource: true, preserveExactIdentity: true,
        });
      } else {
        snap = await engine.readPageSnapshot(params.id.trim(), {
          sourceIds: [...liveSources], excludePrivate: true, resolveAlias: true, requireUnambiguous: true, requireLiveSource: true, preserveExactIdentity: true,
        });
      }
    } catch {
      return { checked: true, resource: null };
    }
    if (!snap) return { checked: true, resource: null };
    const eligible = await checkScopedPageEligible(engine, snap.page, params.min_trust);
    if (!eligible) return { checked: true, resource: null };
    const sha256 = await computeStep4PageSha256(engine, snap, eligible.trust, 'fetch', params, false, config);
    return {
      checked: true,
      resource: {
        exists: true,
        namespace_id: grant.namespace_id,
        source_id: snap.page.source_id,
        slug: snap.page.slug,
        revision: snap.revision,
        ...(sha256 !== undefined ? { sha256 } : {}),
      },
    };
  }

  return { checked: false, resource: null };
}
