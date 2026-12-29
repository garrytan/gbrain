/**
 * Sync-facing embed-backfill delivery contract.
 *
 * Keeps queue capability, automatic submission results, human text, and the
 * single-source JSON envelope aligned without growing the sync command facade.
 */
import { formatUsdAmount } from './budget/format-usd.ts';
import type { BrainEngine } from './engine.ts';
import { syncFailureJsonFields, type ManagedSyncFailure } from './persistence/sync-failures.ts';
import { syncHoldJsonFields } from './persistence/sync-holds.ts';
import { keylessEmbedBackfill, submitEmbedBackfill } from './embed-backfill-submit.ts';
import { cliRenderContext, renderNotice, type Notice, type RenderedNotice } from './agent-output.ts';
import { resolveWorkerBackedSyncEmbedMode } from './embedding.ts';
import {
  embedBackfillManualDrainCommand,
  embedBackfillWorkerSurface,
  type EmbedBackfillWorkerSurface,
} from './minions/embed-backfill-admission.ts';
import { runInlineCostGate } from './sync-cost-gate.ts';
import { renderUpstreamDivergence, type UpstreamDivergenceReport } from './sync-upstream-rewrite.ts';

type SyncCostGateSource = {
  id: string;
  local_path: string | null;
  config: Record<string, unknown>;
  last_commit: string | null;
  chunker_version: string | null;
};

type SyncCostGateFlags = {
  dryRun: boolean;
  jsonOut: boolean;
  yesFlag: boolean;
  full: boolean;
  includeGitignored: boolean;
  noAutoEmbed: boolean;
  /** GBRA-133 2b.3: the run will not pull, so the inline estimate skips its remote fetch. */
  noPull?: boolean;
};

export async function resolveSyncAllEmbedPlan(
  engine: BrainEngine,
  sources: SyncCostGateSource[],
  opts: SyncCostGateFlags & { v2Enabled: boolean; serialFlag: boolean; noEmbed: boolean },
): Promise<{
  stop: boolean;
  workerSurface: EmbedBackfillWorkerSurface;
  deferEligible: boolean;
  fanOutEligible: boolean;
  autoDeferEmbeds: boolean;
  effectiveNoEmbed: boolean;
  shouldBackfill: boolean;
  /** #4684: the gate's --json status object, for the `cost_gate` envelope field. */
  costGate?: Record<string, unknown>;
}> {
  const workerSurface = embedBackfillWorkerSurface(engine);
  const deferEligible =
    opts.v2Enabled && !opts.serialFlag && workerSurface.status === 'worker_backed';
  const fanOutEligible = deferEligible && sources.length > 1;
  const buildPlan = (stop: boolean, autoDeferEmbeds: boolean, costGate?: Record<string, unknown>) => ({
    stop,
    workerSurface,
    deferEligible,
    fanOutEligible,
    autoDeferEmbeds,
    effectiveNoEmbed: deferEligible || opts.noEmbed || autoDeferEmbeds,
    shouldBackfill: deferEligible || autoDeferEmbeds || (opts.v2Enabled && opts.noEmbed),
    costGate,
  });
  if (!opts.noEmbed) {
    const gate = await runInlineCostGate(engine, {
      sources: sources.map((source) => ({ ...source, sourceId: source.id })),
      mode: resolveWorkerBackedSyncEmbedMode({ deferEligible, noEmbed: opts.noEmbed }),
      dryRun: opts.dryRun,
      jsonOut: opts.jsonOut,
      yesFlag: opts.yesFlag,
      full: opts.full,
      includeGitignored: opts.includeGitignored,
      noPull: opts.noPull,
      label: 'sync --all',
      workerSurface,
      autoSubmitEnabled: !opts.noAutoEmbed,
    });
    if (gate.action === 'stop') {
      return buildPlan(true, false);
    }
    return buildPlan(false, gate.autoDeferEmbeds, gate.notice);
  }
  return buildPlan(false, false);
}

export async function resolveSingleSyncEmbedPlan(
  engine: BrainEngine,
  source: Omit<SyncCostGateSource, 'id'> & { sourceId: string },
  opts: SyncCostGateFlags,
): Promise<{
  stop: boolean;
  workerSurface: EmbedBackfillWorkerSurface;
  autoDeferEmbeds: boolean;
  costGate?: Record<string, unknown>;
}> {
  const workerSurface = embedBackfillWorkerSurface(engine);
  const gate = await runInlineCostGate(engine, {
    sources: [source],
    mode: 'inline',
    dryRun: opts.dryRun,
    jsonOut: opts.jsonOut,
    yesFlag: opts.yesFlag,
    full: opts.full,
    includeGitignored: opts.includeGitignored,
    noPull: opts.noPull,
    label: 'sync',
    workerSurface,
    autoSubmitEnabled: !opts.noAutoEmbed,
  });
  return gate.action === 'stop'
    ? { stop: true, workerSurface, autoDeferEmbeds: false }
    : { stop: false, workerSurface, autoDeferEmbeds: gate.autoDeferEmbeds, costGate: gate.notice };
}

/**
 * Did this sync create anything an embed-backfill could embed? A run whose
 * only effect is the un-syncable sweep (#4786 soft-deletes) or a plain
 * deletion reports `synced` but wrote no chunks; minting a backfill for it
 * starts the per-source cooldown / active-job block in
 * `submitEmbedBackfill`, so a real import inside that window is skipped and
 * its NULL-embedded chunks strand until the next tick. Every automatic
 * submit site (sync --all, single-source autodefer, the jobs sync handler)
 * gates on this, not on status alone.
 */
export function syncProducedEmbeddableContent(
  result: { chunksCreated: number; added: number; modified: number; renamed: number },
): boolean {
  return result.chunksCreated > 0 || result.added + result.modified + result.renamed > 0;
}

export type SyncEmbedBackfillOutcome =
  | { status: 'queued'; job_id: number }
  /** The executor runs no in-process worker; it recorded an embed_backlog signal (event_id) for the external executor. */
  | { status: 'signalled'; event_id: number }
  | {
      status: 'manual_drain_required';
      command: string;
      reason: 'no_worker_surface' | 'auto_submit_disabled';
    }
  | { status: 'skipped'; reason: 'cooldown'; command: string }
  | { status: 'skipped'; reason: 'spend_capped'; command: string; spend_cap_usd: number;
      settled_24h_usd: number; reserved_usd: number; unknown_cost_usd: number; unknown_cost_jobs: number;
      spend_24h_usd: number; next_recheck_at: string | null; job_started: false; inspect_command: string }
  | { status: 'skipped'; reason: 'stalled'; command: string; failures: number }
  /** The brain is keyless by choice; `notice` (embed_backfill_skipped) only on the first skip for this brain state. */
  | { status: 'skipped'; reason: 'embedding_disabled'; notice?: RenderedNotice };

export async function resolveSyncEmbedBackfill(
  engine: BrainEngine,
  sourceId: string,
  opts: {
    reason: string;
    autoSubmitDisabled: boolean;
  },
): Promise<SyncEmbedBackfillOutcome> {
  const keyless = await keylessEmbedBackfill(engine);
  if (keyless) return keylessOutcome(keyless.notice);
  const command = embedBackfillManualDrainCommand(sourceId);
  if (embedBackfillWorkerSurface(engine).status === 'no_worker_surface') {
    return { status: 'manual_drain_required', command, reason: 'no_worker_surface' };
  }
  if (opts.autoSubmitDisabled) {
    return { status: 'manual_drain_required', command, reason: 'auto_submit_disabled' };
  }

  const submitted = await submitEmbedBackfill(engine, sourceId, { reason: opts.reason });
  switch (submitted.status) {
    case 'submitted':
      return { status: 'queued', job_id: submitted.jobId };
    case 'cooldown':
      return { status: 'skipped', reason: 'cooldown', command };
    case 'spend_capped':
      return {
        status: 'skipped',
        reason: 'spend_capped',
        command: submitted.inspectCommand, inspect_command: submitted.inspectCommand, job_started: false,
        settled_24h_usd: submitted.settled24hUsd, reserved_usd: submitted.reservedUsd,
        unknown_cost_usd: submitted.unknownCostUsd, unknown_cost_jobs: submitted.unknownCostJobs,
        spend_24h_usd: submitted.spend24hUsd, next_recheck_at: submitted.nextRecheckAt,
        spend_cap_usd: submitted.spendCapUsd,
      };
    case 'no_worker_surface':
      return { status: 'manual_drain_required', command, reason: 'no_worker_surface' };
    case 'stalled':
      return { status: 'skipped', reason: 'stalled', command, failures: submitted.failures };
    case 'embedding_disabled':
      return keylessOutcome(submitted.notice);
    case 'signalled':
      return { status: 'signalled', event_id: submitted.eventId };
    default:
      submitted satisfies never;
      throw new Error('unreachable embed-backfill submission result');
  }
}

function keylessOutcome(notice: Notice | null): SyncEmbedBackfillOutcome {
  return { status: 'skipped', reason: 'embedding_disabled', ...(notice ? { notice: renderNotice(notice, cliRenderContext()) } : {}) };
}

export function formatSyncEmbedBackfillOutcome(
  outcome: SyncEmbedBackfillOutcome,
  sourceName?: string,
): string {
  const source = sourceName ? ` for ${sourceName}` : '';
  switch (outcome.status) {
    case 'queued':
      return `embed-backfill job ${outcome.job_id} queued${source}`;
    case 'signalled':
      return `embed backlog signalled to the external executor (event ${outcome.event_id})${source}`;
    case 'manual_drain_required':
      return `embed-backfill not queued; manual drain required: \`${outcome.command}\`${source}`;
    case 'skipped': {
      if (outcome.reason === 'embedding_disabled') {
        const enable = outcome.notice?.fix?.command;
        return outcome.notice
          ? `embed-backfill skipped${source}: embedding is disabled on this brain (keyless by choice; keyword search works)${enable ? `. To turn on semantic search: \`${enable}\`` : ''}`
          : `embed-backfill skipped (embedding disabled)${source}`;
      }
      if (outcome.reason === 'stalled') {
        return `embed-backfill skipped${source}: the last ${outcome.failures} runs failed on the same blocked pages with nothing embedded; `
          + `see \`gbrain doctor --only embed_backfill_stalled\` (manual drain: \`${outcome.command}\`)`;
      }
      if (outcome.reason === 'spend_capped') {
        return `embed-backfill skipped${source}; no job started. 24h spend cap ${formatUsdAmount(outcome.spend_cap_usd)}: `
          + `${formatUsdAmount(outcome.settled_24h_usd)} settled, ${formatUsdAmount(outcome.reserved_usd)} reserved, `
          + `${formatUsdAmount(outcome.unknown_cost_usd)} held for unknown cost (${outcome.unknown_cost_jobs} jobs). `
          + `Recheck ${outcome.next_recheck_at ?? 'after pending jobs settle'}. Inspect read-only: ${outcome.inspect_command}. `
          + 'User consent is required to raise the cap or run a paid manual drain.';
      }
      return `embed-backfill skipped (cooldown)${source}; manual drain: \`${outcome.command}\``;
    }
    default:
      outcome satisfies never;
      throw new Error('unreachable sync embed-backfill outcome');
  }
}

export function buildSingleSyncJsonEnvelope(
  sourceId: string,
  result: {
    status: string;
    reason?: string;
    added: number;
    modified: number;
    deleted: number;
    chunksCreated: number;
    embedded: number;
    failedFiles?: number;
    messages_truncated?: number;
    failureCodes?: Array<{ code: string; count: number }>;
    failures?: ManagedSyncFailure[];
    runId?: string;
    fromCommit?: string | null;
    toCommit?: string;
    bankedFiles?: number;
    upstream?: UpstreamDivergenceReport;
  },
  embedBackfill?: SyncEmbedBackfillOutcome,
  costGate?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    schema_version: 1,
    source_id: sourceId,
    sync_status: result.status,
    ...syncFailureJsonFields(result),
    ...syncHoldJsonFields(result),
    ...(result.reason ? { reason: result.reason } : {}),
    ...(result.upstream ? { upstream: renderUpstreamDivergence(result.upstream) } : {}),
    added: result.added,
    modified: result.modified,
    deleted: result.deleted,
    chunks_created: result.chunksCreated,
    embedded: result.embedded,
    // #4684: the cost-gate status object rides inside the ONE envelope.
    ...(costGate ? { cost_gate: costGate } : {}),
    ...(embedBackfill ? { embed_backfill: embedBackfill } : {}),
  };
}
