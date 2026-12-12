/**
 * Strictly opt-in incremental F6 conversation fact extraction (GST-4655).
 *
 * When `GBRAIN_F6=1` (or `true` / `yes` / `on`), incremental page write doors
 * (`put_page`, `edit_page`, `capture`, `append_page`, `put_pages`, and
 * incremental `sync`) run the conversation-facts extraction pipeline inline
 * after commit so immediate queries find facts from newly written conversation
 * pages without waiting for a bulk `/finish` or background drain.
 *
 * When `GBRAIN_F6` is unset or falsy, every entrypoint returns immediately on
 * line 1 with zero database queries, zero dynamic imports, zero LLM calls, and
 * zero added latency.
 *
 * Security & resilience invariants:
 *   - Fail-closed trust boundaries: HTTP / authenticated remote callers
 *     (`ctx.transport === 'http'`, `ctx.auth`, `oauth_client`, `legacy_token`),
 *     remote jobs, subagents, confined writers (`derivedExtractionSkip`),
 *     operation-bound CLI/stdio sync writers, guest writes/sources, and writers
 *     failing `authorizeFactsBackstop` never trigger inline LLM calls.
 *   - Local stdio MCP (`local_stdio`) runs inline F6 on unmanaged brains with
 *     `disableSidecarRead: true` (never following `frontmatter.raw_transcript`
 *     filesystem sidecars). On managed brains, `local_stdio` skips inline F6
 *     before any LLM call and relies on explicit `extract_facts`/backfill so
 *     `prepared-maintenance.ts` keeps its trusted-CLI-only boundary unchanged.
 *   - Authorization is bound to the committed page identity/revision and
 *     re-verified under the per-page advisory lock together with page exclusions
 *     (`wiki/agents/`, quarantined, `dream_generated: true`, `facts_backstop: false`,
 *     `conversation_parseable: false`, and non-conversation types).
 *   - Fail-open: provider outages, keyless setups, budget exhaustion, malformed
 *     caps, and timeouts never fail or roll back the committed page write.
 *   - `skipReceiptPage: true` prevents unmanaged `extracts/` receipt pages from
 *     polluting `pages` or breaking embedding-coverage checks.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import { OperationError } from '../ops/contract.ts';
import { isQuarantined } from '../quarantine.ts';
import { configureGatewayIfUninitialized, isAvailable, withBudgetTracker } from '../ai/gateway.ts';
import { BudgetTracker, loadPricingOverrides } from '../budget/budget-tracker.ts';
import { extractRawTranscriptPath } from '../conversation-parser/body.ts';
import { isFactsExtractionEnabled, resolveFactsExtractionModel } from './extract.ts';
import { checkBackgroundChatSource, isExplicitBackgroundChatOptOut } from '../background-chat-policy.ts';
import { conversationFactsCostCap } from './conversation-budget.ts';
import {
  ALLOWED_TYPES,
  isConversationFactsEligiblePage,
  isFrontmatterFlagOff,
  pageTypesForAllowed,
  requireParseableConversationFlag,
  type AllowedType,
} from './conversation-types.ts';
import type { WriteAuthority, WriteRequest } from '../persistence/model.ts';
import { authorizeWrite } from '../persistence/authority.ts';
import { derivedExtractionSkip } from '../persistence/derived-extraction-gate.ts';
import { authorizeFactsBackstop } from '../persistence/effect-facts.ts';
import { currentVerifiedLocalWriter, withRegisteredLocalWriter, type VerifiedLocalWriter } from '../persistence/identity.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';
import { currentSubmissionAuthority } from '../minions/submission-authority.ts';
import { isRemoteCaller } from '../remote-caller.ts';
import { isGuestWrite, skipsGuestNote } from '../guests/derived.ts';
import { isGuestSource } from '../guests/note.ts';

/** Per-invocation USD cap when GBRAIN_F6_EXTRACT_CAP_USD is unset. */
export const DEFAULT_F6_INCREMENTAL_MAX_COST_USD = 0.5;
/** Per-invocation wall-clock timeout when GBRAIN_F6_INCREMENTAL_TIMEOUT_MS is unset. */
export const DEFAULT_F6_INCREMENTAL_TIMEOUT_MS = 30_000;
/** Maximum changed pages inspected per incremental sync when GBRAIN_F6_INCREMENTAL_MAX_SYNC_SLUGS is unset. */
export const DEFAULT_F6_INCREMENTAL_MAX_SYNC_SLUGS = 100;

const TYPES_CONFIG_KEY = 'cycle.conversation_facts_backfill.types';
const STRICT_NON_NEGATIVE_DECIMAL = /^\d+(?:\.\d+)?$/;
const F6_INCREMENTAL_OPERATIONS: ReadonlySet<string> = new Set([
  'put_page',
  'edit_page',
  'capture',
  'append_page',
]);

export interface ExpectedPageRevision {
  pageId?: number | null;
  revision?: string | null;
}

const syncCommittedStorage = new AsyncLocalStorage<{ cap: number; entries: Map<string, ExpectedPageRevision> }>();

/**
 * Tracks exact page slugs and revisions committed by an in-flight `performSync`
 * invocation so inline F6 extraction processes ONLY pages imported by this sync
 * (never unrelated concurrent writes) without querying `persistence_requests`.
 */
export async function withF6SyncCommittedTracker<T>(
  fn: () => Promise<T>,
): Promise<{ value: T; committed: Map<string, ExpectedPageRevision> }> {
  const store = { cap: resolveF6IncrementalMaxSyncSlugs(), entries: new Map<string, ExpectedPageRevision>() };
  const value = await syncCommittedStorage.run(store, fn);
  return { value, committed: store.entries };
}

/** Records a non-noop page import committed during an active tracked sync. */
export function recordF6SyncCommitted(slug: string, rev?: ExpectedPageRevision): void {
  const store = syncCommittedStorage.getStore();
  if (!store || !slug) return;
  if (!store.entries.has(slug) && store.entries.size >= store.cap) return;
  store.entries.set(slug, rev ?? {});
}

export interface F6IncrementalResult {
  ran: boolean;
  skipped?: string;
  factsInserted?: number;
  pagesProcessed?: number;
  budgetExhausted?: boolean;
  error?: string;
}

/**
 * Strictly opt-in gate for incremental F6 conversation fact extraction.
 * Unset, empty, '0', 'false', 'no', 'off', or any other value returns false.
 */
export function isF6IncrementalEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env.GBRAIN_F6?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

/**
 * Resolves the USD spend cap for an incremental F6 invocation.
 * An explicit GBRAIN_F6_EXTRACT_CAP_USD (including '0', meaning spend nothing)
 * is fail-closed: malformed or negative values return `cap: 0, explicit: true,
 * invalid: true` so a mistyped ceiling never falls open to an uncapped route.
 * When unset, defaults to DEFAULT_F6_INCREMENTAL_MAX_COST_USD with `explicit: false`.
 */
export function resolveF6IncrementalMaxCostUsd(
  env: Record<string, string | undefined> = process.env,
): { cap: number; explicit: boolean; invalid?: boolean } {
  const raw = env.GBRAIN_F6_EXTRACT_CAP_USD?.trim();
  if (raw !== undefined && raw !== '') {
    if (STRICT_NON_NEGATIVE_DECIMAL.test(raw)) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return { cap: parsed, explicit: true };
      }
    }
    return { cap: 0, explicit: true, invalid: true };
  }
  return { cap: DEFAULT_F6_INCREMENTAL_MAX_COST_USD, explicit: false };
}

export function resolveF6IncrementalTimeoutMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.GBRAIN_F6_INCREMENTAL_TIMEOUT_MS?.trim();
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_F6_INCREMENTAL_TIMEOUT_MS;
}

export function resolveF6IncrementalMaxSyncSlugs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.GBRAIN_F6_INCREMENTAL_MAX_SYNC_SLUGS?.trim();
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_F6_INCREMENTAL_MAX_SYNC_SLUGS;
}

function isNoopOutcome(outcome: WriteRequest['outcome']): boolean {
  if (!outcome) return false;
  return outcome.noop === true || outcome.status === 'noop' || outcome.status === 'unchanged';
}

function isInternalPageIntent(row: WriteRequest): boolean {
  const intent = row.intent;
  if (!intent || typeof intent !== 'object') return false;
  if (row.operation === 'put_page') {
    if (typeof intent.kind === 'string' && intent.kind.length > 0) return true;
    if ('fence_repair' in intent && intent.fence_repair != null) return true;
  }
  return false;
}

function expectedRevisionFromRow(row: WriteRequest): ExpectedPageRevision {
  const rev = row.outcome && typeof row.outcome.revision === 'string' && row.outcome.revision.length > 0
    ? row.outcome.revision
    : null;
  return { pageId: row.page_id ?? null, revision: rev };
}

function resolveDeadlineAtMs(explicitDeadlineAtMs?: number): { deadlineAtMs: number; timeoutMs: number } {
  const now = Date.now();
  const configuredTimeoutMs = resolveF6IncrementalTimeoutMs();
  const maxDeadline = now + configuredTimeoutMs;
  const deadlineAtMs = explicitDeadlineAtMs !== undefined ? Math.min(explicitDeadlineAtMs, maxDeadline) : maxDeadline;
  return { deadlineAtMs, timeoutMs: Math.max(0, deadlineAtMs - now) };
}

function callerSkipReason(ctx: OperationContext, row: WriteRequest): string | null {
  if (ctx.transport === 'http') return 'remote_http_transport';
  if (ctx.auth != null) return 'remote_authenticated_caller';
  if (ctx.viaSubagent === true) return 'subagent_caller';
  const job = currentSubmissionAuthority();
  if (job && job.kind !== 'application') return 'remote_job';
  if (row.principal_kind !== 'local_cli' && row.principal_kind !== 'local_stdio') {
    return 'non_local_principal';
  }
  const confined = derivedExtractionSkip(row.authority);
  if (confined) return confined;
  return null;
}

async function resolveConfiguredTypes(engine: BrainEngine): Promise<AllowedType[]> {
  const raw = await engine.getConfig(TYPES_CONFIG_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const filtered = parsed
          .filter((t): t is string => typeof t === 'string')
          .filter((t): t is AllowedType => (ALLOWED_TYPES as readonly string[]).includes(t));
        if (filtered.length > 0) return filtered;
      }
    } catch {
      // fall through to default allowlist
    }
  }
  return [...ALLOWED_TYPES];
}

async function filterEligibleSlugs(
  engine: BrainEngine,
  sourceId: string,
  slugs: readonly string[],
  deadlineAtMs: number,
  opts: { signal?: AbortSignal; disableSidecarRead?: boolean; expectedRevisions?: ReadonlyMap<string, ExpectedPageRevision>; concreteTypes: readonly string[]; strict: boolean },
): Promise<{ slugs: string[]; stopped?: 'aborted' | 'timeout' }> {
  const unique = [...new Set(slugs.filter(s => s.length > 0 && !s.startsWith('wiki/agents/')))];
  if (unique.length === 0) return { slugs: [] };
  const { concreteTypes, strict } = opts;

  const eligible: string[] = [];
  for (const slug of unique) {
    if (opts.signal?.aborted) return { slugs: eligible, stopped: 'aborted' };
    if (Date.now() >= deadlineAtMs) return { slugs: eligible, stopped: 'timeout' };
    const expected = opts.expectedRevisions?.get(slug);
    const snap = expected ? await engine.readPageSnapshot(slug, { sourceId }) : null;
    const page = expected ? (snap?.page ?? null) : await engine.getPage(slug, { sourceId });
    if (!page || page.deleted_at) continue;
    if (expected && snap) {
      if (expected.pageId != null && snap.page.id !== expected.pageId) continue;
      if (expected.revision != null && snap.revision !== expected.revision) continue;
    }
    const fm = page.frontmatter ?? {};
    if (isQuarantined(fm)) continue;
    if (fm.dream_generated === true) continue;
    if (isFrontmatterFlagOff(fm.facts_backstop)) continue;
    if (opts.disableSidecarRead && extractRawTranscriptPath(page) !== null) continue;
    if (!isConversationFactsEligiblePage(page, concreteTypes, strict)) continue;
    eligible.push(slug);
  }
  return { slugs: eligible };
}

async function runIncrementalF6ForSlugs(
  engine: BrainEngine,
  opts: {
    sourceId: string;
    slugs: readonly string[];
    writerAuthority?: WriteAuthority;
    deadlineAtMs: number;
    disableSidecarRead?: boolean;
    noEmbed?: boolean;
    expectedRevisions?: ReadonlyMap<string, ExpectedPageRevision>;
    signal?: AbortSignal;
  },
): Promise<F6IncrementalResult> {
  const { sourceId, slugs, deadlineAtMs } = opts;
  if (slugs.length === 0) return { ran: false, skipped: 'no_slugs' };
  if (opts.signal?.aborted) return { ran: false, skipped: 'aborted' };
  if (Date.now() >= deadlineAtMs) return { ran: false, skipped: 'wait_budget_exhausted' };

  try {
    if (skipsGuestNote('facts_backstop', await isGuestSource(engine, sourceId))) {
      return { ran: false, skipped: 'guest_source' };
    }
    const bgVerdict = await checkBackgroundChatSource(engine, sourceId);
    if (!bgVerdict.permitted) {
      return { ran: false, skipped: isExplicitBackgroundChatOptOut(bgVerdict.reason) ? 'source_background_chat_off' : bgVerdict.reason };
    }
    if (!(await isFactsExtractionEnabled(engine))) {
      return { ran: false, skipped: 'extraction_disabled' };
    }

    const managed = await managedPersistenceEnabled(engine);
    if (managed && (opts.writerAuthority?.remote === true || opts.writerAuthority?.principal.kind === 'local_stdio')) {
      return { ran: false, skipped: 'managed_remote_unsupported' };
    }

    const { cap, explicit, invalid } = resolveF6IncrementalMaxCostUsd();
    if (invalid) {
      process.stderr.write(`[f6-incremental] skipped (${sourceId}): invalid GBRAIN_F6_EXTRACT_CAP_USD\n`);
      return { ran: false, skipped: 'invalid_cap' };
    }
    if (cap === 0) return { ran: false, skipped: 'budget_zero' };

    const disableSidecarRead = opts.disableSidecarRead === true || opts.writerAuthority?.remote === true;
    const types = await resolveConfiguredTypes(engine);
    const concreteTypes = pageTypesForAllowed(types);
    const strict = await requireParseableConversationFlag(engine);
    const filtered = await filterEligibleSlugs(engine, sourceId, slugs, deadlineAtMs, {
      signal: opts.signal,
      disableSidecarRead,
      expectedRevisions: opts.expectedRevisions,
      concreteTypes,
      strict,
    });
    if (filtered.stopped) return { ran: false, skipped: filtered.stopped };
    const eligibleSlugs = filtered.slugs;
    if (eligibleSlugs.length === 0) return { ran: false, skipped: 'ineligible' };

    configureGatewayIfUninitialized();
    const { model: extractionModel } = await resolveFactsExtractionModel(engine);
    if (!isAvailable('chat', extractionModel)) return { ran: false, skipped: 'chat_unavailable' };

    if (opts.signal?.aborted) return { ran: false, skipped: 'aborted' };
    const remainingMs = deadlineAtMs - Date.now();
    if (remainingMs <= 0) return { ran: false, skipped: 'timeout' };

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`f6 incremental extraction timed out after ${remainingMs}ms`));
    }, remainingMs);
    timer.unref?.();

    const effectiveSignal = opts.signal
      ? AbortSignal.any([opts.signal, controller.signal])
      : controller.signal;

    try {
      const pricingOverrides = await loadPricingOverrides(engine);
      const maxCostUsd = await conversationFactsCostCap(engine, cap, explicit, pricingOverrides);
      const tracker = new BudgetTracker({
        maxCostUsd,
        label: `f6-incremental:${sourceId}`,
        pricingOverrides,
      });

      const { runExtractConversationFactsCore } = await import('../../commands/extract-conversation-facts.ts');
      const result = await withBudgetTracker(tracker, () =>
        runExtractConversationFactsCore(
          engine,
          {
            sourceId,
            slugs: eligibleSlugs,
            sleepMs: 0,
            budgetTracker: tracker,
            skipReceiptPage: true,
            disableSidecarRead,
            noEmbed: opts.noEmbed,
            deadlineAtMs,
            backgroundChatGuarded: true,
            lockPageGuard: (currentPage, revision) => {
              const expected = opts.expectedRevisions?.get(currentPage.slug);
              if (expected) {
                if (expected.pageId != null && currentPage.id !== expected.pageId) return false;
                if (expected.revision != null && revision !== expected.revision) return false;
              }
              const fm = currentPage.frontmatter ?? {};
              if (currentPage.slug.startsWith('wiki/agents/')) return false;
              if (isQuarantined(fm) || fm.dream_generated === true || isFrontmatterFlagOff(fm.facts_backstop)) return false;
              if (disableSidecarRead && extractRawTranscriptPath(currentPage) !== null) return false;
              return isConversationFactsEligiblePage(currentPage, concreteTypes, strict);
            },
          },
          effectiveSignal,
        ),
      );
      return {
        ran: true,
        factsInserted: result.facts_inserted,
        pagesProcessed: result.pages_processed,
        budgetExhausted: result.budget_exhausted === true,
      };
    } catch (err) {
      if (controller.signal.aborted) {
        const msg = `f6 incremental extraction timed out after ${remainingMs}ms`;
        process.stderr.write(`[f6-incremental] skipped (${sourceId}): ${msg}\n`);
        return { ran: false, skipped: 'timeout', error: msg };
      }
      if (opts.signal?.aborted) {
        return { ran: false, skipped: 'aborted' };
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[f6-incremental] skipped (${sourceId}): ${msg}\n`);
    return { ran: false, skipped: 'error', error: msg };
  }
}

/**
 * Post-commit hook for single-page mutations (`put_page`, `edit_page`,
 * `capture`, `append_page`, and staged `commit_page_upload`).
 * Always fail-open: never throws or invalidates the committed page write.
 */
export async function extractIncrementalF6ForMutation(
  ctx: OperationContext,
  row: WriteRequest,
  opts: { wireWaitMs?: number; deadlineAtMs?: number; remainingWaitMs?: number } = {},
): Promise<F6IncrementalResult | null> {
  if (!isF6IncrementalEnabled()) return null;
  if (!F6_INCREMENTAL_OPERATIONS.has(row.operation) || isInternalPageIntent(row)) return null;
  if (row.state !== 'committed' || isNoopOutcome(row.outcome)) return null;
  if (opts.wireWaitMs === 0) return null;
  if (opts.remainingWaitMs !== undefined && opts.remainingWaitMs <= 0) {
    return { ran: false, skipped: 'wait_budget_exhausted' };
  }

  const explicitDeadline = opts.deadlineAtMs ?? (opts.remainingWaitMs !== undefined ? Date.now() + opts.remainingWaitMs : undefined);
  const { deadlineAtMs } = resolveDeadlineAtMs(explicitDeadline);
  if (Date.now() >= deadlineAtMs) return { ran: false, skipped: 'wait_budget_exhausted' };

  const skip = callerSkipReason(ctx, row);
  if (skip) return { ran: false, skipped: skip };

  try {
    if (skipsGuestNote('facts_backstop', await isGuestWrite(ctx.engine, row.source_id, row.intent))) {
      return { ran: false, skipped: 'guest_source' };
    }
    await authorizeFactsBackstop(ctx.engine, row);
  } catch (err) {
    if (err instanceof OperationError && ['permission_denied', 'source_changed', 'page_not_found'].includes(err.code)) {
      return { ran: false, skipped: err.code };
    }
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[f6-incremental] authorization skipped (${row.slug}): ${msg}\n`);
    return { ran: false, skipped: 'error', error: msg };
  }

  const expectedRevisions = new Map<string, ExpectedPageRevision>([[row.slug, expectedRevisionFromRow(row)]]);
  return runIncrementalF6ForSlugs(ctx.engine, {
    sourceId: row.source_id,
    slugs: [row.slug],
    writerAuthority: row.authority,
    deadlineAtMs,
    disableSidecarRead: ctx.remote === true || row.authority.remote === true,
    expectedRevisions,
  });
}

/**
 * Post-commit hook for batch page writes (`put_pages`, `submitPageMutations`).
 * Runs ONE shared conversation-facts pass across all eligible committed pages.
 */
export async function extractIncrementalF6ForBatch(
  ctx: OperationContext,
  sourceId: string,
  rows: readonly WriteRequest[],
  opts: { wireWaitMs?: number; deadlineAtMs?: number; remainingWaitMs?: number } = {},
): Promise<F6IncrementalResult | null> {
  if (!isF6IncrementalEnabled() || rows.length === 0) return null;
  if (opts.wireWaitMs === 0) return null;
  if (opts.remainingWaitMs !== undefined && opts.remainingWaitMs <= 0) {
    return { ran: false, skipped: 'wait_budget_exhausted' };
  }

  const explicitDeadline = opts.deadlineAtMs ?? (opts.remainingWaitMs !== undefined ? Date.now() + opts.remainingWaitMs : undefined);
  const { deadlineAtMs } = resolveDeadlineAtMs(explicitDeadline);
  if (Date.now() >= deadlineAtMs) return { ran: false, skipped: 'wait_budget_exhausted' };

  const slugs: string[] = [];
  const expectedRevisions = new Map<string, ExpectedPageRevision>();
  let writerAuthority: WriteAuthority | undefined;
  let anyRemote = ctx.remote === true;
  for (const row of rows) {
    if (Date.now() >= deadlineAtMs) return { ran: false, skipped: 'timeout' };
    if (!F6_INCREMENTAL_OPERATIONS.has(row.operation) || isInternalPageIntent(row)) continue;
    if (row.state !== 'committed' || isNoopOutcome(row.outcome)) continue;
    if (callerSkipReason(ctx, row)) continue;
    try {
      if (skipsGuestNote('facts_backstop', await isGuestWrite(ctx.engine, row.source_id, row.intent))) continue;
      await authorizeFactsBackstop(ctx.engine, row);
      slugs.push(row.slug);
      expectedRevisions.set(row.slug, expectedRevisionFromRow(row));
      writerAuthority ??= row.authority;
      if (row.authority.remote) anyRemote = true;
    } catch {
      // Skip unauthorized or unreadable rows without affecting other pages in the batch
    }
  }
  if (slugs.length === 0) return { ran: false, skipped: 'no_eligible_rows' };

  return runIncrementalF6ForSlugs(ctx.engine, {
    sourceId,
    slugs,
    writerAuthority,
    deadlineAtMs,
    disableSidecarRead: anyRemote,
    expectedRevisions,
  });
}

/**
 * Post-sync hook for incremental `performSync` (unmanaged Git, managed Git,
 * plain directory, and connector syncs).
 */
export async function extractIncrementalF6ForSync(
  engine: BrainEngine,
  opts: {
    sourceId: string;
    pagesAffected: readonly string[];
    committedPages?: ReadonlyMap<string, ExpectedPageRevision>;
    since: string | null;
    changedCount: number;
    firstSync: boolean;
    noExtract?: boolean;
    noEmbed?: boolean;
    dryRun?: boolean;
    deadlineAtMs?: number;
    signal?: AbortSignal;
  },
): Promise<F6IncrementalResult | null> {
  if (!isF6IncrementalEnabled()) return null;
  if (opts.dryRun || opts.noExtract) return null;
  if (opts.signal?.aborted) return { ran: false, skipped: 'aborted' };

  const { deadlineAtMs } = resolveDeadlineAtMs(opts.deadlineAtMs);
  if (Date.now() >= deadlineAtMs) return { ran: false, skipped: 'wait_budget_exhausted' };

  // Trust boundaries for sync callers (CLI, local stdio MCP, or trusted job).
  const job = currentSubmissionAuthority();
  if (job && job.kind !== 'application') return { ran: false, skipped: 'remote_job' };

  try {
    let writerAuthority: WriteAuthority | undefined;
    const remote = isRemoteCaller();
    const managed = await managedPersistenceEnabled(engine);
    if (remote && managed) return { ran: false, skipped: 'managed_remote_unsupported' };

    let verified: VerifiedLocalWriter | undefined = currentVerifiedLocalWriter();
    if (!remote && !verified && managed) {
      try {
        verified = await withRegisteredLocalWriter(engine, 'cli', async writer => writer);
      } catch { // capability-refusal-ok: incremental F6 extraction is strictly fail-open so sync never fails
        return { ran: false, skipped: 'cli_sync_unauthorized' };
      }
    }

    // Enforce verified local writer confinement for BOTH remote stdio and local CLI registrations.
    if (verified) {
      if (verified.grant.slugPrefixes != null) return { ran: false, skipped: 'slug_bound_client' };
      if (verified.grant.operations != null && !verified.grant.operations.includes('extract_facts')) {
        return { ran: false, skipped: 'operation_bound_client' };
      }
      if (verified.grant.sourceIds != null && !verified.grant.sourceIds.includes('*') && !verified.grant.sourceIds.includes(opts.sourceId)) {
        return { ran: false, skipped: 'source_bound_client' };
      }
    }

    if (remote) {
      if (!verified || verified.principal.kind !== 'local_stdio') {
        return { ran: false, skipped: 'remote_untrusted_sync' };
      }
      try {
        const active = (await engine.listAllSources({ includeArchived: false })).some(s => s.id === opts.sourceId);
        const src = active ? await engine.readSourceIncarnation(opts.sourceId) : null;
        if (!src) return { ran: false, skipped: 'source_changed' };
        writerAuthority = {
          version: 1,
          principal: verified.principal,
          remote: true,
          sourceId: opts.sourceId,
          sourceIncarnation: src.incarnation,
          excludePrivate: true,
          autoLinkTrusted: false,
          takesHolders: ['world'],
          scopes: [...verified.grant.scopes],
          operations: verified.grant.operations ? [...verified.grant.operations] : null,
          slugPrefixes: null,
        };
        await authorizeWrite(engine, writerAuthority, 'extract_facts', 'maintenance');
      } catch { // capability-refusal-ok: incremental F6 extraction is strictly fail-open so sync never fails
        return { ran: false, skipped: 'stdio_sync_unauthorized' };
      }
    }

    const maxSyncSlugs = resolveF6IncrementalMaxSyncSlugs();
    const expectedRevisions = new Map<string, ExpectedPageRevision>();
    let slugs: string[];
    if (opts.committedPages && opts.committedPages.size > 0) {
      slugs = [...opts.committedPages.keys()].slice(0, maxSyncSlugs);
      for (const slug of slugs) {
        const rev = opts.committedPages.get(slug);
        if (rev && (rev.pageId != null || rev.revision != null)) {
          expectedRevisions.set(slug, rev);
        }
      }
    } else {
      slugs = [...new Set(opts.pagesAffected.filter(s => s.length > 0))].slice(0, maxSyncSlugs);
    }
    if (slugs.length === 0) return { ran: false, skipped: 'no_changed_pages' };

    return await runIncrementalF6ForSlugs(engine, {
      sourceId: opts.sourceId,
      slugs,
      writerAuthority,
      deadlineAtMs,
      disableSidecarRead: remote,
      noEmbed: opts.noEmbed,
      expectedRevisions: expectedRevisions.size > 0 ? expectedRevisions : undefined,
      signal: opts.signal,
    });
  } catch (err) { // capability-refusal-ok: incremental F6 extraction is strictly fail-open so sync never fails
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[f6-incremental] skipped (${opts.sourceId}): ${msg}\n`);
    return { ran: false, skipped: 'error', error: msg };
  }
}
