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
 *     subagents, confined writers (`derivedExtractionSkip`), guest writes, and
 *     writers failing `authorizeFactsBackstop` never trigger inline LLM calls.
 *   - Local stdio MCP (`local_stdio`) on a managed brain publishes through
 *     `managed_maintenance_conversation_facts` under its OWN verified
 *     `WriteAuthority` (never escalating to `local_cli`).
 *   - Page exclusions mirror `isFactsBackstopEligible`: `wiki/agents/`,
 *     quarantined pages, `dream_generated: true`, `facts_backstop: false`,
 *     `conversation_parseable: false`, and non-conversation types are skipped.
 *   - Fail-open: provider outages, keyless setups, budget exhaustion, and
 *     timeouts never fail or roll back the committed page write.
 *   - `skipReceiptPage: true` prevents unmanaged `extracts/` receipt pages from
 *     polluting `pages` or breaking embedding-coverage checks.
 */
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import { OperationError } from '../ops/contract.ts';
import { isQuarantined } from '../quarantine.ts';
import { configureGatewayIfUninitialized, isAvailable, withBudgetTracker } from '../ai/gateway.ts';
import { BudgetTracker, loadPricingOverrides } from '../budget/budget-tracker.ts';
import { isFactsExtractionEnabled } from './extract.ts';
import { conversationFactsCostCap } from './conversation-budget.ts';
import {
  ALLOWED_TYPES,
  isConversationFactsEligiblePage,
  isFrontmatterFlagOff,
  pageTypesForAllowed,
  requireParseableConversationFlag,
  type AllowedType,
} from './conversation-types.ts';
import { ANCHOR_SLUG } from './conversation-publication.ts';
import type { WriteAuthority, WriteRequest } from '../persistence/model.ts';
import { authorizeWrite } from '../persistence/authority.ts';
import { derivedExtractionSkip } from '../persistence/derived-extraction-gate.ts';
import { authorizeFactsBackstop } from '../persistence/effect-facts.ts';
import { currentVerifiedLocalWriter } from '../persistence/identity.ts';
import { MaintenanceWriteWait } from '../persistence/maintenance-wait.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';
import type { MaintenanceAuthority } from '../persistence/prepared-maintenance.ts';
import { currentSubmissionAuthority } from '../minions/submission-authority.ts';
import { isRemoteCaller } from '../remote-caller.ts';
import { isGuestWrite, skipsGuestNote } from '../guests/derived.ts';

/** Per-invocation USD cap when GBRAIN_F6_EXTRACT_CAP_USD is unset. */
export const DEFAULT_F6_INCREMENTAL_MAX_COST_USD = 0.5;
/** Per-invocation wall-clock timeout when GBRAIN_F6_INCREMENTAL_TIMEOUT_MS is unset. */
export const DEFAULT_F6_INCREMENTAL_TIMEOUT_MS = 30_000;
/** Maximum changed pages inspected per incremental sync when GBRAIN_F6_INCREMENTAL_MAX_SYNC_SLUGS is unset. */
export const DEFAULT_F6_INCREMENTAL_MAX_SYNC_SLUGS = 100;

const TYPES_CONFIG_KEY = 'cycle.conversation_facts_backfill.types';
const F6_INCREMENTAL_OPERATIONS: ReadonlySet<string> = new Set([
  'put_page',
  'edit_page',
  'capture',
  'append_page',
]);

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
 * is fail-closed; when unset, defaults to DEFAULT_F6_INCREMENTAL_MAX_COST_USD
 * with `explicit: false` so unpriced local models follow conversationFactsCostCap.
 */
export function resolveF6IncrementalMaxCostUsd(
  env: Record<string, string | undefined> = process.env,
): { cap: number; explicit: boolean } {
  const raw = env.GBRAIN_F6_EXTRACT_CAP_USD?.trim();
  if (raw !== undefined && raw !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return { cap: parsed, explicit: true };
    }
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

function callerSkipReason(ctx: OperationContext, row: WriteRequest): string | null {
  if (ctx.transport === 'http') return 'remote_http_transport';
  if (ctx.auth != null) return 'remote_authenticated_caller';
  if (ctx.viaSubagent === true) return 'subagent_caller';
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

async function isGuestSource(engine: BrainEngine, sourceId: string): Promise<boolean> {
  const source = await engine.getSource(sourceId);
  return source?.config?.role === 'guest';
}

async function filterEligibleSlugs(
  engine: BrainEngine,
  sourceId: string,
  slugs: readonly string[],
  deadlineAtMs: number,
  signal?: AbortSignal,
): Promise<string[]> {
  const unique = [...new Set(slugs.filter(s => s.length > 0 && !s.startsWith('wiki/agents/')))];
  if (unique.length === 0) return [];

  const types = await resolveConfiguredTypes(engine);
  const concreteTypes = pageTypesForAllowed(types);
  const strict = await requireParseableConversationFlag(engine);

  const eligible: string[] = [];
  for (const slug of unique) {
    if (Date.now() >= deadlineAtMs || signal?.aborted) break;
    const page = await engine.getPage(slug, { sourceId });
    if (!page || page.deleted_at) continue;
    const fm = page.frontmatter ?? {};
    if (isQuarantined(fm)) continue;
    if (fm.dream_generated === true) continue;
    if (isFrontmatterFlagOff(fm.facts_backstop)) continue;
    if (!isConversationFactsEligiblePage(page, concreteTypes, strict)) continue;
    eligible.push(slug);
  }
  return eligible;
}

async function buildStdioMaintenanceAuthority(
  engine: BrainEngine,
  authority: WriteAuthority,
  slugs: readonly string[],
  deadlineAtMs: number,
  signal?: AbortSignal,
): Promise<MaintenanceAuthority | null> {
  try {
    if (Date.now() >= deadlineAtMs || signal?.aborted) return null;
    await authorizeWrite(engine, authority, 'submit_job', ANCHOR_SLUG);
    for (const slug of slugs) {
      if (Date.now() >= deadlineAtMs || signal?.aborted) return null;
      await authorizeWrite(engine, authority, 'submit_job', slug);
    }
    return {
      writer: authority,
      binding: null,
      wait: new MaintenanceWriteWait(deadlineAtMs),
    };
  } catch {
    return null;
  }
}

async function runIncrementalF6ForSlugs(
  engine: BrainEngine,
  opts: {
    sourceId: string;
    slugs: readonly string[];
    writerAuthority?: WriteAuthority;
    remainingWaitMs?: number;
    signal?: AbortSignal;
  },
): Promise<F6IncrementalResult> {
  const { sourceId, slugs } = opts;
  if (slugs.length === 0) return { ran: false, skipped: 'no_slugs' };
  if (opts.remainingWaitMs !== undefined && opts.remainingWaitMs <= 0) {
    return { ran: false, skipped: 'wait_budget_exhausted' };
  }

  const configuredTimeoutMs = resolveF6IncrementalTimeoutMs();
  const timeoutMs = opts.remainingWaitMs !== undefined
    ? Math.min(configuredTimeoutMs, Math.max(1, Math.floor(opts.remainingWaitMs)))
    : configuredTimeoutMs;
  const deadlineAtMs = Date.now() + timeoutMs;

  try {
    if (skipsGuestNote('facts_backstop', await isGuestSource(engine, sourceId))) {
      return { ran: false, skipped: 'guest_source' };
    }
    if (!(await isFactsExtractionEnabled(engine))) {
      return { ran: false, skipped: 'extraction_disabled' };
    }

    const { cap, explicit } = resolveF6IncrementalMaxCostUsd();
    if (cap === 0) return { ran: false, skipped: 'budget_zero' };

    const eligibleSlugs = await filterEligibleSlugs(engine, sourceId, slugs, deadlineAtMs, opts.signal);
    if (Date.now() >= deadlineAtMs) return { ran: false, skipped: 'timeout' };
    if (eligibleSlugs.length === 0) return { ran: false, skipped: 'ineligible' };

    configureGatewayIfUninitialized();
    if (!isAvailable('chat')) return { ran: false, skipped: 'chat_unavailable' };

    let maintenanceAuthority: MaintenanceAuthority | undefined;
    const managed = await managedPersistenceEnabled(engine);
    if (managed && opts.writerAuthority?.principal.kind === 'local_stdio') {
      const stdioAuthority = await buildStdioMaintenanceAuthority(engine, opts.writerAuthority, eligibleSlugs, deadlineAtMs, opts.signal);
      if (!stdioAuthority) {
        return { ran: false, skipped: Date.now() >= deadlineAtMs ? 'timeout' : 'stdio_maintenance_unauthorized' };
      }
      maintenanceAuthority = stdioAuthority;
    }

    const remainingMs = deadlineAtMs - Date.now();
    if (remainingMs <= 0) return { ran: false, skipped: 'timeout' };

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`f6 incremental extraction timed out after ${timeoutMs}ms`));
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
            ...(maintenanceAuthority ? { maintenanceAuthority } : {}),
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
  opts: { wireWaitMs?: number; remainingWaitMs?: number } = {},
): Promise<F6IncrementalResult | null> {
  if (!isF6IncrementalEnabled()) return null;
  if (!F6_INCREMENTAL_OPERATIONS.has(row.operation)) return null;
  if (row.state !== 'committed' || isNoopOutcome(row.outcome)) return null;
  if (opts.wireWaitMs === 0) return null;
  if (opts.remainingWaitMs !== undefined && opts.remainingWaitMs <= 0) {
    return { ran: false, skipped: 'wait_budget_exhausted' };
  }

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

  return runIncrementalF6ForSlugs(ctx.engine, {
    sourceId: row.source_id,
    slugs: [row.slug],
    writerAuthority: row.authority,
    remainingWaitMs: opts.remainingWaitMs,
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
  opts: { wireWaitMs?: number; remainingWaitMs?: number } = {},
): Promise<F6IncrementalResult | null> {
  if (!isF6IncrementalEnabled() || rows.length === 0) return null;
  if (opts.wireWaitMs === 0) return null;
  if (opts.remainingWaitMs !== undefined && opts.remainingWaitMs <= 0) {
    return { ran: false, skipped: 'wait_budget_exhausted' };
  }

  const slugs: string[] = [];
  let writerAuthority: WriteAuthority | undefined;
  for (const row of rows) {
    if (!F6_INCREMENTAL_OPERATIONS.has(row.operation)) continue;
    if (row.state !== 'committed' || isNoopOutcome(row.outcome)) continue;
    if (callerSkipReason(ctx, row)) continue;
    try {
      if (skipsGuestNote('facts_backstop', await isGuestWrite(ctx.engine, row.source_id, row.intent))) continue;
      await authorizeFactsBackstop(ctx.engine, row);
      slugs.push(row.slug);
      writerAuthority ??= row.authority;
    } catch {
      // Skip unauthorized or unreadable rows without affecting other pages in the batch
    }
  }
  if (slugs.length === 0) return { ran: false, skipped: 'no_eligible_rows' };

  return runIncrementalF6ForSlugs(ctx.engine, {
    sourceId,
    slugs,
    writerAuthority,
    remainingWaitMs: opts.remainingWaitMs,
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
    since: string | null;
    changedCount: number;
    firstSync: boolean;
    noExtract?: boolean;
    dryRun?: boolean;
    signal?: AbortSignal;
  },
): Promise<F6IncrementalResult | null> {
  if (!isF6IncrementalEnabled()) return null;
  if (opts.dryRun || opts.noExtract) return null;

  // Trust boundaries for sync callers (CLI, local stdio MCP, or trusted job).
  const job = currentSubmissionAuthority();
  if (job && job.kind !== 'application') return { ran: false, skipped: 'remote_job' };

  let writerAuthority: WriteAuthority | undefined;
  const verified = currentVerifiedLocalWriter();
  if (isRemoteCaller()) {
    if (!verified || verified.principal.kind !== 'local_stdio') {
      return { ran: false, skipped: 'remote_untrusted_sync' };
    }
    if (verified.grant.slugPrefixes != null) return { ran: false, skipped: 'slug_bound_client' };
    if (verified.grant.operations != null && !verified.grant.operations.includes('extract_facts')) {
      return { ran: false, skipped: 'operation_bound_client' };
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
  let slugs = [...new Set(opts.pagesAffected.filter(s => s.length > 0))].slice(0, maxSyncSlugs);
  if (slugs.length === 0 && opts.since && (opts.changedCount > 0 || opts.firstSync)) {
    try {
      const sinceMs = Date.parse(opts.since);
      const updatedAfter = Number.isFinite(sinceMs) ? new Date(sinceMs - 1000).toISOString() : opts.since;
      const pages = await engine.listPages({
        sourceId: opts.sourceId,
        updated_after: updatedAfter,
        listColumnsOnly: true,
        sort: 'slug',
        limit: maxSyncSlugs,
      });
      slugs = pages.map(p => p.slug);
    } catch { // capability-refusal-ok: incremental F6 extraction is strictly fail-open so sync never fails
      return { ran: false, skipped: 'sync_slug_read_failed' };
    }
  }
  if (slugs.length === 0) return { ran: false, skipped: 'no_changed_pages' };

  return runIncrementalF6ForSlugs(engine, {
    sourceId: opts.sourceId,
    slugs,
    writerAuthority,
    signal: opts.signal,
  });
}
