import type { Page } from '../core/types.ts';
import type { BudgetReason, BudgetTracker, NoPricingGuidance } from '../core/budget/budget-tracker.ts';
import type { ExtractInput, ExtractedFact } from '../core/facts/extract.ts';
import type { AllowedType } from '../core/facts/conversation-types.ts';
import type { DeclinedWindow } from '../core/facts/conversation-window-extract.ts';
import type { GrammarPreview } from '../core/facts/conversation-incremental.ts';
import type { BudgetCutPage } from '../core/facts/conversation-page-progress.ts';
import type { RetryCounts } from '../core/facts/conversation-retry.ts';
import type { UnparsedReason } from '../core/facts/conversation-run-status.ts';

/**
 * Core function opts. Strict — `sourceId` is always required (Eng-v2 A1).
 * Multi-source iteration is the caller's job.
 */
export interface ExtractConversationFactsCoreOpts {
  /** REQUIRED. Strict per-source contract. */
  sourceId: string;
  /**
   * Page types to walk. Reads cycle config when omitted.
   * Allowlist enforced via ALLOWED_TYPES.
   */
  types?: AllowedType[];
  /** Process a single page; otherwise iterate all matching pages in the source. */
  slug?: string;
  /**
   * cathedral-4 batch selector: process exactly these pages (serial, with
   * the same per-page advisory lock + durable-outcome gates as enumeration).
   * ONE core invocation per caller run — per-slug invocations multiply
   * config resolution, checkpoint IO, and receipt writes by page count.
   * Takes precedence over `slug`.
   */
  slugs?: string[];
  /** Show would-do counts without writing facts or advancing checkpoint. */
  dryRun?: boolean;
  /** Cap pages processed in this invocation (enumeration path only; ignored when `slugs` is set). */
  limit?: number;
  /** ISO watermark; messages older than this are filtered out. */
  sinceIso?: string;
  /** Clear this page's resume entry before processing. */
  force?: boolean;
  retryPaused?: boolean;
  explicitRetrySource?: boolean;
  /** Delay between extractor calls. */
  sleepMs?: number;
  /** Max segments to process per page (0 = unlimited). */
  segmentLimit?: number;
  /**
   * Cost cap (USD). Used when budgetTracker is NOT passed; core
   * creates a fresh tracker. Default DEFAULT_MAX_COST_USD.
   */
  maxCostUsd?: number;
  /**
   * Externally-managed BudgetTracker (Eng-v2 C5). If present, core
   * uses it as-is — no `withBudgetTracker` wrap. Cycle phase passes
   * a brain-wide tracker; CLI/Minion pass nothing.
   */
  budgetTracker?: BudgetTracker;
  /** Bypass `facts.extraction_enabled=false`. Power-user escape. */
  overrideDisabled?: boolean;
  skipReceiptPage?: boolean; disableSidecarRead?: boolean; noEmbed?: boolean; deadlineAtMs?: number;
  lockPageGuard?: (page: Page, revision: string) => boolean;
  /**
   * v0.41.15.0 (D9 wrapper): in-process worker count for the per-page
   * fan-out. Default 1 (back-compat). Recommended 5-20 for LLM-bound
   * work; PGLite engines silently clamp to 1 with a stderr warn. Cross-
   * process safety is structurally guaranteed by D2's per-page advisory
   * lock + D11's delete-orphans-first replay.
   *
   * Worst-case overshoot on `--max-cost-usd`: D3 documented overshoot is
   * `N × avg_per_call_cost` over the configured cap because per-worker
   * `reserve()` calls aren't serialized. At workers=20 × ~$0.02/page,
   * expect up to ~$0.40 over the cap. Tighten the cap or pin workers=1
   * if you need exact-ceiling compliance.
   */
  workers?: number;
  /**
   * Injectable per-segment extractor (BrainBench decision 15). When unset,
   * the production path is `extractFactsFromTurnWithOutcome` (fail-hard: a
   * per-segment extraction failure aborts the page). The bench's deterministic
   * CI mode injects a gold-facts extractor here so segmentation → insertFacts →
   * dedup → provenance all execute THIS production pipeline with zero LLM calls.
   */
  extractor?: (input: ExtractInput) => Promise<ExtractedFact[]>;
  /**
   * PR 4 (Wave B incremental derivation, transcripts): the operator's conversation format for the page (--grammar; null:
   * none, the page is not a transcript) for a page stored in segments on an unmanaged brain (the CLI refuses it otherwise:
   * resolveGrammarSource). Recorded for the page's current version (later plain runs follow it until the page changes)
   * unless dryRun; bypasses the fresh-outcome skip.
   */
  grammar?: string | null;
  /**
   * #7068: given a copy of the run's counters when the run ends in a thrown error, taken after the managed flush published
   * the pages that finished, so a caller can report work that committed. The error is still thrown.
   */
  onInterrupted?: (partial: ExtractConversationFactsResult) => void;
  /** GST-5464 (B1): override facts.extract_cron_jobs for this run (true = 'all', or comma-separated job slugs). */
  includeCron?: boolean | string;
}

export interface ExtractConversationFactsResult extends RetryCounts {
  pages_considered: number;
  pages_processed: number;
  pages_skipped: number;
  pages_skipped_unparsed: number;
  pages_skipped_type_mismatch: number;
  pages_skipped_insufficient_turns: number;
  pages_skipped_since: number;
  pages_skipped_too_large: number;
  pages_skipped_disappeared: number;
  /** Fresh terminal outcomes skipped before parsing or model work. */
  pages_skipped_completed: number;
  /** Fresh scanned-not-extractable outcomes skipped before parser work. */
  pages_skipped_non_extractable: number;
  /** Durable scanned-not-extractable outcomes written by this run. */
  pages_marked_non_extractable: number;
  /** #4136 — pages declined because the winning heading pattern folded a
   *  speaker-shaped unrecognized heading and the parse had fewer than two
   *  distinct speakers (attribution would be wrong). Non-terminal: no
   *  durable audit row is written, so a future parser/pattern fix retries. */
  pages_skipped_unrecognized_speaker: number;
  /** Pages whose claim reached extraction but failed before durable outcome. */
  pages_failed: number;
  /** The failed pages (first 50) with the error each one hit; they stay unfinished and retry next run. */
  failed_pages: Array<{ slug: string; error: string }>;
  /** GST-3251: the pages counted in pages_skipped_unparsed (first 50), each with why no speaker turns parsed (GST-3347: `reason` is its code). */
  unparsed_pages: Array<{ slug: string; reason: UnparsedReason; cause: string }>;
  /** GST-3347: windows still declined after the halves retry (first 50), dropped while their page completes; a page where nothing read fails. */
  declined_windows: Array<{ slug: string } & DeclinedWindow>;
  windows_declined: number;
  /**
   * Pages whose built-in parse returned `no_match` and whose messages were
   * recovered by the explicitly enabled LLM fallback.
   */
  pages_llm_fallback: number;
  /**
   * v0.41.15.0 (D6): pages we attempted to claim but skipped because
   * another worker / parallel process held the advisory lock. The pages
   * stay in the backlog; the next enumeration cycle picks them up once
   * the holder writes its terminal row. Operator surfaces this via the
   * exit summary; exit code 3 when non-zero AND no hard failures.
   */
  pages_lock_skipped: number;
  /**
   * v0.41.15.0 (D11): facts deleted by the per-page delete-orphans-first
   * replay safety pass. Non-zero means a prior run crashed mid-extract;
   * the current worker cleaned up and re-extracted from scratch. Always
   * safe; surfaced for operator observability.
   */
  orphan_facts_cleaned: number;
  segments_processed: number;
  facts_extracted: number;
  facts_inserted: number;
  /** #7438: extracted claims left out because they match a purge tombstone (the rest of the page still publishes). */
  facts_skipped_purged?: number;
  /** Extracted claims left out because the same words were forgotten in this source. */
  facts_skipped_withdrawn?: number;
  /** Entity values that reached the shipped deterministic fallback slug path; GBRA-574 `unbacked_keys` of them kept a name key with no page. */
  fallback_slugify_count: number; unbacked_keys?: number;
  /** Entity values kept raw after a best-effort resolution failure. */
  resolution_errors: number;
  /** GBRA-574: windows whose slot-tagging call failed; their facts were kept without slots (--force tags them again). */ slot_tagging_failed?: number;
  /** Managed brains: pages whose publication was accepted but is still pending (retried next run). */
  pages_pending?: number;
  /** Managed brains: pages whose extraction generation is blocked until the page changes (no model call). */
  pages_blocked?: number;
  /** Pages with durable mid-page segment progress saved (#12034). */
  pages_partial?: number;
  /** Pages stopped mid-page by a budget or abort cap (#12034) or a failed section (`failed_section`, #11579); first 50. */
  budget_cut_pages?: BudgetCutPage[];
  /** Pages the run listed more than once and extracted once (#6500). */
  pages_skipped_duplicate_listing?: number;
  /** PR 4 (Wave B incremental derivation, transcripts): pages held because no format is detected over them yet some format parses a message. */
  pages_detection_ambiguous?: number;
  /** PR 4 (Wave B incremental derivation, transcripts): --grammar --dry-run, what a run under the chosen format would extract and collect. */
  grammar_previews?: GrammarPreview[];
  /** GST-5464 (B1): OpenClaw cron day pages skipped non-durably by facts.extract_cron_jobs policy. */
  pages_skipped_cron_policy?: number;
  /** #13603: pages that match `dream.synthesize.exclude_patterns`, skipped non-durably. */
  pages_skipped_excluded?: number;
  /** GST-5464: windows skipped before LLM extraction because every turn projected to agent noise. */
  windows_noise_skipped?: number;
  windows_would_noise_skip?: number; shadow_stripped_bytes?: number;
  budget_exhausted?: boolean;
  budget_reason?: BudgetReason;
  budget_model?: string;
  /** no_pricing halt: the lookup-and-register guidance (model, provider, kind, units, command, docs). */
  budget_pricing?: NoPricingGuidance;
  spent_usd?: number;
}
