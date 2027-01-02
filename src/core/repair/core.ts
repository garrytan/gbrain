/**
 * `gbrain repair <kind>` core: one scope resolver, a resumable per-kind cursor,
 * the capacity stop, and the dry-run / apply loop shared by every kind.
 *
 * Every applied item is one coordinated page write (a `put_page` bound to the
 * page's current revision), so a repair never bypasses the persistence
 * coordinator and each item commits or fails on its own. A kind that only
 * rebuilds derived projections (`safe-chunks`, `contextual-mode`) takes no admission instead: its
 * items cost no lifetime IDs or receipt bytes and never hit the capacity stop.
 * Items are processed in
 * a stable order and the cursor after the last committed item is stored in
 * `op_checkpoints` under a fingerprint of (kind, brain, sources): a rerun with
 * the same scope resumes after it, and a finished scan clears it.
 *
 * Every item failure is classified by `classifyItemFailure` (item-failure.ts,
 * GBRA-130) through one `ItemRun` per run. An accepted, still pending write is
 * progress and is checked first; a held writer stops the run with its writer
 * status; any other run-scoped failure (a lost connection, a failed
 * transaction, an abort) is rethrown. Every item-scoped failure is a per-item
 * verdict: it is recorded in `failed[]` with the kind's preview as its fix,
 * left as it was, and the loop continues without a cursor write for it. A
 * later success writes a higher cursor, so a resumed run does not retry it;
 * the next full scan (a run with no stored cursor, which every completed run
 * leaves behind, and so does a limited run that ended with only item
 * failures) does, the same way a `revision_conflict` item is retried. When
 * most items fail the breaker stops the run with `item_failures_systemic` and
 * the kind's `onItemFailures` hook is not called. An apply bound to an
 * approved preview (`--expect`) is the operator's answer to one exact set:
 * only `REPAIR_ITEM_FAILURE_CODES` continue it, and any other failure is
 * thrown with its own code (a refused choice, a conflict, a crash).
 */
import { withAdmissionOrigin } from '../persistence/admission-origin.ts';
import { asLongRun, withRepairRefreshWait } from '../persistence/admission-retry.ts';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import { OperationError } from '../ops/contract.ts';
import { digest } from '../persistence/digest.ts';
import { readJournalLimits, journalLimitKey } from '../persistence/limits.ts';
import { isTerminal, principalKey, type RequestState } from '../persistence/model.ts';
import { initializeLocalPersistence, requestPrincipalForContext } from '../persistence/page-mutations.ts';
import { lookupEmbeddingPrice, estimateCostFromChars } from '../embedding-pricing.ts';
import { shellQuote, type Action } from '../agent-output.ts';
import { redactConnectionInfo } from '../audit/redact-connection-info.ts';
import type { RepairKindSpec } from './registry.ts';
import { acceptedPendingReceipt } from '../persistence/accepted-pending.ts';
import { repairAdmissionWindow, repairPublicationOwner, settleRepairReceipts, type PendingRepair } from './settle.ts';
import { RECEIPT_RESERVATION_FLOOR } from '../persistence/receipt-bytes.ts';
import { readFix } from '../ops/op-fix.ts';
import { classifyItemFailure, ItemRun, type ItemFailure } from '../item-failure.ts';
import type { ProgressReporter } from '../progress.ts';
import type { GenerationsSelection } from '../generations/repair.ts';
import type { ConversationRunSelection } from './conversation-run.ts';
import type { LongNumbersFiles } from './long-numbers.ts';
import type { PrivateLabelsLedger } from './private-labels.ts';
import type { OpenFactsRequest } from './open-facts.ts';
import type { ReadersRequest } from './readers.ts';

export const REPAIR_KINDS = ['timeline', 'visibility', 'safe-chunks', 'contextual-mode', 'connector-checkpoints', 'request-indexes', 'connector-fences', 'take-supersession', 'accepted-takes', 'orphan-bindings', 'embedding-effects', 'attribution-backfill', 'planner-stats', 'google-file-modes', 'stale-atoms', 'atoms-restore', 'hidden-derived-pages', 'atom-fence-rows', 'extractor-facts', 'unwithdrawn-facts', 'purged-page-facts', 'purged-change-reasons', 'conversation-labels', 'conversation-run', 'captured-facts', 'agent-session-facts', 'redacted-facts', 'loop-facts', 'ontology-facts', 'facts-rehome', 'consolidate-ties', 'duplicate-facts', 'orphan-children', 'failed-writes', 'split-facts', 'frontmatter', 'fences', 'slug-conflicts', 'timeline-comments', 'timeline-order', 'contact-rows', 'managed-sync-orphans', 'content-receipt-root', 'frontmatter-keys', 'file-drift', 'stuck-recovery', 'ghost-pages', 'origin-twins', 'moved-pages', 'receipt-compaction', 'aliases', 'rename-identity', 'slug-spelling', 'overwritten-edits', 'legacy-twins', 'missing-tables', 'table-rules', 'url-clone-fences', 'segmented-mirror', 'segmented-tiling', 'uncommitted-deletions', 'generations', 'lost-fence-rows', 'fact-claim-dates', 'provenance', 'secret-spans', 'rows-behind', 'facts-home', 'access', 'private-labels', 'open-facts', 'prune-noisy-mentions', 'long-numbers'] as const;
export type RepairKind = typeof REPAIR_KINDS[number];

export interface RepairScope { brain_id: string; source_ids: string[] }

/** A stable position in a kind's item order; items after it are pending. */
export interface RepairCursor { phase: number; id: number }

export interface RepairItem {
  cursor: RepairCursor; source_id: string; slug: string; chars: number; action: string;
  /** Kind-specific planned change, rechecked against the page before it is applied. */
  change?: { from: string | null; to: string };
  /**
   * `spends: 'llm'` kinds: this item's estimated paid-model spend (USD). A dry run sums it over the items it would
   * apply (so `--limit` lowers the estimate), and an apply stops before an item whose estimate exceeds what is left of
   * the run's allowance instead of starting a call the allowance cannot cover.
   */
  llm_usd?: number;
  /**
   * GBRA-443: an earlier run tried this item and its page declined the write. A decline of it again (REPAIR_DECLINE_CODES)
   * is recorded in `failed` and `declined` as any other, but not counted by the run's systemic-failure breaker, so pages
   * carried from window to window cannot stop a window of pages not tried yet; any other failure of it counts as usual.
   */
  retried?: boolean;
}

export interface RepairPlan {
  /** Operator warnings the preview prints before its items (for example an older writer that can undo the repair). */
  warnings?: string[];
  items: RepairItem[];
  /** Counts of rows the kind keeps and reports instead of repairing. */
  residuals: Record<string, number>;
  /** Preview-bound kinds: the `previewHash` an apply must pass back with `--expect`. */
  preview_hash?: string;
  /** Preview-bound kinds: every previewed item with its class, all of which the hash covers. */
  listing?: RepairListing[];
  /** Kind-specific preview detail (per-file diffs, manual fixes, next actions), rendered by the handler's `render`. */
  details?: Record<string, unknown>;
  /**
   * `spends: 'llm'` kinds: the estimated paid-model spend of the pending items (null for an unpriced model under a
   * user-set cap) and what is left under the kind's own daily cap (null when it has none).
   */
  llm?: { usd: number | null; cap_remaining_usd: number | null };
  /** Discovery kinds: when the scan the plan read last finished (`fresh_at`) and whether it is still partial. */
  scan?: { fresh_at: string | null; partial: boolean };
  /** GST-2843: a windowed dry run whose selection holds more than this window: false, so its result is not complete. Applies ignore it. */
  complete?: boolean;
  /**
   * The items whose write re-embeds, when the kind knows which do (GBRA-443: private-labels re-embeds only a page stored
   * under per-chunk synopsis); the cost counts the pending ones among them. Default: every pending item, none under embeds: false.
   */
  embedding_items?: RepairItem[];
}

export interface RepairListing { item: string; class: string; detail?: string; fix?: Action }

/**
 * What the run was asked to do; preview-bound kinds read `expect`, `includeAmbiguous` and the `only`/`skip` path
 * selection (`slugs` names database pages). `noLlm` keeps a `spends: 'llm'` kind to its free tiers; `maxLlmUsd` is
 * the run's paid-model allowance (it only lowers the kind's own cap). `deadline` (epoch ms) bounds a discovery scan.
 */
export interface RepairPlanOptions { apply: boolean; expect?: string; includeAmbiguous?: boolean; only?: string[]; skip?: string[]; slugs?: string[];
  /** `duplicate-facts` (#7043): also retire copies of a claim that sit on other entities than the kept row. */
  includeCrossEntity?: boolean;
  noLlm?: boolean; maxLlmUsd?: number; deadline?: number;
  /** `ctx.remote !== false` of the run: a remote caller's plan never names a local path (unset reads as remote). */
  remote?: boolean;
  /** `file-drift` (#6643): the side that wins, conflict receipt ids, every still-drifted page, and the one drift class kept. */
  prefer?: 'file' | 'database'; requests?: string[]; allDrifted?: boolean; driftClass?: string;
  /** #6712 PR 2 `file-drift`: only pages whose newest drift conflict is at or after this concrete instant (ISO; `--since`, parsed by `since.ts`). */
  since?: string;
  /** #6712 PR 4b `file-drift`: the source's held `file_drift` pages, of one side and (for `deleted`) one state. */
  held?: boolean; side?: string; state?: string;
  /** GBRA-133 `file-drift --held --side deleted --state file_gone`: only holds of this deletion provenance (`--provenance`). */
  provenance?: string;
  /** `file-drift --held`: the window starts after the held file this `next_cursor` names (`--cursor`); `progress` reports the preview's pages, and an apply's items, on stderr. */
  cursor?: string; progress?: ProgressReporter;
  /** `stuck-recovery`: the version an apply keeps, and the one request a run selects. */
  keep?: 'prior' | 'disk' | 'withdrawn'; requestId?: string;
  /** `receipt-compaction` (#6696 A9): the age (`72h`, `30d`), failures too, and compaction inside the retention window. */
  olderThan?: string; includeFailures?: boolean; force?: boolean;
  /** `rename-identity` (#6729): the old slug that disambiguates a pair (`--from`), and the close disposition (`--close`). */
  from?: string; close?: boolean;
  /** `uncommitted-deletions` (#7130): the preview window starts below this page id (`--after`). */
  afterPage?: number;
  /** `visibility`: the preview window's size (`--limit`); an apply still stops after `--limit` items. */
  limit?: number;
  /** `generations` (GBRA-161): the ledger kind, mode and selectors (`--kind`, `--mode`, `--run`/`--since`/`--key`/`--generation`/`--held`). */
  generations?: GenerationsSelection;
  /** `conversation-run`: the run to take back, or the group to undo (`--since`, `--until`, `--model`, `--undo`). */
  conversationRun?: ConversationRunSelection;
  /** `fact-claim-dates` (#7247): the bulk-loaded UTC day to repair (`--day`) instead of the detected ones. */
  day?: string;
  /** `secret-spans` (GST-327): the secret scanner rules to redact (`--rules`); default every named rule. */
  rules?: string[];
  /** `agent-session-facts` (#8064): operator evidence, sessions whose cwd is under a prefix (`--cwd`) or named (`--session`), and the note's agent (`--principal`). */
  cwdPrefixes?: string[]; sessions?: string[]; principal?: string;
  /** `private-labels`: the undo ledger the CLI keeps (its path, lines for --class restore, and the append). */
  privateLabelsLedger?: PrivateLabelsLedger;
  /** `long-numbers`: the ledger and the preview's list, which the CLI keeps. */
  longNumbers?: LongNumbersFiles;
  /** `open-facts` (#8194): the selection the CLI parsed and its undo ledger. */
  openFacts?: OpenFactsRequest;
  /** `visibility` (GST-2476): set the named pages' readers (`--readers`, `--allow-without-owner`, `--slugs-file`; repair/readers.ts). */
  readers?: ReadersRequest;
  /** `prune-noisy-mentions` (GST-5451): rows deleted per short batch transaction (`--batch-size`, default 10,000). */
  batchSize?: number }

export interface RepairHandler {
  kind: RepairKind;
  /** `projection`: items rebuild derived rows only and take no journal admission. Default `coordinated`. */
  publication?: 'coordinated' | 'projection';
  /** False for kinds whose items are bookkeeping rows, not pages: no embedding cost. */
  embeds?: boolean;
  /** Pending items after `after`, in cursor order. */
  plan(engine: BrainEngine, scope: RepairScope, after: RepairCursor | null, opts?: RepairPlanOptions): Promise<RepairPlan>;
  /**
   * Apply one item; `false` when it no longer needs repair. `embed` is false
   * under --no-embed. `runId` identifies this repair run and survives a resume.
   * A kind with named per-item outcomes returns them instead of a boolean.
   * `llmAllowanceUsd` (`spends: 'llm'` kinds): what is left of the run's paid-model allowance (undefined = no run
   * cap), so the kind caps its own reservation at it. `deadline` (epoch ms) is when the run stops starting work; a
   * kind bounds its own provider calls by it. `noLlm` and `expect` repeat the run's options.
   */
  apply(ctx: OperationContext, item: RepairItem, opts?: { embed: boolean; runId?: string; llmAllowanceUsd?: number; deadline?: number; noLlm?: boolean; expect?: string; stop?: AbortSignal }): Promise<boolean | RepairItemOutcome>;
  /**
   * GBRA-443: apply a run of consecutive items at once (at most the run's admission window, each page once), so their writes
   * are admitted together and published in groups instead of one admission and wait per item. One settlement per item, in
   * order: what `apply` would return, or what it would throw; one item's refusal never fails another. Not used by
   * `spends: 'llm'` kinds.
   */
  applyBatch?(ctx: OperationContext, items: RepairItem[], opts: { embed: boolean; runId?: string; expect?: string }): Promise<RepairSettlement[]>;
  /** GBRA-443: an item whose write was still pending when its apply returned committed later in this run. */
  onCommitted?(ctx: OperationContext, item: RepairItem, requestId: string): Promise<void>;
  /** How many per-item outcomes the result lists (default 20). */
  outcomeItemsLimit?: number;
  /** Human lines for the plan's `details`; `diff` asks for every per-item diff, not one sample per class. */
  render?(details: Record<string, unknown>, opts: { diff: boolean }): string[];
  /**
   * Kind-specific result fields, computed once the dry run or apply finished (for example a verification re-check
   * of the selected scope). Runs only when the run ended without an exception.
   */
  report?(ctx: OperationContext, scope: RepairScope, result: RepairResult, opts: RepairPlanOptions): Promise<Partial<Pick<RepairResult, 'repaired' | 'remaining' | 'verification' | 'stopped' | 'details'>>>;
  /**
   * The items whose apply threw an item-scoped failure this run, with the classified failure. Called once before the
   * result is reported, never for a run the breaker stopped (`item_failures_systemic`) or one a run-scoped error ended.
   */
  onItemFailures?(ctx: OperationContext, failures: ReadonlyArray<{ item: RepairItem; failure: ItemFailure }>): Promise<void>;
}

/**
 * A named per-item outcome; `applied` counts it as applied, otherwise skipped. `llm_usd`: what the item actually spent
 * on a paid chat model. `stop`: the run stops after this item (for example the daily ledger refused the next call),
 * with the reason, message and fix the result reports.
 */
export interface RepairItemOutcome { applied: boolean; outcome: string; reason?: string; detail?: Record<string, unknown>; llm_usd?: number;
  stop?: { reason: string; message: string; fix?: Action };
  /** The item-scoped error behind a held outcome: counted by the run's breaker like a thrown item failure. */
  failure?: unknown }

/**
 * Refusal codes a kind may treat as one item's verdict inside its own apply (ghost-pages extends them). The core records
 * every item-scoped failure the same way (`classifyItemFailure`); these codes are a subset of that, and the only
 * failures an apply bound to `--expect` continues past.
 * `page_body_segmented`: the item's page stores its body in segments and the kind rewrites the whole body as one string.
 * `label_edit_refused` (GST-2603): a label-only repair's page file holds the page but cannot take the label edit line by line.
 */
export const REPAIR_ITEM_FAILURE_CODES: ReadonlySet<string> = new Set(['invalid_params', 'source_changed', 'page_body_segmented', 'label_edit_refused']);

/**
 * GBRA-443: the item failures that are the page's own state declining the write (its file differs from the database or is
 * gone, its body is stored in segments, or, GST-2603, its file cannot take a label edit line by line), never a fault of the
 * run: nothing was written, and the next preview lists the item again with its state. A preview-bound apply whose only
 * failures are these is complete (`gbrain repair` exits 0) and counts them in `declined`. A `label_edit_refused` page is
 * never counted by the run's systemic-failure breaker: it is that page's own file.
 */
export const REPAIR_DECLINE_CODES: ReadonlySet<string> = new Set(['source_changed', 'page_body_segmented', 'label_edit_refused']);

/** GBRA-443: one item's result inside an `applyBatch`: what `apply` returned, or what it threw. */
export type RepairSettlement = { value: boolean | RepairItemOutcome } | { error: unknown };

/**
 * An item whose apply failed item-scoped; its page, file and rows are exactly as before. The next full scan retries it.
 * `fix` previews the kind for the item's source (read-only), which lists the item again with its current state.
 */
export interface RepairFailedItem { item: string; source_id: string; slug: string; reason: string; message: string; retry: 'next_full_scan'; fix?: Action }

export interface RepairResult {
  kind: RepairKind;
  mode: 'dry_run' | 'apply';
  warnings?: string[];
  scope: RepairScope;
  affected: number;
  sample: string[];
  residuals: Record<string, number>;
  /**
   * `llm_usd` and `llm_cap_remaining_usd` are present only for `spends: 'llm'` kinds: the plan's estimate on a dry
   * run, the actual spend on an apply, and what is left under the kind's daily cap and the run's allowance.
   */
  cost: { lifetime_ids: number; receipt_bytes: number; embedding_pages: number; embedding_usd: number | null; llm_usd?: number | null; llm_cap_remaining_usd?: number | null };
  capacity: Array<{ scope: string; resource: string; used: number; limit: number; stop_at: number }>;
  resumed_from: RepairCursor | null;
  applied: number;
  skipped: number;
  /** Items that failed item-scoped and were left unchanged; `complete` still means every pending item was attempted. */
  failed: RepairFailedItem[];
  /** GBRA-443, apply: the failed items whose page declined the write (REPAIR_DECLINE_CODES), counted by reason; absent when none did. */
  declined?: Record<string, number>;
  complete: boolean;
  /** `code`: with reason `error` (a kind that threw inside a multi-kind loop), the classified error code. */
  stopped?: { reason: string; message: string; fix?: Action; code?: string };
  /** #6543 (D1): accepted repairs still unpublished when the run stopped; the cursor stays before the first, and a rerun replays the same requests. */
  pending?: Array<{ item: string; request_id: string }>;
  /** Absent when the run only compared: there is nothing to apply until a side is chosen (#14544). */
  apply_command?: string;
  /** Kinds with a report hook: items repaired by this run (dry run: 0). `complete` keeps its meaning (every pending item was attempted). */
  repaired?: number;
  /** Kinds with a report hook: what still needs repair after this run, counted by reason. */
  remaining?: Record<string, number>;
  /** Kinds with a report hook: the post-run re-check of the selected scope. */
  verification?: Record<string, unknown>;
  /** Discovery kinds: the scan the plan read (see RepairPlan.scan). */
  scan?: { fresh_at: string | null; partial: boolean };
  /** Preview-bound kinds' dry run: every item the preview hash covers. */
  listing?: RepairListing[];
  /** Preview-bound kinds' dry run: the hash `--apply --expect` binds to (the one `apply_command` carries). */
  preview_hash?: string;
  /** Per-outcome counts and the first items, for kinds that name outcomes. */
  outcomes?: Record<string, number>;
  outcome_items?: Array<{ item: string; outcome: string; reason?: string; detail?: Record<string, unknown>; llm_usd?: number }>;
  /** Kind-specific preview detail (see RepairPlan.details). */
  details?: Record<string, unknown>;
}

const STOP_RATIO = 0.9;
const SAMPLE = 10;

/** Default: every active source. `--source` narrows to one active source. */
export async function resolveRepairScope(engine: BrainEngine, source?: string): Promise<RepairScope> {
  const [brain] = await engine.executeRaw<{ brain_id: string }>('SELECT brain_id FROM persistence_brain WHERE singleton=1').catch(() => []);
  const rows = await engine.executeRaw<{ id: string }>(
    `SELECT id FROM sources WHERE archived IS NOT TRUE ${source ? 'AND id=$1' : ''} ORDER BY id`, source ? [source] : []);
  if (source && !rows.length) throw new OperationError('invalid_params', `Source '${source}' does not exist or is archived.`, 'Run `gbrain sources list` and pass an active source id.');
  return { brain_id: brain?.brain_id ?? 'host', source_ids: rows.map(row => row.id) };
}

/** A preview-bound apply keeps its cursor under its approval hash, so a new preview never resumes an older set's cursor. */
function fingerprint(kind: RepairKind, scope: RepairScope, approval?: string): string {
  return digest(['repair-v1', kind, scope.brain_id, scope.source_ids, ...(approval ? [approval] : [])]);
}

async function readCursor(engine: BrainEngine, kind: RepairKind, scope: RepairScope, approval?: string): Promise<{ cursor: RepairCursor | null; runId: string | null }> {
  const [row] = await engine.executeRaw<{ completed_keys: Array<{ cursor?: RepairCursor | null; run_id?: string }> }>(
    "SELECT completed_keys FROM op_checkpoints WHERE op='repair' AND fingerprint=$1", [fingerprint(kind, scope, approval)]);
  return { cursor: row?.completed_keys[0]?.cursor ?? null, runId: row?.completed_keys[0]?.run_id ?? null };
}

/** Stores the run's cursor and id; with neither, the run is finished and the row is cleared. */
async function writeCursor(engine: BrainEngine, kind: RepairKind, scope: RepairScope, cursor: RepairCursor | null, runId: string | null, approval?: string): Promise<void> {
  if (!cursor && !runId) {
    await engine.executeRaw("DELETE FROM op_checkpoints WHERE op='repair' AND fingerprint=$1", [fingerprint(kind, scope, approval)]);
    return;
  }
  await engine.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES('repair',$1,$2::text::jsonb)
    ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys,updated_at=now()`,
  [fingerprint(kind, scope, approval), JSON.stringify([{ kind, scope, cursor, run_id: runId }])]);
}

/** Cumulative journal counters this repair's admissions consume, with their 90% stop line (also the keep_db policy's headroom gate). */
export async function capacity(ctx: OperationContext) {
  // A dry run never registers a writer; an unregistered installation has consumed nothing yet.
  const principal = await requestPrincipalForContext(ctx).then(principalKey, () => 'principal:unregistered');
  const limits = await readJournalLimits(ctx.engine);
  const rows = await ctx.engine.executeRaw<{ key: string; lifetime_ids: string; terminal_bytes: string }>(
    'SELECT key,lifetime_ids::text,terminal_bytes::text FROM persistence_counters WHERE key=ANY($1::text[])', [['brain', principal]]);
  return (['brain', principal] as const).flatMap(key => {
    const row = rows.find(r => r.key === key);
    const scope = key === 'brain' ? 'brain' : 'principal';
    return ([['lifetime_ids', `${scope}LifetimeIds`], ['terminal_bytes', `${scope}TerminalBytes`]] as const).map(([resource, setting]) => ({
      scope: key, resource, used: Number(row?.[resource] ?? 0), limit: limits[setting], stop_at: Math.floor(limits[setting] * STOP_RATIO),
      config_key: journalLimitKey(setting),
    })).filter(row => Number.isFinite(row.limit));
  });
}

function embeddingUsd(chars: number, model: string | undefined): number | null {
  if (!model) return null;
  const price = lookupEmbeddingPrice(model);
  return price.kind === 'known' ? estimateCostFromChars(chars, price.pricePerMTok) : null;
}

export interface RepairRequestIdOptions {
  /**
   * Advance to a fresh deterministic attempt id when an earlier attempt
   * already `committed`. Used by content-hash-keyed repairs (such as `fences`,
   * #11105) where the same `before:after` hash pair can legally be repaired
   * again with changed intent fields (`expected_revision`, `ownerEpoch`,
   * `noEmbed`, or receipt metadata), which would otherwise trip
   * `idempotency_conflict`. Revision-bound repairs and idempotent creates keep
   * the default (`false`) so a rerun after a crash replays the committed write.
   */
  advanceOnCommitted?: boolean;
}

const REPAIR_REQUEST_PROBE_BATCH = 16;

function repairAttemptId(
  kind: RepairKind,
  item: Pick<RepairItem, 'source_id' | 'slug'> & { cursor?: RepairCursor },
  revision: string,
  attempt: number,
): string {
  const h = digest(item.cursor ? ['repair-request-v2', kind, item.source_id, item.slug, revision, item.cursor.phase, item.cursor.id, attempt]
    : ['repair-request-v1', kind, item.source_id, item.slug, revision, attempt]);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Deterministic per-item request id: a rerun after a crash replays the same
 * admission while it is pending (or committed by default), and advances to a
 * new attempt id after a terminal failure (`failed`, `conflict`, `cancelled`),
 * or after `committed` when `opts.advanceOnCommitted` is true (#11105).
 * Probes attempt ids in lightweight `(request_id, state)` batches without
 * loading receipt `intent` payloads, preserving first-missing-or-reusable
 * attempt order. An item's cursor is part of the id, so two items that write
 * the same page at the same revision (two facts of one page) never share one.
 */
export async function repairRequestId(
  ctx: OperationContext,
  kind: RepairKind,
  item: Pick<RepairItem, 'source_id' | 'slug'> & { cursor?: RepairCursor },
  revision: string,
  opts?: RepairRequestIdOptions,
): Promise<string> {
  await initializeLocalPersistence(ctx);
  const principal = await requestPrincipalForContext(ctx);
  const advanceOnCommitted = opts?.advanceOnCommitted === true;
  for (let base = 0; ; base += REPAIR_REQUEST_PROBE_BATCH) {
    const ids = Array.from({ length: REPAIR_REQUEST_PROBE_BATCH }, (_, offset) => repairAttemptId(kind, item, revision, base + offset));
    const rows = await ctx.engine.executeRaw<{ request_id: string; state: RequestState }>(
      'SELECT request_id::text AS request_id, state FROM persistence_requests WHERE principal_kind=$1 AND principal_id=$2 AND request_id=ANY($3::uuid[])',
      [principal.kind, principal.id, ids],
    );
    const stateById = new Map(rows.map(row => [row.request_id, row.state]));
    for (const id of ids) {
      const state = stateById.get(id);
      if (!state || !isTerminal({ state }) || (!advanceOnCommitted && state === 'committed')) return id;
    }
  }
}

function writerHeld(error: unknown): error is OperationError {
  return error instanceof OperationError && ['owner_unavailable', 'writer_lock_unavailable', 'writer_busy'].includes(error.code);
}

/**
 * `explicit`: the operator named this kind on the command line. An
 * explicit-only kind (registry `explicit_only`) refuses without it, so no
 * `--all` loop or supplied remediation step can run one. `spec` is the kind's
 * registry entry (default: the registered one).
 *
 * `maxLlmUsd` caps what a `spends: 'llm'` apply may spend on a paid chat
 * model: each item gets the remaining allowance, and once it is used up the
 * run stops (`budget_exhausted`) before the next item, resumable by rerunning
 * the apply command. The cap is metered from each item's reported `llm_usd`;
 * the core never opens a budget tracker of its own.
 */
export async function runRepair(ctx: OperationContext, handler: RepairHandler, scope: RepairScope,
  opts: { apply: boolean; limit?: number; embeddingModel?: string; sourceFlag?: string; embed?: boolean; applyArgs?: string[];
    explicit?: boolean; expect?: string; includeAmbiguous?: boolean; includeCrossEntity?: boolean; only?: string[]; skip?: string[]; slugs?: string[]; noLlm?: boolean;
    prefer?: 'file' | 'database'; requests?: string[]; allDrifted?: boolean; driftClass?: string; since?: string; held?: boolean; side?: string; state?: string;
    provenance?: string; cursor?: string; progress?: ProgressReporter;
    keep?: 'prior' | 'disk' | 'withdrawn'; requestId?: string; olderThan?: string; includeFailures?: boolean; force?: boolean; from?: string; close?: boolean; afterPage?: number; generations?: GenerationsSelection; conversationRun?: ConversationRunSelection; day?: string; rules?: string[];
    cwdPrefixes?: string[]; sessions?: string[]; principal?: string; privateLabelsLedger?: PrivateLabelsLedger; readers?: ReadersRequest; openFacts?: OpenFactsRequest; longNumbers?: LongNumbersFiles; batchSize?: number;
    spec?: Pick<RepairKindSpec, 'explicit_only' | 'consent' | 'spends'>; maxLlmUsd?: number; deadline?: number; now?: () => number;
    /** GBRA-133: the CLI's termination signal; the apply stops before the next item with a result instead of dying mid-run. */
    stop?: AbortSignal;
    /** GBRA-133: the CLI's apply records a database refusal as a stop with a result; other callers (cycle, remediation) keep the rethrow. */
    recordDatabaseStops?: boolean;
    /** Test seam: who publishes this run's admissions (default: this process's consumer, else a live full one on this host). */
    publicationOwner?: () => Promise<{ alive: boolean; owner: string }> }): Promise<RepairResult> {
  // #6696 (A5): an approved local repair is the operator's own write; a maintenance cycle's background scope still wins.
  return withAdmissionOrigin('interactive', () => runRepairScoped(ctx, handler, scope, opts));
}

async function runRepairScoped(ctx: OperationContext, handler: RepairHandler, scope: RepairScope,
  opts: Parameters<typeof runRepair>[3]): Promise<RepairResult> {
  const { repairSpec, explicitKindRequired } = await import('./registry.ts');
  const spec = opts.spec ?? repairSpec(handler.kind);
  if (spec?.explicit_only && opts.explicit !== true) throw explicitKindRequired(handler.kind);
  if (opts.apply) await initializeLocalPersistence(ctx);
  const { cursor: resumed, runId: storedRunId } = await readCursor(ctx.engine, handler.kind, scope, opts.apply ? opts.expect : undefined);
  const now = opts.now ?? Date.now;
  const planOpts: RepairPlanOptions = { apply: opts.apply, expect: opts.expect, includeAmbiguous: opts.includeAmbiguous, only: opts.only, skip: opts.skip,
    ...(opts.includeCrossEntity ? { includeCrossEntity: true } : {}),
    ...(opts.slugs?.length ? { slugs: opts.slugs } : {}), ...(opts.noLlm ? { noLlm: true } : {}), ...(opts.maxLlmUsd !== undefined ? { maxLlmUsd: opts.maxLlmUsd } : {}),
    ...(opts.deadline !== undefined ? { deadline: opts.deadline } : {}), remote: ctx.remote !== false,
    ...(opts.prefer ? { prefer: opts.prefer } : {}), ...(opts.requests?.length ? { requests: opts.requests } : {}),
    ...(opts.allDrifted ? { allDrifted: true } : {}), ...(opts.driftClass ? { driftClass: opts.driftClass } : {}), ...(opts.since ? { since: opts.since } : {}),
    ...(opts.held ? { held: true } : {}), ...(opts.side ? { side: opts.side } : {}), ...(opts.state ? { state: opts.state } : {}),
    ...(opts.provenance ? { provenance: opts.provenance } : {}), ...(opts.cursor ? { cursor: opts.cursor } : {}), ...(opts.progress ? { progress: opts.progress } : {}),
    ...(opts.keep ? { keep: opts.keep } : {}), ...(opts.requestId ? { requestId: opts.requestId } : {}),
    ...(opts.olderThan ? { olderThan: opts.olderThan } : {}), ...(opts.includeFailures ? { includeFailures: true } : {}), ...(opts.force ? { force: true } : {}),
    ...(opts.from ? { from: opts.from } : {}), ...(opts.close ? { close: true } : {}), ...(opts.afterPage !== undefined ? { afterPage: opts.afterPage } : {}),
    ...(opts.limit !== undefined ? { limit: opts.limit } : {}), ...(opts.generations ? { generations: opts.generations } : {}),
    ...(opts.conversationRun ? { conversationRun: opts.conversationRun } : {}),
    ...(opts.day ? { day: opts.day } : {}), ...(opts.rules?.length ? { rules: opts.rules } : {}),
    ...(opts.cwdPrefixes?.length ? { cwdPrefixes: opts.cwdPrefixes } : {}), ...(opts.sessions?.length ? { sessions: opts.sessions } : {}), ...(opts.principal ? { principal: opts.principal } : {}),
    ...(opts.privateLabelsLedger ? { privateLabelsLedger: opts.privateLabelsLedger } : {}), ...(opts.readers ? { readers: opts.readers } : {}),
    ...(opts.openFacts ? { openFacts: opts.openFacts } : {}), ...(opts.longNumbers ? { longNumbers: opts.longNumbers } : {}), ...(opts.batchSize !== undefined ? { batchSize: opts.batchSize } : {}) };
  const plan = await handler.plan(ctx.engine, scope, resumed, planOpts);
  const pending = opts.limit !== undefined ? plan.items.slice(0, opts.limit) : plan.items;
  const counters = await capacity(ctx);
  const admits = (handler.publication ?? 'coordinated') === 'coordinated' ? pending.length : 0;
  const embedded = plan.embedding_items ? pending.filter(item => plan.embedding_items!.includes(item)) : handler.embeds === false ? [] : pending;
  const llm = spec?.spends === 'llm';
  const llmLeft = (spent: number): number | null => {
    const caps = [plan.llm?.cap_remaining_usd, opts.maxLlmUsd].filter((cap): cap is number => typeof cap === 'number');
    return caps.length ? Math.max(0, Math.min(...caps) - spent) : null;
  };
  const result: RepairResult = {
    kind: handler.kind, mode: opts.apply ? 'apply' : 'dry_run', scope, affected: plan.items.length,
    sample: plan.items.slice(0, SAMPLE).map(item => `${item.source_id}:${item.slug}`), residuals: plan.residuals,
    cost: { lifetime_ids: admits, receipt_bytes: admits * RECEIPT_RESERVATION_FLOOR, embedding_pages: embedded.length,
      embedding_usd: embeddingUsd((plan.embedding_items ? embedded : pending).reduce((sum, item) => sum + item.chars, 0), opts.embeddingModel),
      ...(llm ? { llm_usd: opts.apply || !plan.llm ? 0 : plan.llm.usd === null ? null
        : pending.some(item => item.llm_usd !== undefined) ? pending.reduce((sum, item) => sum + (item.llm_usd ?? 0), 0) : plan.llm.usd,
      llm_cap_remaining_usd: llmLeft(0) } : {}) },
    capacity: counters.map(({ scope: key, resource, used, limit, stop_at }) => ({ scope: key, resource, used, limit, stop_at })),
    resumed_from: resumed, applied: 0, skipped: 0, failed: [], complete: false, ...(plan.warnings?.length ? { warnings: plan.warnings } : {}),
    ...(plan.details?.compare === true ? {} : { apply_command: `gbrain repair ${handler.kind}${opts.sourceFlag ? ` --source ${opts.sourceFlag}` : ''}${(opts.applyArgs ?? []).map(arg => ` ${arg}`).join('')}`
      + `${opts.requestId ? ` --request-id ${opts.requestId}` : ''}${opts.keep ? ` --keep ${opts.keep}` : ''}`
      + `${[...(opts.only ?? []).flatMap(path => ['--only', path]), ...(opts.skip ?? []).flatMap(path => ['--skip', path]),
        ...(opts.slugs ?? []).flatMap(slug => ['--slug', slug]), ...(opts.from ? ['--from', opts.from] : []), ...(opts.close ? ['--close'] : []),
        ...(opts.requests ?? []).flatMap(id => ['--request', id]),
        ...(opts.allDrifted ? ['--all-drifted'] : []), ...(opts.driftClass ? ['--class', opts.driftClass] : []), ...(opts.since ? ['--since', opts.since] : []),
        ...(opts.held ? ['--held'] : []), ...(opts.side ? ['--side', opts.side] : []), ...(opts.state ? ['--state', opts.state] : []),
        ...(opts.provenance ? ['--provenance', opts.provenance] : []), ...(opts.cursor ? ['--cursor', opts.cursor] : []),
        ...(opts.prefer ? ['--prefer', opts.prefer] : [])].map(arg => ` ${shellQuote([arg])}`).join('')}`
      + `${opts.includeAmbiguous ? ' --include-ambiguous' : ''}${opts.includeCrossEntity ? ' --include-cross-entity' : ''}${llm && opts.noLlm ? ' --no-llm' : ''}${llm && opts.maxLlmUsd !== undefined ? ` --max-usd ${opts.maxLlmUsd}` : ''}`
      + ` --apply${plan.preview_hash ? ` --expect ${plan.preview_hash}` : ''}${spec?.consent === 'destructive' ? ' --yes' : ''}` }),
    ...(plan.scan ? { scan: plan.scan } : {}),
  };
  const items = new ItemRun('repair.apply_items');
  const failedItems: Array<{ item: RepairItem; failure: ItemFailure }> = [];
  // GBRA-443: settlements an applyBatch returned for items the loop has not reached yet; a stop takes them into the result first.
  let absorbBatched = () => {};
  const finish = async (): Promise<RepairResult> => {
    absorbBatched();
    const declined = result.failed.filter(failed => REPAIR_DECLINE_CODES.has(failed.reason));
    if (opts.apply && declined.length) result.declined = declined.reduce<Record<string, number>>((counts, failed) => ({ ...counts, [failed.reason]: (counts[failed.reason] ?? 0) + 1 }), {});
    if (failedItems.length && handler.onItemFailures && result.stopped?.reason !== 'item_failures_systemic') await handler.onItemFailures(ctx, failedItems);
    if (handler.report) Object.assign(result, await handler.report(ctx, scope, result, planOpts));
    if (opts.apply) opts.progress?.finish();
    return result;
  };
  if (!opts.apply) {
    if (plan.listing) result.listing = plan.listing;
    if (plan.preview_hash) result.preview_hash = plan.preview_hash;
    if (plan.details) result.details = plan.details;
    result.complete = pending.length === plan.items.length && plan.complete !== false;
    return finish();
  }
  // A resumed run keeps its id, so work it authorized is replayed, not authorized twice.
  const runId = storedRunId ?? randomUUID();
  if (!storedRunId) await writeCursor(ctx.engine, handler.kind, scope, resumed, runId, opts.expect);
  let llmSpent = 0;
  // #6543 (D1): accepted-but-pending items; the cursor stays before the first of them, and every stop settles them first.
  const unresolved: PendingRepair[] = [];
  const settleMs = ctx.writeWaitMs ?? 5_000, window = admits ? await repairAdmissionWindow(ctx.engine) : 1;
  let latest: RepairCursor | null = null;
  const cursorNow = () => unresolved.length ? unresolved[0].index ? pending[unresolved[0].index - 1].cursor : resumed : latest;
  const advance = (cursor: RepairCursor) => { latest = cursor; return writeCursor(ctx.engine, handler.kind, scope, cursorNow(), runId, opts.expect); };
  const settle = async (target: number): Promise<boolean> => {
    if (!unresolved.length) return true;
    for (const done of await settleRepairReceipts(ctx.engine, unresolved, target, settleMs, now)) {
      unresolved.splice(unresolved.findIndex(open => open.request_id === done.request_id), 1);
      if (done.state === 'committed') {
        result.applied++;
        await handler.onCommitted?.(ctx, done.item, done.request_id);
        if (result.outcomes) result.outcomes = { ...result.outcomes, committed_after_wait: (result.outcomes.committed_after_wait ?? 0) + 1 };
      } else if (done.error_code === 'revision_conflict') result.skipped++;
      else result.failed.push({ item: `${done.item.source_id}:${done.item.slug}`, source_id: done.item.source_id, slug: done.item.slug, reason: done.error_code ?? done.state,
        message: redactConnectionInfo(done.error_message ?? `The write ended ${done.state}.`), retry: 'next_full_scan' });
    }
    if (latest) await writeCursor(ctx.engine, handler.kind, scope, cursorNow(), runId, opts.expect);
    return unresolved.length <= target;
  };
  const batched = new Map<number, RepairSettlement>();
  let batchCap = Infinity;
  absorbBatched = () => {
    for (const [index, settled] of [...batched].sort(([a], [b]) => a - b)) {
      batched.delete(index);
      if ('error' in settled) {
        const receipt = acceptedPendingReceipt(settled.error);
        if (receipt) { unresolved.push({ index, item: pending[index]!, request_id: receipt.request_id }); continue; }
        if (settled.error instanceof OperationError && settled.error.code === 'revision_conflict') { result.skipped++; continue; }
        // A page the batch already tried and the run stopped before reaching: reported as failed, never counted by the breaker.
        const item = pending[index]!, failure = { ...classifyItemFailure(settled.error), key: `${item.source_id}:${item.slug}` };
        result.failed.push(failedEntry(handler.kind, item, failure));
        failedItems.push({ item, failure });
        result.outcomes = { ...result.outcomes, failed: (result.outcomes?.failed ?? 0) + 1 };
        continue;
      }
      const value = settled.value;
      if (typeof value === 'object') {
        result.outcomes = { ...result.outcomes, [value.outcome]: (result.outcomes?.[value.outcome] ?? 0) + 1 };
        if ((result.outcome_items ??= []).length < (handler.outcomeItemsLimit ?? SAMPLE * 2)) {
          result.outcome_items.push({ item: `${pending[index]!.source_id}:${pending[index]!.slug}`, outcome: value.outcome, ...(value.reason ? { reason: value.reason } : {}), ...(value.detail ? { detail: value.detail } : {}) });
        }
      }
      if (typeof value === 'object' ? value.applied : value) result.applied++;
      else result.skipped++;
    }
  };
  // GBRA-443: a preview-bound apply waits out a refresh fence as long as managed sync's drain does; every other write keeps its own wait.
  const step = <T>(fn: () => Promise<T>): Promise<T> => asLongRun(() => opts.expect ? withRepairRefreshWait(fn) : fn(), { signal: opts.stop, deadlineAtMs: opts.deadline });
  const pendingStop = (why: string) => {
    absorbBatched();
    result.pending = unresolved.map(({ item, request_id }) => ({ item: `${item.source_id}:${item.slug}`, request_id }));
    const [first] = unresolved;
    return { reason: 'write_pending', message: (unresolved.length === 1 ? `The repair of ${first.item.source_id}:${first.item.slug} was accepted and is still pending publication`
      : `${unresolved.length} repairs were accepted and are still pending publication (first: ${first.item.source_id}:${first.item.slug})`)
      + `${why}. Rerun \`${result.apply_command}\` to resume; the same ${unresolved.length === 1 ? 'request is' : 'requests are'} replayed.` };
  };
  const stopAfterSettle = async (stopped: NonNullable<RepairResult['stopped']>): Promise<RepairResult> => {
    absorbBatched();
    if (!await settle(0)) stopped = { ...stopped, message: `${stopped.message} ${pendingStop('').message}` };
    result.stopped = stopped;
    return finish();
  };
  if (opts.apply) opts.progress?.start(`repair.${handler.kind}.apply`, pending.length);
  for (const [index, item] of pending.entries()) {
    const remaining = pending.length - index;
    opts.progress?.tick(1, `${item.source_id}:${item.slug}`);
    // Items an applyBatch already settled were checked before it ran (GBRA-443); they are only recorded below.
    if (!batched.has(index)) {
      // A preview-bound kind may retire its approved set with its last item, so every earlier receipt settles before that item runs.
      const lastApproved = !!opts.expect && index === plan.items.length - 1;
      // An item on a page this run's pending write is still changing waits for it, so it writes the page's new revision.
      const samePage = unresolved.some(open => open.item.source_id === item.source_id && open.item.slug === item.slug);
      if (unresolved.length && (unresolved.length >= window || lastApproved || samePage) && !await settle(lastApproved || samePage ? 0 : window - 1)) {
        result.stopped = pendingStop(settleMs ? `; nothing published for ${Math.round(settleMs / 1000)}s` : '');
        return finish();
      }
      if (opts.stop?.aborted) {
        return stopAfterSettle({ reason: 'interrupted', message: `Stopped before ${item.source_id}:${item.slug}: ${typeof opts.stop.reason === 'string' ? `this process received ${opts.stop.reason}` : 'this run was cancelled'} `
          + `(${remaining} item(s) still pending; the items before it stay applied). Rerun \`${result.apply_command}\` to resume.` });
      }
      if (opts.deadline !== undefined && now() >= opts.deadline) {
        return stopAfterSettle({ reason: 'time_budget', message: `Stopped before ${item.source_id}:${item.slug}: this run reached its time budget (${remaining} item(s) still pending). `
          + `The next run resumes; rerun \`${result.apply_command}\` to continue now.` });
      }
      const allowanceLeft = opts.maxLlmUsd !== undefined ? opts.maxLlmUsd - llmSpent : undefined;
      if (llm && allowanceLeft !== undefined && (llmSpent >= opts.maxLlmUsd! || (item.llm_usd !== undefined && item.llm_usd > allowanceLeft + 1e-9))) {
        return stopAfterSettle({ reason: 'budget_exhausted', message: `Stopped before ${item.source_id}:${item.slug}: this run's paid-model allowance `
          + `${llmSpent >= opts.maxLlmUsd! ? 'is used up' : `cannot cover its estimate ($${item.llm_usd!.toFixed(4)})`} `
          + `($${llmSpent.toFixed(4)} spent of $${opts.maxLlmUsd!.toFixed(4)}; ${remaining} item(s) still pending). Rerun \`${result.apply_command}\` to resume.` });
      }
      const counters = admits ? await capacity(ctx) : [];
      const full = counters.find(c => c.used + (c.resource === 'lifetime_ids' ? 1 : RECEIPT_RESERVATION_FLOOR) > c.stop_at);
      if (full) {
        const perItem = full.resource === 'lifetime_ids' ? 1 : RECEIPT_RESERVATION_FLOOR;
        const needed = Math.ceil((full.used + remaining * perItem) / STOP_RATIO) + 1;
        return stopAfterSettle({ reason: 'capacity', message: `Stopped before crossing 90% of ${full.scope} ${full.resource} (${full.used} of ${full.limit} used; `
          + `${remaining} item(s) still need ${remaining * perItem} more). Run: gbrain config set ${full.config_key} ${needed} — then rerun \`${result.apply_command}\` to resume.` });
      }
      // GBRA-443: the items from here that fit the admission window, the capacity stop line and one write per page, applied as one run.
      if (handler.applyBatch && !llm && batchCap > 1) {
        const room = Math.min(batchCap, Math.max(1, window - unresolved.length), ...counters.map(c => Math.floor((c.stop_at - c.used) / (c.resource === 'lifetime_ids' ? 1 : RECEIPT_RESERVATION_FLOOR))));
        const run = batchRun(pending, index, room, unresolved.map(open => open.item), opts.expect && unresolved.length ? plan.items.length - 1 : null);
        // A thrown batch is the first item's failure, classified below like a single apply's; the rest run again from the next item.
        // A batch the writer's capacity refused whole (admission is atomic) halves the batches after it, and this item applies alone.
        const settled = await step(() => handler.applyBatch!({ ...ctx, sourceId: item.source_id }, run, { embed: opts.embed === true, runId, ...(opts.expect ? { expect: opts.expect } : {}) }))
          .catch((error: unknown): RepairSettlement[] => [{ error }]);
        const refusedWhole = run.length > 1 && settled.length > 0 && settled.every(entry => 'error' in entry && entry.error instanceof OperationError && entry.error.code === 'queue_capacity');
        if (refusedWhole) batchCap = Math.max(1, Math.floor(run.length / 2));
        else settled.slice(0, run.length).forEach((entry, offset) => batched.set(index + offset, entry));
      }
    }
    const prefetched = batched.get(index);
    batched.delete(index);
    try {
      const applied = prefetched ? await ('error' in prefetched ? Promise.reject(prefetched.error) : prefetched.value)
        : await step(() => handler.apply({ ...ctx, sourceId: item.source_id, ...(unresolved.length ? { writeWaitMs: 0 } : {}) }, item, { embed: opts.embed === true, runId,
          ...(llm && opts.maxLlmUsd !== undefined ? { llmAllowanceUsd: opts.maxLlmUsd - llmSpent } : {}),
          ...(opts.deadline !== undefined ? { deadline: opts.deadline } : {}), ...(opts.noLlm ? { noLlm: true } : {}), ...(opts.expect ? { expect: opts.expect } : {}), ...(opts.stop ? { stop: opts.stop } : {}) }));
      if (llm && typeof applied === 'object' && applied.llm_usd) {
        llmSpent += applied.llm_usd;
        result.cost = { ...result.cost, llm_usd: llmSpent, llm_cap_remaining_usd: llmLeft(llmSpent) };
      }
      if (typeof applied === 'object') {
        result.outcomes = { ...result.outcomes, [applied.outcome]: (result.outcomes?.[applied.outcome] ?? 0) + 1 };
        if ((result.outcome_items ??= []).length < (handler.outcomeItemsLimit ?? SAMPLE * 2)) {
          result.outcome_items.push({ item: `${item.source_id}:${item.slug}`, outcome: applied.outcome, ...(applied.reason ? { reason: applied.reason } : {}),
            ...(applied.detail ? { detail: applied.detail } : {}), ...(applied.llm_usd ? { llm_usd: applied.llm_usd } : {}) });
        }
      }
      if (typeof applied === 'object' && applied.failure !== undefined) {
        const { systemic: heldStop } = items.record(`${item.source_id}:${item.slug}`, applied.failure);
        if (heldStop) {
          return stopAfterSettle({ reason: heldStop.code, message: redactConnectionInfo(`${heldStop.message} Fix the shared cause, then rerun \`${result.apply_command}\` to resume.`),
            fix: readFix(`Previews ${handler.kind} again (read-only) to show whether the shared cause is gone.`, { argv: ['gbrain', 'repair', handler.kind, ...(opts.sourceFlag ? ['--source', opts.sourceFlag] : []), '--json'] }) });
        }
      } else items.succeed();
      if (typeof applied === 'object' ? applied.applied : applied) result.applied++;
      else result.skipped++;
      if (typeof applied === 'object' && applied.stop) {
        await advance(item.cursor);
        return stopAfterSettle(applied.stop);
      }
      if (typeof applied === 'object' && applied.failure !== undefined) continue;
    } catch (error) {
      // A page edited since planning is left for the next full scan.
      if (error instanceof OperationError && error.code === 'revision_conflict') { result.skipped++; continue; }
      const receipt = acceptedPendingReceipt(error);
      if (receipt) {
        // #6543 (D1): an accepted write publishes whether or not this run waits; keep going while a consumer here publishes.
        unresolved.push({ index, item, request_id: receipt.request_id });
        const owner = await (opts.publicationOwner ?? (() => repairPublicationOwner(ctx.engine)))();
        if (owner.alive) { await advance(item.cursor); continue; }
        await writeCursor(ctx.engine, handler.kind, scope, cursorNow(), runId, opts.expect);
        result.stopped = { ...pendingStop(`, and nothing here publishes it (${owner.owner})`),
          fix: { argv: ['gbrain', 'sources', 'writer', 'status', '--source', item.source_id, '--json'], consent: [], actor: 'host_admin', requires_exclusive: false,
            why: `No consumer on this host publishes the accepted repairs (${owner.owner}). Status names the owner, read-only; restart it, then rerun ${result.apply_command}.` } };
        return finish();
      }
      if (error instanceof OperationError && error.code === 'write_pending') {
        result.stopped = { reason: 'write_pending', message: `The repair of ${item.source_id}:${item.slug} was accepted and is still pending publication. `
          + `Rerun \`${result.apply_command}\` to resume; the same request is replayed.` };
        return finish();
      }
      if (writerHeld(error)) {
        return stopAfterSettle({ reason: error.code, message: `The canonical writer for source '${item.source_id}' is held (${error.code}). `
          + `Inspect it with: gbrain sources writer status ${item.source_id} — then rerun \`${result.apply_command}\` to resume.` });
      }
      // GBRA-133: a deadlock, a serialization failure or a lost database connection stops the run with what it applied and
      // the resume command in the result (the cursor stays before this item), instead of ending the command with no record.
      const database = opts.recordDatabaseStops ? classifyItemFailure(error) : null;
      if (database && database.scope === 'run' && (database.code === 'database_contention' || database.code === 'connection_lost')) {
        const sqlstate = (error as { code?: unknown } | null)?.code;
        return stopAfterSettle({ reason: database.code, message: redactConnectionInfo(`Stopped at ${item.source_id}:${item.slug}: the database refused this item`
          + `${typeof sqlstate === 'string' ? ` (${sqlstate})` : ''}: ${database.message.slice(0, 300)}. The items before it stay applied `
          + `(${remaining} item(s) still pending). Rerun \`${result.apply_command}\` to resume from this item.`),
          fix: readFix(`Previews ${handler.kind} again (read-only) to show whether the database accepts work again.`, { argv: ['gbrain', 'repair', handler.kind, ...(opts.sourceFlag ? ['--source', opts.sourceFlag] : []), '--json'] }) });
      }
      // An apply bound to an approved preview (`--expect`) applies that set or answers why not; only the kinds' own refusals continue it.
      if (opts.expect && !(error instanceof OperationError && REPAIR_ITEM_FAILURE_CODES.has(error.code))) {
        if (![...batched.values()].some(entry => 'value' in entry)) throw error;
        // GBRA-443: later pages of this item's batch were already written; stop with this error so the result still counts them.
        const code = error instanceof OperationError ? error.code : classifyItemFailure(error).code;
        return stopAfterSettle({ reason: code, message: redactConnectionInfo(`Stopped at ${item.source_id}:${item.slug} (${code}): ${(error instanceof Error ? error.message : String(error)).slice(0, 300)} `
          + `Pages of its batch after it that were already published are counted in this result. Fix this page, then rerun \`${result.apply_command}\`.`),
          fix: readFix(`Previews ${handler.kind} again (read-only) to show this page's current state.`, { argv: ['gbrain', 'repair', handler.kind, ...(opts.sourceFlag ? ['--source', opts.sourceFlag] : []), '--json'] }) });
      }
      const carried = error instanceof OperationError && (error.code === 'label_edit_refused' || item.retried === true && REPAIR_DECLINE_CODES.has(error.code));
      const { failure, systemic: stop } = carried ? { failure: { ...classifyItemFailure(error), key: `${item.source_id}:${item.slug}` }, systemic: null }
        : items.record(`${item.source_id}:${item.slug}`, error);
      if (stop) {
        return stopAfterSettle({ reason: stop.code, message: redactConnectionInfo(`${stop.message} Fix the shared cause, then rerun \`${result.apply_command}\` to resume.`),
          fix: readFix(`Previews ${handler.kind} again (read-only) to show whether the shared cause is gone.`, { argv: ['gbrain', 'repair', handler.kind, ...(opts.sourceFlag ? ['--source', opts.sourceFlag] : []), '--json'] }) });
      }
      // A per-item failure: recorded, nothing written, no cursor for it; the next full scan retries it (PR #6459, GBRA-130).
      const message = redactConnectionInfo(failure.message);
      const failedItem = `${item.source_id}:${item.slug}`;
      result.failed.push(failedEntry(handler.kind, item, failure));
      failedItems.push({ item, failure });
      result.outcomes = { ...result.outcomes, failed: (result.outcomes?.failed ?? 0) + 1 };
      if ((result.outcome_items ??= []).length < (handler.outcomeItemsLimit ?? SAMPLE * 2)) {
        result.outcome_items.push({ item: failedItem, outcome: 'failed', reason: failure.code, detail: { message } });
      }
      continue;
    }
    await advance(item.cursor);
  }
  if (!await settle(0)) {
    result.stopped = pendingStop(settleMs ? `; nothing published for ${Math.round(settleMs / 1000)}s` : '');
    return finish();
  }
  result.complete = pending.length === plan.items.length;
  // A limited run whose attempted items all failed keeps no cursor either: the next run is a full scan, not a resume past them.
  if (result.complete || (latest === null && result.failed.length > 0)) await writeCursor(ctx.engine, handler.kind, scope, null, null, opts.expect);
  return finish();
}

/** One item-scoped failure as `result.failed` reports it: nothing written, and the next full scan retries the item. */
function failedEntry(kind: string, item: RepairItem, failure: ItemFailure): RepairResult['failed'][number] {
  return { item: `${item.source_id}:${item.slug}`, source_id: item.source_id, slug: item.slug, reason: failure.code, message: redactConnectionInfo(failure.message), retry: 'next_full_scan',
    fix: readFix(`Previews ${kind} for source ${item.source_id} (read-only); it lists ${item.slug} again with its current state. A run with no stored cursor retries it.`,
      { argv: ['gbrain', 'repair', kind, '--source', item.source_id, '--json'] }) };
}

/**
 * GBRA-443: the items from `index` one batch applies: at most `room`, one write per page (a page already pending or earlier in
 * the batch ends it), and never the item at `stopBefore` (a preview-bound run's last approved item while writes are unresolved).
 */
function batchRun(pending: RepairItem[], index: number, room: number, busy: RepairItem[], stopBefore: number | null): RepairItem[] {
  const pages = new Set([...busy, pending[index]!].map(other => other.source_id + '\0' + other.slug));
  let end = index + 1;
  for (; end < pending.length && end - index < room; end++) {
    const key = pending[end]!.source_id + '\0' + pending[end]!.slug;
    if (pages.has(key) || end === stopBefore) break;
    pages.add(key);
  }
  return pending.slice(index, end);
}

/** Cursor order shared by the kinds' SQL: (phase, id) strictly after `after`. */
export function afterCursor(item: RepairCursor, after: RepairCursor | null): boolean {
  return !after || item.phase > after.phase || (item.phase === after.phase && item.id > after.id);
}
