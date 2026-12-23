/**
 * v0.41.13.0 T18 retrofit note: this is a Minion HANDLER, not a CLI
 * batch loop. The progressive-batch primitive's stage model (trial →
 * ramp → full) doesn't fit Minion handler semantics (one job per page,
 * worker-driven). The primitive's audit + cost-cap value lives at the
 * SUBMITTER side (`gbrain reindex --markdown`, which IS retrofitted in
 * T11), not at the handler. The handler already routes its cost through
 * the global synopsis rate-leaser (D26 P0-3). No further retrofit needed.
 *
 * v0.40.3.0 — Minion handler for per-page contextual retrieval re-embed.
 *
 * One job per page (D10). Submitted by:
 *   - The mode-switch hook in src/commands/config.ts when the user
 *     accepts the upgrade cost prompt.
 *   - `doctor --remediate` when contextual_retrieval_coverage flags drift.
 *   - The reindex command for backfill orchestration.
 *
 * This handler is DELIBERATELY thin (D23) — it wires the global synopsis
 * rate-leaser (D26 P0-3), validates the job payload, and delegates the
 * actual re-embed work to `src/core/contextual-retrieval-service.ts:
 * reembedPageWithContextualRetrieval`. The service owns the two-phase
 * build pattern + page-level fall-back per D14. This handler owns:
 *   - Rate-lease acquire/release per synopsis call (shared, resolved-model
 *     key across the whole worker pool so concurrent page jobs stay under
 *     the configured provider-neutral cap per D26 P0-3).
 *   - Source-id derivation from page-id (D27 P2-1 defense-in-depth
 *     against stale/malicious payloads that try to apply source-level
 *     trust decisions from the wrong source).
 *   - Result classification into Minion success/throw semantics so the
 *     queue retries transient failures and dead-letters permanents.
 *
 * Protected name registration (D20-T8): `contextual_reindex_per_chunk`
 * is in `src/core/minions/protected-names.ts:PROTECTED_JOB_NAMES`.
 * MCP / OAuth-scoped callers cannot submit this job; only trusted
 * local callers (CLI, autopilot, doctor --remediate) can.
 */

import type { MinionJobContext } from '../types.ts';
import { UnrecoverableError } from '../types.ts';
import type { BrainEngine } from '../../engine.ts';
import {
  reembedPageWithContextualRetrieval,
  resolveContextualChunkConcurrency,
  type ReembedPageResult,
} from '../../contextual-retrieval-service.ts';
import {
  acquireLease,
  releaseLease,
} from '../rate-leases.ts';
import { resolveSearchMode, loadSearchModeConfig } from '../../search/mode.ts';
import { resolveModel } from '../../model-config.ts';
import { DEFAULT_SYNOPSIS_MODEL } from '../../page-summary.ts';

/**
 * Default global concurrency cap for contextual synopsis calls. The public
 * setting keeps the historical RPM name; the lease primitive enforces active
 * calls, while provider SDKs own request-rate retries.
 */
const DEFAULT_SYNOPSIS_RPM = 50;

export function resolveContextualSynopsisLeaseSettings(
  synopsisModel: string,
  env: Record<string, string | undefined> = process.env,
): { key: string; maxConcurrent: number } {
  const configuredLimits = [
    env.GBRAIN_CONTEXTUAL_SYNOPSIS_RPM,
    env.GBRAIN_CONTEXTUAL_HAIKU_RPM,
  ];
  for (const configuredLimit of configuredLimits) {
    if (!configuredLimit) continue;
    const parsed = parseInt(configuredLimit, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return {
        key: `contextual-synopsis:${synopsisModel}`,
        maxConcurrent: parsed,
      };
    }
  }
  return {
    key: `contextual-synopsis:${synopsisModel}`,
    maxConcurrent: DEFAULT_SYNOPSIS_RPM,
  };
}

/**
 * Job payload shape. Per D27 P2-1, only the `page_id` is authoritative;
 * the handler loads the page row and DERIVES source_id from it. Any
 * `source_id` field in the payload that mismatches the loaded value
 * triggers UnrecoverableError (stale/malicious payload defense).
 *
 * `expected_source_id` is optional — when present, the page is resolved in
 * that source only; a same-slug page in another source is never selected,
 * and a page missing from that source fails the job without re-embedding
 * anything. Lets the submitter (mode-switch hook with known per-source
 * plans) catch its own staleness.
 *
 * `expected_page_id` is optional: another page that took over the slug before
 * the job ran is not sent. A sweep's job always has it, which also tells
 * `releaseUnsettledSweepKeys` that the job is not from before #13113.
 */
export interface ContextualReindexJobData {
  page_slug: string;
  expected_source_id?: string;
  expected_page_id?: number;
}

export interface MakeContextualReindexHandlerOpts {
  engine: BrainEngine;
  /** @internal Hermetic handler seam; production callers omit this. */
  reembedPage?: typeof reembedPageWithContextualRetrieval;
}

export async function resolveContextualSynopsisModel(
  engine: BrainEngine | null,
  explicitModel?: string,
): Promise<string> {
  return resolveModel(engine, {
    cliFlag: explicitModel,
    configKey: 'models.contextual_synopsis',
    deprecatedConfigKey: 'contextual_retrieval.haiku_model',
    envVar: 'GBRAIN_CONTEXTUAL_SYNOPSIS_MODEL',
    tier: 'utility',
    fallback: DEFAULT_SYNOPSIS_MODEL,
  });
}

/**
 * Build the Minion handler closure. The worker registers this via
 * `worker.register('contextual_reindex_per_chunk', handler)`.
 */
export function makeContextualReindexHandler(opts: MakeContextualReindexHandlerOpts) {
  const { engine } = opts;
  const reembedPage = opts.reembedPage ?? reembedPageWithContextualRetrieval;

  return async function contextualReindexHandler(
    ctx: MinionJobContext,
  ): Promise<{ ok: boolean; mode_applied: string; chunks_embedded: number; fallback_kind?: string; skip_reason?: string; next?: string }> {
    const data = parseJobData(ctx.data);

    // Load page row to derive the authoritative source_id (D27 P2-1).
    // With expected_source_id the lookup is scoped to that source and a
    // miss is final (stale payload): falling back across sources would
    // re-embed another source's same-slug page. Without it, try 'default'
    // and then every live source.
    const foundPage = data.expected_source_id
      ? await engine.getPage(data.page_slug, { sourceId: data.expected_source_id })
      : await tryLoadPageAcrossSources(engine, data.page_slug);
    if (!foundPage) {
      throw new UnrecoverableError(
        data.expected_source_id
          ? `Page not found for slug '${data.page_slug}' in its expected source. ` +
            `The payload is stale or the page was deleted; nothing was re-embedded.`
          : `Page not found for slug '${data.page_slug}'. ` +
            `Submitter should include expected_source_id or the page may have been deleted.`,
      );
    }
    if (data.expected_page_id !== undefined && foundPage.id !== data.expected_page_id) {
      throw new UnrecoverableError(`Slug '${data.page_slug}' now belongs to another page than the one this job was queued for; nothing was sent or re-embedded.`);
    }

    // Load the resolved CR mode + kill switch via the canonical search
    // config path. loadSearchModeConfig returns {mode, overrides} from the
    // engine's config table; resolveSearchMode walks the per-call >
    // per-key > mode bundle precedence chain.
    const globalPolicy = async (reader: Pick<BrainEngine, 'getConfig'> = engine) => {
      const knobs = resolveSearchMode(await loadSearchModeConfig(reader));
      return { globalMode: knobs.contextual_retrieval, killSwitchDisabled: knobs.contextual_retrieval_disabled };
    };
    // loadSearchModeConfig counts a key it cannot read as unset. Before a send, a failed read throws instead.
    const readGlobalPolicy = async () => {
      const settings = await engine.getAllConfig();
      return globalPolicy({ getConfig: async key => settings[key] ?? null });
    };

    // Run the service with rate-leasing hooks (D26 P0-3). Each synopsis
    // call inside the service acquires/releases a lease against the
    // shared key across all worker processes.
    const chunkConcurrency = resolveContextualChunkConcurrency();
    const synopsisModel = await resolveContextualSynopsisModel(engine);
    const leaseSettings = resolveContextualSynopsisLeaseSettings(synopsisModel);

    const result: ReembedPageResult = await reembedPage({
      engine,
      pageSlug: data.page_slug,
      sourceId: foundPage.source_id,
      ...await globalPolicy(),
      readGlobalPolicy,
      synopsisModel,
      abortSignal: ctx.signal,
      chunkConcurrency,
      acquireSynopsisLease: async () => {
        // Poll-acquire with brief backoff. The service's per-chunk loop
        // is bounded within a page; this guards against the cross-worker
        // pile-up and remains the global rate governor.
        let attempts = 0;
        const maxAttempts = 60; // ~1 min max wait per chunk before giving up
        while (attempts < maxAttempts) {
          if (ctx.signal.aborted) throw abortError();
          const res = await acquireLease(
            engine,
            leaseSettings.key,
            ctx.id,
            leaseSettings.maxConcurrent,
            {
              ttlMs: 60_000,
            },
          );
          if (res.acquired && res.leaseId != null) {
            return res.leaseId;
          }
          attempts++;
          await sleepWithAbort(1000, ctx.signal);
        }
        throw new Error(
          `Failed to acquire ${leaseSettings.key} lease after ${maxAttempts} attempts; ` +
            `Synopsis rate limit pile-up too deep.`,
        );
      },
      releaseSynopsisLease: async (lease) => {
        // acquireLease coerces the id to a number at the seam; a strict
        // typeof check here used to skip the release when Postgres handed
        // the BIGSERIAL back as a native BigInt, idling every slot to TTL.
        if (lease != null) await releaseLease(engine, lease as number);
      },
    });

    return classifyResult(data.page_slug, result);
  };
}

function parseJobData(raw: Record<string, unknown> | undefined): ContextualReindexJobData {
  if (!raw || typeof raw !== 'object') {
    throw new UnrecoverableError(
      'contextual_reindex_per_chunk job has empty data — page_slug required.',
    );
  }
  const pageSlug = raw.page_slug;
  if (typeof pageSlug !== 'string' || pageSlug.length === 0) {
    throw new UnrecoverableError(
      'contextual_reindex_per_chunk requires data.page_slug: string.',
    );
  }
  const expectedSourceId =
    typeof raw.expected_source_id === 'string' ? raw.expected_source_id : undefined;
  const expectedPageId = typeof raw.expected_page_id === 'number' ? raw.expected_page_id : undefined;
  return { page_slug: pageSlug, expected_source_id: expectedSourceId, expected_page_id: expectedPageId };
}

/**
 * Try loading the page in every source the engine knows about. Stops at
 * first match. Most brains are single-source; federated brains may have
 * the same slug in multiple sources but the page_id (and indirectly
 * source_id) is the authoritative tiebreaker per D27 P2-1.
 */
async function tryLoadPageAcrossSources(
  engine: BrainEngine,
  pageSlug: string,
): Promise<{ id: number; source_id: string } | null> {
  // First try default. Most brains live here.
  const defaultPage = await engine.getPage(pageSlug, { sourceId: 'default' });
  if (defaultPage) return { id: defaultPage.id, source_id: defaultPage.source_id };

  // Fall back to walking sources.
  const sources = await engine.executeRaw<{ id: string }>(
    `SELECT id FROM sources WHERE archived = false`,
  );
  for (const { id } of sources) {
    if (id === 'default') continue; // already tried
    const p = await engine.getPage(pageSlug, { sourceId: id });
    if (p) return { id: p.id, source_id: p.source_id };
  }
  return null;
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(abortError());
    }, { once: true });
  });
}

function abortError(): Error {
  const err = new Error('aborted');
  err.name = 'AbortError';
  return err;
}

function classifyResult(
  pageSlug: string,
  result: ReembedPageResult,
): { ok: boolean; mode_applied: string; chunks_embedded: number; fallback_kind?: string; skip_reason?: string; next?: string } {
  switch (result.kind) {
    case 'success':
      return {
        ok: true,
        mode_applied: result.mode_applied,
        chunks_embedded: result.chunks_embedded,
      };
    case 'page_fallback':
      // Page-level fall-back is still a successful outcome from Minion's
      // perspective — chunks are embedded, page is stamped at the lower
      // tier. The audit JSONL captured the original failure. fallback_kind
      // marks the attempt final for the synopsis sweep (synopsis-sweep.ts).
      return {
        ok: true,
        mode_applied: result.mode_applied,
        chunks_embedded: result.chunks_embedded,
        fallback_kind: result.fallback_kind,
      };
    case 'skipped':
      // A fact purge's pending derivation sweep blocks the page's paid synopsis: not done, and not a cap to raise.
      if (result.reason === 'purge_sweep_pending') return { ok: false, mode_applied: 'skipped', chunks_embedded: 0, skip_reason: result.reason,
        next: 'A fact purge\'s sweep of stored derivation results covers this page, so no synopsis was paid for. gbrain doctor --only derivation_purge_sweeps names the purge and the command that finishes its sweep (gbrain forget --purge --status --request-id <request_id> --continue); then run the reindex again.' };
      return { ok: true, mode_applied: 'skipped', chunks_embedded: 0, skip_reason: result.reason };
    case 'transient_error':
      // Throw so Minion retries. The queue's backoff policy handles
      // rate-limit + network blips.
      throw new Error(
        `[contextual_reindex] transient error on page '${pageSlug}' (${result.cause}): ${result.detail}`,
      );
    case 'permanent_error':
      // UnrecoverableError sends straight to dead-letter; doctor surfaces.
      throw new UnrecoverableError(
        `[contextual_reindex] permanent error on page '${pageSlug}' (${result.cause}): ${result.detail}`,
      );
  }
}
