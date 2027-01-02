import type { BrainEngine } from '../engine.ts';
import { lacksRawSql } from '../engine-capabilities.ts';
import type { ParsedPage } from '../import-file.ts';
import type { Page } from '../types.ts';
import { renderAction, shellQuote, type Action, type RenderContext, type RenderedAction } from '../agent-output.ts';
import type { OperationContext } from '../ops/contract.ts';
import { federatedSearchScope, readHolders } from '../ops/context.ts';
import { sanitizeRemoteBody } from '../remote-body.ts';
import { writerLintForPutPage } from '../output/post-write.ts';
import {
  DANGLING_LINK_SCAN_MAX_CHARS,
  DANGLING_LINK_TARGET_CAP,
  QUALIFIED_WIKILINK_SOURCE_RE,
  extractInternalLinkTargets,
  mayContainInternalLink,
  type ExtractedInternalLink,
} from '../output/validators/link.ts';
import type { WriteRequest } from './model.ts';
import type { TimelineRowsKept, TimelineRowsRemoved } from './canonical-projections.ts';
import { revertArgv } from './timeline-cut.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { prepareFactsBackstop } from './effect-facts.ts';
import { remoteSimilarPagesFloor } from './page-visibility.ts';
import { parseLineGrammar } from '../line-grammar.ts';
import { lineGrammarReport } from '../line-grammar-report.ts';
import { isAutoLinkEnabled, isGlobalBasenameEnabled, normalizeBasename } from '../link-extraction.ts';
import { findSimilarPages } from '../similar-pages.ts';
import { isQuarantined } from '../quarantine.ts';
import { readFix } from '../ops/op-fix.ts';
import {
  currentCallerAccess,
  isPrivatePageForCaller,
  ownerFenceView,
  requestRemotePolicy,
  appliesRemoteReadPolicy, resolveExcludePrivatePages,
  withCallerAccess,
  type CallerAccess,
} from '../search/private-visibility.ts';
import { redactRetrievalOutput } from '../search/output-redaction.ts';
import { applyRedaction, planRedaction } from '../secret-scan.ts';
import { escapeLikePattern } from '../search/sql-ranking.ts';
import { loadLinkSourcePolicy } from '../link-reconciliation.ts';
import { resolveReadEligibility } from '../eligibility/policy.ts';
import { loadPageTrust } from '../eligibility/stamp.ts';
import { isPageHiddenByRederive } from '../eligibility/sql.ts';
import { heldRowsForCaller } from '../eligibility/fence-overlay.ts';
import { singleMemberAudience } from '../access/audience.ts';
import { boundIdentity } from '../access/caller.ts';
import { audienceMemberIds } from '../access/members.ts';
import { boundMemberId, memberFloorScope } from '../access/member-sources.ts';
import { credentialScopeFor, requesterScopeRefuses, withServesReread } from '../access/requester-scope.ts';
import type { WriterReadPolicy } from '../engine-sql/remote-links.ts';
import { admitsTrust, type TrustTier } from '../trust/tier.ts';
import { MEMORY_CONFIRM_SCOPE } from '../trust/confirm.ts';
import { hasScope } from '../scope.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { isValidSourceId } from '../source-id.ts';
import { normalizeSlug } from '../utils.ts';

const LINE_GRAMMAR_FINDINGS_MAX = 5;
export const DANGLING_LINKS_FINDINGS_MAX = 5;
export const DANGLING_LINKS_MAX_BYTES = 4096;
const DANGLING_LINKS_BUDGET_MS = 500;
const FRONTMATTER_CONCURRENCY = 8;

const DANGLING_LINKS_OPERATIONS: ReadonlySet<string> = new Set([
  'put_page',
  'capture',
  'edit_page',
  'append_page',
  'restore_page',
  'revert_version',
]);

const INTERNAL_MANAGED_INTENT_KINDS: ReadonlySet<string> = new Set([
  'managed_file_import',
  'managed_file_repair',
  'managed_quarantine_clear',
]);

export function isDanglingLinksOperation(operation: string): boolean {
  return DANGLING_LINKS_OPERATIONS.has(operation);
}

export interface DanglingLinkFinding {
  code: 'target_unavailable';
  target: string;
  source_id?: string;
  syntax: 'markdown' | 'wikilink';
  line: number;
  message: string;
}

export interface DanglingLinksAdvisory {
  code: 'target_unavailable';
  findings: DanglingLinkFinding[];
  total: number;
  truncated_count: number;
  targets_checked: number;
  targets_capped?: true;
  suppressed_count?: number;
  message: string;
  fix: Action | RenderedAction;
}

/** Lifecycle-owned mutable sidecar for per-call advisory metadata (never mutates engine or returned objects; zero module state). */
interface ResponseAdvisoryMarkers { replayed?: true; skipped?: true; }
interface AdvisoryInternalMeta { fullFindings: readonly DanglingLinkFinding[]; canReadSource?: (sourceId: string) => boolean; }
export interface AdvisoryCallSidecar { responses: WeakMap<object, ResponseAdvisoryMarkers>; advisories: WeakMap<object, AdvisoryInternalMeta>; }
const CTX_ADVISORY_SIDECAR_SYMBOL = Symbol('gbrain.ctx_advisory_sidecar');
const ENGINE_ADVISORY_INFLIGHT_SYMBOL = Symbol('gbrain.advisory_inflight');
export const MAX_INFLIGHT_ADVISORIES_PER_ENGINE = 4;
export function createAdvisoryCallSidecar(): AdvisoryCallSidecar { return { responses: new WeakMap(), advisories: new WeakMap() }; }
/** Attach a lifecycle-owned sidecar on a dispatch-owned OperationContext (enumerable symbol so { ...ctx } copies it by reference without changing Object.keys or .d.ts). */
export function attachAdvisoryCallSidecar(ctx: OperationContext): AdvisoryCallSidecar {
  const sidecar = createAdvisoryCallSidecar();
  (ctx as unknown as Record<symbol, unknown>)[CTX_ADVISORY_SIDECAR_SYMBOL] = sidecar;
  return sidecar;
}
function readAdvisoryCallSidecar(ctx: OperationContext): AdvisoryCallSidecar | undefined {
  return (ctx as unknown as Record<symbol, unknown>)[CTX_ADVISORY_SIDECAR_SYMBOL] as AdvisoryCallSidecar | undefined;
}
function setResponseMarker(sidecar: AdvisoryCallSidecar | undefined, target: object, patch: ResponseAdvisoryMarkers): void {
  if (sidecar) sidecar.responses.set(target, { ...sidecar.responses.get(target), ...patch });
}
/** Mark a write response (and its attached advisory, if any) as an idempotent replay of an earlier request_id. */
export function markReplayedWriteResponse<T extends Record<string, unknown>>(sidecar: AdvisoryCallSidecar | undefined, response: T): T {
  setResponseMarker(sidecar, response, { replayed: true });
  if (isPlainObject(response.dangling_links)) setResponseMarker(sidecar, response.dangling_links, { replayed: true });
  return response;
}
function markSkippedAdvisoryScan<T extends Record<string, unknown>>(sidecar: AdvisoryCallSidecar | undefined, response: T): T {
  setResponseMarker(sidecar, response, { skipped: true });
  return response;
}
function hasMarker(sidecar: AdvisoryCallSidecar | undefined, value: unknown, key: keyof ResponseAdvisoryMarkers): boolean {
  return sidecar !== undefined && isPlainObject(value) && sidecar.responses.get(value)?.[key] === true;
}
function isSkippedAdvisoryScanResponse(response: Record<string, unknown>, sidecar?: AdvisoryCallSidecar): boolean {
  return hasMarker(sidecar, response, 'skipped') || (isPlainObject(response.receipt) && hasMarker(sidecar, response.receipt, 'skipped'));
}
/** Preserve write advisory markers (replay + skipped-scan) across response wrappers without mutating returned objects. */
export function copyWriteAdvisoryMarkers<T extends Record<string, unknown>>(holder: AdvisoryCallSidecar | OperationContext | undefined, from: unknown, to: T): T {
  const sidecar = !holder ? undefined : 'responses' in holder ? holder : readAdvisoryCallSidecar(holder);
  if (!sidecar || !isPlainObject(from) || from === to) return to;
  if (hasMarker(sidecar, from, 'replayed') || (isPlainObject(from.dangling_links) && hasMarker(sidecar, from.dangling_links, 'replayed'))) markReplayedWriteResponse(sidecar, to);
  if (hasMarker(sidecar, from, 'skipped')) markSkippedAdvisoryScan(sidecar, to);
  return to;
}

/**
 * Only allow strict, low-entropy source identifiers into `findings[].source_id` because
 * `redactRetrievalOutput` treats `source_id` as an opaque identity field and does not scan it.
 */
function sanitizeExplicitSourceId(raw: string | undefined): string | undefined {
  if (!raw || !isValidSourceId(raw) || !QUALIFIED_WIKILINK_SOURCE_RE.test(raw)) return undefined;
  const plan = planRedaction(raw, { highEntropy: true });
  if (plan.claimed.length > 0 || applyRedaction(plan) !== raw) return undefined;
  return raw;
}

/** True when text holds bytes sanitizeRemoteBody can remove or rewrite (NUL or HTML comment fences/markers). */
function hasProjectionSensitiveText(text: string): boolean {
  return text.includes('\0') || text.includes('<!--');
}

const sealedInflightFallback = { count: 0 };

function engineInflightCounter(engine: object): { count: number } {
  const existing = (engine as Record<symbol, unknown>)[ENGINE_ADVISORY_INFLIGHT_SYMBOL] as { count: number } | undefined;
  if (existing) return existing;
  if (!Object.isExtensible(engine)) return sealedInflightFallback;
  const created = { count: 0 };
  try {
    Object.defineProperty(engine, ENGINE_ADVISORY_INFLIGHT_SYMBOL, { value: created, enumerable: false, configurable: true });
    return created;
  } catch {
    return sealedInflightFallback;
  }
}

/**
 * Hard wall-clock deadline + per-engine concurrency cap (max 4 outstanding scans, matching health.ts).
 * A timed-out scan holds its slot until the underlying promise actually settles so repeated polls
 * under DB contention can never accumulate unbounded background queries or exhaust the pool.
 */
function withAdvisoryDeadline<T>(
  engine: object,
  budgetMs: number,
  fn: (deadline: number) => Promise<T | undefined>,
): Promise<T | undefined> {
  const counter = engineInflightCounter(engine);
  if (counter.count >= MAX_INFLIGHT_ADVISORIES_PER_ENGINE) return Promise.resolve(undefined);
  counter.count += 1;
  const deadline = Date.now() + budgetMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = Promise.resolve().then(() => fn(deadline)).finally(() => {
    counter.count = Math.max(0, counter.count - 1);
  });
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), budgetMs);
    if (typeof timer === 'object' && timer && 'unref' in timer && typeof timer.unref === 'function') {
      timer.unref();
    }
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
    void work.catch(() => undefined); // silent-read-ok: discard late rejection after advisory deadline timeout
  });
}

export function isSourceReadableByCaller(ctx: OperationContext, sourceId: string): boolean {
  if (!isValidSourceId(sourceId)) return false;
  try {
    federatedSearchScope(ctx, sourceId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the caller's read-equivalent context and CallerAccess for write advisories and confirm_memory:
 * enforces the read gate (one of `readOps` in a credential's operation list), requester-scope gate, and
 * member personal-source floor, while restoring any explicit privatePages read grant that MCP dispatch withholds
 * from mutating calls so put_page and get_write_request see identical target visibility.
 */
export async function resolveAdvisoryReadContext(
  ctx: OperationContext,
  access: CallerAccess,
  readOps: readonly string[] = ['get_page'],
): Promise<{ readCtx: OperationContext; readAccess: CallerAccess } | null> {
  if (!appliesRemoteReadPolicy(ctx.remote)) return { readCtx: ctx, readAccess: access };
  if (ctx.remote !== false && ctx.auth) {
    if (!hasScope(ctx.auth.scopes ?? [], 'read')) return null;
    if (ctx.auth.allowedOperations?.length && !readOps.some(op => ctx.auth!.allowedOperations!.includes(op))) return null;
  }
  let readAccess = access;
  let remotePolicy = access.remotePolicy;
  if (ctx.remote !== false && !remotePolicy && (ctx.auth || access.owner || access.identity.length > 0) && typeof ctx.engine.getConfig === 'function') {
    remotePolicy = await requestRemotePolicy(ctx.engine);
    readAccess = { ...readAccess, remotePolicy };
  }
  // Restore readOnly=true CallerAccess fields (privateReadableSources, lineage, ownerReadsRestricted,
  // audienceKindMembers) that MCP dispatch withholds on mutating calls so write advisories match get_page.
  const singleOrNoAudience = !access.audience?.length || singleMemberAudience(access.audience);
  if (ctx.remote !== false && !access.actor && !ctx.applyRemoteReadPolicy) {
    const privateReadableSources = !access.owner && singleOrNoAudience && ctx.auth?.privatePages?.sources?.length
      ? [...new Set([...access.privateReadableSources, ...ctx.auth.privatePages.sources])]
      : access.privateReadableSources;
    const hasMemberIdentity = access.identity.some(p => p.startsWith('member:'));
    const lineage = access.lineage || (singleOrNoAudience && hasMemberIdentity && (access.owner || remotePolicy?.membersReadLineage === true));
    const ownerReadsRestricted = access.ownerReadsRestricted || (access.owner && lineage && remotePolicy?.ownerReadsRestricted === true);
    const audienceKindMembers = access.owner && lineage && !access.audienceKindMembers.length && typeof ctx.engine.executeRaw === 'function'
      ? await audienceMemberIds(ctx.engine)
      : access.audienceKindMembers;
    readAccess = { ...readAccess, privateReadableSources, lineage, ownerReadsRestricted, audienceKindMembers };
  }
  if (ctx.remote !== false && !access.actor) {
    const credential = ctx.auth ? await credentialScopeFor(ctx.engine, ctx.auth) : undefined;
    const checkedAccess = await withServesReread(ctx.engine, readAccess, credential);
    if (requesterScopeRefuses(checkedAccess, credential, ctx.transport)) return null;
  }
  if (ctx.remote !== false && !access.actor && typeof ctx.engine.executeRaw === 'function') {
    // Match dispatch.ts: resolve the member bound to the credential (not access.identity, which is empty
    // for multi-member on_behalf_of audiences) and pass the audience, so other people's personal sources are always dropped.
    const narrowed = await memberFloorScope(
      ctx.engine,
      {
        auth: ctx.auth,
        sourceId: ctx.sourceId,
        localFederatedSourceIds: ctx.localFederatedSourceIds,
        explicitReadBinding: ctx.explicitReadBinding,
      },
      async () => boundMemberId(await boundIdentity(ctx.engine, ctx.auth, ctx.transport, ctx.transport === 'stdio' && !ctx.auth ? ctx.stdioMember : undefined)),
      access.audience,
    );
    return { readCtx: { ...ctx, ...narrowed }, readAccess };
  }
  return { readCtx: ctx, readAccess };
}

function buildDanglingFix(
  target: string,
  fixSource: string,
  render?: RenderContext,
): Action | RenderedAction {
  const findFix = readFix(
    `Searches readable pages matching "${target}" in source "${fixSource}", read-only.`,
    {
      argv: ['gbrain', 'find', '--source', fixSource, '--', target],
      mcp: {
        tool: 'find_pages',
        arguments: { pattern: target, source_id: fixSource },
      },
    },
  );
  if (!render) return findFix;
  if (render.isCallable('find_pages', findFix.mcp!.arguments)) return renderAction(findFix, render);
  const searchArgs = { query: target, match: 'keyword', source_id: fixSource };
  if (render.isCallable('search', searchArgs)) {
    const searchFix = readFix(
      `Searches readable pages matching "${target}" in source "${fixSource}", read-only.`,
      {
        argv: ['gbrain', 'search', '--match', 'keyword', '--source', fixSource, '--', target],
        mcp: { tool: 'search', arguments: searchArgs },
      },
    );
    return renderAction(searchFix, render);
  }
  return renderAction(findFix, render);
}

function buildDanglingLinksAdvisory(
  pageSourceId: string,
  allFindings: readonly DanglingLinkFinding[],
  meta: {
    targetsChecked: number;
    targetsCapped: boolean;
    suppressedCount?: number;
    canReadSource?: (sourceId: string) => boolean;
    render?: RenderContext;
    sidecar?: AdvisoryCallSidecar;
  },
): DanglingLinksAdvisory | undefined {
  if (allFindings.length === 0) return undefined;
  const maxShown = Math.min(DANGLING_LINKS_FINDINGS_MAX, allFindings.length);
  const suppressedCount = meta.suppressedCount && meta.suppressedCount > 0 ? meta.suppressedCount : undefined;

  // Enforce retrieval redaction and hard serialized byte cap so committed receipts
  // never echo credentials or exceed the HTTP read-frame budget.
  for (let count = maxShown; count >= 1; count--) {
    const shown = allFindings.slice(0, count);
    const first = shown[0]!;
    const rawFixSource = first.source_id ?? pageSourceId;
    const fixSource = !meta.canReadSource || meta.canReadSource(rawFixSource) ? rawFixSource : pageSourceId;
    const truncatedCount = Math.max(0, allFindings.length - shown.length);
    const shownList = shown.map(f => (f.source_id ? `${f.source_id}:${f.target}` : f.target)).join(', ');
    const suffix = truncatedCount > 0 ? ` (and ${truncatedCount} more)` : '';
    const rawAdvisory: DanglingLinksAdvisory = {
      code: 'target_unavailable',
      findings: shown,
      total: allFindings.length,
      truncated_count: truncatedCount,
      targets_checked: meta.targetsChecked,
      ...(meta.targetsCapped ? { targets_capped: true as const } : {}),
      ...(suppressedCount !== undefined ? { suppressed_count: suppressedCount } : {}),
      message: `Page saved; ${allFindings.length} link ${allFindings.length === 1 ? 'target is' : 'targets are'} unavailable (${shownList}${suffix}). Verify the slug or create the target page.`,
      fix: buildDanglingFix(first.target, fixSource, meta.render),
    };
    const redacted = redactRetrievalOutput([rawAdvisory], {}, { uncapped: false }).results[0]!;
    if (Buffer.byteLength(JSON.stringify(redacted), 'utf8') <= DANGLING_LINKS_MAX_BYTES) {
      if (meta.sidecar) {
        const redactedAll = redactRetrievalOutput([[...allFindings]], {}, { uncapped: false }).results[0]!;
        meta.sidecar.advisories.set(redacted, {
          fullFindings: redactedAll,
          ...(meta.canReadSource ? { canReadSource: meta.canReadSource } : {}),
        });
      }
      return redacted;
    }
  }
  return undefined;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  deadline: number,
  fn: (item: T) => Promise<void>,
): Promise<boolean> {
  let idx = 0;
  let timedOut = false;
  let failed = false;
  let firstError: unknown;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length && !failed) {
      if (Date.now() > deadline) { timedOut = true; return; }
      const item = items[idx++]!;
      try {
        await fn(item);
      } catch (err) {
        if (!failed) { failed = true; firstError = err; }
        return;
      }
    }
  });
  await Promise.allSettled(workers);
  if (failed) throw firstError;
  return !timedOut;
}

interface TargetResolutionPolicy {
  engine: BrainEngine;
  pageSourceId: string;
  normalizedPageSlug: string;
  access: CallerAccess;
  excludePrivate: boolean;
  canReadQuarantined: boolean;
  minTrustFloor: TrustTier | undefined;
  canReadSource: (sourceId: string) => boolean;
  deadline: number;
}

/**
 * Resolve which extracted internal link targets are visible to the caller using batched
 * metadata-only queries on SQL engines (PGLite/Postgres) and short-circuiting exact lookups on
 * non-SQL engines. Returns null when the wall-clock budget expires so committed writes are never
 * delayed.
 */
async function resolveAvailableTargets(
  targets: readonly ExtractedInternalLink[],
  policy: TargetResolutionPolicy,
): Promise<Set<ExtractedInternalLink> | null> {
  const { engine, pageSourceId, normalizedPageSlug, access, excludePrivate, canReadQuarantined, minTrustFloor, canReadSource, deadline } = policy;
  const available = new Set<ExtractedInternalLink>();
  const pending: ExtractedInternalLink[] = [];

  for (const item of targets) {
    const targetSourceId = item.explicitSourceId ?? pageSourceId;
    if (!canReadSource(targetSourceId)) continue;
    if (targetSourceId === pageSourceId && item.candidates.includes(normalizedPageSlug)) {
      available.add(item);
      continue;
    }
    pending.push(item);
  }
  if (pending.length === 0) return available;

  const ck = (sourceId: string, slug: string) => `${sourceId}\0${slug}`;
  const isSqlEngine = !lacksRawSql(engine) && typeof engine.readLinkTargetPages === 'function';

  // Exact-candidate visibility map: key -> true if visible to caller.
  const exactVisible = new Set<string>();

  if (isSqlEngine && !access.lineage) {
    const slugsBySource = new Map<string, Set<string>>();
    for (const item of pending) {
      const targetSourceId = item.explicitSourceId ?? pageSourceId;
      let set = slugsBySource.get(targetSourceId);
      if (!set) { set = new Set(); slugsBySource.set(targetSourceId, set); }
      for (const candidate of item.candidates) set.add(candidate);
    }

    const writerPolicy: WriterReadPolicy | null = excludePrivate
      ? {
          identities: access.audienceIdentities.length > 0 ? access.audienceIdentities : [access.identity],
          satisfiedRuleIds: access.satisfiedRuleIds,
          folderCoverage: access.folderCoverage,
          owner: access.owner,
          labelledOnly: access.labelledOnly,
        }
      : null;

    const survivingRefs: Array<{ source_id: string; slug: string }> = [];
    const pinnedCheckNeeded: Array<{ source_id: string; slug: string }> = [];
    for (const [sourceId, slugSet] of slugsBySource) {
      if (Date.now() > deadline) return null;
      const rows = await engine.readLinkTargetPages(sourceId, [...slugSet], writerPolicy);
      const sourceWidened = access.privateReadableSources.includes(sourceId);
      for (const row of rows) {
        if (excludePrivate) {
          if (!row.readable) continue;
          if (access.hidePrivate && !row.visible) {
            if (!sourceWidened) continue;
            pinnedCheckNeeded.push({ source_id: sourceId, slug: row.slug });
            continue;
          }
        }
        survivingRefs.push({ source_id: sourceId, slug: row.slug });
      }
    }

    if (pinnedCheckNeeded.length > 0) {
      const ok = await runWithConcurrency(pinnedCheckNeeded, FRONTMATTER_CONCURRENCY, deadline, async (ref) => {
        const fm = await engine.readLivePageFrontmatter(ref.source_id, ref.slug, { timeoutMs: 250 });
        if (fm && !(fm.frontmatter && 'pinned_question' in fm.frontmatter)) {
          survivingRefs.push(ref);
        }
      });
      if (!ok) return null;
    }

    if (survivingRefs.length > 0) {
      if (Date.now() > deadline) return null;
      // Batch-fetch page IDs (and trust rows) in one metadata-only statement, then filter needs_rederive + minTrust.
      const trustRows = typeof engine.readPageTrustRows === 'function'
        ? await engine.readPageTrustRows({ keys: survivingRefs })
        : [];
      const idByKey = new Map<string, number>();
      for (const r of trustRows) idByKey.set(ck(r.source_id ?? 'default', r.slug), Number(r.id));

      let liveIds: Set<number> | null = null;
      if (typeof engine.livePageIdsAt === 'function' && idByKey.size > 0) {
        liveIds = new Set(await engine.livePageIdsAt(survivingRefs));
      }

      let afterRederive = survivingRefs.filter(ref => {
        if (!liveIds) return true;
        const id = idByKey.get(ck(ref.source_id, ref.slug));
        return id !== undefined && liveIds.has(id);
      });

      if (minTrustFloor && afterRederive.length > 0 && typeof engine.readPageTrustRows === 'function') {
        if (Date.now() > deadline) return null;
        const trustMap = await loadPageTrust(engine, afterRederive.map(r => ({
          ...(idByKey.has(ck(r.source_id, r.slug)) ? { page_id: idByKey.get(ck(r.source_id, r.slug)) } : {}),
          source_id: r.source_id,
          slug: r.slug,
        })));
        afterRederive = afterRederive.filter(ref => {
          const id = idByKey.get(ck(ref.source_id, ref.slug));
          const trust = (id !== undefined ? trustMap.byId.get(id) : undefined)
            ?? trustMap.byKey.get(ck(ref.source_id, ref.slug))
            ?? { trust_tier: 'unknown' as const, origin: 'unrecorded' };
          return admitsTrust(trust.trust_tier, minTrustFloor);
        });
      }

      if (canReadQuarantined) {
        for (const ref of afterRederive) exactVisible.add(ck(ref.source_id, ref.slug));
      } else if (afterRederive.length > 0) {
        const survivingSet = new Set(afterRederive.map(r => ck(r.source_id, r.slug)));
        const fmCache = new Map<string, boolean>();
        const targetsWithSurviving = pending.filter(item => {
          const src = item.explicitSourceId ?? pageSourceId;
          return item.candidates.some(c => survivingSet.has(ck(src, c)));
        });
        const ok = await runWithConcurrency(targetsWithSurviving, FRONTMATTER_CONCURRENCY, deadline, async (item) => {
          const src = item.explicitSourceId ?? pageSourceId;
          for (const candidate of item.candidates) {
            const k = ck(src, candidate);
            if (!survivingSet.has(k)) continue;
            let allowed = fmCache.get(k);
            if (allowed === undefined) {
              const fm = await engine.readLivePageFrontmatter(src, candidate, { timeoutMs: 250 });
              allowed = fm !== null && !isQuarantined(fm.frontmatter);
              fmCache.set(k, allowed);
            }
            if (allowed) {
              exactVisible.add(k);
              break;
            }
          }
        });
        if (!ok) return null;
      }
    }
  } else {
    // Non-SQL engine or lineage read: exact getPage with short-circuit per target.
    const fetched = new Map<string, Page | null>();
    const matchedPages = new Map<string, Page>();
    for (const item of pending) {
      if (Date.now() > deadline) return null;
      const targetSourceId = item.explicitSourceId ?? pageSourceId;
      for (const candidate of item.candidates) {
        const k = ck(targetSourceId, candidate);
        let page = fetched.get(k);
        if (page === undefined) {
          const raw = await engine.getPage(candidate, { sourceId: targetSourceId, excludePrivate });
          const visible = raw !== null
            && !(excludePrivate && isPrivatePageForCaller(raw))
            && (canReadQuarantined || !isQuarantined(raw.frontmatter));
          page = visible ? raw : null;
          fetched.set(k, page);
        }
        if (page) {
          matchedPages.set(k, page);
          break;
        }
      }
    }
    if (matchedPages.size > 0) {
      const uniquePages = [...new Map([...matchedPages.values()].map(p => [p.id, p])).values()];
      if (typeof engine.livePageIdsAt === 'function') {
        const liveIds = new Set(await engine.livePageIdsAt(
          uniquePages.map(p => ({ slug: p.slug, source_id: p.source_id ?? 'default' })),
        ));
        for (const [k, page] of matchedPages) {
          if (!liveIds.has(page.id)) matchedPages.delete(k);
        }
      } else {
        for (const [k, page] of matchedPages) {
          if (await isPageHiddenByRederive(engine, page)) matchedPages.delete(k);
        }
      }
      if (minTrustFloor && matchedPages.size > 0 && typeof engine.readPageTrustRows === 'function') {
        const remaining = [...new Map([...matchedPages.values()].map(p => [p.id, p])).values()];
        const trustMap = await loadPageTrust(
          engine,
          remaining.map(p => ({ page_id: p.id, source_id: p.source_id, slug: p.slug })),
        );
        for (const [k, page] of matchedPages) {
          const trust = trustMap.byId.get(page.id) ?? { trust_tier: 'unknown' as const, origin: 'unrecorded' };
          if (!admitsTrust(trust.trust_tier, minTrustFloor)) matchedPages.delete(k);
        }
      }
      for (const k of matchedPages.keys()) exactVisible.add(k);
    }
  }

  // Mark exact-matched targets available; collect every remaining miss so markdown links and wikilinks
  // alike reach alias retargeting and cross-source fallback before basename/suffix filtering.
  const unresolved: ExtractedInternalLink[] = [];
  for (const item of pending) {
    const src = item.explicitSourceId ?? pageSourceId;
    if (item.candidates.some(c => exactVisible.has(ck(src, c)))) {
      available.add(item);
    } else {
      unresolved.push(item);
    }
  }

  if (unresolved.length === 0) return available;

  const verifySlugVisible = async (sourceId: string, slug: string): Promise<boolean> => {
    if (!canReadSource(sourceId)) return false;
    const page = await engine.getPage(slug, { sourceId, excludePrivate });
    if (!page) return false;
    if (excludePrivate && isPrivatePageForCaller(page)) return false;
    if (!canReadQuarantined && isQuarantined(page.frontmatter)) return false;
    if (await isPageHiddenByRederive(engine, page)) return false;
    if (minTrustFloor && typeof engine.readPageTrustRows === 'function') {
      const trust = (await loadPageTrust(engine, [{ page_id: page.id, source_id: page.source_id, slug: page.slug }]))
        .byId.get(page.id) ?? { trust_tier: 'unknown' as const, origin: 'unrecorded' };
      if (!admitsTrust(trust.trust_tier, minTrustFloor)) return false;
    }
    return true;
  };

  // Cross-source fallback (mirrors link-reconciliation.ts) + live slug_aliases retargeting,
  // both gated through full caller visibility so hidden canonical targets never become existence oracles.
  const resolvedFallback = await resolveAliasAndCrossSourceTargets(unresolved, policy, isSqlEngine, verifySlugVisible);
  if (!resolvedFallback) return null;
  for (const item of resolvedFallback) available.add(item);

  const stillUnresolved = unresolved.filter(i => !available.has(i));
  if (stillUnresolved.length === 0) return available;

  const resolvedSuffix = await resolveBasenameAndSuffixTargets(stillUnresolved, policy, isSqlEngine, verifySlugVisible);
  if (!resolvedSuffix) return null;
  for (const item of resolvedSuffix) available.add(item);

  return available;
}

/**
 * Compute live, caller-scoped dangling-link advisories for a committed page write.
 *
 * Security & privacy invariants:
 *  - Enforces the same read-gate and personal-source floor as read ops (write-only
 *    tokens, unbound credentials on multi-person brains, and other members' personal
 *    sources never leak page existence).
 *  - Uses the same caller-visible body projection as get_page (sanitizeRemoteBody +
 *    heldRowsForCaller omitRows) before extracting links.
 *  - Missing, private, quarantined, below-minTrust, rederive-hidden, and out-of-scope
 *    targets produce the exact same `target_unavailable` shape (zero existence oracle).
 *  - Never persisted into `persistence_requests.outcome`; always computed live against
 *    the committed revision.
 *  - Non-blocking and bounded (50-target cap, 5-finding cap, 4 KiB wire cap, 500ms budget):
 *    errors or budget expiry return `undefined`, never failing or rolling back a save.
 */
async function resolveCrossSourceThirdSources(
  items: readonly ExtractedInternalLink[],
  policy: TargetResolutionPolicy,
  isSqlEngine: boolean,
  fallbackSourceId: string | undefined,
  isVisibleCached: (sourceId: string, slug: string) => Promise<boolean>,
): Promise<Set<ExtractedInternalLink> | null> {
  const { engine, pageSourceId, access, excludePrivate, canReadSource, deadline } = policy;
  const resolved = new Set<ExtractedInternalLink>();
  if (items.length === 0 || typeof engine.listAllSources !== 'function') return resolved;
  if (Date.now() > deadline) return null;

  const allSources = await engine.listAllSources().catch(() => []); // silent-read-ok: degrade to default-source fallback if sources cannot be listed
  const otherSources = allSources
    .filter(s => s.id !== pageSourceId && s.id !== fallbackSourceId && canReadSource(s.id))
    .map(s => s.id)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (otherSources.length === 0) return resolved;

  if (isSqlEngine && !access.lineage && typeof engine.readLinkTargetPages === 'function') {
    const writerPolicy: WriterReadPolicy | null = excludePrivate
      ? {
          identities: access.audienceIdentities.length > 0 ? access.audienceIdentities : [access.identity],
          satisfiedRuleIds: access.satisfiedRuleIds,
          folderCoverage: access.folderCoverage,
          owner: access.owner,
          labelledOnly: access.labelledOnly,
        }
      : null;
    const remaining = new Set(items);
    for (const src of otherSources) {
      if (remaining.size === 0) break;
      if (Date.now() > deadline) return null;
      const slugs = [...new Set([...remaining].flatMap(i => i.candidates))];
      const rows = await engine.readLinkTargetPages(src, slugs, writerPolicy);
      const sourceWidened = access.privateReadableSources.includes(src);
      const hitSlugs = new Set<string>();
      for (const row of rows) {
        if (excludePrivate) {
          if (!row.readable) continue;
          if (access.hidePrivate && !row.visible && !sourceWidened) continue;
        }
        hitSlugs.add(row.slug);
      }
      if (hitSlugs.size === 0) continue;
      for (const item of [...remaining]) {
        for (const candidate of item.candidates) {
          if (!hitSlugs.has(candidate)) continue;
          if (Date.now() > deadline) return null;
          if (await isVisibleCached(src, candidate)) {
            resolved.add(item);
            remaining.delete(item);
            break;
          }
        }
      }
    }
    return resolved;
  }

  for (const item of items) {
    outer: for (const src of otherSources) {
      for (const candidate of item.candidates) {
        if (Date.now() > deadline) return null;
        if (await isVisibleCached(src, candidate)) {
          resolved.add(item);
          break outer;
        }
      }
    }
  }
  return resolved;
}

async function resolveAliasAndCrossSourceTargets(
  unresolved: readonly ExtractedInternalLink[],
  policy: TargetResolutionPolicy,
  isSqlEngine: boolean,
  verifySlugVisible: (sourceId: string, slug: string) => Promise<boolean>,
): Promise<Set<ExtractedInternalLink> | null> {
  const { engine, pageSourceId, access, excludePrivate, canReadSource, deadline } = policy;
  const resolved = new Set<ExtractedInternalLink>();
  let fallbackSourceId: string | undefined;
  let crossSourceEnabled = false;
  if (unresolved.some(i => !i.explicitSourceId) && typeof engine.getConfig === 'function') {
    if (Date.now() > deadline) return null;
    const linkPolicy = await loadLinkSourcePolicy(engine, pageSourceId).catch(() => null); // silent-read-ok: cross-source fallback defaults off when policy is unreadable
    crossSourceEnabled = linkPolicy?.crossSource === true;
    // Mirrors resolveCandidateSources in link-reconciliation.ts: default-source fallback applies
    // when either the origin source is federated (allowCrossSource) or link_resolution.cross_source is on.
    if (
      (linkPolicy?.allowCrossSource || linkPolicy?.crossSource)
      && linkPolicy.defaultSourceId
      && linkPolicy.defaultSourceId !== pageSourceId
      && canReadSource(linkPolicy.defaultSourceId)
    ) {
      fallbackSourceId = linkPolicy.defaultSourceId;
    }
  }

  const checkedCache = new Map<string, boolean>();
  const isVisibleCached = async (sourceId: string, slug: string): Promise<boolean> => {
    const k = `${sourceId}\0${slug}`;
    const hit = checkedCache.get(k);
    if (hit !== undefined) return hit;
    const ok = await verifySlugVisible(sourceId, slug);
    checkedCache.set(k, ok);
    return ok;
  };

  // 1a) Cross-source default-source exact lookup for unqualified links on federated / cross-source brains.
  if (fallbackSourceId) {
    for (const item of unresolved) {
      if (item.explicitSourceId || !canReadSource(pageSourceId)) continue;
      for (const candidate of item.candidates) {
        if (Date.now() > deadline) return null;
        if (await isVisibleCached(fallbackSourceId, candidate)) {
          resolved.add(item);
          break;
        }
      }
    }
  }

  // 1b) Third-source exact lookup when link_resolution.cross_source is enabled (caller-readable visible sources only).
  if (crossSourceEnabled) {
    const remainingUnqualified = unresolved.filter(i => !i.explicitSourceId && !resolved.has(i) && canReadSource(pageSourceId));
    const thirdResolved = await resolveCrossSourceThirdSources(remainingUnqualified, policy, isSqlEngine, fallbackSourceId, isVisibleCached);
    if (!thirdResolved) return null;
    for (const item of thirdResolved) resolved.add(item);
  }

  // 2) Live slug_aliases retargeting in the target source (and cross-source fallback sources if applicable).
  if (typeof engine.resolveSlugWithAliasDetailed === 'function') {
    let extraCrossSources: string[] = [];
    if (crossSourceEnabled && typeof engine.listAllSources === 'function') {
      const allSources = await engine.listAllSources().catch(() => []); // silent-read-ok: degrade to primary/default alias lookup if sources cannot be listed
      extraCrossSources = allSources
        .filter(s => s.id !== pageSourceId && s.id !== fallbackSourceId && canReadSource(s.id))
        .map(s => s.id)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    }
    for (const item of unresolved) {
      if (resolved.has(item)) continue;
      if (Date.now() > deadline) return null;
      const primarySource = item.explicitSourceId ?? pageSourceId;
      if (!canReadSource(primarySource)) continue;
      const aliasSources = !item.explicitSourceId
        ? [primarySource, ...(fallbackSourceId ? [fallbackSourceId] : []), ...extraCrossSources]
        : [primarySource];
      outerAlias: for (const src of aliasSources) {
        const aliasExcludePrivate = excludePrivate && !access.privateReadableSources.includes(src);
        for (const candidate of item.candidates) {
          if (Date.now() > deadline) return null;
          const alias = await engine.resolveSlugWithAliasDetailed(candidate, [src], { excludePrivate: aliasExcludePrivate })
            .catch(() => null); // silent-read-ok: pre-migration engines without slug_aliases fall through cleanly
          if (alias && await isVisibleCached(alias.source_id, alias.canonical_slug)) {
            resolved.add(item);
            break outerAlias;
          }
        }
      }
    }
  }
  return resolved;
}

async function resolveBasenameAndSuffixTargets(
  unresolved: readonly ExtractedInternalLink[],
  policy: TargetResolutionPolicy,
  isSqlEngine: boolean,
  verifySlugVisible: (sourceId: string, slug: string) => Promise<boolean>,
): Promise<Set<ExtractedInternalLink> | null> {
  const { engine, pageSourceId, excludePrivate, canReadQuarantined, minTrustFloor, deadline } = policy;
  const resolved = new Set<ExtractedInternalLink>();
  const hasBare = unresolved.some(i => i.needsResolution && i.basename);
  let globalBasename = false;
  if (hasBare) {
    if (Date.now() > deadline) return null;
    globalBasename = await isGlobalBasenameEnabled(engine).catch(() => false); // silent-read-ok: default global_basename off if config is unreadable
  }

  const fallbackCandidates = unresolved.filter(i => (globalBasename && i.needsResolution && i.basename) || Boolean(i.dirPathSuffix));
  if (fallbackCandidates.length === 0) return resolved;

  // On SQL engines, engine.findPages applies visibility predicates (excludePrivate, minTrust,
  // rederiveHidden, and optional quarantine filtering via includeQuarantined) BEFORE LIMIT 25
  // so hidden/private rows never crowd out readable suffix matches (including memory_confirm callers).
  const canUseFindPages = isSqlEngine && typeof engine.findPages === 'function';
  const findUntrusted = excludePrivate || minTrustFloor || !canReadQuarantined
    ? {
        excludePrivate,
        ...(minTrustFloor ? { minTrust: minTrustFloor } : {}),
        ...(canReadQuarantined ? { includeQuarantined: true } : {}),
      }
    : undefined;

  for (const item of fallbackCandidates) {
    if (Date.now() > deadline) return null;
    const src = item.explicitSourceId ?? pageSourceId;
    if (globalBasename && item.needsResolution && item.basename) {
      if (canUseFindPages) {
        const found = await engine.findPages({
          pattern: { kind: 'glob', like: `%/${escapeLikePattern(item.basename)}`, lead: '' },
          sourceId: src,
          limit: 25,
          untrusted: findUntrusted,
          excludeSlugPrefixes: [],
        });
        for (const r of found.rows) {
          if (normalizeBasename(r.slug.split('/').pop() ?? r.slug) === item.basename && await verifySlugVisible(src, r.slug)) {
            resolved.add(item);
            break;
          }
        }
      } else if (typeof engine.slugsEndingIn === 'function') {
        const slugs = await engine.slugsEndingIn(src, item.basename);
        for (const s of slugs) {
          if (normalizeBasename(s.split('/').pop() ?? s) === item.basename && await verifySlugVisible(src, s)) {
            resolved.add(item);
            break;
          }
        }
      }
    } else if (item.dirPathSuffix) {
      const suffix = item.dirPathSuffix;
      if (canUseFindPages) {
        const found = await engine.findPages({
          pattern: { kind: 'glob', like: `%/${escapeLikePattern(suffix)}`, lead: '' },
          sourceId: src,
          limit: 25,
          untrusted: findUntrusted,
          excludeSlugPrefixes: [],
        });
        for (const r of found.rows) {
          if (r.slug.toLowerCase().endsWith(`/${suffix}`) && await verifySlugVisible(src, r.slug)) {
            resolved.add(item);
            break;
          }
        }
      } else if (typeof engine.slugsEndingIn === 'function') {
        const slugs = await engine.slugsEndingIn(src, suffix);
        for (const s of slugs) {
          if (s.toLowerCase().endsWith(`/${suffix}`) && await verifySlugVisible(src, s)) {
            resolved.add(item);
            break;
          }
        }
      }
    }
  }
  return resolved;
}

type DanglingScanResult = { status: 'advisory'; advisory: DanglingLinksAdvisory } | { status: 'clean' } | { status: 'skipped' };
type DanglingLinkWriteRow = Pick<WriteRequest, 'state' | 'operation' | 'source_id' | 'slug' | 'outcome' | 'intent'> & Partial<Pick<WriteRequest, 'page_id' | 'compacted'>>;

async function scanDanglingLinksForCommittedWrite(
  ctx: OperationContext,
  row: DanglingLinkWriteRow,
  opts: { receiptOnly?: boolean } = {},
): Promise<DanglingScanResult> {
  if (row.state !== 'committed') return { status: 'skipped' };
  if (!isDanglingLinksOperation(row.operation)) return { status: 'skipped' };
  const intentKind = row.operation !== 'capture' && typeof (row.intent as { kind?: unknown } | null)?.kind === 'string'
    ? (row.intent as { kind: string }).kind
    : undefined;
  if (intentKind && INTERNAL_MANAGED_INTENT_KINDS.has(intentKind)) return { status: 'skipped' };
  if (!row.slug || !row.source_id) return { status: 'skipped' };
  // Zero-DB fast path for receipt-only scans of newly created (page_id === null, no prior snapshot) link-free puts without projection-sensitive markers.
  if (opts.receiptOnly && (row.operation === 'put_page' || row.operation === 'capture') && row.page_id === null && row.compacted === false && isPlainObject(row.intent) && typeof row.intent.content === 'string' && !row.intent.body_ref && !mayContainInternalLink(row.intent.content) && !hasProjectionSensitiveText(row.intent.content)) {
    return { status: 'clean' };
  }

  try {
    const outcome = await withAdvisoryDeadline<DanglingScanResult>(ctx.engine, DANGLING_LINKS_BUDGET_MS, async (deadline) => {
      const access = currentCallerAccess();
      const resolvedRead = await resolveAdvisoryReadContext(ctx, access);
      if (!resolvedRead) return { status: 'skipped' };
      const { readCtx, readAccess } = resolvedRead;
      if (!isSourceReadableByCaller(readCtx, row.source_id)) return { status: 'skipped' };

      return await withCallerAccess(readAccess, async (): Promise<DanglingScanResult> => {
        const trustedLocal = !appliesRemoteReadPolicy(ctx.remote);
        const excludePrivate = await resolveExcludePrivatePages(ctx.engine, ctx.remote);
        const scopes = ctx.auth?.scopes ?? [];
        const canReadQuarantined = trustedLocal || hasScope(scopes, 'admin') || hasScope(scopes, MEMORY_CONFIRM_SCOPE);
        const eligibility = await resolveReadEligibility(readCtx);
        if (Date.now() > deadline) return { status: 'skipped' };

        const committedRevision = typeof row.outcome?.revision === 'string' && row.outcome.revision.length > 0
          ? row.outcome.revision
          : undefined;
        if (!committedRevision) return { status: 'skipped' };

        const committedPage = await ctx.engine.getPage(row.slug, { sourceId: row.source_id, excludePrivate });
        if (!committedPage || (excludePrivate && isPrivatePageForCaller(committedPage))) return { status: 'skipped' };
        // Remote receipts never auto-scan quarantined origin bodies (get_page requires explicit include_quarantined + audit).
        if ((appliesRemoteReadPolicy(ctx.remote) || !canReadQuarantined) && isQuarantined(committedPage.frontmatter)) return { status: 'skipped' };
        if (committedPage.knowledge_revision !== committedRevision) return { status: 'skipped' };
        if (opts.receiptOnly && !mayContainInternalLink(committedPage.compiled_truth) && !mayContainInternalLink(committedPage.timeline ?? '') && !hasProjectionSensitiveText(committedPage.compiled_truth) && !hasProjectionSensitiveText(committedPage.timeline ?? '')) {
          return { status: 'clean' };
        }

        if (await isPageHiddenByRederive(ctx.engine, committedPage)) return { status: 'skipped' };
        if (eligibility.floor && typeof ctx.engine.readPageTrustRows === 'function') {
          const ownTrust = (await loadPageTrust(ctx.engine, [{ page_id: committedPage.id, source_id: committedPage.source_id, slug: committedPage.slug }]))
            .byId.get(committedPage.id) ?? { trust_tier: 'unknown' as const, origin: 'unrecorded' };
          if (!admitsTrust(ownTrust.trust_tier, eligibility.floor)) return { status: 'skipped' };
        }

        if (isSegmentedPage(committedPage)) return { status: 'skipped' };

        // For untrusted callers, apply the same body projection as get_page (protected
        // takes/private-facts fences + heldRowsForCaller omitRows) before scanning links.
        let visibleTruth = committedPage.compiled_truth;
        let visibleTimeline = committedPage.timeline ?? '';
        if (appliesRemoteReadPolicy(ctx.remote)) {
          const fenceOwner = ownerFenceView(readHolders(ctx));
          const omitRows = await heldRowsForCaller(ctx.engine, ctx.remote, {
            sourceId: committedPage.source_id,
            slug: committedPage.slug,
            compiled_truth: committedPage.compiled_truth,
            timeline: committedPage.timeline,
          });
          const sanitizeOpts = {
            ...(fenceOwner ? { owner: fenceOwner } : {}),
            ...(omitRows?.size ? { omitRows } : {}),
          };
          visibleTruth = sanitizeRemoteBody(committedPage.compiled_truth, sanitizeOpts);
          visibleTimeline = sanitizeRemoteBody(committedPage.timeline ?? '', sanitizeOpts);
        }
        const body = visibleTimeline ? `${visibleTruth}\n${visibleTimeline}` : visibleTruth;

        const extracted = extractInternalLinkTargets(row.slug, body, {
          maxUniqueTargets: DANGLING_LINK_TARGET_CAP,
          maxChars: DANGLING_LINK_SCAN_MAX_CHARS,
        });
        if (extracted.targets.length === 0) return { status: 'clean' };

        const sourceAllowedCache = new Map<string, boolean>([[row.source_id, true]]);
        const canReadSource = (sourceId: string): boolean => {
          let ok = sourceAllowedCache.get(sourceId);
          if (ok === undefined) {
            ok = isSourceReadableByCaller(readCtx, sourceId);
            sourceAllowedCache.set(sourceId, ok);
          }
          return ok;
        };

        const available = await resolveAvailableTargets(extracted.targets, {
          engine: ctx.engine,
          pageSourceId: row.source_id,
          normalizedPageSlug: normalizeSlug(row.slug),
          access: readAccess,
          excludePrivate,
          canReadQuarantined,
          minTrustFloor: eligibility.floor,
          canReadSource,
          deadline,
        });
        if (!available) return { status: 'skipped' };

        const findings: DanglingLinkFinding[] = [];
        for (const item of extracted.targets) {
          if (available.has(item)) continue;
          const safeSourceId = sanitizeExplicitSourceId(item.explicitSourceId);
          const targetText = item.explicitSourceId && !safeSourceId
            ? `${item.explicitSourceId}:${item.target}`.slice(0, 200)
            : item.target;
          const targetSourceId = safeSourceId ?? row.source_id;
          findings.push({
            code: 'target_unavailable',
            target: targetText,
            ...(safeSourceId ? { source_id: safeSourceId } : {}),
            syntax: item.syntax,
            line: item.line,
            message: `Target "${targetText}" is unavailable in source "${targetSourceId}" (missing or inaccessible to this caller).`,
          });
        }

        if (findings.length === 0) return { status: 'clean' };
        const advisory = buildDanglingLinksAdvisory(row.source_id, findings, {
          targetsChecked: extracted.targets.length,
          targetsCapped: extracted.targetsCapped,
          canReadSource,
          sidecar: readAdvisoryCallSidecar(ctx),
        });
        return advisory ? { status: 'advisory', advisory } : { status: 'skipped' };
      });
    });
    return outcome ?? { status: 'skipped' };
  } catch { // silent-read-ok: best-effort non-blocking write advisory; save already committed and read errors must never fail or roll back the write
    return { status: 'skipped' };
  }
}

export async function danglingLinksForCommittedWrite(
  ctx: OperationContext,
  row: DanglingLinkWriteRow,
): Promise<DanglingLinksAdvisory | undefined> {
  const scan = await scanDanglingLinksForCommittedWrite(ctx, row, { receiptOnly: true });
  return scan.status === 'advisory' ? scan.advisory : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Attach live `dangling_links` onto the top level of a write response clone without mutating stored DB objects. */
export function attachDanglingLinksToResponse(
  response: Record<string, unknown>,
  advisory: DanglingLinksAdvisory | undefined,
): Record<string, unknown> {
  if (!advisory) return response;
  return { ...response, dangling_links: advisory };
}

/** Strip or replace `dangling_links` on a write response clone (and append_page receipt), preserving sidecar markers. */
function replaceDanglingLinksOnResponse(
  response: Record<string, unknown>,
  advisory: DanglingLinksAdvisory | undefined,
  sidecar?: AdvisoryCallSidecar,
): Record<string, unknown> {
  const apply = (obj: Record<string, unknown>): Record<string, unknown> => {
    const { dangling_links: _removed, ...rest } = obj;
    return copyWriteAdvisoryMarkers(sidecar, obj, advisory ? { ...rest, dangling_links: advisory } : { ...rest });
  };
  const next = apply(response);
  if (isPlainObject(response.receipt)) next.receipt = apply(response.receipt);
  return next;
}

/**
 * Compute and attach live caller-scoped `dangling_links` on a synchronous commit
 * or idempotent replay of a committed page write. No-ops for internal puts and
 * non-committed states; never throws.
 */
export async function withLiveDanglingLinks(
  ctx: OperationContext,
  row: DanglingLinkWriteRow,
  response: Record<string, unknown>,
  opts: { internal?: boolean; replayed?: boolean } = {},
): Promise<Record<string, unknown>> {
  const sidecar = readAdvisoryCallSidecar(ctx);
  if (opts.internal || row.state !== 'committed') {
    const skipped = markSkippedAdvisoryScan(sidecar, { ...response });
    return opts.replayed ? markReplayedWriteResponse(sidecar, skipped) : skipped;
  }
  const scan = await scanDanglingLinksForCommittedWrite(ctx, row);
  const next = scan.status === 'advisory'
    ? attachDanglingLinksToResponse(response, scan.advisory)
    : scan.status === 'skipped'
      ? markSkippedAdvisoryScan(sidecar, { ...response })
      : response;
  return opts.replayed ? markReplayedWriteResponse(sidecar, next) : next;
}

const SESSION_DEDUP_MAX_KEYS = 2_000;
const SESSION_DEDUP_TTL_MS = 24 * 60 * 60 * 1000;

interface StandingEntry {
  targets: Set<string>;
  at: number;
}

function findingTargetKey(f: Pick<DanglingLinkFinding, 'target' | 'source_id'>): string {
  return `${f.source_id ?? ''}\0${f.target}`;
}

function isDanglingLinksAdvisory(value: unknown): value is DanglingLinksAdvisory {
  return isPlainObject(value)
    && value.code === 'target_unavailable'
    && Array.isArray(value.findings)
    && typeof value.total === 'number';
}

function extractResponseAdvisory(response: Record<string, unknown>): DanglingLinksAdvisory | undefined {
  if (isDanglingLinksAdvisory(response.dangling_links)) return response.dangling_links;
  if (isPlainObject(response.receipt) && isDanglingLinksAdvisory(response.receipt.dangling_links)) {
    return response.receipt.dangling_links;
  }
  return undefined;
}

function isReplayedWriteResponse(response: Record<string, unknown>, sidecar?: AdvisoryCallSidecar): boolean {
  if (response.replayed === true || hasMarker(sidecar, response, 'replayed')) return true;
  if (hasMarker(sidecar, response.dangling_links, 'replayed')) return true;
  if (isPlainObject(response.write_request) && (response.write_request.replayed === true || hasMarker(sidecar, response.write_request, 'replayed'))) return true;
  if (isPlainObject(response.receipt) && (response.receipt.replayed === true || hasMarker(sidecar, response.receipt, 'replayed') || hasMarker(sidecar, response.receipt.dangling_links, 'replayed'))) return true;
  return false;
}

function callerAccessFingerprint(
  access: CallerAccess,
  opts?: { minTrust?: string; applyRemoteReadPolicy?: boolean },
): string {
  return JSON.stringify([
    access.identity,
    access.audience,
    access.audienceIdentities,
    access.actor ? [access.actor.system, access.actor.external_id, access.actor.member] : null,
    access.owner,
    access.ownerReads === true,
    access.hidePrivate,
    access.labelledOnly,
    access.privateReadableSources,
    opts?.minTrust ?? null,
    opts?.applyRemoteReadPolicy === true,
  ]);
}

function renderAdvisoryForConnection(
  advisory: DanglingLinksAdvisory,
  sourceId: string,
  render: RenderContext,
  sidecar?: AdvisoryCallSidecar,
): DanglingLinksAdvisory | undefined {
  const advisoryMeta = sidecar?.advisories.get(advisory);
  const fullFindings = advisoryMeta?.fullFindings ?? advisory.findings;
  return buildDanglingLinksAdvisory(sourceId, fullFindings, {
    targetsChecked: advisory.targets_checked,
    targetsCapped: advisory.targets_capped === true,
    suppressedCount: advisory.suppressed_count,
    canReadSource: advisoryMeta?.canReadSource,
    render,
    sidecar,
  });
}

function renderAdvisoryOnResponse<T>(
  result: T,
  fallbackSourceId: string,
  render?: RenderContext,
  sidecar?: AdvisoryCallSidecar,
): T {
  if (!render || !isPlainObject(result)) return result;
  const advisory = extractResponseAdvisory(result);
  if (!advisory) return result;
  const sourceId = typeof result.source_id === 'string'
    ? result.source_id
    : isPlainObject(result.receipt) && typeof result.receipt.source_id === 'string'
      ? result.receipt.source_id
      : fallbackSourceId;
  const rendered = renderAdvisoryForConnection(advisory, sourceId, render, sidecar);
  return replaceDanglingLinksOnResponse(result, rendered, sidecar) as T;
}

export interface SessionDedupScope {
  principal: string;
  /** Effective caller access identity (on_behalf_of audience, actor, member scope, read policy). */
  callerAccessKey?: string;
  sessionId?: string;
  sourceId?: string;
  slug?: string;
  render?: RenderContext;
  sidecar?: AdvisoryCallSidecar;
}

/**
 * Bounded per-MCP-session deduplicator for standing dangling-link advisories.
 * Keyed by `(principal, effectiveAccess, sessionId, sourceId, slug)` so repeated edits
 * to a page with pre-existing broken links only surface newly introduced broken links,
 * while separate audiences/principals/sessions never share suppression state and
 * idempotent request_id replays are never suppressed.
 */
export class SessionAdvisoryDedup {
  private readonly standing = new Map<string, StandingEntry>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  private prune(): void {
    const now = this.now();
    for (const [k, v] of this.standing) {
      if (now - v.at >= SESSION_DEDUP_TTL_MS) this.standing.delete(k);
    }
    while (this.standing.size > SESSION_DEDUP_MAX_KEYS) {
      const oldest = this.standing.keys().next().value;
      if (oldest === undefined) break;
      this.standing.delete(oldest);
    }
  }

  filterWriteResponse<T>(result: T, scope: SessionDedupScope): T {
    if (!isPlainObject(result)) return result;
    const sourceId = typeof result.source_id === 'string'
      ? result.source_id
      : isPlainObject(result.receipt) && typeof result.receipt.source_id === 'string'
        ? result.receipt.source_id
        : scope.sourceId ?? 'default';
    if (!scope.sessionId) return renderAdvisoryOnResponse(result, sourceId, scope.render, scope.sidecar);
    // Never suppress warnings on idempotent request_id replays (a client retrying a dropped response).
    if (isReplayedWriteResponse(result, scope.sidecar)) return renderAdvisoryOnResponse(result, sourceId, scope.render, scope.sidecar);
    // Never update standing state for pending/non-committed responses.
    if (result.status === 'write_pending' || result.state === 'accepted' || result.state === 'running') {
      return result;
    }

    const rawSlug = typeof result.slug === 'string'
      ? result.slug
      : isPlainObject(result.receipt) && typeof result.receipt.slug === 'string'
        ? result.receipt.slug
        : scope.slug;
    if (!rawSlug) return renderAdvisoryOnResponse(result, sourceId, scope.render, scope.sidecar);

    const accessKey = scope.callerAccessKey ?? '';
    const key = `${scope.principal}\0${accessKey}\0${scope.sessionId}\0${sourceId}\0${normalizeSlug(rawSlug)}`;
    const advisory = extractResponseAdvisory(result);

    if (!advisory) {
      // Only clear standing warnings after an observed clean scan; skipped scans (timeout,
      // concurrency cap saturation, internal puts, read errors) preserve standing state.
      if (!isSkippedAdvisoryScanResponse(result, scope.sidecar)) this.standing.delete(key);
      return result;
    }

    const advisoryMeta = scope.sidecar?.advisories.get(advisory);
    const fullFindings = advisoryMeta?.fullFindings ?? advisory.findings;
    const now = this.now();
    const prev = this.standing.get(key);
    const prevShown = prev && now - prev.at < SESSION_DEDUP_TTL_MS ? prev.targets : undefined;

    // Track only targets that were actually shown to the agent (never hide unshown post-cap findings).
    if (!prevShown || prevShown.size === 0) {
      const rendered = scope.render ? renderAdvisoryForConnection(advisory, sourceId, scope.render, scope.sidecar) : advisory;
      if (rendered) {
        this.standing.delete(key);
        this.standing.set(key, { targets: new Set(rendered.findings.map(findingTargetKey)), at: now });
        this.prune();
      }
      return scope.render ? replaceDanglingLinksOnResponse(result, rendered, scope.sidecar) as T : result;
    }

    const unshown = fullFindings.filter(f => !prevShown.has(findingTargetKey(f)));
    const suppressedCount = fullFindings.length - unshown.length;
    const filtered = suppressedCount === 0
      ? (scope.render ? renderAdvisoryForConnection(advisory, sourceId, scope.render, scope.sidecar) : advisory)
      : buildDanglingLinksAdvisory(sourceId, unshown, {
          targetsChecked: advisory.targets_checked,
          targetsCapped: advisory.targets_capped === true,
          suppressedCount,
          canReadSource: advisoryMeta?.canReadSource,
          render: scope.render,
          sidecar: scope.sidecar,
        });
    const nextShown = new Set<string>();
    for (const f of fullFindings) {
      const k = findingTargetKey(f);
      if (prevShown.has(k)) nextShown.add(k);
    }
    for (const f of filtered?.findings ?? []) nextShown.add(findingTargetKey(f));
    this.standing.delete(key);
    this.standing.set(key, { targets: nextShown, at: now });
    this.prune();

    if (suppressedCount === 0 && !scope.render) return result;
    return replaceDanglingLinksOnResponse(result, filtered, scope.sidecar) as T;
  }
}

export function createSessionAdvisoryDedup(now: () => number = Date.now): SessionAdvisoryDedup {
  return new SessionAdvisoryDedup(now);
}

/** Apply optional per-MCP-session dangling-link deduplication and connection-callable fix rendering. */
export function applySessionAdvisoryDedup<T>(
  dedup: SessionAdvisoryDedup | undefined,
  operation: string,
  result: T,
  ctx: {
    sidecar?: AdvisoryCallSidecar;
    auth?: { principal?: { kind: string; id: string }; clientId?: string; minTrust?: string };
    transport?: string;
    sessionId?: string;
    sourceId?: string;
    applyRemoteReadPolicy?: boolean;
    render?: RenderContext;
  },
  params: Record<string, unknown>,
): T {
  const isWrite = isDanglingLinksOperation(operation);
  if (!isWrite && operation !== 'get_write_request') return result;
  try {
    const fallbackSourceId = typeof params.source_id === 'string' ? params.source_id : ctx.sourceId ?? 'default';
    if (!dedup || !isWrite) {
      return renderAdvisoryOnResponse(result, fallbackSourceId, ctx.render, ctx.sidecar);
    }
    const principal = ctx.auth?.principal
      ? `${ctx.auth.principal.kind}:${ctx.auth.principal.id}`
      : ctx.auth?.clientId ?? 'local';
    const sessionId = ctx.transport === 'stdio' ? (ctx.sessionId ?? 'stdio') : ctx.sessionId;
    const callerAccessKey = callerAccessFingerprint(currentCallerAccess(), {
      minTrust: ctx.auth?.minTrust,
      applyRemoteReadPolicy: ctx.applyRemoteReadPolicy,
    });
    return dedup.filterWriteResponse(result, {
      principal,
      callerAccessKey,
      sessionId,
      sourceId: fallbackSourceId,
      slug: typeof params.slug === 'string' ? params.slug : undefined,
      render: ctx.render,
      sidecar: ctx.sidecar,
    });
  } catch { // silent-read-ok: best-effort post-commit session dedup must never turn a committed write into an error
    return result;
  }
}

/**
 * On a create: existing pages in the same source that this one probably
 * duplicates (same title or alias, same name elsewhere, very similar title).
 * A question for the writer, never a merge; slugs only.
 */
async function similarPagesAdvisory(engine: BrainEngine, row: WriteRequest, page: ParsedPage): Promise<Record<string, unknown> | undefined> {
  if (!['put_page', 'capture'].includes(row.operation) || row.page_id != null || row.slug.startsWith('wiki/agents/')
    || page.frontmatter?.dream_generated === true || (page.type as string) === 'extract_receipt' || isQuarantined(page.frontmatter)) return undefined;
  // #6276: off by default, so the default path sends no statement; on Postgres the check runs with JIT off (its
  // correlated visibility subplans cross the JIT cost threshold on larger brains and compile on every call).
  if (!/^(true|1|yes|on)$/i.test((await engine.getConfig('put_page.similar_pages').catch(() => null))?.trim() ?? '')) return undefined;
  const remote = row.authority.remote !== false;
  const floor = remote ? await remoteSimilarPagesFloor(engine, row.authority) : null;
  if (remote && !floor) return undefined;
  const input = { sourceId: row.source_id, slug: row.slug, title: page.title ?? '', pageType: page.type, frontmatter: page.frontmatter,
    excludePrivate: floor ? floor.excludePrivate : false, writerPolicy: floor?.writerPolicy };
  const found = engine.kind === 'postgres'
    ? await engine.transaction(async tx => { await tx.executeRaw('SET LOCAL jit = off'); return findSimilarPages(tx, input); })
    : await findSimilarPages(engine, input);
  const candidates = floor ? (found?.candidates ?? []).filter(c => floor.allowSlug(c.slug)) : (found?.candidates ?? []);
  if (!candidates.length || !found) return undefined;
  const first = candidates[0];
  return {
    candidates,
    checks_ran: found.checks_ran,
    semantic: 'not_checked',
    message: `This new page looks like ${candidates.length === 1 ? 'an existing page' : 'existing pages'} (${candidates.map(c => `${c.slug}: ${c.evidence}`).join(', ')}). If it is the same thing, move this content into that page with edit_page and delete this one; if it is different, keep both.`,
    fix: readFix(`Shows existing page ${first.slug} in source ${first.source_id} so you can compare it with the new page, read-only.`,
      { argv: ['gbrain', 'get', '--source', first.source_id, '--', first.slug], mcp: { tool: 'get_page', arguments: { slug: first.slug, source_id: first.source_id } } }),
  };
}

/**
 * What the line grammar read from this page body: typed relation lines and
 * fact lines, with every near-miss explained (core/line-grammar-report.ts).
 * Absent when the page has none or the grammar is off. Relations are stored
 * with the page's links (or by the next sweep for a remote writer); fact
 * lines stay page text and are not added to `facts`.
 */
async function lineGrammarAdvisory(engine: BrainEngine, row: WriteRequest, page: ParsedPage): Promise<Record<string, unknown> | undefined> {
  // Settings and pack reads are skipped for a body with nothing the grammar could read or explain.
  const ungated = parseLineGrammar(page.compiled_truth, { explainGuards: true });
  if (!ungated.relations.length && !ungated.facts.length && !ungated.diagnostics.length) return undefined;
  const report = await lineGrammarReport(engine, { slug: row.slug, sourceId: row.source_id, body: page.compiled_truth, limit: LINE_GRAMMAR_FINDINGS_MAX });
  if (report.state === 'diagnostics_failed') return report;
  if (!report.enabled) return undefined;
  if (!report.relations && !report.facts && !report.total) return undefined;
  const relationsState = !(await isAutoLinkEnabled(engine)) ? 'auto_link_disabled'
    : row.authority.remote && !row.authority.autoLinkTrusted ? 'pending_sweep' : 'stored';
  return {
    relations: report.relations,
    relations_state: relationsState,
    facts: report.facts,
    ...(report.facts ? { facts_state: 'page_text_only',
      facts_message: 'Fact lines are searchable page text; they are not added to recall facts. Use remember (or the page ## Facts table) for a fact recall must return.' } : {}),
    findings: report.findings.map(f => ({ ...f, message: `Page saved; line ${f.line} was not read as written. ${f.message}` })),
    total: report.total,
    details_truncated: report.details_truncated,
    ...(report.more ? { more: report.more } : {}),
    pack: report.pack,
  };
}

const LINT_MESSAGES: Record<string,string> = { citation:'Paragraph has no citation marker.',
  link:'A link target is unavailable.', 'back-link':'A reverse link is missing.', 'triple-hr':'An ambiguous timeline separator was found.' };

/**
 * #5969: the timeline rows this write deleted (rows whose bullets the new body dropped). Dates only:
 * page-write receipts never carry stored text.
 */
export function timelineRowsRemovedAdvisory(row: WriteRequest, removed: TimelineRowsRemoved, before: { version_id: number; revision: string } | null = null): Record<string, unknown> {
  return { ...removed,
    ...(before ? { bring_back: { command: shellQuote(revertArgv(row.slug, row.source_id, before.version_id, before.revision)),
      mcp: { tool: 'revert_version', arguments: { slug: row.slug, version_id: before.version_id, source_id: row.source_id, expected_revision: before.revision } },
      note: 'Brings back the whole page as it was before this write, these rows included.' } } : {}),
    warning: `This write deleted ${removed.count} timeline row(s) of ${row.slug} dated ${removed.earliest}${removed.latest !== removed.earliest ? ` to ${removed.latest}` : ''}, because the content dropped their bullets.`,
    fix: readFix(`Lists ${row.slug}'s recent versions, read-only. If the rows were removed by mistake, revert_version with the id of the version before this write restores them (as new rows).`,
      { mcp: { tool: 'get_versions', arguments: { slug: row.slug, limit: 5, include_body: false } } }) };
}

/** Stored timeline rows this write meant to change and matched none of (a table that lost its key, or a row changed in between). Counts only. */
export function timelineRowsKeptAdvisory(row: WriteRequest, kept: TimelineRowsKept): Record<string, unknown> {
  const what = [kept.removed && `${kept.removed} entry(ies) whose line the text no longer has are still stored`, kept.changed && `${kept.changed} entry(ies) keep their earlier detail`,
    kept.not_in_page && `${kept.not_in_page} stored entry(ies) that the text lacks were left out of it`].filter(Boolean);
  return { ...kept,
    warning: `The page is saved, but not every stored timeline entry of ${row.slug} could be matched: ${what.join('; ')}. The usual cause is a timeline table that lost its key.`,
    fix: readFix('Shows, read-only, whether a main table lost its key or another rule (table_rules). If it did, gbrain repair table-rules on the brain host previews the repair.', { argv: ['gbrain', 'doctor', '--json'] }) };
}

/** GST-3064: the private fact rows the owner's own remote write left out or reworded, kept as stored. Counts only. */
export function privateRowsKeptAdvisory(row: WriteRequest, kept: { count: number; renumbered: number }): Record<string, unknown> {
  return { ...kept,
    message: `This write left out or reworded ${kept.count} private fact row(s) of ${row.slug}; a remote put_page keeps private rows as stored${kept.renumbered ? `, and stored ${kept.renumbered} reworded row(s) beside them as new rows` : ''}. A row written with the same number and claim takes your other cells. To withdraw a claim, or replace it with a different statement, forget_fact its id and then add the new row; forgetting withdraws every row of that entity with the same claim. Where forget_fact refuses (a private page, a more trusted row), use the local CLI.`,
    fix: readFix(`Looks up the facts filed under ${row.slug} with their ids, read-only; a row filed under another entity needs that entity's lookup.`,
      { mcp: { tool: 'recall', arguments: { entity: row.slug, source_id: row.source_id } } }) };
}

export function remoteLinkHint(row: WriteRequest): Record<string, unknown> {
  return row.authority.remote && !row.authority.autoLinkTrusted ? { auto_links: { skipped: 'remote',
    hint: 'Body wikilinks are saved as text but NOT reconciled into the graph inline. With mention_links: queued, a post-commit `links` effect (listed by get_write_request) adds plain mention edges to existing pages this connection can read; typed and frontmatter edges are not added. A stdio `gbrain serve` sweeps them at startup + on idle; `gbrain serve --http` does not self-sweep — run `gbrain sweep --once` (delegates to a live serve over IPC), use trusted local capture/put_page for inline link extraction, or add_link for edges needed now.' } } : {};
}
export function pageNoopAdvisories(row: WriteRequest): Record<string, unknown> {
  return { ...remoteLinkHint(row), ...(['put_page', 'capture', 'edit_page', 'append_page'].includes(row.operation) ? { facts_backstop: { skipped: 'not_imported' } } : {}) };
}
/** Optional lint reads are outside publication locks; its bounded result is retained in the receipt. */
export async function preparePageAdvisories(engine: BrainEngine, row: WriteRequest, page: ParsedPage, before: PageSnapshot | null = null) {
  const visible = row.authority.remote ? { ...page, compiled_truth: sanitizeRemoteBody(page.compiled_truth),
    timeline: sanitizeRemoteBody(page.timeline ?? '') } : page;
  // Remote writes never persist caller-dependent DB link-existence verdicts into persistence_requests.outcome:
  // live dangling_links enforces the caller's full read policy (minTrust, needs_rederive, memberFloorScope).
  // Pure-syntax link warnings (mailto:, unresolvable paths) and all other validators still run unchanged.
  const lint = await writerLintForPutPage(engine, row.slug, {
    sourceId: row.source_id,
    noLog: true,
    page: visible,
    excludePrivate: row.authority.excludePrivate ?? row.authority.remote,
    canReadQuarantined: !row.authority.remote || hasScope(row.authority.scopes, 'admin') || hasScope(row.authority.scopes, MEMORY_CONFIRM_SCOPE),
    skipTargetLookup: row.authority.remote === true,
    ...(!row.authority.remote
      ? {
          isTargetAvailable: async (slug: string, explicitSourceId?: string): Promise<boolean> => {
            const target = await engine.getPage(slug, { sourceId: explicitSourceId ?? row.source_id });
            if (!target) return false;
            return !(await isPageHiddenByRederive(engine, target));
          },
        }
      : {}),
  });
  const sanitized = lint && 'top_findings' in lint ? { ...lint,
    top_findings: lint.top_findings.map(finding => ({ ...finding, message: LINT_MESSAGES[finding.validator] ?? `${finding.validator} validation finding.` })) } : lint;
  const facts = ['put_page', 'capture', 'edit_page', 'append_page'].includes(row.operation)
    ? await prepareFactsBackstop(engine, row, page, before).catch(() => ({ skipped: 'backstop_error' })) : undefined;
  const grammar = await lineGrammarAdvisory(engine, row, visible).catch((e: unknown): Record<string, unknown> => ({ state: 'diagnostics_failed',
    message: `Line-grammar diagnostics failed (${e instanceof Error ? e.message : String(e)}); the page was saved, but nothing is known about its typed lines.`,
    fix: readFix('Checks the brain configuration and schema pack, read-only.', { argv: ['gbrain', 'doctor', '--json'] }) }));
  const similar = await similarPagesAdvisory(engine, row, page).catch(() => undefined);
  return { ...remoteLinkHint(row), ...(sanitized ? { writer_lint: sanitized } : {}), ...(facts ? { facts_backstop: facts } : {}),
    ...(grammar ? { line_grammar: grammar } : {}), ...(similar ? { similar_pages: similar } : {}) };
}
