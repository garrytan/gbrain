/**
 * src/core/cycle.ts — The brain maintenance cycle primitive.
 *
 * Composes lint, backlinks, sync, extract, embed, and orphans into
 * one honest unit of work. Called from:
 *   - `gbrain dream` (CLI alias; one-shot cron-triggered cycle)
 *   - `gbrain autopilot` (daemon; scheduled on an interval)
 *   - Minions `autopilot-cycle` handler (durable queue; retry + observability)
 *
 * All three converge on runCycle() so there's one source of truth for
 * what "overnight maintenance" means.
 *
 * PHASE ORDER (semantically driven — fix files first, then index):
 *
 *   ┌───────────────────────────────────────────────────────────┐
 *   │ Phase 1: lint --fix         (filesystem writes, no DB)    │
 *   │ Phase 2: backlinks --fix    (filesystem writes, no DB)    │
 *   │ Phase 3: sync               (DB picks up phases 1+2)      │
 *   │ Phase 4: synthesize         (v0.23: transcripts → pages)  │
 *   │ Phase 5: extract            (DB picks up links from sync  │
 *   │                              + synthesize)                │
 *   │ Phase 6: patterns           (v0.23: cross-session themes; │
 *   │                              MUST be after extract so     │
 *   │                              graph state is fresh)        │
 *   │ Phase 7: recompute_emotional_weight (v0.29: DB writes)    │
 *   │ Phase 8: embed --stale      (DB writes)                   │
 *   │ Phase 9: orphans            (DB read, report only)        │
 *   └───────────────────────────────────────────────────────────┘
 *
 * COORDINATION:
 *
 * Postgres: a row in gbrain_cycle_locks with a TTL (30 min). Refreshed
 * between phases via yieldBetweenPhases. Works through PgBouncer
 * transaction pooling (session-scoped pg_try_advisory_lock does not).
 *
 * PGLite / engine=null: a file lock at ~/.gbrain/cycle.lock holding
 * the PID + mtime. Same 30-min TTL semantics.
 *
 * LOCK-SKIP:
 *
 * Filesystem-only or read-only phase selections (lint, backlinks,
 * orphans) skip the lock. Only DB-write phases (sync, extract, embed)
 * trigger lock acquisition.
 */

import { withAdmissionOrigin } from './persistence/admission-origin.ts';
import { existsSync, readFileSync, writeFileSync, unlinkSync, mkdirSync, statSync, realpathSync } from 'fs';
import { isAbsolute, join } from 'path';
import { randomUUID } from 'node:crypto';
import { gbrainPath, loadConfig } from './config.ts';
import type { BrainEngine } from './engine.ts'; import { isReadOnlyEngine } from './read-only-state.ts';
import { createProgress, type ProgressReporter } from './progress.ts'; import { cycleSyncProgress } from './cycle/sync-progress.ts';
import { getCliOptions, cliOptsToProgressOptions } from './cli-options.ts';
import { tryAcquireDbLock, reapDeadHolderLocks, inspectLock, LockStolenError, type DbLockHandle } from './db-lock.ts';
import { timeContainedPhase } from './cycle/phase-containment.ts';
import { isManagedBrain } from './cycle/phase-table.ts';
import { packGateSkip, resolvePackPhaseGate } from './cycle/pack-phase-gate.ts';
import { managedPullWarning, type UpstreamRefresh } from './sync-upstream.ts';
import { assertValidSourceId } from './source-id.ts'; import { isSyncDisabledConfig } from './sync-policy.ts';
import { PHASE_SCOPE, SOURCE_FRESHNESS_PHASES, type PhaseScope } from './cycle/phase-scope.ts';
import { acquireLeaseSet, maintenanceLockBusySkip, MAINTENANCE_LEASE_ID } from './cycle/lock-set.ts';
import { assertEmbedNotStalled } from './embed-stall.ts'; import { embedBackfillFix } from './embed-consent.ts';
import { anyAbortSignal } from './abort-signals.ts'; import { urlClonePullBlock, urlClonePullBlockSummary } from './url-clone.ts';
import { maybeRefreshPlannerStats } from './planner-stats.ts'; import { listSourceChangedPages, sourceCycleWindowStamp, unionSlugSets, type SourceCycleWindow } from './cycle/source-window.ts';

export { PHASE_SCOPE, SOURCE_FRESHNESS_PHASES, type PhaseScope } from './cycle/phase-scope.ts';
export { anyAbortSignal } from './abort-signals.ts';

// ─── Types ─────────────────────────────────────────────────────────

export type CyclePhase =
  | 'lint' | 'backlinks' | 'sync' | 'synthesize' | 'extract' | 'extract_facts'
  | 'fence_repair' // #6188: repairs held and stored malformed facts/takes fences (global maintenance lane)
  | 'content_repair' // #6377: the rest of the content-repair lane (slug conflicts and later kinds), right after fence_repair
  | 'unindexed_files' // #6865: committed files with no page and no hold, scheduled for a re-screen on the next sync
  | 'resolve_symbol_edges'
  | 'patterns' | 'recompute_emotional_weight' | 'consolidate'
  // v0.36.1.0 Hindsight calibration wave:
  //  - propose_takes: LLM scans markdown prose, proposes gradeable claims
  //    to a review queue. User accepts/rejects via `gbrain takes propose`.
  //  - grade_takes: walks unresolved takes, retrieves evidence, asks a
  //    judge model to verdict them. Auto-resolve OFF by default (D17).
  //  - calibration_profile: aggregates the resolved subset into 2-4
  //    narrative pattern statements + active bias tags. Voice-gated.
  | 'propose_takes' | 'grade_takes' | 'calibration_profile'
  | 'edge_contradictions' // temporal typed edges: LLM flags conflicts, date math closes
  | 'claim_conflicts' // GBRA-216: keyless typed-claim conflicts filed as decide_proposals (default propose)
  | 'synthesize_people' // #9906: optional model labels for people candidates (default off; cycle.synthesize_people.enabled)
  // #2653 — drift detection (default OFF; dream.drift.enabled). LLM-judges
  // soft-band takes against recent timeline evidence; report-only in v1
  // (writes reports/drift-<date>; auto_update mutates nothing).
  | 'drift'
  | 'standing_questions' // C4 pinned questions (src/core/questions/phase.ts)
  // #5876 — Life Chronicle events from meeting/conversation/calendar pages (default ON).
  | 'chronicle'
  // Lane D — runs queued facts-absorb jobs on PGLite (no job worker there); bounded per run and per day.
  | 'facts_drain'
  | 'embed' | 'orphans' | 'purge'
  // Nightly learning: records what this cycle learned in the learning_items ledger (src/core/learning/derive.ts).
  | 'learning_derive'
  // GBRA-438: bookkeeping GC split out of purge (retention-bound rows and files, never a page).
  | 'bookkeeping_gc'
  // v0.39 T12: schema-suggest passive trigger (D3 + D4 plan-eng-review).
  // Wraps runSuggest() — same library the CLI verb + EIIRP call.
  | 'schema-suggest'
  // v0.41 T9 lens packs:
  //  - extract_atoms: per-source Haiku extraction of atoms from
  //    transcripts/articles/meetings into atom-typed pages. Gated on the
  //    active pack's `phases:` declaration (gbrain-creator or gbrain-
  //    everything declare this); other packs are no-op.
  //  - synthesize_concepts: global aggregation of atoms into tier-promoted
  //    concept pages via dedup → tier → Sonnet T1/T2 voice-gated narratives.
  //    Same pack-gate model.
  | 'extract_atoms' | 'synthesize_concepts'
  // v0.41.11.0 — opt-in (default OFF) bulk fact extraction for long-form
  // conversation pages. The outer scheduler uses PHASE_SCOPE, while this
  // legacy phase wrapper also performs its own multi-source iteration.
  // Wraps the inner per-source loop in ONE
  // brain-wide BudgetTracker and passes it through opts.budgetTracker
  // so the core's auto-wrap doesn't REPLACE it.
  | 'conversation_facts_backfill'
  // v0.41.39 (#1700) — opt-in (default OFF) trickle that develops a few thin
  // (stub) pages per source per tick via brain-internal grounded synthesis.
  // Same brain-wide BudgetTracker + walltime-cap shape as
  // conversation_facts_backfill; the phase wrapper does its own per-source loop.
  | 'enrich_thin'
  // v0.41.20.0 — SkillOpt-paper-grounded self-evolving skills. Default OFF;
  // walks skills with stale skillopt-benchmark.jsonl AND last_run_at >7d.
  // Per-skill cost cap $0.50; brain-wide cap $2.00. Bundled-skill safety
  // (D16): never auto-mutates bundled skills — emits proposed.md instead
  // for user review.
  | 'skillopt';

export const ALL_PHASES: CyclePhase[] = [
  'lint',
  'backlinks',
  'sync',
  // #6188: right after sync, so a fence the sync just held is repaired before extract and extract_facts read the page.
  'fence_repair',
  // #6377: the other content-repair kinds (src/core/repair/content-lane.ts) right after it, same reason.
  'content_repair',
  // #6865: after the repair lane, so its holds are settled; schedules unindexed files for the next sync.
  'unindexed_files',
  'synthesize',
  'extract',
  // v0.32.2 — reconcile DB facts index from the `## Facts` fence on
  // every affected entity page. Runs AFTER extract (link/timeline
  // materialization) and BEFORE patterns (which reads graph state).
  // The empty-fence guard refuses to run if pre-v51 legacy facts are
  // pending the v0_32_2 backfill (Codex R2-#7).
  'extract_facts',
  // v0.41 T9 — atom extraction (per-source, pack-gated). Runs AFTER
  // extract_facts so the Haiku 3-check has fresh fact context, BEFORE
  // resolve_symbol_edges so new atom pages don't interrupt the symbol
  // resolution sweep mid-flight. Pack-gate via active pack's `phases:`
  // declaration (gbrain-creator + gbrain-everything declare; others skip).
  'extract_atoms',
  // v0.33.3 W0c — within-file two-pass symbol resolution. Runs AFTER
  // extract + extract_facts so any code edges sync emitted (still bare-token)
  // get resolved into {resolved_chunk_id: N} / {ambiguous: true,
  // candidates: [...]} edge_metadata entries before downstream phases read
  // the graph. Quick-cycle compatible: each invocation walks at most
  // BATCH_SIZE*10 chunks where edges_backfilled_at IS NULL or stale.
  'resolve_symbol_edges',
  'patterns',
  // v0.41 T9 — concept synthesis (global, pack-gated). Runs AFTER patterns
  // so the cluster pass sees fresh cross-session themes. Same pack-gate
  // model as extract_atoms.
  'synthesize_concepts',
  // v0.29 — runs AFTER extract + synthesize so it sees the union of
  // sync-touched + synthesize-written pages with fresh tag + take state.
  'recompute_emotional_weight',
  // v0.31: cluster unconsolidated facts per (source_id, entity_slug);
  // Sonnet-synthesize one take per cluster; INSERT into takes(kind='fact');
  // mark facts consolidated_at + consolidated_into. Never DELETE — facts
  // stay as audit trail. Placed AFTER patterns (graph-fresh) and BEFORE
  // embed (so the new takes get embedded same-cycle).
  'consolidate',
  // v0.36.1.0 Hindsight calibration wave. Ordering rationale:
  //   - propose_takes AFTER consolidate so the proposal LLM sees the
  //     freshly-consolidated takes when deciding what's NOT yet captured
  //     (F2 fence-dedup).
  //   - grade_takes AFTER propose so newly-accepted proposals from the
  //     queue are eligible for grading on the next cycle (manual accept
  //     can land between cycle runs; auto-accept is intentionally NOT a
  //     thing — user always reviews).
  //   - calibration_profile AFTER grade so the profile reads fresh
  //     resolutions. Voice-gated narrative; cheap (Haiku judge).
  // Budget caps live in src/core/cycle/budget-meter.ts via BaseCyclePhase.
  'propose_takes',
  'grade_takes',
  'calibration_profile',
  'edge_contradictions', // temporal typed edges; after extract so it judges fresh relationship state
  'claim_conflicts', // GBRA-216: keyless typed-claim conflicts; after extract_facts so it reads fresh fence claims
  'synthesize_people', // #9906: labels people candidates (default off); after extract_facts so it reads fresh chat facts
  // #2653 — drift detection. Default OFF (dream.drift.enabled). Runs AFTER
  // the calibration trio (fresh take resolutions) and BEFORE embed so the
  // drift report page gets embedded same-cycle. Report-only in v1.
  'drift',
  'standing_questions', // C4 pinned questions (global); BEFORE embed so question pages embed same-cycle.
  // #5876 — Life Chronicle events (global). BEFORE embed so event pages embed same-cycle.
  'chronicle',
  // Lane D — automatic facts drain (PGLite). BEFORE embed so new facts embed same-cycle.
  'facts_drain',
  // v0.41.11.0 — opt-in conversation-facts backfill. Default OFF; reads
  // cycle.conversation_facts_backfill.enabled gate inside the wrapper.
  // Ordered AFTER calibration_profile (matches the runCycle dispatch
  // block placement, which runs between the calibration trio and embed),
  // and BEFORE embed so newly-inserted facts get embedded same-cycle.
  'conversation_facts_backfill',
  // v0.41.39 (#1700) — develop thin stub pages. After
  // conversation_facts_backfill, BEFORE embed so enriched bodies get
  // chunked + embedded in the same cycle.
  'enrich_thin',
  // v0.41.20.0 SkillOpt — self-evolving skills phase. Dispatch order
  // places it AFTER the main graph-mutating cluster (extract, patterns,
  // consolidate, calibration, conversation-facts) so any skill that
  // depends on cross-session themes gets optimized against the freshest
  // state — strictly fresher than "right after patterns" since downstream
  // phases also mutate state the optimizer reads. Default OFF; opt-in via
  // `gbrain config set cycle.skillopt.enabled true`. Bundled-skill safety
  // (D16): never auto-mutates bundled skills. Position MUST match the
  // dispatch block in runCycle (see line ~1912) — pinned by the
  // `report.phases.map(p => p.phase)).toEqual(ALL_PHASES)` assertion in
  // test/core/cycle.serial.test.ts.
  'skillopt',
  'embed',
  'orphans',
  // v0.39 T12: passive schema-suggest. Runs LATE so post-sync brain state
  // is settled; thin wrapper around runSuggest() library. Cheap (heuristic
  // by default; LLM only when chat provider configured).
  'schema-suggest',
  'learning_derive', // nightly learning: after every producer, before purge, so each target still exists
  // v0.26.5: hard-deletes soft-deleted pages and expired archived sources past
  // the 72h recovery window. Runs last so the rest of the cycle sees the
  // recoverable set; the purge then drops what's expired.
  'purge',
  // GBRA-438: the bookkeeping GC that used to ride inside purge, as its own
  // step so unattended upkeep can run it without the page purge.
  'bookkeeping_gc',
];

/**
 * #2194 fix #3 / #2227 bug #3 — the cycle split.
 *
 * Per-source autopilot cycles enqueue ONLY the deterministic freshness subset
 * (SOURCE_FRESHNESS_PHASES); the autopilot-cycle handler normalizes queued
 * per-source payloads down to that subset so legacy payloads can't re-run
 * heavier work N-way. Mixed phases read brain-wide inputs and therefore
 * cannot safely fan out by source: synthesize reads the global transcript
 * corpus, and patterns reads cross-source reflections. They join the
 * brain-wide phases in the single maintenance job instead of being repeated
 * into every source. SOURCE_BACKGROUND_PHASES have no automatic lane on
 * multi-source brains yet — they run on explicit invocation
 * (`gbrain dream --source X --phase extract_atoms`) until the background
 * lane lands (see TODOS).
 *
 * SOURCE_PHASES ∪ MIXED_PHASES ∪ GLOBAL_PHASES == ALL_PHASES, with no overlap.
 * MAINTENANCE_PHASES is MIXED ∪ GLOBAL in original cycle order.
 */
export const SOURCE_PHASES: CyclePhase[] = ALL_PHASES.filter((p) => PHASE_SCOPE[p] === 'source');
export const MIXED_PHASES: CyclePhase[] = ALL_PHASES.filter((p) => PHASE_SCOPE[p] === 'mixed');
export const GLOBAL_PHASES: CyclePhase[] = ALL_PHASES.filter((p) => PHASE_SCOPE[p] === 'global');
export const MAINTENANCE_PHASES: CyclePhase[] = ALL_PHASES.filter((p) => PHASE_SCOPE[p] !== 'source');

/** LLM-backed or unbounded source work that cannot hold freshness hostage. */
export const SOURCE_BACKGROUND_PHASES: CyclePhase[] = SOURCE_PHASES.filter(
  (phase) => !SOURCE_FRESHNESS_PHASES.includes(phase),
);

/**
 * Resolve the effective phase list for one cycle invocation.
 *
 * An IMPLICIT cycle for a named non-default source runs the deterministic
 * freshness phases only. This is the normal `dream --source X` path used by
 * the freshness keeper: it must be able to finish and stamp source freshness
 * without first draining LLM-backed maintenance work.
 *
 * EXPLICIT phase lists are honored verbatim. `dream --source X --phase
 * synthesize` (and `--input <file>`, which implies synthesize) is a single
 * deliberate operator action, not the N-way fanout duplication this boundary
 * exists to prevent — the caller that looped `dream --source <id>` over every
 * source with no phase flag hits the implicit branch above. Machine callers
 * that enqueue per-source phase lists are normalized at the queue boundary
 * instead (the `autopilot-cycle` handler intersects queued per-source
 * payloads with SOURCE_FRESHNESS_PHASES), so a queued legacy payload cannot
 * re-run mixed or background work once per source while human intent stays
 * authoritative.
 *
 * The canonical `default` cycle remains a place where a full implicit
 * cycle (including mixed phases) is valid; full implicit NON-default source
 * cycles are caller opt-in via `fullImplicitSourceCycle` (#4700 — bare
 * `gbrain dream` targeting the brain's default-like source).
 */
export function resolveCyclePhases(
  requested: CyclePhase[] | undefined,
  sourceId: string | undefined,
  fullImplicitSourceCycle = false,
): CyclePhase[] {
  if (!sourceId || sourceId === 'default') return requested ?? ALL_PHASES;
  if (requested === undefined) return fullImplicitSourceCycle ? ALL_PHASES : SOURCE_FRESHNESS_PHASES;
  return requested;
}

/**
 * Queue-boundary normalization for PER-SOURCE cycle job payloads (#4250).
 *
 * Queued phase lists are machine-authored (autopilot fanout, legacy replays),
 * not operator intent. Pre-v0.46.20 fanout payloads carried the old
 * NON_GLOBAL set — mixed + background work that must not re-run once per
 * source when a legacy job drains after upgrade. Intersecting with
 * SOURCE_FRESHNESS_PHASES is a fixed point for current fanout payloads and a
 * safe downgrade for legacy ones. Operator intent goes through the CLI
 * (`gbrain dream --source X --phase …`), which resolveCyclePhases honors
 * verbatim — this normalization is for the queue handler only.
 *
 * No-source or no-phases payloads pass through untouched. Callers must treat
 * a returned EMPTY phases array as an explicit no-op, never as an implicit
 * run (omitting `phases` from CycleOpts would silently convert an
 * all-rejected payload into a freshness cycle).
 */
export function normalizeQueuedSourcePhases(
  requested: CyclePhase[] | undefined,
  sourceId: string | undefined,
): { phases: CyclePhase[] | undefined; rejected: CyclePhase[] } {
  if (!sourceId || requested === undefined) return { phases: requested, rejected: [] };
  const freshness = new Set<CyclePhase>(SOURCE_FRESHNESS_PHASES);
  return {
    phases: requested.filter((p) => freshness.has(p)),
    rejected: requested.filter((p) => !freshness.has(p)),
  };
}

/** Config key holding the ISO timestamp of the last successful global-maintenance run. */
export const LAST_GLOBAL_AT_KEY = 'autopilot.last_global_at';

/**
 * Phases that mutate state (filesystem or DB) and therefore should
 * coordinate via the cycle lock. Only orphans is truly read-only
 * and skips the lock. patterns mutates DB (writes pattern pages) so
 * it acquires the lock; synthesize too. v0.26.5 adds purge (DELETE-cascade
 * across pages and sources). v0.31 adds consolidate (writes takes rows
 * + facts UPDATEs).
 */
const NEEDS_LOCK_PHASES: ReadonlySet<CyclePhase> = new Set([
  'lint',
  'backlinks',
  'sync',
  'fence_repair', // #6188: writes repaired fences through coordinated writes
  'content_repair', // #6377: writes content repairs through the same coordinated file-repair path
  'unindexed_files', // #6865: writes the re-screen schedule and its stored result
  'synthesize',
  'extract',
  // v0.32.2 — wipes + re-inserts facts per affected page.
  'extract_facts',
  // v0.33.3 W0c — writes code_edges_symbol.edge_metadata + content_chunks.edges_backfilled_at.
  'resolve_symbol_edges',
  'patterns',
  // v0.29 — writes pages.emotional_weight column.
  'recompute_emotional_weight',
  'consolidate',
  // v0.36.1.0 — propose_takes / grade_takes / calibration_profile all
  // mutate DB state (take_proposals, take_grade_cache, calibration_profiles)
  // so they coordinate via the cycle lock.
  'propose_takes',
  'grade_takes',
  'calibration_profile',
  // #2653 — writes the reports/drift-<date> page.
  'drift',
  'standing_questions', // C4: writes pinned answers and question pages.
  'edge_contradictions', // writes proposals and (apply mode) closure lines
  'claim_conflicts', // writes decide_proposals rows
  'synthesize_people', // #9906: writes people_candidate_labels rows
  // #5876 — writes event pages, projections and the chronicle ledger.
  'chronicle',
  // Lane D — writes facts (fence + index) through facts-absorb jobs.
  'facts_drain',
  // v0.41 T9 — extract_atoms writes atom-typed pages via put_page;
  // synthesize_concepts writes concept-typed pages + tier updates. Both
  // mutate DB state and need the lock.
  'extract_atoms',
  'synthesize_concepts',
  // v0.41.11.0 — inserts facts + writes terminal audit rows; needs lock.
  'conversation_facts_backfill',
  // v0.41.39 (#1700) — writes pages via put_page (per-page advisory-locked
  // internally too); coordinate via the cycle lock like the other writers.
  'enrich_thin',
  // v0.41.20.0 SkillOpt — writes SKILL.md + skillopt/ artifacts; needs lock.
  // Per-skill lock (D14) is acquired inside runSkillOpt; this NEEDS_LOCK
  // entry covers the cycle-level coordination.
  'skillopt',
  'embed',
  'learning_derive', // writes learning_items pointer rows
  'purge',
  'bookkeeping_gc',
]);

export type PhaseStatus = 'ok' | 'warn' | 'fail' | 'skipped';

export interface PhaseError {
  /** Error class for machine branching — e.g., 'DatabaseConnection', 'Timeout', 'LLMError', 'FilesystemError', 'InternalError'. */
  class: string;
  /** System error code or short identifier, e.g., 'ECONNREFUSED', 'ETIMEDOUT', 'UNKNOWN'. */
  code: string;
  /** Human-readable single-line message. */
  message: string;
  /** Optional suggestion of what to try next. */
  hint?: string;
  /** Optional link to a troubleshooting doc. */
  docs_url?: string;
}

export interface PhaseResult {
  phase: CyclePhase;
  status: PhaseStatus;
  duration_ms: number;
  summary: string;
  details: Record<string, unknown>;
  error?: PhaseError;
  code?: string; // agent contract v1: canonical registry code for `error` (sibling, additive)
  fix?: import('./agent-output.ts').RenderedAction; // agent contract v1: the next step for `error`
}

export type CycleStatus = 'ok' | 'clean' | 'partial' | 'skipped' | 'failed';

export interface CycleReport {
  /** Additive schema. Bumped on breaking changes. */
  schema_version: '1';
  timestamp: string;
  duration_ms: number;
  /**
   * Overall status derived from phase results:
   *   - 'clean'   : ran successfully, zero fixes/writes across every phase
   *   - 'ok'      : ran successfully, some work was done
   *   - 'partial' : at least one phase warned or failed, others ran
   *   - 'skipped' : cycle did not run (lock held by another holder)
   *   - 'failed'  : lock acquired but all attempted phases failed
   */
  status: CycleStatus;
  /** Present when status = 'skipped'. E.g., 'cycle_already_running' or 'no_database'. Also 'aborted' when the cycle was cancelled mid-flight (#1972), or 'stamp_write_failed' (#3504), or 'storage_manifest_source' when the cycle's source is the storage shelf (GST-1943). */
  reason?: string;
  /** `cycle_already_running` on the DB lock: who holds it and for how long (best effort). */
  lock_holder?: { id: string; holder_pid: number; holder_host: string; age_ms: number };
  /**
   * #3504: the cycle ran, but persisting `last_source_cycle_at` /
   * `last_full_cycle_at` threw. Set ONLY on a real write error — never for a
   * pack that merely omits optional phases (those come back 'skipped' and
   * `deriveStatus` correctly ignores them).
   *
   * When present, `status` is degraded away from success, because a cycle that
   * cannot record that it finished is not a cycle that finished as far as every
   * downstream freshness reader is concerned. Before this existed the failure
   * was a `console.warn` only: `dream --json` reported `status: 'ok'`, doctor
   * separately reported `cycle_freshness` stale, and nothing connected the two,
   * so re-running (the advice doctor gives) could never fix it.
   */
  stamp_write_failed?: { source_id: string; error: string };
  /**
   * #1972: dead-holder sync/cycle locks the cycle-start reaper cleared this
   * run (count + lock ids). Omitted when nothing was reaped or no engine.
   */
  reaped_dead_holder_locks?: { reaped: number; reapedIds: string[] };
  brain_dir: string | null;
  phases: PhaseResult[];
  totals: {
    lint_fixes: number;
    backlinks_added: number;
    pages_synced: number;
    pages_extracted: number;
    pages_embedded: number;
    orphans_found: number;
    /** v0.23: number of transcripts the synthesize phase processed (judged + dispatched). */
    transcripts_processed: number;
    /** v0.23: number of new reflection/original/people pages written by synthesize. */
    synth_pages_written: number;
    /** v0.23: number of pattern pages written/updated by patterns phase. */
    patterns_written: number;
    /** v0.29: number of pages whose emotional_weight was (re)computed. */
    pages_emotional_weight_recomputed: number;
    /** v0.34: number of code edges resolved (1 candidate) by the resolve_symbol_edges phase. */
    edges_resolved: number;
    /** v0.34: number of code edges marked ambiguous (2+ candidates) by the resolve_symbol_edges phase. */
    edges_ambiguous: number;
    /** v0.26.5: number of source rows hard-deleted by the purge phase. */
    purged_sources_count: number;
    /** v0.26.5: number of page rows hard-deleted by the purge phase. */
    purged_pages_count: number;
    /** v0.31: number of facts promoted to takes by the consolidate phase. */
    facts_consolidated: number;
    /** v0.31: number of new takes created by the consolidate phase. */
    consolidate_takes_written: number;
    /**
     * v0.35.5: number of phantom unprefixed entity pages (e.g. `alice.md`)
     * redirected to their canonical prefixed slugs (`people/alice-example`)
     * by the phantom-redirect pre-pass inside `extract_facts`. Capped per
     * cycle by `GBRAIN_PHANTOM_REDIRECT_LIMIT` (default 50).
     */
    phantoms_redirected: number;
    /**
     * v0.35.5: number of phantom pages skipped because their canonical
     * resolved to multiple candidates. Operator must triage manually via
     * the `~/.gbrain/audit/phantoms-YYYY-Www.jsonl` audit log.
     */
    phantoms_ambiguous: number;
    /**
     * v0.35.5: number of phantom pages skipped because the disk fence and
     * DB body disagreed on the parsed fact row set, OR because the redirect
     * commit phase failed mid-way and surfaces as drift on retry. Audit log
     * records the specific reason.
     */
    phantoms_skipped_drift: number;
  };
  /** #6696 (A4): `write_capacity_low` / `write_capacity_backpressure` when a cumulative write cap needs attention (every cycle, unthrottled). */
  notices?: import('./agent-output.ts').Notice[];
}

export interface CycleOpts {
  /** If true, no writes to filesystem or DB. All phases honor this. */
  dryRun?: boolean;
  /**
   * #6023: caller trust for the consolidate dry-run preview. Only the local
   * CLI (`remote: false`) sees private fact text in `details.clusters`;
   * minion handlers and anything else leave it unset (fail-closed).
   */
  remote?: boolean;
  /** Defaults to ALL_PHASES. Pass a subset for --phase lint etc. */
  phases?: CyclePhase[];
  /**
   * Brain directory (git repo). Required for filesystem phases (lint,
   * backlinks, sync, and checkout-backed synthesize/patterns). `null` when
   * the brain has no on-disk checkout — filesystem phases skip with reason
   * `no_brain_dir` while DB-only phases (including DB-only patterns) still run.
   */
  brainDir: string | null;
  /** Whether sync should run `git pull`. Default false (cron-safe). */
  pull?: boolean;
  /**
   * Called between phases AND before runCycle returns. Awaited even
   * after phase failure. Hook exceptions are logged, never fatal.
   * Minions handlers pass a function that yields + renews the job lock
   * + refreshes the cycle-lock-table TTL.
   */
  yieldBetweenPhases?: () => Promise<void>;
  /** #7241: awaited as each selected phase starts its work (index and count within this cycle's selection); errors are logged, never fatal. */
  onPhaseStart?: (phase: CyclePhase, index: number, count: number) => Promise<void> | void;
  /**
   * Generic in-phase keepalive (v0.23). Long-running phases (synthesize
   * waiting on a fan-out aggregator, patterns rolling up reflections)
   * call this periodically while idle to renew the cycle-lock TTL and
   * the Minions worker job lock. Mirrors `yieldBetweenPhases` shape;
   * passing the same function for both is the common case.
   */
  yieldDuringPhase?: () => Promise<void>;
  /**
   * Synthesize phase scope overrides (v0.23). Forwarded to runPhaseSynthesize.
   * - `synthInputFile`: ad-hoc transcript path (`gbrain dream --input <file>`).
   * - `synthDate` / `synthFrom` / `synthTo`: date filters for corpus scan.
   * Mutually exclusive with each other in CLI parsing; runner trusts the
   * caller (CLI wrapper validates).
   */
  synthInputFile?: string;
  synthDate?: string;
  synthFrom?: string;
  synthTo?: string;
  /**
   * v0.23.2: explicit opt-in to disable the synthesize self-consumption guard.
   * Wired from `gbrain dream --unsafe-bypass-dream-guard`. Never auto-applied
   * for `--input` because that would let any caller silently re-trigger the
   * loop bug (codex finding #3).
   */
  synthBypassDreamGuard?: boolean;
  /**
   * Force the orphans phase to scan brain-wide even when `brainDir` resolves to
   * a source. Used by autopilot global maintenance, whose phase set is
   * intentionally brain-wide.
   */
  forceGlobalOrphans?: boolean;
  /**
   * AbortSignal from the Minions worker (v0.22.1, #403). When aborted
   * (timeout, cancel, lock-loss), runCycle bails between phases and
   * returns a 'failed' report instead of running the next phase. Without
   * this, a timed-out autopilot-cycle handler ignores the abort and runs
   * until the worker wedges (the 98-waiting-0-active incident on 2026-04-24).
   */
  signal?: AbortSignal;
  /**
   * v0.38: source-scope the cycle lock. When set, the cycle acquires
   * `gbrain-cycle:<source_id>` instead of the legacy global `gbrain-cycle`,
   * so two cycles for different sources can run concurrently on Postgres.
   * When unset, the legacy global lock is used (back-compat for autopilot
   * + every existing caller).
   *
   * **Note for follow-up waves:** this only scopes the LOCK. Several
   * cycle phases (`embed`, `purge`, `resolve_symbol_edges`, `grade_takes`,
   * `calibration_profile`) still operate brain-wide regardless of sourceId
   * — see the `PHASE_SCOPE` taxonomy. `orphans` uses the resolved source
   * for its candidate set when one exists, but it remains in the serialized
   * global lane for autopilot scheduling. Per-source cycle locks let two
   * cycles RUN, but the global-scoped phases inside each will still touch
   * the same rows. Genuine per-source fan-out requires the deferred TODOs
   * in the plan.
   *
   * Validated via `assertValidSourceId` in `cycleLockIdFor` (defense-in-depth).
   */
  sourceId?: string;
  /** #6803, #8573: a source cycle with no sync works on a bounded window of its pages changed after this (null: from its oldest page); see cycle/source-window.ts. */
  sourceChangedSince?: string | null;
  /**
   * #4700 — bare `gbrain dream` may opt the brain's default-like source
   * (sources.default / sole-non-default routing) into the full implicit
   * phase set instead of the freshness-only source cycle. Never set by the
   * autopilot fanout or explicit `--source <id>` runs.
   */
  fullImplicitSourceCycle?: boolean;
  /**
   * issue #2860 — one-shot per-invocation bypass of a phase's own
   * `dream.<phase>.enabled` / `cycle.<phase>.enabled` config gate. Wired
   * from `gbrain dream --phase <name> --once`.
   *
   * Deliberately typed as the SINGLE named `CyclePhase`, not a boolean —
   * each gated phase's dispatch block below only honors the override when
   * `onceForPhase` matches ITS OWN phase name, so the bypass can never leak
   * to a different phase even if a caller passes a wider `phases` array
   * than the CLI does (the CLI always restricts to `phases: [phase]`).
   *
   * Never reads or writes config — the phase still evaluates its config
   * gate every call; this only overrides the boolean OUTCOME for that one
   * call. Applies to: patterns, synthesize, conversation_facts_backfill,
   * enrich_thin, skillopt, lint, consolidate (the phases that gate on a `.enabled` config
   * key read inside the phase's own module). Does NOT apply to
   * extract_atoms / synthesize_concepts — those are pack-gated via
   * `packDeclaresPhase`, a different mechanism with its own existing
   * one-shot escape hatch (`--drain` for extract_atoms).
   */
  onceForPhase?: CyclePhase;
  /** #6297: the operator named the phases (`gbrain dream --phase`); patterns then skips its in-cycle cadence. */
  directPhases?: boolean;
  /**
   * Absolute wall-clock deadline (epoch ms) of the enclosing minion job,
   * from `MinionJobContext.deadlineAtMs` (the claim-time `timeout_at`
   * stamp). Phases that spawn bounded sub-work (patterns' subagent) clamp
   * their own timeouts to the REMAINING time so one phase's fixed
   * worst-case can't blow past the job budget and dead-letter the whole
   * cycle mid-phase (#2781). Unset for direct callers (`gbrain dream`) —
   * phases then use their configured timeouts unchanged.
   */
  deadlineAtMs?: number | null;
  /** Internal: minion job id that owns any phase-created private dream-inline queues. */
  privateQueueOwnerJobId?: number | null;
  /**
   * GBRA-438: which freshness stamps a successful source-scoped cycle writes.
   * `full` (the default, unchanged behaviour) writes `last_source_cycle_at`
   * and `last_full_cycle_at`; `source_only` writes the first; `none` writes
   * neither, so free unattended upkeep never reads as a cycle to doctor's
   * `cycle_freshness` or the autopilot fan-out gate.
   */
  stamp?: 'full' | 'source_only' | 'none';
  /**
   * GBRA-438: extract_facts writes new fact rows without calling the
   * embedding provider; their vectors wait for the stale-fact embed drain
   * (`gbrain embed --stale --facts`, or unattended upkeep's capped step).
   */
  deferFactEmbedding?: boolean;
}

// ─── Lock primitives ───────────────────────────────────────────────

/**
 * Default cycle lock ID, kept for back-compat: pre-v0.38 callers that
 * pass no `sourceId` continue to use this exact string. Autopilot's
 * existing dispatch + every existing minion job in flight at upgrade
 * time use this row in `gbrain_cycle_locks`.
 */
/**
 * #4062 review: wall-clock cap for the extract phase's IN-CYCLE stale drain.
 * Deliberately small — the drain is a backlog nibbler that must not starve
 * the phases behind it; the full STALE_TIME_BUDGET_MS (~30 min) belongs to
 * the explicit `gbrain extract --stale` command. A backlog bigger than one
 * cap's worth drains incrementally across cycles (staleRemaining reports it).
 */
export const CYCLE_STALE_DRAIN_BUDGET_MS = 3 * 60 * 1000;

const LEGACY_CYCLE_LOCK_ID = MAINTENANCE_LEASE_ID;
// v0.41.19.0 (T2 of ops-fix-wave): dropped from 30 min to 5 min so a
// crashed cycle releases the lock within 5 min instead of holding it for
// the full 30-min TTL. Wired with active in-phase refresh via
// `buildYieldDuringPhase` (T3) — the closure passed to long phases as
// `yieldDuringPhase` calls `lock.refresh()` every 30s, so a healthy
// long-running cycle keeps the TTL alive while the shorter window
// shrinks crash recovery 6×.
const LOCK_TTL_MS = 5 * 60 * 1000;        // 5 minutes (was 30)
export const LOCK_TTL_MINUTES = 5;        // was 30; db-lock.ts takes minutes (exported: doctor/retriage liveness grace derives from it)
// Lazy: GBRAIN_HOME may be set after module load; resolve at call time.
const getLockFilePathDefault = () => gbrainPath('cycle.lock');

export interface LockHandle {
  release: () => Promise<void>;
  /**
   * W0 fix-wave: returns true while this holder still owns the lock. The
   * DB-backed handle runs a fenced UPDATE (db-lock.ts, D5.10) and returns
   * false after a steal; the file-lock handle rewrites its file and always
   * returns true (single-host, pid-checked at acquire). Callers that ignore
   * the boolean keep their old behavior.
   */
  refresh: () => Promise<boolean>;
}

/**
 * Compute the cycle lock ID for a given source.
 *
 * - `undefined` returns the legacy `'gbrain-cycle'` ID, preserving
 *   back-compat for every existing caller (autopilot, `gbrain dream`
 *   without `--source`, the no-DB file-lock path).
 * - Any string is validated via `assertValidSourceId` first (codex r2 P1-B
 *   defense-in-depth: `CycleOpts.sourceId` is a new direct API surface
 *   that becomes part of a DB lock ID AND, on PGLite, a filesystem path
 *   component; callers cannot be trusted to pre-validate).
 * - Valid IDs return `'gbrain-cycle:<source_id>'` so per-source cycles
 *   acquire distinct rows in `gbrain_cycle_locks` and don't serialize
 *   through one global lock.
 *
 * @throws if `sourceId` is provided but invalid per `source-id.ts`.
 */
export function cycleLockIdFor(sourceId?: string): string {
  if (sourceId === undefined) return LEGACY_CYCLE_LOCK_ID;
  assertValidSourceId(sourceId);
  return `${LEGACY_CYCLE_LOCK_ID}:${sourceId}`;
}

/**
 * Non-throwing companion to `cycleLockIdFor`, for LOG LABELS only (the
 * LockStolenError messages + the steal abort log line in runCycle).
 *
 * runCycle needs the label on paths that never validate `opts.sourceId`:
 * lock-free phase selections acquire no lock at all (e.g.
 * `gbrain dream --phase orphans --source __all__` — the `__all__` sentinel
 * deliberately fails strict validation), and the engine-null file-lock path
 * never routes the sourceId through `acquireDbCycleLock`. Throwing there
 * would crash a run that never needed a lock id. NEVER use this for an
 * actual lock acquisition — `cycleLockIdFor`'s throw IS the defense there.
 */
function cycleLockIdLabelFor(sourceId?: string): string {
  try {
    return cycleLockIdFor(sourceId);
  } catch {
    return `${LEGACY_CYCLE_LOCK_ID}:${String(sourceId)}`;
  }
}

/**
 * Acquire the DB-backed cycle lock for a given source.
 *
 * Pre-v0.38 this file had its own copy of the UPSERT-with-TTL SQL for both
 * the postgres and pglite engines (`acquirePostgresLock` + `acquirePGLiteLock`).
 * That duplicated `src/core/db-lock.ts:tryAcquireDbLock` which was extracted
 * in v0.22.13. Codex eng-review caught the DRY violation. This is now a thin
 * adapter that:
 *   - calls `tryAcquireDbLock` with the per-source lock ID,
 *   - returns the existing `LockHandle` shape (decouples cycle.ts's internal
 *     handle type from db-lock.ts's `DbLockHandle` so refactors stay local).
 *
 * Deliberately uses `tryAcquireDbLock` and NOT `withRefreshingLock`:
 *   - `tryAcquireDbLock` returns `null` on busy lock → cycle returns
 *     `{status: 'skipped', reason: 'cycle_already_running'}` (existing
 *     contract — codex r2 P0-A regression guard).
 *   - `withRefreshingLock` THROWS on busy → would convert busy cycles into
 *     failures.
 *   - The auto-refresh timer in `withRefreshingLock` would also run
 *     `SELECT 1 + UPDATE` against the same engine while phases are
 *     executing (risky for PGLite's single connection — codex r2 P1-A)
 *     AND skip Minion job-lock renewal (codex r2 P0-B: yieldBetweenPhases
 *     handles BOTH DB lock refresh AND Minion job-lock renewal at phase
 *     boundaries; replacing it with a background timer drops the Minion
 *     side).
 */
async function acquireDbCycleLock(engine: BrainEngine, sourceId: string | undefined, phases: CyclePhase[]): Promise<{ lock: LockHandle; maintenanceBusy: boolean } | { lock: null; busyId: string }> {
  // #6242: a source-scoped cycle that selects brain-wide phases also tries the
  // shared lease; when another cycle holds it, it runs its source phases only.
  const shared = sourceId !== undefined && phases.some(needsMaintenanceLease) ? [LEGACY_CYCLE_LOCK_ID] : [];
  const acquire = async (id: string): Promise<LockHandle | null> => {
    const handle: DbLockHandle | null = await tryAcquireDbLock(engine, id, LOCK_TTL_MINUTES);
    return handle && { refresh: handle.refresh, release: handle.release };
  };
  const set = await acquireLeaseSet([cycleLockIdFor(sourceId)], acquire, shared);
  return set.status === 'busy' ? { lock: null, busyId: set.busyId } : { lock: set.lease, maintenanceBusy: set.busyOptional !== null };
}

/** Brain-wide (mixed or global) phases that write: they run only under the shared `gbrain-cycle` lease. */
function needsMaintenanceLease(phase: CyclePhase): boolean {
  return NEEDS_LOCK_PHASES.has(phase) && PHASE_SCOPE[phase] !== 'source';
}

/** #6242: the shared lease is busy — report each brain-wide phase skipped and return the source phases to run. */
async function skipBrainWidePhases(engine: BrainEngine, phases: CyclePhase[], results: PhaseResult[]): Promise<CyclePhase[]> {
  const holder = await inspectLock(engine, LEGACY_CYCLE_LOCK_ID).catch(() => null);
  results.push(...phases.filter(needsMaintenanceLease).map(p => maintenanceLockBusySkip(p, holder)));
  return phases.filter(p => !needsMaintenanceLease(p));
}

/**
 * Acquire the file-based cycle lock (used when engine === null).
 * Returns a LockHandle on success, or null if a live holder has it.
 *
 * The file contains `{pid}\n{iso-timestamp}`. Staleness = mtime older
 * than LOCK_TTL_MS OR the PID is no longer alive on this host.
 */
function acquireFileLock(lockPath = getLockFilePathDefault()): LockHandle | null {
  mkdirSync(join(lockPath, '..'), { recursive: true });
  const pid = process.pid;

  if (existsSync(lockPath)) {
    // Check TTL.
    try {
      const st = statSync(lockPath);
      const ageMs = Date.now() - st.mtimeMs;
      const existingContent = readFileSync(lockPath, 'utf-8').trim();
      const existingPid = parseInt(existingContent.split('\n')[0] || '0', 10);

      // PID liveness check (same host only). kill(pid, 0) distinguishes:
      //   - success         → process exists, caller can signal it
      //   - error ESRCH     → no such process (truly dead)
      //   - error EPERM     → process exists but caller can't signal it
      //                       (e.g., PID 1/init on unix) → still alive
      // Any error code OTHER than ESRCH means the PID is alive.
      let pidAlive = false;
      if (existingPid > 0 && existingPid !== pid) {
        try {
          process.kill(existingPid, 0);
          pidAlive = true;
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code;
          pidAlive = code !== 'ESRCH';
        }
      } else if (existingPid === pid) {
        // Our own stale lock (same pid, previous run) — treat as stale.
        pidAlive = false;
      }

      if (pidAlive && ageMs < LOCK_TTL_MS) {
        return null; // live holder
      }
      // Stale lock — fall through to overwrite.
    } catch {
      // Any read/stat error: treat as stale.
    }
  }

  writeFileSync(lockPath, `${pid}\n${new Date().toISOString()}\n`);

  return {
    refresh: async () => {
      try {
        writeFileSync(lockPath, `${pid}\n${new Date().toISOString()}\n`);
      } catch {
        /* non-fatal — a next-run stale check will notice */
      }
      return true;
    },
    release: async () => {
      try {
        const content = readFileSync(lockPath, 'utf-8').trim();
        const heldPid = parseInt(content.split('\n')[0] || '0', 10);
        if (heldPid === pid) unlinkSync(lockPath);
      } catch {
        /* already gone */
      }
    },
  };
}

/**
 * v0.41.19.0 (T3 of ops-fix-wave): build the closure that long phases
 * call to keep the cycle DB lock alive AND fire the existing cooperative
 * yield hook (Minion job-lock renewal in jobs.ts / autopilot.ts).
 *
 * Codex caught that the prior `yieldBetweenPhases` opt does NOT refresh
 * the cycle lock — it's just a `setImmediate()` from external callers,
 * and `lock.refresh()` was only ever called via the implicit final
 * `release()` path. Combined with the TTL drop 30→5min (T2), a long
 * phase like `extract_atoms` or `synthesize_concepts` would lose the
 * lock to a competing worker mid-phase.
 *
 * The returned closure does TWO things on each fire:
 *   1. `await lock.refresh()` to bump `ttl_expires_at` + `last_refreshed_at`
 *   2. `await outer()` to renew any external job-lock the caller threaded in
 *
 * Both are wrapped in try/catch — a refresh failure logs to stderr but
 * doesn't crash the phase (if the lock was truly stolen, we want this
 * run to wind down gracefully, not throw mid-LLM-call).
 *
 * Returns `undefined` when there's no lock AND no outer hook so phases
 * short-circuit via their `if (!opts.yieldDuringPhase) return;` guard.
 */
export function buildYieldDuringPhase(
  lock: LockHandle | null,
  outer?: () => Promise<void>,
  onStolen?: (err: LockStolenError) => void,
): (() => Promise<void>) | undefined {
  if (!lock && !outer) return undefined;
  return async () => {
    if (lock) {
      try {
        const stillOwned = await lock.refresh();
        if (stillOwned === false) {
          // W0 (D5.10/D5.11): the fenced refresh proved the lock is gone.
          // Don't throw mid-LLM-call — signal the cycle's steal controller
          // so the run stops at the next boundary / raced await instead of
          // compounding writes against a concurrent successor.
          console.error('[cycle] lock refresh matched 0 rows — lock stolen; signaling cycle abort');
          onStolen?.(new LockStolenError('cycle-lock'));
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Non-fatal: a TRANSIENT refresh error doesn't crash the phase (it
        // is not evidence of a steal; the TTL is the backstop and the next
        // tick retries).
        console.error(`[cycle] lock refresh failed (non-fatal): ${msg}`);
      }
    }
    if (outer) {
      try { await outer(); } catch { /* outer hook errors are not fatal */ }
    }
  };
}

/**
 * W0 fix-wave (Tier-1 #1 + D5.11): runCycle-owned serialized lock refresher.
 *
 * Production callers never set `CycleOpts.yieldDuringPhase`, so before this
 * timer the cycle lock was refreshed only by phases that happened to receive
 * a wrapped hook — with a 5-min TTL against 35-min subagent waits, the lock
 * was effectively NEVER refreshed in production (verified in the 2026-08-14
 * audit). This interval owns the CYCLE lock only; Minion job-lock renewal
 * stays on the yieldDuringPhase/yieldBetweenPhases hooks (the cycle.ts:618
 * decision — a background timer must not replace the phase-boundary hook).
 *
 * Serialized: at most one refresh in flight (a slow refresh never overlaps
 * the next tick). On a fenced refresh returning false, aborts `controller`
 * with a LockStolenError; a thrown (transient) refresh error is logged and
 * retried next tick — the TTL is the backstop.
 *
 * #4309: the tick also gates on `externalSignal` (the caller's abort, i.e.
 * runCycle's opts.signal). An externally-aborted run whose current phase
 * ignores the abort never reaches runCycle's finally, so without this gate
 * the leaked timer kept renewing the fenced lock forever and no successor
 * could ever take over. The once-listener stops the interval the moment the
 * external abort fires; stop() detaches it so the autopilot daemon's reused
 * shutdown signal doesn't accumulate one listener per tick.
 */
export function startCycleLockRefresher(
  lock: LockHandle,
  controller: AbortController,
  lockId: string,
  intervalMs: number = resolveCycleLockRefreshMs(),
  externalSignal?: AbortSignal,
): () => void {
  let inFlight = false;
  const timer = setInterval(() => {
    if (inFlight || controller.signal.aborted || externalSignal?.aborted) return;
    inFlight = true;
    void (async () => {
      try {
        const stillOwned = await lock.refresh();
        if (stillOwned === false && !controller.signal.aborted) {
          controller.abort(new LockStolenError(lockId));
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[cycle] background lock refresh failed (non-fatal, retrying next tick): ${msg}`);
      } finally {
        inFlight = false;
      }
    })();
  }, intervalMs);
  // Don't let the refresher pin the event loop open past real work.
  (timer as unknown as { unref?: () => void }).unref?.();
  let onExternalAbort: (() => void) | undefined;
  const stop = () => {
    clearInterval(timer);
    if (onExternalAbort && typeof externalSignal?.removeEventListener === 'function') {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      stop();
    } else if (typeof externalSignal.addEventListener === 'function') {
      onExternalAbort = stop;
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    // Signal-LIKE objects (the minion job's { aborted } shape) carry no
    // EventTarget surface — the per-tick `externalSignal.aborted` gate above
    // still stops refreshing within one interval, which is the #4309
    // guarantee; only the instant-stop listener is skipped.
  }
  return stop;
}

/** Refresh 6x per TTL window (~50s at the 5-min TTL), matching withRefreshingLock's cadence. */
const CYCLE_LOCK_REFRESH_INTERVAL_MS = Math.max(15_000, LOCK_TTL_MS / 6);

/**
 * GBRAIN_CYCLE_LOCK_REFRESH_MS: env-only escape hatch (incident tuning +
 * deterministic tests), same posture as the GBRAIN_SYNC_* knobs. Floor of
 * 10ms guards against a zero/NaN wedging the event loop.
 */
function resolveCycleLockRefreshMs(): number {
  const raw = process.env.GBRAIN_CYCLE_LOCK_REFRESH_MS;
  if (raw) {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 10) return n;
  }
  return CYCLE_LOCK_REFRESH_INTERVAL_MS;
}

/**
 * Did runCycle's private steal controller fire, and is this a steal rather than
 * an external abort?
 *
 * Keyed on the ABORTED FLAG, not on `reason instanceof LockStolenError`. The
 * `stolen` controller never leaves runCycle: the only two things that can abort
 * it are startCycleLockRefresher (which passes `new LockStolenError(lockId)`)
 * and the `onStolen` callback (typed to take a LockStolenError). So its aborted
 * flag IS the steal signal, and re-deriving that answer from the reason only
 * adds a way to get it wrong.
 *
 * It does get it wrong: the runtime can deliver `aborted === true` with
 * `reason === undefined` when abort() runs in a microtask continuation
 * scheduled from a timer callback — exactly startCycleLockRefresher's shape.
 * Gating on the reason then INVERTS this branch, so a real steal rethrows
 * instead of reporting the structured `lock_stolen` partial that exists to
 * spare daemon callers that classification.
 *
 * The external-abort conjunct is preserved: a caller-initiated abort keeps the
 * throw-out contract even if a steal races it.
 *
 * Takes minimal structural types rather than AbortSignal so it stays callable
 * with the duck-typed stubs this file already documents (see anyAbortSignal in abort-signals.ts)
 * — and so the reason-dropped case is reachable in a test at all, since
 * `abort()` / `abort(undefined)` both yield a DOMException, never `undefined`.
 */
export function isLockStolenAbort(
  stolen: { aborted: boolean; reason?: unknown } | undefined,
  external: { aborted: boolean } | undefined,
): boolean {
  if (stolen?.aborted !== true) return false;
  if (external?.aborted === true) return false;
  return true;
}

// ─── Helpers ───────────────────────────────────────────────────────

function makeErrorFromException(e: unknown, fallbackClass = 'InternalError'): PhaseError {
  const err = e instanceof Error ? e : new Error(String(e));
  // Node errors often have .code (e.g., 'ECONNREFUSED').
  const code = (err as NodeJS.ErrnoException).code || 'UNKNOWN';
  let className = fallbackClass;
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND') className = 'DatabaseConnection';
  if (code === 'ETIMEDOUT') className = 'Timeout';
  if (/OpenAI|embed/i.test(err.message)) className = 'LLMError';
  if (/ENOENT|EACCES|EISDIR|ENOTDIR/.test(code)) className = 'FilesystemError';
  return {
    class: className,
    code,
    message: err.message.slice(0, 200),
  };
}

async function safeYield(hook?: () => Promise<void>) {
  if (!hook) return;
  try {
    await hook();
  } catch (e) {
    console.warn(`[cycle] yieldBetweenPhases hook error (non-fatal): ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Check if the abort signal has fired. Called between phases so that a
 * timed-out Minions job bails promptly instead of grinding through all
 * remaining phases while the worker thinks it's still at capacity.
 */
function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const reason = signal.reason instanceof Error
      ? signal.reason.message
      : String(signal.reason || 'aborted');
    throw new Error(`[cycle] aborted between phases: ${reason}`);
  }
}

// ─── Phase runners ─────────────────────────────────────────────────

// v0.39 — runPhaseLint + runPhaseBacklinks are exported for the cycle-
// legacy-phases test (audit GAP 5 / D9). Exporting widens the public API
// surface; consumers outside of runCycle should NOT take a dependency on
// these — they exist for the cycle's internal composition. The export
// keyword is the minimal seam that lets behavioral tests drive the
// wrapper's result-mapping (counter → status enum + summary) without
// going through runCycle's full setup cost.
export async function runPhaseLint(brainDir: string, dryRun: boolean, engine?: BrainEngine | null, signal?: AbortSignal, sourceId?: string, opts: { once?: boolean } = {}): Promise<PhaseResult> {
  const changed: string[] = [];
  try {
    const [{ runLintCore }, { cycleLintFixEnabled, cycleLintExcludes, cycleLintPhaseEnabled }] = await Promise.all([import('../commands/lint.ts'), import('./cycle/lint-fix-setting.ts')]);
    // #6369: `cycle.lint.enabled=false` skips the phase before any scan; `dream --phase lint --once` bypasses it.
    if (!opts.once && !(await cycleLintPhaseEnabled(engine))) {
      return { phase: 'lint', status: 'skipped', duration_ms: 0, summary: 'lint skipped: cycle.lint.enabled=false', details: { reason: 'disabled', enable_hint: 'gbrain config set cycle.lint.enabled true' } };
    }
    // issue #1678: pass the cycle's live engine so lint's content-sanity
    // DB-plane lift REUSES it instead of creating + disconnecting a
    // competing module-style engine that nulls the shared db singleton
    // mid-cycle (which broke every phase after lint with a misleading
    // "connect() has not been called").
    const [lintFix, exclude] = await Promise.all([cycleLintFixEnabled(engine), cycleLintExcludes(engine)]); // `cycle.lint_fix=false`: report-only; #6134 `cycle.lint_exclude`
    const result = await runLintCore({ target: brainDir, fix: lintFix, dryRun, engine: engine ?? undefined, signal, sourceId, exclude, unattended: true, onPageChanged: page => changed.push(page) }); // #5180: sourceId scopes the managed-brain coordinator write path
    const issues = result.total_issues ?? 0;
    const fixed = result.total_fixed ?? 0;
    const remaining = Math.max(0, issues - fixed);
    // 'ok' when nothing noteworthy remains:
    //   - no issues at all, or
    //   - non-dry-run and everything fixable was fixed.
    // 'warn' when issues remain after the run (a managed repair left pending, or a report-only run, counts as remaining).
    const status: PhaseStatus = issues === 0 || (!dryRun && remaining === 0) ? 'ok' : 'warn';
    return {
      phase: 'lint',
      status,
      duration_ms: 0, // set by caller
      summary: dryRun
        ? `${issues} issue(s) found (dry-run, no writes)`
        : lintFix ? result.read_only ? `${issues} issue(s) found (report-only: gbrain never writes this ${result.read_only} checkout; fix them upstream)` : `${fixed} fix(es) applied, ${remaining} remaining${result.first_lines_left_total ? `; ${result.first_lines_left_total} note(s) open like an assistant's reply and were left as written, remove that line yourself if it is one` : ''}` : `${issues} issue(s) found (report-only: cycle.lint_fix=false)`,
      details: { issues, fixed, pages_scanned: result.pages_scanned, dryRun, lint_fix: lintFix, excluded: exclude, write_path: result.write_path, ...(result.read_only ? { read_only: result.read_only } : {}), fix_pending: result.fix_pending, ...(result.pending_issues?.length ? { pending: result.pending_issues } : {}), ...(changed.length ? { changed } : {}), ...(result.first_lines_left_total ? { first_lines_left: result.first_lines_left } : {}) },
    };
  } catch (e) {
    return {
      phase: 'lint',
      status: 'fail',
      duration_ms: 0,
      summary: 'lint phase failed',
      details: changed.length ? { changed } : {},
      error: makeErrorFromException(e),
    };
  }
}

export async function runPhaseBacklinks(brainDir: string, dryRun: boolean): Promise<PhaseResult> {
  try {
    // Maintenance cycles must not rewrite tracked brain pages with generated
    // "Referenced in" timeline bullets. The graph extractor/auto-link path is
    // the canonical link store during sync/dream/autopilot; the legacy
    // filesystem fixer remains available explicitly via `gbrain check-backlinks
    // fix` for users who truly want markdown backlinks materialized.
    const { runBacklinksCore } = await import('../commands/backlinks.ts');
    const result = await runBacklinksCore({
      action: 'check',
      dir: brainDir,
      dryRun,
    });
    const gaps = result.gaps_found ?? 0;
    const added = result.fixed ?? 0;
    const status: PhaseStatus = 'ok';
    return {
      phase: 'backlinks',
      status,
      duration_ms: 0,
      summary: gaps === 0
        ? 'no missing back-links found'
        : `${gaps} missing back-link(s) found (audit-only; run gbrain check-backlinks fix to materialize)`,
      details: { gaps, added, pages_affected: result.pages_affected, dryRun, mode: 'audit-only' },
    };
  } catch (e) {
    return {
      phase: 'backlinks',
      status: 'fail',
      duration_ms: 0,
      summary: 'backlinks phase failed',
      details: {},
      error: makeErrorFromException(e),
    };
  }
}

/** Extended sync result that also carries the changed slug list for downstream phases. */
interface SyncPhaseResult extends PhaseResult {
  /** Slugs that sync added or modified. Used by extract for incremental processing. */
  pagesAffected?: string[];
}

/**
 * Resolve the source id for a brain directory by looking up the sources
 * table. Returns undefined when no registered source matches (falls back
 * to pre-v0.18 global config.sync.* keys).
 *
 * Exported for dream.ts (#1869): a `gbrain dream --dir <path>` run whose
 * path matches a registered source's local_path is a per-source cycle in
 * everything but name, so dream derives the source id up front and passes
 * it as opts.sourceId — landing the freshness stamp without changing
 * runCycle's stamp/lock semantics for legacy global callers (the
 * autopilot-global-maintenance handler runs MAINTENANCE_PHASES with a brainDir
 * and MUST NOT stamp per-source freshness; see rejected PR #2549).
 */
export async function resolveSourceForDir(
  engine: BrainEngine,
  brainDir: string | null,
): Promise<string | undefined> {
  // No checkout → no path-derived source. Callers fall back to opts.sourceId
  // (the cycleSourceId precedence) or 'default'.
  if (brainDir === null) return undefined;
  try {
    // #2540: exclude archived rows (dream's --source guard refuses to stamp
    // them, so an archived alias winning here means the stamp silently never
    // lands and doctor's cycle_freshness stays red on a healthy install) and
    // order deterministically so a duplicate registration of the same path
    // can't shadow the active source on whichever row the engine scans first.
    // Ordering matches listAllSources/sources-ops for operator-output parity.
    const rows = await engine.executeRaw<{ id: string }>(
      `SELECT id FROM sources
        WHERE local_path = $1 AND archived = false
        ORDER BY (id = 'default') DESC, id
        LIMIT 1`,
      [brainDir],
    );
    if (rows[0]) return rows[0].id;

    // #2540: the exact match above compares two path SPELLINGS. `--dir` is
    // resolved via `resolve()` and `sources.local_path` stores the spelling
    // the source was registered with (`--path` as typed, or defaultCloneDir);
    // neither side is canonicalized. So a source registered through a symlink
    // and dreamt via the real path (or vice versa) never string-matches — the
    // `--dir` run derives no source, and the #1869 freshness stamp silently
    // does not land, leaving doctor's cycle_freshness permanently stale on a
    // healthy install. Symlinked vault locations are ordinary (a brain inside
    // a synced cloud-storage folder, a /home -> /mnt relocation).
    //
    // Retry canonicalized on BOTH sides, so the match is symmetric regardless
    // of which side holds the link. Kept strictly as a miss-path fallback: the
    // exact match stays a single indexed lookup, and the scan only pays for
    // itself when it would otherwise return nothing. Registered paths are
    // canonicalized here rather than at registration because storing a
    // canonical column would be a schema + backfill change; that is the
    // durable fix and is left as a follow-up.
    let realDir: string;
    try {
      realDir = realpathSync(brainDir);
    } catch {
      return undefined;
    }
    // Archived sources are excluded deliberately: dream's --source guard
    // already refuses to stamp them (writing last_full_cycle_at to an
    // archived source masks staleness when it is later restored), so an
    // archived alias must not win a path match either.
    const candidates = await engine.executeRaw<{ id: string; local_path: string }>(
      `SELECT id, local_path FROM sources
        WHERE local_path IS NOT NULL AND archived = false
        ORDER BY (id = 'default') DESC, id`,
    );
    const matched: string[] = [];
    for (const row of candidates) {
      try {
        if (isAbsolute(row.local_path) && realpathSync(row.local_path) === realDir) matched.push(row.id);
      } catch {
        // Stale/unreadable registered path — not a match, keep scanning.
      }
    }
    // Fail closed when several registered paths canonicalize to the same
    // directory: a canonical alias is weaker evidence than an exact spelling
    // match, and picking one arbitrarily would scope the cycle — and its
    // freshness stamp — to whichever id happened to sort first. Returning
    // undefined leaves the caller on the pre-existing opts.sourceId/'default'
    // precedence, i.e. exactly the behaviour before this fallback existed.
    return matched.length === 1 ? matched[0] : undefined;
  } catch {
    // sources table might not exist on very old brains — fall through.
    return undefined;
  }
}

// v0.41 T9 D4-B — orchestrator-level pack gate for lens-pack phases.
//
// Returns true when the ACTIVE pack's `phases:` list includes `phase`.
// Phases are local to the manifest that declares them — extends chains
// inherit page_types + link_types + filing_rules via the registry's
// standard merge semantics, but NOT phases. Per D4-B, each pack declares
// its own phase participation explicitly. The gbrain-everything meta-
// pack therefore re-declares creator's phases verbatim in its own
// manifest (asserted by test/lens-pack-manifests.test.ts).
//
// Why local-only: phases are runtime control flow, not data. A user pack
// that extends gbrain-creator may NOT want extract_atoms to run (e.g. they
// derive atoms differently). Inheriting phases would force them into a
// no-op-or-fork choice; local-only declaration lets them opt in cleanly.
//
// Fail-open semantics: if the registry lookup throws (pack not found,
// manifest malformed, registry not initialized), the gate returns FALSE.
// Better to skip a pack-gated phase than to run it for a brain that
// can't resolve its active pack. Skipped phases land in the cycle report
// with `not_in_active_pack` so doctor can surface to the user.
export async function packDeclaresPhase(
  engine: BrainEngine,
  phase: CyclePhase,
  sourceId?: string,
): Promise<boolean> {
  return (await resolvePackPhaseGate(engine, phase, sourceId)).declared;
}

export { resolvePackPhaseGate, type PackPhaseGate } from './cycle/pack-phase-gate.ts';

async function runPhaseSync(
  engine: BrainEngine,
  brainDir: string,
  dryRun: boolean,
  pull: boolean,
  willRunExtractPhase: boolean,
  signal: AbortSignal | undefined,
  explicitSourceId: string | undefined, progress: ProgressReporter,
): Promise<SyncPhaseResult> {
  try {
    const { performSync } = await import('../commands/sync.ts');
    // Resolve the per-source id so sync reads source-scoped last_commit
    // instead of the global config key. The global key can drift out of
    // git history (force push, GC) causing a full reimport of all files.
    const sourceId = (await resolveSourceForDir(engine, brainDir)) ?? explicitSourceId;
    // GST-3337: config.syncEnabled=false keeps every unattended sync (dream, the autopilot cycle) off the source; only an explicit gbrain sync --source runs it.
    if (sourceId && isSyncDisabledConfig((await engine.getSource(sourceId))?.config)) return { phase: 'sync', status: 'skipped', duration_ms: 0, details: { reason: 'sync_disabled', source_id: sourceId },
      summary: `automatic sync is off for source ${sourceId} (config.syncEnabled=false); only an explicit gbrain sync --source ${sourceId} syncs it` };
    // #7630: with no matching source, a relative default local_path would leave this sync on the global anchors; refuse like sync does.
    if (!sourceId) await (await import('./sync-applicability.ts')).assertSyncAnchorAbsolute(engine, { sourceId: 'default' });
    // #5255: managed sync refuses `git pull`; a cycle syncs local HEAD and reports it (explicit sync keeps refusing).
    const managedPullSkipped = pull && await isManagedBrain(engine);
    const result = await performSync(engine, {
      repoPath: brainDir,
      sourceId,
      dryRun,
      noPull: !pull || managedPullSkipped,
      noEmbed: true,                       // embed is a separate phase
      noExtract: willRunExtractPhase,      // dedupe ONLY when cycle's extract phase will also run.
                                           // If extract isn't scheduled (e.g. `gbrain dream --phase sync`),
                                           // sync's inline extract still runs to preserve prior behavior.
      drainHolder: { kind: 'cycle', id: null }, // #6712 PR 1: a busy drain lease skips like a busy sync lock
      onProgress: cycleSyncProgress(progress), ...(signal ? { signal } : {}),
    });
    const syncedCount = result.added + result.modified;
    // #3068/#12104/#13100: pull_failed, behind_other_host and unreadable_paths partials do not self-heal on retry;
    // surface them as 'warn' (timeout-class partials keep 'ok' and converge on retry).
    const pullFailedPartial = result.status === 'partial' && result.reason === 'pull_failed';
    const behindOtherHostPartial = result.status === 'partial' && result.reason === 'behind_other_host';
    const unclearPartial = result.status === 'partial' && result.reason === 'rename_unclear', unreadablePartial = result.status === 'partial' && result.reason === 'unreadable_paths';
    const behindOtherHostPullFailed = behindOtherHostPartial && result.pullFailed === true; const pullBlock = (pullFailedPartial || behindOtherHostPullFailed) && sourceId ? await urlClonePullBlock(engine, sourceId) : null;
    // Untracked-gap fix: uncommitted working-tree drift (files invisible to
    // commit-driven sync) surfaces as 'warn', not a clean 'ok +0' — a nightly
    // cycle over a dirty vault otherwise reports convergence it never achieved.
    const uncommittedTotal = result.uncommitted
      ? result.uncommitted.added + result.uncommitted.modified + result.uncommitted.deleted
      : 0;
    const uncommittedNote = uncommittedTotal > 0
      ? `; ${uncommittedTotal} uncommitted file(s) invisible to commit-driven sync — commit them or set sync.include_working_tree=true`
      : '';
    const upstreamRefresh: UpstreamRefresh = !pull ? 'not_requested' : managedPullSkipped ? 'skipped_managed' : (pullFailedPartial || behindOtherHostPullFailed) ? 'failed' : 'pulled';
    const warning = managedPullSkipped ? managedPullWarning(sourceId ?? 'default', brainDir) : undefined;
    const upstreamNote = warning ? `; upstream not refreshed (${warning.code}): ${warning.fix} (${warning.docs})` : '';
    return {
      phase: 'sync',
      status: result.status === 'blocked_by_failures' || pullFailedPartial || behindOtherHostPartial || unreadablePartial || unclearPartial || uncommittedTotal > 0 || warning ? 'warn' : 'ok',
      duration_ms: 0,
      summary: dryRun
        ? `${syncedCount} page(s) would sync, ${result.deleted} would delete`
        : pullBlock ? urlClonePullBlockSummary(pullBlock) : pullFailedPartial
          ? `git pull failed, nothing imported — source may be behind its remote (sync anchor unchanged)`
          : behindOtherHostPartial ? `another host synced this source ahead of this checkout — pull that host's commits and re-run sync (sync anchor unchanged)`
          : unclearPartial ? `the last synced commit is gone and some pages match no single file — kept them; put the right file back at each page's old path (sync anchor unchanged)` : unreadablePartial ? (result.extract_error ? `unreadable path(s) prevented link/timeline extraction — saved links preserved (sync anchor unchanged)` : `unreadable path(s) could not be checked — kept live pages (sync anchor unchanged)`)
            : `+${result.added} added, ~${result.modified} modified, -${result.deleted} deleted${uncommittedNote}${upstreamNote}`,
      details: {
        source_id: sourceId ?? 'default', upstream_refresh: upstreamRefresh, ...(warning ? { warning } : {}),
        added: result.added,
        modified: result.modified,
        deleted: result.deleted,
        renamed: result.renamed,
        chunksCreated: result.chunksCreated,
        failedFiles: result.failedFiles ?? 0,
        syncStatus: result.status,
        ...(result.reason ? { syncReason: result.reason } : {}),
        ...(result.uncommitted ? { uncommitted: result.uncommitted } : {}),
        ...(pullBlock ? { pull_blocked: { code: pullBlock.code, paths: pullBlock.paths, fix: pullBlock.fix } } : {}),
        dryRun,
      },
      pagesAffected: result.pagesAffected,
    };
  } catch (e) {
    // v0.42.x (#1794): a single-flight collision — another sync already holds
    // the per-source lock — is NOT a phase failure. The other run is doing the
    // work; surfacing 'fail' would paint a healthy cron contention red and (with
    // the heartbeat-aware takeover) this is now the expected outcome when a long
    // sync overruns into the next cron tick. Report it as a skip.
    const { SyncLockBusyError } = await import('../commands/sync.ts');
    if (e instanceof SyncLockBusyError) {
      return { phase: 'sync', status: 'skipped', duration_ms: 0, summary: 'sync already in progress elsewhere — skipped', details: { syncStatus: 'lock_busy' } };
    }
    if ((e as { code?: unknown } | null)?.code === 'sync_anchor_relative') {
      const { renderAction, cliRenderContext } = await import('./agent-output.ts');
      const fix = (e as { fix?: Parameters<typeof renderAction>[0] }).fix;
      return { phase: 'sync', status: 'fail', duration_ms: 0, summary: (e as Error).message, details: { reason: 'sync_anchor_relative' }, error: makeErrorFromException(e), code: 'sync_anchor_relative', ...(fix ? { fix: renderAction(fix, cliRenderContext()) } : {}) };
    }
    if ((e as { code?: unknown } | null)?.code === 'sync_not_applicable') {
      return { phase: 'sync', status: 'skipped', duration_ms: 0, summary: (e as Error).message, details: { reason: 'sync_not_applicable' } };
    }
    return {
      phase: 'sync',
      status: 'fail',
      duration_ms: 0,
      summary: 'sync phase failed',
      details: {},
      error: makeErrorFromException(e),
    };
  }
}

async function runPhaseExtract(
  engine: BrainEngine,
  brainDir: string,
  dryRun: boolean,
  changedSlugs?: string[],
  signal?: AbortSignal,
  // #1503: the brain source the cycle is scoped to (cycleSourceId — explicit
  // --source or resolved from brainDir). Threaded to runExtractCore so
  // fs-walk link/timeline rows carry source_id; without it addLinksBatch maps
  // missing → 'default' and its pages JOIN drops every row on a federated
  // brain ("Links: created 0 from N pages" every cycle).
  sourceId?: string,
): Promise<PhaseResult> {
  try {
    const [{ runExtractCore }, { ExtractBatchWriteError }] = await Promise.all([import('../commands/extract.ts'), import('./extract-watermark.ts')]);
    const { resolveIncludeFrontmatter } = await import('./extract-frontmatter.ts');
    // Shared resolver (file plane wins, then DB plane, fail-closed) so this
    // cycle, sync's inline extract, the extract_stale minion and maintain all
    // answer the same way; `1`/`yes`/`on` now count as true here too.
    const includeFrontmatter = await resolveIncludeFrontmatter(engine);
    // Extract is read-mostly against the filesystem + write to links table.
    // Honor dryRun by skipping with a 'skipped' entry: extract doesn't have
    // a clean dry-run mode today and runCycle should be honest about it.
    if (dryRun) {
      return {
        phase: 'extract',
        status: 'skipped',
        duration_ms: 0,
        summary: 'dry-run: extract phase skipped (no dry-run mode yet)',
        details: { dryRun: true, reason: 'no_dry_run_support' },
      };
    }
    // Incremental path: if sync told us which slugs changed, only extract those.
    // On a 54K-page brain this turns a 10-minute full walk into a sub-second pass.
    // #6954: a lost link/timeline write leaves its pages due; the stale drain below retries them and the phase warns.
    let lostWrites: string | null = null;
    const result = await runExtractCore(engine, {
      mode: 'all',
      jsonMode: false, // batch errors stay human-readable on stderr, as in a plain `gbrain extract`
      quiet: true, // the cycle owns the report — no helper summary on stdout (keeps dream --json pure)
      dir: brainDir,
      slugs: changedSlugs,  // undefined = full walk (first run / manual)
      signal,
      sourceId,
      includeFrontmatter,  // honored on the incremental (slugs) path only
      // GBRA-133: with no slug list a managed brain's pass covers every stale page of the source; bound it like the drain below.
      timeBudgetMs: changedSlugs === undefined ? CYCLE_STALE_DRAIN_BUDGET_MS : undefined,
    }).catch((error: unknown) => { if (!(error instanceof ExtractBatchWriteError)) throw error; lostWrites = `; ${error.message}`; return null; });
    const linksCreated = result?.links_created ?? 0;
    const timelineCreated = result?.timeline_entries_created ?? 0;
    const incremental = changedSlugs !== undefined;
    // #4062: the targeted pass above only covers what sync reported (or the
    // fs walk found) — pages left stale for any OTHER reason (extractor
    // version bump, DB-only writes, a prior aborted sweep) never re-extracted
    // on the cycle, so the links_extracted_at backlog grew unboundedly until
    // someone hand-ran `gbrain extract --stale`. Drain it here: DB-source,
    // source-scoped, capped at CYCLE_STALE_DRAIN_BUDGET_MS per cycle (the
    // full ~30-min STALE_TIME_BUDGET_MS stays with the explicit
    // `gbrain extract --stale` command — an unbounded in-cycle drain would
    // starve every later phase behind a big backlog; the remainder drains
    // across subsequent cycles), no-op when nothing is stale. Failures
    // degrade to details (the targeted pass already succeeded — a drain
    // hiccup must not fail the phase).
    let staleRemaining: number | undefined;
    let staleDetails: Record<string, unknown> = {};
    // GBRA-130 A-1: pages the drain could not derive, or a drain its breaker stopped, make the phase warn with the page and code.
    let staleWarning: string | null = null;
    try {
      const { extractStaleFromDB } = await import('../commands/extract.ts');
      const drained = await extractStaleFromDB(engine, {
        dryRun: false,
        jsonMode: false,
        quiet: true, // the cycle owns the report — no helper summary on stdout
        includeFrontmatter,
        sourceIdFilter: sourceId,
        catchUp: false,
        timeBudgetMs: CYCLE_STALE_DRAIN_BUDGET_MS, signal, // GBRA-438: idle upkeep's budget and a tool call stop the drain
      });
      staleRemaining = drained.staleRemaining;
      staleDetails = {
        stale_pages_drained: drained.pagesProcessed,
        stale_links_created: drained.linksCreated,
        stale_timeline_created: drained.timelineCreated,
        staleRemaining: drained.staleRemaining, ...(drained.mentions ? { mention_pages: drained.mentions.pages, mention_links_created: drained.mentions.created, mention_due: drained.mentions.remaining, mention_state: drained.mentions.state } : {}),
      };
      const failures = (await import('./cycle/connector-extract.ts')).staleDrainFailures(drained);
      if (failures) { staleDetails = { ...staleDetails, ...failures.details }; staleWarning = failures.note; }
    } catch (e) {
      staleDetails = { stale_drain_error: e instanceof Error ? e.message : String(e) };
      // The breaker stopped a source-scoped drain because most of its pages failed: warn, not a hiccup.
      if ((e as { code?: unknown } | null)?.code === 'item_failures_systemic') staleWarning = `; the stale drain stopped: ${staleDetails.stale_drain_error}`;
    }
    const { sweepStaleRelationships } = await import('./link-relationships.ts');
    staleDetails = { ...staleDetails, ...(await sweepStaleRelationships(engine)) };
    staleDetails = { ...staleDetails, ...(await (await import('./belief/coverage-report.ts')).cycleBeliefReconcile(engine, sourceId)) };
    return {
      phase: 'extract',
      status: staleWarning || lostWrites ? 'warn' : 'ok',
      duration_ms: 0,
      summary: (incremental
        ? `${linksCreated} link(s), ${timelineCreated} timeline entries (incremental: ${changedSlugs.length} slugs)`
        : `${linksCreated} link(s), ${timelineCreated} timeline entries`) + (lostWrites ?? '') + (staleWarning ?? ''),
      details: {
        linksCreated, timelineCreated,
        pages_processed: result?.pages_processed ?? 0,
        incremental,
        ...(incremental ? { slugs_targeted: changedSlugs.length } : {}),
        ...staleDetails,
        ...(staleRemaining !== undefined && staleRemaining > 0 ? { stale_backlog: true } : {}),
      },
    };
  } catch (e) {
    return {
      phase: 'extract',
      status: 'fail',
      duration_ms: 0,
      summary: 'extract phase failed',
      details: {},
      error: makeErrorFromException(e),
    };
  }
}

async function runPhaseExtractFacts(
  engine: BrainEngine,
  brainDir: string | null,
  sourceId: string,
  dryRun: boolean,
  changedSlugs?: string[],
  signal?: AbortSignal,
  deferEmbedding?: boolean,
): Promise<PhaseResult> {
  try {
    const { runExtractFacts } = await import('./cycle/extract-facts.ts');
    const result = await runExtractFacts(engine, {
      slugs: changedSlugs,
      drain: {},
      dryRun,
      sourceId,
      brainDir: brainDir ?? undefined,
      signal,
      ...(deferEmbedding ? { deferEmbedding } : {}),
    });

    // v0.35.5: phantom-redirect counters bubble up alongside the existing
    // fact-reconcile counts. We summarize the phantom counters in the
    // human-readable summary line when any non-zero phantom work happened
    // so the daily cycle report makes the cleanup visible.
    const phantomSummary = (result.phantomsRedirected
      || result.phantomsAmbiguous
      || result.phantomsSkippedDrift
      || result.phantomsHeldLegacyRows)
      ? `, ${result.phantomsRedirected} phantom(s) redirected (${result.phantomsAmbiguous} ambiguous, ${result.phantomsSkippedDrift} drift-skipped${result.phantomsHeldLegacyRows ? `, ${result.phantomsHeldLegacyRows} held for unfenced fact rows` : ''})`
      : '';
    // #1928: a reconcile that deletes far more facts than it reinserts is the
    // signature of the conversation-facts wipe (factsDeleted 1829, inserted 0
    // read as a no-op "ok" before this guard). Surface net deletion above a
    // floor as `warn` so the daily report and doctor make it visible instead
    // of it reading like a clean run.
    const NET_DELETION_WARN_FLOOR = 50;
    const netDeleted = result.factsDeleted - result.factsInserted;
    const netDeletionWarn = netDeleted >= NET_DELETION_WARN_FLOOR;
    if (netDeletionWarn) {
      result.warnings.push(
        `net_fact_deletion: reconcile removed ${result.factsDeleted} fact(s) and ` +
        `reinserted ${result.factsInserted} (net -${netDeleted}). If unexpected, a ` +
        `destructive full walk may have wiped non-fence facts (#1928).`,
      );
    }
    // Empty-fence guard (per page, #6278): unfenced rows the phase's own fence
    // step could not fence this run keep their pages out of reconciliation
    // while the other pages reconcile. The summary names those pages and keeps
    // the reconcile counts; the warnings name each page and why.
    const listed = result.legacyPages.slice(0, 3).join(', ') + (result.legacyPages.length > 3 ? `, +${result.legacyPages.length - 3} more` : '');
    const guardSummary = result.guardTriggered
      ? `; skipped ${result.legacyPages.length} page(s) holding ${result.legacyRowsPending} unfenced fact row(s) that could not be fenced: ${listed}`
      : '';
    const decideConflict = dryRun ? undefined : await (await import('./ai/decide/sweep.ts')).conflictSweepTail(engine, sourceId, signal);
    return {
      phase: 'extract_facts',
      status: result.warnings.length > 0 ? 'warn' : 'ok',
      duration_ms: 0,
      summary: `${result.factsInserted} fact(s) reconciled across ${result.pagesScanned} page(s)${phantomSummary}` + guardSummary +
        (result.warnings.length > 0 ? ` (${result.warnings.length} warning(s))` : ''),
      details: {
        pagesScanned: result.pagesScanned,
        pagesWithFacts: result.pagesWithFacts,
        factsInserted: result.factsInserted,
        factsDeleted: result.factsDeleted,
        unfencedRowsFenced: result.unfencedRowsFenced,
        legacyRowsPending: result.legacyRowsPending,
        legacyPages: result.legacyPages,
        pagesFailed: result.pagesFailed,
        warnings: result.guardTriggered ? result.warnings : result.warnings.slice(0, 5),
        // v0.35.5: phantom counters surfaced so extractTotals() can lift
        // them to CycleReport.totals and the daily report makes the
        // cleanup visible.
        phantoms_scanned: result.phantomsScanned,
        phantoms_redirected: result.phantomsRedirected,
        phantoms_ambiguous: result.phantomsAmbiguous,
        phantoms_skipped_drift: result.phantomsSkippedDrift,
        phantoms_held_legacy_rows: result.phantomsHeldLegacyRows,
        phantoms_lock_busy: result.phantomsLockBusy,
        phantoms_more_pending: result.phantomsMorePending,
        ...(decideConflict ? { decide_conflict: decideConflict } : {}),
      },
    };
  } catch (e) {
    return {
      phase: 'extract_facts',
      status: 'fail',
      duration_ms: 0,
      summary: 'extract_facts phase failed',
      details: {},
      error: makeErrorFromException(e),
    };
  }
}

/**
 * v0.33.3 W0c — resolve_symbol_edges phase.
 *
 * Walks at most BATCH_SIZE*10 chunks per invocation where
 * `edges_backfilled_at` is NULL or older than EDGE_EXTRACTOR_VERSION_TS.
 * Resumable across cycles via the watermark; quick-cycle compatible.
 *
 * Source scoping: walks every registered source. Pre-v0.33.3 silently
 * crossed sources; now each source is walked independently so symbol
 * resolution stays within its source boundary (matches the W0a fix).
 */
async function runPhaseResolveSymbolEdges(
  engine: BrainEngine,
  dryRun: boolean,
): Promise<PhaseResult> {
  if (dryRun) {
    return {
      phase: 'resolve_symbol_edges',
      status: 'skipped',
      duration_ms: 0,
      summary: 'dry-run: resolve_symbol_edges phase skipped',
      details: { dryRun: true, reason: 'no_dry_run_support' },
    };
  }
  try {
    const { resolveSymbolEdgesIncremental } = await import('./chunkers/symbol-resolver.ts');
    const { listSources } = await import('./sources-ops.ts');
    const sources = await listSources(engine);
    let totalChunks = 0;
    let totalResolved = 0;
    let totalAmbiguous = 0;
    let totalUnmatched = 0;
    for (const s of sources) {
      const stats = await resolveSymbolEdgesIncremental(engine, { sourceId: s.id });
      totalChunks += stats.chunks_walked;
      totalResolved += stats.edges_resolved;
      totalAmbiguous += stats.edges_ambiguous;
      totalUnmatched += stats.edges_unmatched;
    }
    return {
      phase: 'resolve_symbol_edges',
      status: 'ok',
      duration_ms: 0,
      summary:
        totalChunks === 0
          ? 'no chunks needed symbol resolution'
          : `${totalChunks} chunk(s) walked; resolved ${totalResolved}, ambiguous ${totalAmbiguous}, unmatched ${totalUnmatched}`,
      details: {
        chunks_walked: totalChunks,
        edges_resolved: totalResolved,
        edges_ambiguous: totalAmbiguous,
        edges_unmatched: totalUnmatched,
        sources_walked: sources.length,
      },
    };
  } catch (e) {
    return {
      phase: 'resolve_symbol_edges',
      status: 'fail',
      duration_ms: 0,
      summary: 'resolve_symbol_edges phase failed',
      details: {},
      error: makeErrorFromException(e),
    };
  }
}

async function runPhaseEmbed(engine: BrainEngine, dryRun: boolean, signal?: AbortSignal): Promise<PhaseResult> {
  try {
    if (!dryRun && (loadConfig()?.embedding_disabled === true || await engine.getConfig('embedding_disabled') === 'true')) {
      return { phase: 'embed', status: 'skipped', duration_ms: 0, summary: 'embeddings disabled; no provider call made', details: { reason: 'embedding_disabled' } };
    }
    const [{ runEmbedCore }, restamp] = await Promise.all([import('../commands/embed.ts'), dryRun ? null : import('./embedding-restamp.ts').then(m => m.restampCycleSignatures(engine, signal))]);
    // #1737: thread the cycle's abort signal so the embed phase (the long,
    // 10-15 min one) bails within a batch instead of running to completion
    // after the job was killed — which left gbrain_cycle_locks held and
    // wedged every subsequent autopilot cycle.
    // #394: quiet — the cycle reports embed counts via its own PhaseResult;
    // raw `[dry-run] Would embed ...` stdout lines would corrupt `dream --json`.
    const result = await runEmbedCore(engine, { stale: true, dryRun, signal, quiet: true });
    assertEmbedNotStalled(result); // #4599: a watchdog-aborted drain is a failed phase, not 'ok'
    const embeddedCount = dryRun ? result.would_embed : result.embedded;
    const failed = result.failures > 0 && !result.lock_skipped; // E-A: blocked pages are a warn; another backfill's lock is not
    const counts = (dryRun ? `${result.would_embed} chunk(s) would be embedded (dry-run)` : `${result.embedded} chunk(s) newly embedded (${result.skipped} already had embeddings)`) + (restamp?.pages ? `; restamped ${restamp.pages} page(s) already in the current model's space (no provider call)` : '');
    return {
      phase: 'embed', status: failed ? 'warn' : 'ok', duration_ms: 0,
      summary: failed ? `${counts}; ${result.failures} chunk(s) could not be embedded this run` : counts,
      details: {
        embedded: result.embedded,
        skipped: result.skipped,
        would_embed: result.would_embed,
        total_chunks: result.total_chunks,
        pages_processed: result.pages_processed,
        dryRun,
        // Convenience field used by CycleReport.totals.pages_embedded.
        // In dry-run, this counts pages with stale chunks that would
        // have been processed (same semantic as a real run).
        pages_embedded_count: dryRun ? result.pages_processed : embeddedCount > 0 ? result.pages_processed : 0,
        failures: result.failures, ...(result.content_drift ? { content_drift: result.content_drift } : {}), ...(restamp ? { restamp } : {}),
        ...(failed ? { failure_samples: result.failure_samples, fix: embedBackfillFix({ backlog: result.failures, verifyCheck: 'embeddings' }) } : {}),
      },
    };
  } catch (e) {
    return {
      phase: 'embed',
      status: 'fail',
      duration_ms: 0,
      summary: 'embed phase failed',
      details: {},
      error: makeErrorFromException(e),
    };
  }
}

/**
 * v0.26.5 — purge phase. Hard-deletes:
 *  - source rows where `archived = true AND archive_expires_at <= now()`
 *    (paired with the cascade FK to `pages`, this also drops the source's pages)
 *  - page rows where `deleted_at` is older than `purge.retention_hours` (default 72h), except
 *    managed sync tombstones with no live twin (#7130), which wait for `gbrain pages purge-deleted`
 *
 * Cascade on `pages` covers `content_chunks`, `page_links`, `chunk_relations`.
 * `dryRun` short-circuits — no DELETEs are issued.
 *
 * Mirrors the operator escape hatches: `gbrain sources purge` (no id) and
 * `gbrain pages purge-deleted` both call the same library functions, so
 * scripted purges and the autopilot phase converge on a single behavior.
 */
/**
 * v0.28 P1: sweep $GBRAIN_HOME/clones/.tmp/ for entries older than the
 * configured TTL. addSource / recloneIfMissing clone into temp first then
 * rename atomically; if the process is SIGKILL'd between clone and rename,
 * the temp dir orphans. Without this sweep, a brain server accumulates
 * gigabytes over months. Mirrors the page/source soft-delete TTL pattern
 * so behavior is uniform across the purge phase.
 */
async function purgeOrphanClones(staleHours: number): Promise<{ count: number; bytes: number; names: string[] }> {
  const fs = await import('fs');
  const cfg = await import('./config.ts');
  const tmpRoot = cfg.gbrainPath('clones', '.tmp');
  if (!fs.existsSync(tmpRoot)) return { count: 0, bytes: 0, names: [] };
  const STALE_MS = staleHours * 3600 * 1000;
  const now = Date.now();
  const removed: string[] = [];
  let bytes = 0;
  for (const ent of fs.readdirSync(tmpRoot, { withFileTypes: true })) {
    const full = `${tmpRoot}/${ent.name}`;
    try {
      const st = fs.lstatSync(full);
      if (now - st.mtimeMs <= STALE_MS) continue;
      // Approximate size via stat (rough — recursive walk would be slow on
      // a stuck-clone with thousands of files; the bytes field is just
      // operator-visible feedback, not load-bearing).
      try { bytes += st.size; } catch { /* skip */ }
      fs.rmSync(full, { recursive: true, force: true });
      removed.push(ent.name);
    } catch {
      /* skip unreadable / racing-with-another-process */
    }
  }
  return { count: removed.length, bytes, names: removed };
}

async function runPhasePurge(engine: BrainEngine, dryRun: boolean): Promise<PhaseResult> {
  try {
    if (dryRun) {
      return {
        phase: 'purge',
        status: 'ok',
        duration_ms: 0,
        summary: 'dry-run: skipped purge sweep',
        details: { dry_run: true, purged_sources_count: 0, purged_pages_count: 0, purged_orphan_clones_count: 0 },
      };
    }
    const [{ purgeExpiredSources }, { purgeDeletedPagesForCycle, purgePhaseNote, purgePhaseStatus }, { readPurgeRetentionHours }, { readHeldConcepts }, { isAvailable }] = await Promise.all([import('./destructive-guard.ts'), import('./persistence/purge-deleted.ts'), import('./sync-reconcile.ts'), import('./persistence/concept-rebuild.ts'), import('./ai/gateway.ts')]);
    // gbrain#4115: {purged, blocked} — a RESTRICT-FK-held source (revoked
    // oauth_client, v64) is reported and skipped instead of aborting the sweep.
    const purgeResult = await purgeExpiredSources(engine);
    const purgedSources = purgeResult.purged;
    const retentionHours = await readPurgeRetentionHours(engine); // #7130: purge.retention_hours (default 72, never less)
    // #5405: coordinated on managed brains; #7130: `automatic` keeps managed sync tombstones with no live twin.
    const purgedPages = await purgeDeletedPagesForCycle(engine, retentionHours);
    const purgedClones = await purgeOrphanClones(retentionHours);
    const rebuild = await readHeldConcepts(engine, isAvailable('chat')); // #9653: kept for the next concept synthesis
    // #6770: request-log rows past cycle.purge.mcp_request_log_retention_days (default 90d; logic in mcp-request-log-retention.ts).
    let purgedMcpLog = 0;
    try { purgedMcpLog = (await (await import('./mcp-request-log-retention.ts')).runMcpLogRetention(engine))?.deleted ?? 0; } catch (e) { console.warn(`[cycle] request-log retention skipped: ${e instanceof Error ? e.message : String(e)}`); }
    return {
      phase: 'purge',
      status: purgePhaseStatus(purgedPages), error: purgedPages.error, // #6741: a writer in recovery or a parked page warns
      duration_ms: 0,
      summary:
        `purged ${purgedSources.length} source(s)` +
        (purgeResult.blocked.length > 0 ? ` (${purgeResult.blocked.length} blocked, see details)` : '') +
        `, ${purgedPages.count} page(s)${purgePhaseNote(purgedPages)}, ` +
        `and ${purgedClones.count} orphan clone temp dir(s)` +
        (rebuild.held.length ? `; ${rebuild.held.length} concept(s) hidden by an input purge kept for the next concept synthesis${rebuild.kept.length ? ` (${rebuild.kept.length} of them stay hidden, reasons in details)` : ''}` : ''),
      details: {
        purged_sources_count: purgedSources.length,
        purged_sources_blocked: purgeResult.blocked,
        purged_pages_count: purgedPages.count, purged_pages_blocked: purgedPages.blocked, purged_pages_deferred: purgedPages.deferred, purged_pages_capacity_deferred: purgedPages.capacity_deferred, ...purgedPages.deferral?.detailFields('purged_pages_write_deferred'),
        purged_orphan_clones_count: purgedClones.count,
        purged_orphan_clone_names: purgedClones.names,
        purged_sources: purgedSources,
        purged_page_slugs: purgedPages.slugs,
        ...(rebuild.held.length ? { purged_pages_kept_for_rebuild: rebuild.held, kept_hidden: rebuild.kept } : {}),
        ...(purgedMcpLog > 0 ? { purged_mcp_request_log_count: purgedMcpLog } : {}),
      },
    };
  } catch (e) {
    return {
      phase: 'purge',
      status: 'fail',
      duration_ms: 0,
      summary: 'purge phase failed',
      details: {},
      error: makeErrorFromException(e),
    };
  }
}

async function runPhaseOrphans(engine: BrainEngine, sourceId?: string): Promise<PhaseResult> {
  try {
    const { findOrphans } = await import('../commands/orphans.ts');
    const result = await findOrphans(engine, sourceId !== undefined ? { sourceId } : {});
    const count = result.total_orphans;
    // Orphans are a code-smell signal, not a fatal condition. The
    // original `count > 20` cutoff was tuned for small dev brains; on
    // any corpus past a few hundred pages it fires 'warn' every cycle
    // in steady state. Combined with the autopilot circuit-breaker
    // historically tripping on cycle.status='partial', that produced
    // respawn storms under KeepAlive=true. Switch to a ratio: warn
    // only when more than half the corpus is orphaned (the real "your
    // graph fell apart" signal). total_pages=0 is a defensive 'ok'.
    const status: PhaseStatus =
      result.total_pages > 0 && count / result.total_pages > 0.5 ? 'warn' : 'ok';
    return {
      phase: 'orphans',
      status,
      duration_ms: 0,
      summary: `${count} orphan page(s) out of ${result.total_pages} total`,
      details: {
        total_orphans: count,
        total_linkable: result.total_linkable,
        total_pages: result.total_pages,
        excluded: result.excluded,
        ...(sourceId !== undefined ? { source_id: sourceId } : {}),
      },
    };
  } catch (e) {
    return {
      phase: 'orphans',
      status: 'fail',
      duration_ms: 0,
      summary: 'orphans phase failed',
      details: {},
      error: makeErrorFromException(e),
    };
  }
}

// ─── Main ──────────────────────────────────────────────────────────


/**
 * #6188 / #6377 / #6865: the bounded phases that run right after `sync`, in this order: the two repair-lane phases, then
 * the unindexed-file detector. `runCycle` dispatches them through one loop; each phase module owns its gate, budget and report.
 */
const REPAIR_LANE_PHASES = ['fence_repair', 'content_repair', 'unindexed_files'] as const;

async function runRepairLanePhase(phase: typeof REPAIR_LANE_PHASES[number], engine: BrainEngine | null,
  opts: { dryRun: boolean; signal?: AbortSignal; deadlineAtMs: number | null }): Promise<PhaseResult> {
  if (phase === 'unindexed_files') return (await import('./cycle/unindexed-files.ts')).runUnindexedFilesPhase(engine, opts);
  return phase === 'fence_repair' ? (await import('./cycle/fence-repair.ts')).runFenceRepairPhase(engine, opts) : (await import('./cycle/content-repair.ts')).runContentRepairPhase(engine, opts);
}

/**
 * Run the brain maintenance cycle.
 *
 * Engine may be null: filesystem phases (lint, backlinks) still run;
 * DB-dependent phases skip with status='skipped', reason='no_database'.
 *
 * Acquires the cycle lock for any DB-write phase selection. Non-DB-write
 * selections (e.g., --phase lint) skip the lock as an optimization so
 * single-phase runs are always responsive even if another cycle is live.
 */
export async function runCycle(
  engine: BrainEngine | null,
  opts: CycleOpts,
): Promise<CycleReport> {
  // #6696 (A5): every cycle phase is background work, even under an operator's command.
  const report = await withAdmissionOrigin('background', () => runCycleUnscoped(engine, opts));
  if (!engine || report.status === 'skipped' || opts.dryRun) return report;
  const notices = await (await import('./persistence/capacity-snapshot.ts')).capacityNotices(engine, { throttle: false, muted: (await import('./notice-ledger.ts')).mutedNoticeCodes() }).catch(() => []);
  return notices.length ? { ...report, notices } : report;
}

/** #7241: tell `opts.onPhaseStart` a selected phase is starting; a hook error is logged, never fatal. */
const notifyPhaseStart = (opts: CycleOpts, phase: CyclePhase, phases: readonly CyclePhase[]): Promise<void> => Promise.resolve().then(() => opts.onPhaseStart?.(phase, phases.indexOf(phase), phases.length)).then(() => undefined, (e: unknown) => { console.warn(`[cycle] onPhaseStart hook error (non-fatal): ${e instanceof Error ? e.message : String(e)}`); });

/** GBRA-504: a cycle scoped to a guest source skips every phase that would derive rows from guest pages (guests/derived.ts); each is reported skipped. */
async function withoutGuestPhases(engine: BrainEngine | null, sourceId: string | undefined, phases: CyclePhase[], phaseResults: PhaseResult[]): Promise<CyclePhase[]> {
  if (!engine || !sourceId) return phases;
  const { guestSourceVerdict, guestSkipDetails } = await import('./guests/note.ts');
  const verdict = await guestSourceVerdict(engine, sourceId);
  if (!verdict.guest) return phases;
  const { summary, details } = guestSkipDetails(sourceId, verdict.lookupError);
  const guestSkipped = new Set((await import('./guests/derived.ts')).guestSkippedPhases());
  for (const phase of phases.filter(p => guestSkipped.has(p))) phaseResults.push({ phase, status: 'skipped', duration_ms: 0, summary: `skipped: ${summary}`, details });
  return phases.filter(p => !guestSkipped.has(p));
}

async function runCycleUnscoped(
  engine: BrainEngine | null,
  opts: CycleOpts,
): Promise<CycleReport> {
  const start = performance.now();
  const requestedPhases = opts.phases ?? ALL_PHASES;
  let phases = resolveCyclePhases(opts.phases, opts.sourceId, opts.fullImplicitSourceCycle);
  const excludedPhases = requestedPhases.filter((phase) => !phases.includes(phase));
  const dryRun = !!opts.dryRun;
  const pull = !!opts.pull;
  const timestamp = new Date().toISOString();
  // C-15: one calendar date for every dated phase of this cycle (a run that
  // crosses midnight, or a UTC host, must not split the cycle across days).
  const cycleDate = engine
    ? await import('./cycle/cycle-date.ts').then(m => m.resolveCycleDate(engine)).catch(() => undefined)
    : undefined;
  const phaseResults: PhaseResult[] = excludedPhases.map((phase) => ({
    phase,
    status: 'skipped',
    duration_ms: 0,
    summary: `excluded from implicit non-default source cycle (${PHASE_SCOPE[phase]} scope)`,
    details: {
      reason: 'excluded_from_implicit_source_cycle',
      source_id: opts.sourceId,
      phase_scope: PHASE_SCOPE[phase],
    },
  }));
  phases = await withoutGuestPhases(engine, opts.sourceId, phases, phaseResults);
  // Capture as a const so it narrows to `string` inside the `else` branches of
  // the per-phase `if (brainDir === null)` guards, even within async closures
  // (const bindings narrow across closures; property accesses don't).
  const brainDir = opts.brainDir;

  // Skip result for a filesystem phase when the brain has no on-disk checkout.
  const skipNoBrainDir = (phase: CyclePhase): PhaseResult => ({
    phase,
    status: 'skipped',
    duration_ms: 0,
    summary: 'requires a local brain directory; this brain has no on-disk checkout; '
      + 'pass --dir <path> to run filesystem phases',
    details: { reason: 'no_brain_dir' },
  });

  // A1: canonical per-source scope for the DB-capable per-source phases
  // (extract_facts, extract_atoms, the calibration trio). Explicit --source
  // (opts.sourceId) wins; else derive from the resolved checkout dir. Without
  // this, `gbrain dream --source repo-a` on a checkout-less brain would scope
  // those phases to 'default' (resolveSourceForDir(null) → undefined) while the
  // cycle still locks + stamps last_full_cycle_at for repo-a — a freshness
  // stamp that lies. resolveSourceForDir returns undefined when brainDir is
  // null, so opts.sourceId is the only signal in the no-checkout case.
  const cycleSourceId: string | undefined = engine
    ? (opts.sourceId ?? (await resolveSourceForDir(engine, brainDir)))
    : opts.sourceId;
  const orphansSourceId = opts.forceGlobalOrphans ? undefined : cycleSourceId;
  const storageShelf = engine && cycleSourceId ? await (await import('./storage-manifest/door.ts')).isStorageManifestSource(engine, cycleSourceId) : false;
  if (storageShelf) return { schema_version: '1', timestamp, duration_ms: Math.round(performance.now() - start), status: 'skipped', reason: 'storage_manifest_source', brain_dir: opts.brainDir, phases: [], totals: emptyTotals() };
  let sourceWindow: SourceCycleWindow | undefined;

  const progress = createProgress(cliOptsToProgressOptions(getCliOptions()));

  // State-mutating phases need the cycle lock; read-only engines and engine-less dry-runs skip locks.
  const needsLock = !(engine !== null && isReadOnlyEngine(engine)) && !(engine === null && dryRun) && phases.some(p => NEEDS_LOCK_PHASES.has(p));

  let lock: LockHandle | null = null;
  if (needsLock) {
    if (engine) {
      // v0.38 (codex r2 P0-C + P0-D): on PGLite, acquire the GLOBAL file
      // lock FIRST, then the per-source DB lock. PGLite is single-writer at
      // the process layer (PGlite WASM blocks concurrent connects to the
      // same brain dir), but the global file lock is belt-and-braces against
      // anything that bypasses the engine — and importantly it preserves
      // the single-writer invariant even though per-source DB lock IDs
      // would otherwise allow two PGLite cycles to run concurrently. The
      // ordering invariant (file → DB; release-both-on-failure; release
      // both on exit) is documented in section 5 of the plan.
      //
      // Postgres engines skip the file lock entirely — per-source DB lock
      // IDs are the full granularity, and there's no single-writer
      // constraint to enforce.
      let pgliteFileLock: LockHandle | null = null;
      if (engine.kind === 'pglite') {
        pgliteFileLock = acquireFileLock();
        if (pgliteFileLock === null) {
          return {
            schema_version: '1',
            timestamp,
            duration_ms: Math.round(performance.now() - start),
            status: 'skipped',
            reason: 'cycle_already_running',
            brain_dir: opts.brainDir,
            phases: [],
            totals: emptyTotals(),
          };
        }
      }

      let dbLease: Awaited<ReturnType<typeof acquireDbCycleLock>>;
      try {
        // v0.38: per-source lock ID when opts.sourceId is set; legacy
        // `gbrain-cycle` otherwise (autopilot still passes nothing).
        // cycleLockIdFor validates the sourceId via assertValidSourceId.
        dbLease = await acquireDbCycleLock(engine, opts.sourceId, phases);
      } catch (e) {
        // Lock acquisition failed catastrophically (e.g., migration missing).
        // Release the PGLite file lock before returning so it doesn't strand
        // the next acquirer (codex r2 P0-C cleanup guarantee).
        if (pgliteFileLock) {
          try { await pgliteFileLock.release(); } catch { /* best effort */ }
        }
        return {
          schema_version: '1',
          timestamp,
          duration_ms: Math.round(performance.now() - start),
          status: 'failed',
          reason: 'lock_acquisition_error',
          brain_dir: opts.brainDir,
          phases: [
            {
              phase: 'sync',
              status: 'fail',
              duration_ms: 0,
              summary: 'could not acquire cycle lock',
              details: {},
              error: makeErrorFromException(e, 'DatabaseConnection'),
            },
          ],
          totals: emptyTotals(),
        };
      }

      if (dbLease.lock === null) {
        // Busy DB lock (another cycle for the same source already running).
        // Release the file lock before returning skipped.
        if (pgliteFileLock) {
          try { await pgliteFileLock.release(); } catch { /* best effort */ }
        }
        const holder = await inspectLock(engine, dbLease.busyId).catch(() => null);
        return {
          schema_version: '1',
          timestamp,
          duration_ms: Math.round(performance.now() - start),
          status: 'skipped',
          reason: 'cycle_already_running',
          ...(holder ? { lock_holder: { id: holder.id, holder_pid: holder.holder_pid, holder_host: holder.holder_host, age_ms: holder.age_ms } } : {}),
          brain_dir: opts.brainDir,
          phases: [],
          totals: emptyTotals(),
        };
      }
      const dbLock = dbLease.lock;
      if (dbLease.maintenanceBusy) phases = await skipBrainWidePhases(engine, phases, phaseResults);

      // Compose the two handles into one so the existing release/refresh
      // sites at the cycle body's finally block don't need to know about
      // the file/DB split. Release order is reverse-of-acquire (DB first,
      // file last) so the file lock isn't released while the DB lock is
      // still live — preserves the single-writer invariant up to the last
      // possible moment.
      lock = pgliteFileLock
        ? {
            refresh: async () => {
              // W0 (D5.10): the DB row is the authoritative multi-writer
              // identity; the file refresh is best-effort freshness. Propagate
              // the fenced result so steal detection reaches the refresher.
              // Red-team catch: NEVER rewrite the file half after the fence
              // reports loss — the unconditional rewrite let the losing
              // holder clobber the successor's file lock (our pid back in the
              // file) on the very tick it detected the steal, after which our
              // pid-checked file release would DELETE the successor's only
              // host-local protection mid-run.
              const stillOwned = await dbLock!.refresh();
              if (stillOwned) await pgliteFileLock!.refresh();
              return stillOwned;
            },
            release: async () => {
              try {
                await dbLock!.release();
              } catch (e) {
                // #1470: best-effort, but never silent — a swallowed release
                // failure strands a row in gbrain_cycle_locks and the next
                // cycle skips with a phantom `cycle_already_running`.
                console.error(`[cycle] DB lock release failed: ${e instanceof Error ? e.message : String(e)} — a row may remain in gbrain_cycle_locks until TTL expiry`);
              }
              await pgliteFileLock!.release();
            },
          }
        : dbLock;
    } else {
      lock = acquireFileLock();
      if (lock === null) {
        return {
          schema_version: '1',
          timestamp,
          duration_ms: Math.round(performance.now() - start),
          status: 'skipped',
          reason: 'cycle_already_running',
          brain_dir: opts.brainDir,
          phases: [],
          totals: emptyTotals(),
        };
      }
    }
  }

  // W0 fix-wave (Tier-1 #1 + D5.11): lock-steal detection and propagation.
  //
  //   refresher (50s tick) ──fenced UPDATE──▶ 0 rows? ──▶ stolen.abort(LockStolenError)
  //        │                                                     │
  //        └── yieldDuringPhase hooks also report steals ────────┤
  //                                                              ▼
  //   cycleSignal = any(opts.signal, stolen.signal) → checkAborted() at every
  //   phase boundary; raceStolen() additionally races the 5 long-phase awaits
  //   (their opts can't carry a signal yet — full threading lands in W6).
  //
  // External aborts (opts.signal) keep today's throw-out semantics; ONLY a
  // steal is caught below and returned as a structured partial report.
  const externalSignal = opts.signal;
  const stolen: AbortController | null = lock ? new AbortController() : null;
  const combinedSignal = stolen && externalSignal
    ? anyAbortSignal([externalSignal, stolen.signal])
    : null;
  const cycleSignal: AbortSignal | undefined = combinedSignal
    ? combinedSignal.signal
    : (stolen?.signal ?? externalSignal);
  // Label only — the non-throwing variant, because this line runs even for
  // lock-free phase selections where opts.sourceId was never validated (a
  // `cycleLockIdFor` throw here crashed `--source __all__` runs that never
  // needed a lock id). Real acquisition validated above via acquireDbCycleLock.
  const cycleLockId = cycleLockIdLabelFor(opts.sourceId);
  // #4309: pass the caller's signal so an external abort stops lock renewal
  // even when a hung phase never lets the run reach the finally's stopRefresher.
  const stopRefresher: (() => void) | undefined = lock && stolen
    ? startCycleLockRefresher(lock, stolen, cycleLockId, undefined, externalSignal)
    : undefined;
  const onStolen = stolen ? (e: LockStolenError) => { if (!stolen.signal.aborted) stolen.abort(e); } : undefined;
  // The reason can arrive as undefined (see isLockStolenAbort); rejecting a
  // raced phase with `undefined` would hand the outer catch a valueless throw.
  const stolenReason = () =>
    (stolen!.signal.reason as unknown) ?? new LockStolenError(cycleLockId);
  const raceStolen = !stolen
    ? <T,>(p: Promise<T>): Promise<T> => p
    : <T,>(p: Promise<T>): Promise<T> => {
        if (stolen.signal.aborted) return Promise.reject(stolenReason());
        let onAbort!: () => void;
        const abortP = new Promise<never>((_, rej) => {
          onAbort = () => rej(stolenReason());
          stolen.signal.addEventListener('abort', onAbort, { once: true });
        });
        return Promise.race([p, abortP]).finally(() => {
          stolen.signal.removeEventListener('abort', onAbort);
        }) as Promise<T>;
      };
  let lockStolenAbort = false;
  // Raced variant for the long phases (synthesize / extract_atoms / patterns
  // / synthesize_concepts / recompute_emotional_weight / consolidate): even
  // where their opts now carry the signal (#4077 synthesize/patterns,
  // consolidate, #4797 recompute), a steal must be able to
  // stop the WAIT while the phase unwinds cooperatively; extract_atoms and
  // synthesize_concepts still can't carry one (W6). Steal-free cycles behave
  // byte-identically to timePhase.
  // Phase containment (#5484): a failing phase returns a `fail` result so later phases run; abort, lease loss and budget exhaustion still stop the job.
  const timePhase = async <T extends PhaseResult,>(fn: () => Promise<T>, phase: CyclePhase) => { await notifyPhaseStart(opts, phase, phases); return timeContainedPhase({ engine, sourceId: cycleSourceId ?? 'default', signal: cycleSignal }, phase, fn); };
  const racedTimePhase = <T extends PhaseResult,>(fn: () => Promise<T>, phase: CyclePhase) => raceStolen(timePhase(fn, phase));

  // #1972: reap dead-holder sync/cycle locks at cycle start — before the sync
  // phase needs them — so a crashed sync's stranded lock self-heals THIS tick
  // instead of waiting out its TTL. Best-effort, namespace-scoped + host-scoped;
  // never touches this cycle's own (live) lock. Skipped on dry-run (no writes).
  let reapedLocks: { reaped: number; reapedIds: string[] } | undefined;
  if (engine && !dryRun) {
    try {
      const r = await reapDeadHolderLocks(engine);
      if (r.reaped > 0) {
        reapedLocks = r;
        console.warn(`[cycle] reaped ${r.reaped} dead-holder lock(s): ${r.reapedIds.join(', ')}`);
      }
    } catch (e) {
      // Non-fatal: reaping is a backstop, never blocks the cycle.
      console.warn(`[cycle] dead-holder lock reap failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`);
    }
    // Orphaned-private-queue recovery at cycle start — the ONLY recovery lane
    // on engines that never run a supervisor/worker process (PGLite inlines
    // every child), and a cheap idempotent second net elsewhere. Same posture
    // as the lock reap above: best-effort, never blocks the cycle; the
    // classifier skips live queues (healthy child lock / live owner / future
    // lease), so a concurrent cycle's queue is never touched.
    try {
      const { MinionQueue } = await import('./minions/queue.ts');
      const recovered = await new MinionQueue(engine).reconcileOrphanedPrivateQueues({
        reason: 'cycle startup recovery: orphaned dream-inline private queue',
      });
      if (recovered.cancelled_jobs > 0) {
        console.warn(
          `[cycle] private-queue startup recovery: cancelled ${recovered.cancelled_jobs} ` +
          `job(s) across ${recovered.cancelled_queues} orphaned queue(s)`,
        );
      }
    } catch (e) {
      console.warn(`[cycle] private-queue startup recovery failed (non-fatal): ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  try {
    // ── Phase 1: lint ────────────────────────────────────────────
    if (phases.includes('lint')) {
      checkAborted(cycleSignal);
      if (brainDir === null) {
        phaseResults.push(skipNoBrainDir('lint'));
      } else {
        progress.start('cycle.lint');
        const { result, duration_ms } = await timePhase(() => runPhaseLint(brainDir, dryRun, engine, cycleSignal, cycleSourceId, { once: opts.onceForPhase === 'lint' }), 'lint');
        result.duration_ms = duration_ms;
        phaseResults.push(result);
        progress.finish();
      }
      await safeYield(opts.yieldBetweenPhases);
    }

    // ── Phase 2: backlinks ──────────────────────────────────────
    if (phases.includes('backlinks')) {
      checkAborted(cycleSignal);
      if (brainDir === null) {
        phaseResults.push(skipNoBrainDir('backlinks'));
      } else {
        progress.start('cycle.backlinks');
        const { result, duration_ms } = await timePhase(() => runPhaseBacklinks(brainDir, dryRun), 'backlinks');
        result.duration_ms = duration_ms;
        phaseResults.push(result);
        progress.finish();
      }
      await safeYield(opts.yieldBetweenPhases);
    }

    // ── Phase 3: sync ───────────────────────────────────────────
    // Track which slugs sync touched so extract can run incrementally,
    // and which slugs synthesize wrote so recompute_emotional_weight can
    // pick up the union of (sync ∪ synthesize) for v0.29 incremental mode.
    let syncPagesAffected: string[] | undefined;
    // #1928 (codex): true ONLY when the sync phase actually RAN its work (not
    // when it was skipped for no-engine / no-brainDir). The destructive
    // extract_facts guard keys off this so a SKIPPED sync still allows a
    // legitimate full reconcile — only a sync that ran and failed suppresses it.
    let syncAttempted = false;
    let synthesizeWrittenSlugs: string[] | undefined;
    sourceWindow = engine && cycleSourceId && opts.sourceChangedSince !== undefined
      ? await listSourceChangedPages(engine, cycleSourceId, opts.sourceChangedSince) : undefined;
    if (phases.includes('sync')) {
      checkAborted(cycleSignal);
      if (!engine) {
        phaseResults.push({
          phase: 'sync',
          status: 'skipped',
          duration_ms: 0,
          summary: 'no database connected',
          details: { reason: 'no_database' },
        });
      } else if (brainDir === null) {
        phaseResults.push(skipNoBrainDir('sync'));
      } else {
        progress.start('cycle.sync');
        syncAttempted = true; // sync ran its work; undefined pagesAffected now means failure
        // Red-team catch: sync is production's LONGEST phase (resumable
        // imports can run hours) and was the one long await outside steal
        // coverage. Raced like the other five: an abandoned wait is safe —
        // sync checkpoints its progress, holds its own per-source lock (the
        // successor's sync phase skips with lock-busy), and its stall
        // watchdog bounds the dangling import. The cycle signal stops the import between files (GBRA-438).
        const { result, duration_ms } = await racedTimePhase(() => runPhaseSync(engine, brainDir, dryRun, pull, phases.includes('extract'), cycleSignal, cycleSourceId, progress), 'sync');
        result.duration_ms = duration_ms;
        // Capture changed slugs for incremental extract.
        syncPagesAffected = (result as SyncPhaseResult).pagesAffected;
        phaseResults.push(result);
        progress.finish();
      }
      await safeYield(opts.yieldBetweenPhases);
    }

    for (const phase of REPAIR_LANE_PHASES) { // #6188 fence_repair, then #6377 content_repair: one bounded run each (src/core/cycle/{fence,content}-repair.ts)
      if (!phases.includes(phase)) continue; checkAborted(cycleSignal);
      const { result, duration_ms } = await timePhase(() => runRepairLanePhase(phase, engine, { dryRun, signal: cycleSignal, deadlineAtMs: opts.deadlineAtMs ?? null }), phase);
      phaseResults.push({ ...result, duration_ms }); await safeYield(opts.yieldBetweenPhases);
    }

    // ── Phase 4: synthesize (v0.23) ─────────────────────────────
    if (phases.includes('synthesize')) {
      if (!engine) {
        phaseResults.push({
          phase: 'synthesize',
          status: 'skipped',
          duration_ms: 0,
          summary: 'no database connected',
          details: { reason: 'no_database' },
        });
      } else if (brainDir === null && await engine.getConfig('dream.synthesize.since') == null) {
        phaseResults.push(skipNoBrainDir('synthesize'));
      } else {
        progress.start('cycle.synthesize');
        const [{ runPhaseSynthesize }, { synthesisRotation }] = await Promise.all([import('./cycle/synthesize.ts'), import('./cycle/synthesize-source-routing.ts')]);
        const rotation = await synthesisRotation(engine, cycleSourceId ?? 'default', !opts.sourceId && !opts.synthInputFile && !opts.synthDate && !opts.synthFrom && !opts.synthTo);
        const { result, duration_ms } = await racedTimePhase(() => runPhaseSynthesize(engine, {
          brainDir: rotation?.turn?.brainDir ?? brainDir,
          dryRun,
          // W0 (Tier-1 #1): wrap the caller hook so this phase ALSO refreshes
          // the cycle lock (pre-fix these sites passed the raw — in production
          // always-undefined — hook, so long phases never refreshed).
          yieldDuringPhase: buildYieldDuringPhase(lock, opts.yieldDuringPhase, onStolen),
          inputFile: opts.synthInputFile,
          date: opts.synthDate,
          cycleDate,
          from: opts.synthFrom,
          to: opts.synthTo,
          bypassDreamGuard: opts.synthBypassDreamGuard,
          // #1586: synthesized writes go to the cycle's resolved source (--source, else the checkout), or #8669's turn.
          sourceId: rotation?.turn?.sourceId ?? cycleSourceId, sessionsOnly: !!rotation?.turn,
          once: opts.onceForPhase === 'synthesize',
          // #4077: combined external-abort + lock-steal signal, so a
          // cancelled cycle stops judge calls, inline children, and
          // derived-state writes instead of running out the grace period.
          signal: cycleSignal,
          // #4168 sibling: clamp child-subagent timeouts to the remaining
          // job budget (same collision shape as propose_takes, cross-process
          // timeout domain — clamped via the patterns.ts childBudget template).
          deadlineAtMs: opts.deadlineAtMs ?? null,
          privateQueueOwnerJobId: opts.privateQueueOwnerJobId ?? null,
        }), 'synthesize');
        result.duration_ms = duration_ms;
        phaseResults.push(result);
        await rotation?.settle(result, dryRun);
        // v0.29: synthesize-written slugs join sync's pagesAffected for recompute_emotional_weight's incremental mode.
        if (!rotation?.turn && result.details && Array.isArray(result.details.written_slugs)) {
          synthesizeWrittenSlugs = result.details.written_slugs as string[];
        }
        progress.finish();
      }
      await safeYield(opts.yieldBetweenPhases);
    }

    // ── Phase 5: extract (now picks up synthesize output) ───────
    if (phases.includes('extract')) {
      checkAborted(cycleSignal);
      if (!engine) {
        phaseResults.push({
          phase: 'extract',
          status: 'skipped',
          duration_ms: 0,
          summary: 'no database connected',
          details: { reason: 'no_database' },
        });
      } else if (brainDir === null) {
        const { result, duration_ms } = await timePhase(async () => (await import('./cycle/connector-extract.ts')).runPhaseExtractDatabaseOnly(engine, { dryRun, sourceId: cycleSourceId, timeBudgetMs: CYCLE_STALE_DRAIN_BUDGET_MS, signal: cycleSignal }), 'extract');
        phaseResults.push({ ...result, duration_ms });
      } else {
        // No sync (or a failed one) and no source window (#8573): syncPagesAffected
        // is undefined → extract falls back to full walk (safe default).
        progress.start('cycle.extract');
        const { result, duration_ms } = await timePhase(() => runPhaseExtract(engine, brainDir, dryRun, sourceWindow?.slugs ?? syncPagesAffected, cycleSignal, cycleSourceId), 'extract');
        result.duration_ms = duration_ms;
        phaseResults.push(result);
        progress.finish();
      }
      await safeYield(opts.yieldBetweenPhases);
    }

    // ── Phase 5b: extract_facts (v0.32.2) ───────────────────────
    // Reconcile DB facts index from the `## Facts` fence on every
    // affected entity page. Runs AFTER extract (link/timeline
    // materialization) and BEFORE patterns/recompute_emotional_weight
    // so downstream phases see fresh DB facts. The phase first fences
    // unfenced (`row_num IS NULL`) rows itself; rows it could not fence
    // still skip reconciliation (Codex R2-#7, #5299).
    if (phases.includes('extract_facts')) {
      checkAborted(cycleSignal);
      if (!engine) {
        phaseResults.push({
          phase: 'extract_facts',
          status: 'skipped',
          duration_ms: 0,
          summary: 'no database connected',
          details: { reason: 'no_database' },
        });
      } else {
        progress.start('cycle.extract_facts');
        // v0.35.5 (codex #10): thread sourceId so multi-source brains route
        // the phantom-redirect pass to the right source, and brainDir so
        // the redirect handler can read/write disk fences. brainDir is the
        // already-resolved cycle scope; sourceId defaults to 'default' when
        // the sources table doesn't recognize this brainDir (pre-multi-
        // source installs).
        const xfSourceId = cycleSourceId ?? 'default';
        // #1928: extract_facts is DESTRUCTIVE (wipe-and-reinsert per page). It
        // must NOT inherit the "sync failed ⇒ undefined ⇒ full walk" fallback
        // that's safe for link/timeline extract. When the sync phase RAN but
        // failed, syncPagesAffected is undefined (a successful no-op sync
        // returns []). In that case pass [] (no-op) so a lock-contention or
        // transient sync failure can't escalate into a brain-wide fact wipe.
        // undefined still reaches here (intended full reconcile) when the sync
        // phase was absent OR skipped (no engine / no brainDir — extract_facts
        // supports no-brainDir DB reconciliation). Only a sync that actually
        // RAN and came back with undefined pagesAffected is a real failure
        // (#1928, codex: keying off phases.includes('sync') wrongly suppressed
        // the skipped-sync full reconcile).
        const syncRanButFailed = syncAttempted && syncPagesAffected === undefined;
        const xfSlugs = syncRanButFailed ? [] : (sourceWindow?.slugs ?? syncPagesAffected);
        const { result, duration_ms } = await timePhase(() =>
          runPhaseExtractFacts(engine, brainDir, xfSourceId, dryRun, xfSlugs, cycleSignal, opts.deferFactEmbedding), 'extract_facts');
        result.duration_ms = duration_ms;
        phaseResults.push(result);
        progress.finish();
      }
      await safeYield(opts.yieldBetweenPhases);
    }

    // F4b: the freshness phases above write links, timeline and facts in bulk; on PGLite (no autovacuum)
    // refresh the stale planner statistics before the heavier graph phases read them. Best-effort.
    if (engine && !dryRun) await maybeRefreshPlannerStats(engine, 'cycle').catch(() => undefined);

    // ── v0.41 T9: extract_atoms (per-source, pack-gated) ──────────
    // Orchestrator-level pack gate: consults the active pack's `phases:`
    // declaration. When the active pack does NOT declare extract_atoms
    // (e.g. user is on gbrain-base or gbrain-investor), this phase is a
    // no-op with reason='not_in_active_pack'. When the pack does declare
    // it (gbrain-creator, gbrain-everything), dispatches to the
    // extract-atoms.ts module (real body in T5; stub for now).
    //
    // borrow_from does NOT borrow phases — each pack declares phase
    // participation explicitly. The packDeclaresPhase helper walks the
    // resolved active pack's `phases:` list ONLY; not the extends chain
    // or borrow_from targets.
    if (phases.includes('extract_atoms')) {
      checkAborted(cycleSignal);
      const xaSkip = engine ? await packGateSkip(engine, 'extract_atoms', cycleSourceId) : null;
      if (!engine) {
        phaseResults.push({
          phase: 'extract_atoms',
          status: 'skipped',
          duration_ms: 0,
          summary: 'no database connected',
          details: { reason: 'no_database' },
        });
      } else if (xaSkip) {
        // issue #1678: the routine cycle skip stays cheap (no per-tick backlog
        // count), but the detail is greppable — `pack_gated: true` lets the
        // `extract_atoms_backlog` doctor check / log scrapers tell a
        // deliberately-off phase apart from a phase that ran with no work. The
        // backlog signal itself lives in doctor (one count, on demand).
        phaseResults.push(xaSkip);
      } else {
        progress.start('cycle.extract_atoms');
        const { runPhaseExtractAtomsStamped: runPhaseExtractAtoms } = await import('./cycle/extract-atoms-stamp.ts');
        const xaSourceId = cycleSourceId ?? 'default';
        // v0.41.2.1 (D9 #5): union sync + synthesize affected slugs so the
        // incremental discovery path doesn't miss pages just-written by the
        // synthesize phase that ran earlier in the same cycle.
        const xaAffectedSlugs =
          syncPagesAffected || synthesizeWrittenSlugs
            ? [
                ...(syncPagesAffected ?? []),
                ...(synthesizeWrittenSlugs ?? []),
              ]
            : undefined;
        // #5833: a real signal (cycleSignal can be the raw duck-typed
        // opts.signal) so a timeout or lock steal stops the phase at its next
        // item instead of extracting on after the race below has returned.
        const xaSignal = cycleSignal ? anyAbortSignal([cycleSignal]) : null;
        const { result, duration_ms } = await racedTimePhase(() => runPhaseExtractAtoms(engine, {
          brainDir: brainDir ?? undefined,
          sourceId: xaSourceId,
          dryRun,
          affectedSlugs: xaAffectedSlugs,
          // v0.41.19.0 (T3): closure refreshes cycle lock + fires outer hook.
          yieldDuringPhase: buildYieldDuringPhase(lock, opts.yieldDuringPhase, onStolen),
          // v0.41.19.0 (T4): pass same reporter (not a child — cycle.ts
          // owns start/finish; phase only ticks).
          progress,
          signal: xaSignal?.signal,
        }), 'extract_atoms').finally(() => xaSignal?.dispose());
        result.duration_ms = duration_ms;
        phaseResults.push(result);
        progress.finish();
      }
      await safeYield(opts.yieldBetweenPhases);
    }

    // ── v0.33.3 W0c: resolve_symbol_edges (between extract_facts + patterns) ──
    // Walks chunks whose edges_backfilled_at is null/stale. Resumable
    // across cycles via the watermark. Quick-cycle compatible — caps at
    // BATCH_SIZE * 10 chunks per invocation so a 60s watchdog tick stays
    // responsive even on a 100K-chunk brain.
    if (phases.includes('resolve_symbol_edges')) {
      checkAborted(cycleSignal);
      if (!engine) {
        phaseResults.push({
          phase: 'resolve_symbol_edges',
          status: 'skipped',
          duration_ms: 0,
          summary: 'no database connected',
          details: { reason: 'no_database' },
        });
      } else {
        progress.start('cycle.resolve_symbol_edges');
        const { result, duration_ms } = await timePhase(() => runPhaseResolveSymbolEdges(engine, dryRun), 'resolve_symbol_edges');
        result.duration_ms = duration_ms;
        phaseResults.push(result);
        progress.finish();
      }
      await safeYield(opts.yieldBetweenPhases);
    }

    // ── Phase 6: patterns (v0.23) ───────────────────────────────
    // MUST run after extract so the graph state reads fresh — subagent
    // put_page calls in synthesize set ctx.remote=true, so auto-link
    // only fires for trusted-workspace writes (allow-listed). extract
    // is the canonical materialization step.
    if (phases.includes('patterns')) {
      if (!engine) {
        phaseResults.push({
          phase: 'patterns',
          status: 'skipped',
          duration_ms: 0,
          summary: 'no database connected',
          details: { reason: 'no_database' },
        });
      } else {
        progress.start('cycle.patterns');
        const { runPhasePatterns } = await import('./cycle/patterns.ts');
        const { result, duration_ms } = await racedTimePhase(() => runPhasePatterns(engine, {
          brainDir,
          dryRun,
          // W0 (Tier-1 #1): wrap the caller hook so this phase ALSO refreshes
          // the cycle lock (pre-fix these sites passed the raw — in production
          // always-undefined — hook, so long phases never refreshed).
          yieldDuringPhase: buildYieldDuringPhase(lock, opts.yieldDuringPhase, onStolen),
          once: opts.onceForPhase === 'patterns', direct: opts.directPhases === true,
          cycleDate,
          deadlineAtMs: opts.deadlineAtMs ?? null,
          privateQueueOwnerJobId: opts.privateQueueOwnerJobId ?? null,
          // #1586: scope pattern writes to the cycle's resolved source, same as
          // synthesize above. Without it the child's put_page rows land in
          // 'default' while the reverse-write drops the file into the named
          // source's checkout — the row and the file disagree about which
          // source owns the page, which is what doctor reports as
          // multi_source_drift.
          sourceId: cycleSourceId,
          // #4077: same cooperative-cancellation threading as synthesize.
          signal: cycleSignal,
        }), 'patterns');
        result.duration_ms = duration_ms;
        phaseResults.push(result);
        progress.finish();
      }
      await safeYield(opts.yieldBetweenPhases);
    }

    // ── v0.41 T9: synthesize_concepts (global, pack-gated) ───────
    // Same pack-gate model as extract_atoms. Reads `phases:` from the
    // resolved active pack manifest; no-op when this phase isn't
    // declared. Real body in T6 — synthesize-concepts.ts is a stub today.
    if (phases.includes('synthesize_concepts')) {
      checkAborted(cycleSignal);
      const scSkip = engine ? await packGateSkip(engine, 'synthesize_concepts', cycleSourceId) : null;
      if (!engine) {
        phaseResults.push({
          phase: 'synthesize_concepts',
          status: 'skipped',
          duration_ms: 0,
          summary: 'no database connected',
          details: { reason: 'no_database' },
        });
      } else if (scSkip) {
        // issue #1678: same greppable marker as extract_atoms. (No doctor
        // backlog check for synthesize_concepts this wave — Codex #12: that
        // phase has no real eligibility predicate yet, so a check would be a
        // fake signal. Filed as a follow-up.)
        phaseResults.push(scSkip);
      } else {
        progress.start('cycle.synthesize_concepts');
        const { runPhaseSynthesizeConcepts } = await import('./cycle/synthesize-concepts.ts'), scSignal = cycleSignal ? anyAbortSignal([cycleSignal]) : null; // #7986: as extract_atoms
        const { result, duration_ms } = await racedTimePhase(() => runPhaseSynthesizeConcepts(engine, {
          brainDir: brainDir ?? undefined,
          // #4416: thread the cycle's resolved source into the phase's page/
          // receipt/rollup writes; the engine's `?? 'default'` fallback
          // misfiles (or kills the cycle on the createVersion update path) on
          // any brain without a source literally named 'default'.
          sourceId: cycleSourceId,
          dryRun,
          // v0.41.19.0 (T3): closure refreshes cycle lock + fires outer hook.
          yieldDuringPhase: buildYieldDuringPhase(lock, opts.yieldDuringPhase, onStolen),
          // v0.41.19.0 (T4): pass same reporter (not a child).
          progress, signal: scSignal?.signal,
        }), 'synthesize_concepts').finally(() => scSignal?.dispose());
        result.duration_ms = duration_ms;
        phaseResults.push(result);
        progress.finish();
      }
      await safeYield(opts.yieldBetweenPhases);
    }

    // ── Phase 7: recompute_emotional_weight (v0.29) ─────────────
    // Runs AFTER extract + synthesize so it sees fresh tags + takes for
    // every page touched in this cycle. Incremental mode uses union(sync,
    // synthesize); full mode walks every page in the brain.
    if (phases.includes('recompute_emotional_weight')) {
      checkAborted(cycleSignal);
      if (!engine) {
        phaseResults.push({
          phase: 'recompute_emotional_weight',
          status: 'skipped',
          duration_ms: 0,
          summary: 'no database connected',
          details: { reason: 'no_database' },
        });
      } else {
        progress.start('cycle.recompute_emotional_weight');
        const { runPhaseRecomputeEmotionalWeight } = await import('./cycle/recompute-emotional-weight.ts');
        // Determine incremental vs full mode. If sync OR synthesize ran in this
        // cycle, do incremental over their union. If neither phase ran (e.g.,
        // user passed `--phase recompute_emotional_weight`), do full walk.
        const incremental = unionSlugSets(syncPagesAffected, synthesizeWrittenSlugs, sourceWindow?.slugs);
        // #4797: raced + signal + lock-refresh + progress, like consolidate —
        // the full-brain write is sliced inside the phase; these hooks fire
        // between slices so a long first run stays observable and abortable.
        const { result, duration_ms } = await racedTimePhase(() =>
          runPhaseRecomputeEmotionalWeight(engine, {
            dryRun,
            affectedSlugs: incremental,
            signal: cycleSignal,
            yieldDuringPhase: buildYieldDuringPhase(lock, opts.yieldDuringPhase, onStolen),
            onProgress: () => progress.tick(),
          }), 'recompute_emotional_weight',
        );
        result.duration_ms = duration_ms;
        phaseResults.push(result);
        progress.finish();
      }
      await safeYield(opts.yieldBetweenPhases);
    }

    // ── Phase 8 (v0.31): consolidate facts → takes ──────────────
    // Cluster unconsolidated facts per entity, Sonnet-synthesize one take
    // per cluster, INSERT into takes(kind='fact'), mark facts as
    // consolidated_into. Never DELETE — facts are the audit trail.
    if (phases.includes('consolidate')) {
      checkAborted(cycleSignal);
      if (!engine) {
        phaseResults.push({
          phase: 'consolidate',
          status: 'skipped',
          duration_ms: 0,
          summary: 'no database connected',
          details: { reason: 'no_database' },
        });
      } else {
        progress.start('cycle.consolidate');
        const { runPhaseConsolidate } = await import('./cycle/phases/consolidate.ts');
        const { result, duration_ms } = await racedTimePhase(() => runPhaseConsolidate(engine, {
          dryRun, once: opts.onceForPhase === 'consolidate',
          remote: opts.remote,
          sourceId: cycleSourceId,
          // W0 (Tier-1 #1): wrap the caller hook so this phase ALSO refreshes
          // the cycle lock (pre-fix these sites passed the raw — in production
          // always-undefined — hook, so long phases never refreshed).
          yieldDuringPhase: buildYieldDuringPhase(lock, opts.yieldDuringPhase, onStolen),
          signal: cycleSignal,
        }), 'consolidate');
        result.duration_ms = duration_ms;
        phaseResults.push(result);
        progress.finish();
      }
      await safeYield(opts.yieldBetweenPhases);
    }

    // ── v0.36.1.0 calibration phases (propose_takes → grade_takes →
    //    calibration_profile). These run AFTER consolidate so the proposal
    //    LLM sees newly-promoted facts, AFTER any take resolutions made
    //    earlier in the cycle, and BEFORE embed so the calibration
    //    narrative is available for downstream surfaces.
    //
    //    The three phases construct an OperationContext on the fly. The
    //    cycle is a trusted-workspace caller (operator CLI / autopilot
    //    daemon), so `remote: false` is the correct trust tier. sourceId
    //    is resolved via the same `resolveSourceForDir` helper sync uses.
    if (phases.includes('propose_takes') ||
        phases.includes('grade_takes') ||
        phases.includes('calibration_profile')) {
      if (engine) {
        const cfgMod = await import('./config.ts');
        const calibrationConfig = cfgMod.loadConfig() ?? ({} as ReturnType<typeof cfgMod.loadConfig> & object);
        const calibrationSourceId = cycleSourceId;
        const calibrationCtx = {
          engine,
          config: calibrationConfig,
          logger: { info() {}, warn() {}, error() {} } as never,
          dryRun,
          remote: false as const,
          sourceId: calibrationSourceId,
        } as never;

        if (phases.includes('propose_takes')) {
          checkAborted(cycleSignal);
          progress.start('cycle.propose_takes');
          const { runPhaseProposeTakes } = await import('./cycle/propose-takes.ts');
          // gbrain#4168: thread the job's absolute deadline so the phase's
          // clean partial-exit fires before the worker's kill switch (same
          // literal shape as the patterns call above so the structural guard
          // matches both).
          // #4102: `once` bypasses the cycle.propose_takes.enabled off switch
          // for `gbrain dream --phase propose_takes --once` (same semantics as
          // conversation_facts_backfill / enrich_thin above).
          const { result, duration_ms } = await timePhase(() => runPhaseProposeTakes(calibrationCtx, { dryRun, repoPath: brainDir ?? undefined, deadlineAtMs: opts.deadlineAtMs ?? null, once: opts.onceForPhase === 'propose_takes' }) as Promise<PhaseResult>, 'propose_takes');
          result.duration_ms = duration_ms;
          phaseResults.push(result);
          progress.finish();
          await safeYield(opts.yieldBetweenPhases);
        }

        if (phases.includes('grade_takes')) {
          checkAborted(cycleSignal);
          progress.start('cycle.grade_takes');
          const { runPhaseGradeTakes } = await import('./cycle/grade-takes.ts');
          const { result, duration_ms } = await timePhase(() => runPhaseGradeTakes(calibrationCtx, { dryRun, deadlineAtMs: opts.deadlineAtMs ?? null }) as Promise<PhaseResult>, 'grade_takes');
          result.duration_ms = duration_ms;
          phaseResults.push(result);
          progress.finish();
          await safeYield(opts.yieldBetweenPhases);
        }

        if (phases.includes('calibration_profile')) {
          checkAborted(cycleSignal);
          progress.start('cycle.calibration_profile');
          const { runPhaseCalibrationProfile } = await import('./cycle/calibration-profile.ts');
          const { result, duration_ms } = await timePhase(() => runPhaseCalibrationProfile(calibrationCtx, { dryRun, deadlineAtMs: opts.deadlineAtMs ?? null }) as Promise<PhaseResult>, 'calibration_profile');
          result.duration_ms = duration_ms;
          phaseResults.push(result);
          progress.finish();
          await safeYield(opts.yieldBetweenPhases);
        }
      } else {
        for (const p of (['propose_takes', 'grade_takes', 'calibration_profile'] as const)) {
          if (phases.includes(p)) {
            phaseResults.push({
              phase: p,
              status: 'skipped',
              duration_ms: 0,
              summary: 'no database connected',
              details: { reason: 'no_database' },
            });
          }
        }
      }
    }

    // Temporal typed edges (proposes or, certified, applies closures for live relationships that cannot both hold), then keyless typed-claim conflicts (GBRA-216); both cover sources with no local path.
    for (const [phase, run] of [['edge_contradictions', async () => (await import('./cycle/edge-contradictions.ts')).edgeContradictionsCyclePhase(engine, dryRun)],
      ['claim_conflicts', async () => (await import('./facts/claim-conflicts.ts')).claimConflictsCyclePhase(engine, dryRun)],
      ['synthesize_people', async () => (await import('./people/synthesize.ts')).synthesizePeopleCyclePhase(engine, dryRun)]] as const) {
      if (!phases.includes(phase)) continue;
      checkAborted(cycleSignal); progress.start(`cycle.${phase}`);
      const { result, duration_ms } = await timePhase(run, phase);
      result.duration_ms = duration_ms; phaseResults.push(result); progress.finish();
      await safeYield(opts.yieldBetweenPhases);
    }

    // ── #2653: drift detection ──────────────────────────────────
    // Default OFF (dream.drift.enabled). LLM-judges soft-band takes
    // against recent timeline evidence; report-only in v1 — writes one
    // reports/drift-<date> page, mutates no takes regardless of
    // dream.drift.auto_update.
    if (phases.includes('drift')) {
      checkAborted(cycleSignal);
      if (!engine) {
        phaseResults.push({
          phase: 'drift',
          status: 'skipped',
          duration_ms: 0,
          summary: 'no database connected',
          details: { reason: 'no_database' },
        });
      } else {
        progress.start('cycle.drift');
        const { runPhaseDrift } = await import('./cycle/drift.ts');
        const { result, duration_ms } = await timePhase(async (): Promise<PhaseResult> => {
          const r = await runPhaseDrift(engine, {
            dryRun,
            brainDir: brainDir ?? undefined,
            forceEnabled: opts.onceForPhase === 'drift',
            cycleDate,
          });
          const status: PhaseStatus =
            r.status === 'complete' ? 'ok' :
            r.status === 'partial' ? 'warn' :
            r.status === 'failed' ? 'fail' : 'skipped';
          return {
            phase: 'drift',
            status,
            duration_ms: 0,
            summary: r.detail,
            details: { ...(r.totals ?? {}) },
          };
        }, 'drift');
        result.duration_ms = duration_ms;
        phaseResults.push(result);
        progress.finish();
      }
      await safeYield(opts.yieldBetweenPhases);
    }

    if (phases.includes('standing_questions')) { // C4 pinned questions (src/core/questions/phase.ts)
      checkAborted(cycleSignal);
      if (!engine) phaseResults.push({ phase: 'standing_questions', status: 'skipped', duration_ms: 0, summary: 'no database connected', details: { reason: 'no_database' } });
      else { const { result, duration_ms } = await timePhase(async () => (await import('./questions/phase.ts')).runPhaseStandingQuestions(engine, { dryRun, signal: cycleSignal }), 'standing_questions'); phaseResults.push({ ...result, duration_ms }); }
      await safeYield(opts.yieldBetweenPhases);
    }

    // #5876 Life Chronicle (default ON): executes write-time ledger decisions and backfill rows, bounded per run.
    if (phases.includes('chronicle')) {
      checkAborted(cycleSignal);
      if (!engine) phaseResults.push({ phase: 'chronicle', status: 'skipped', duration_ms: 0, summary: 'no database connected', details: { reason: 'no_database' } });
      else {
        progress.start('cycle.chronicle');
        const { runPhaseChronicle } = await import('./cycle/chronicle.ts');
        const { result, duration_ms } = await timePhase(() => runPhaseChronicle(engine, { dryRun, signal: cycleSignal,
          yieldDuringPhase: opts.yieldDuringPhase, deadlineAtMs: opts.deadlineAtMs ?? null }), 'chronicle');
        result.duration_ms = duration_ms; phaseResults.push(result); progress.finish();
      }
      await safeYield(opts.yieldBetweenPhases);
    }

    if (phases.includes('facts_drain')) { // Lane D: queued facts-absorb jobs on PGLite (src/core/cycle/facts-drain.ts)
      checkAborted(cycleSignal);
      const { result, duration_ms } = await timePhase(async () => (await import('./cycle/facts-drain.ts')).runPhaseFactsDrain(engine, { dryRun, signal: cycleSignal, deadlineAtMs: opts.deadlineAtMs ?? null }), 'facts_drain');
      phaseResults.push({ ...result, duration_ms }); await safeYield(opts.yieldBetweenPhases);
    }

    // ── v0.41.11.0: conversation_facts_backfill ─────────────────
    // Opt-in (default OFF). Walks long-form conversation/meeting/slack/
    // email pages, segments by 30-min gap, runs facts extractor with a
    // topical/temporal header, writes facts + per-page TERMINAL audit
    // row. Per-source + brain-wide cost AND walltime caps; budget
    // tracker passed in from the phase wrapper (NOT nested-wrapped in
    // core — would REPLACE not stack).
    if (phases.includes('conversation_facts_backfill')) {
      checkAborted(cycleSignal);
      if (!engine) {
        phaseResults.push({
          phase: 'conversation_facts_backfill',
          status: 'skipped',
          duration_ms: 0,
          summary: 'no database connected',
          details: { reason: 'no_database' },
        });
      } else {
        progress.start('cycle.conversation_facts_backfill');
        const { runPhaseConversationFactsBackfill } = await import('./cycle/conversation-facts-backfill.ts');
        const { result, duration_ms } = await timePhase(() =>
          runPhaseConversationFactsBackfill(engine, {
            dryRun,
            signal: cycleSignal,
            once: opts.onceForPhase === 'conversation_facts_backfill',
          }), 'conversation_facts_backfill',
        );
        result.duration_ms = duration_ms;
        phaseResults.push(result);
        progress.finish();
      }
      await safeYield(opts.yieldBetweenPhases);
    }

    // ── v0.41.39 (#1700): enrich_thin ───────────────────────────
    // Opt-in (default OFF). Develops a few thin (stub) pages per source per
    // tick via brain-internal grounded synthesis. Per-source + brain-wide
    // cost AND walltime caps; budget tracker created in the phase wrapper and
    // passed into the core (NOT nested-wrapped — would REPLACE not stack).
    if (phases.includes('enrich_thin')) {
      checkAborted(cycleSignal);
      if (!engine) {
        phaseResults.push({
          phase: 'enrich_thin',
          status: 'skipped',
          duration_ms: 0,
          summary: 'no database connected',
          details: { reason: 'no_database' },
        });
      } else {
        progress.start('cycle.enrich_thin');
        const { runPhaseEnrichThin } = await import('./cycle/enrich-thin.ts');
        const { result, duration_ms } = await timePhase(() =>
          runPhaseEnrichThin(engine, {
            dryRun,
            signal: cycleSignal,
            once: opts.onceForPhase === 'enrich_thin',
          }), 'enrich_thin',
        );
        result.duration_ms = duration_ms;
        phaseResults.push(result);
        progress.finish();
      }
      await safeYield(opts.yieldBetweenPhases);
    }

    // ── v0.41.20.0: SkillOpt phase (default OFF, opt-in). ──────────
    // Walks skills with skillopt-benchmark.jsonl AND stale last_run_at
    // (>7d). Per-skill cap $0.50; brain-wide cap $2.00. Bundled-skill
    // safety (D16): the phase ALWAYS runs in --no-mutate mode — proposed
    // bests land at skills/<name>/skillopt/best.md for review.
    if (phases.includes('skillopt')) {
      checkAborted(cycleSignal);
      if (!engine) {
        phaseResults.push({
          phase: 'skillopt' as never,
          status: 'skipped',
          duration_ms: 0,
          summary: 'no database connected',
          details: { reason: 'no_database' },
        });
      } else {
        progress.start('cycle.skillopt');
        const { runPhaseSkillopt } = await import('./skillopt/cycle-phase.ts');
        const { result, duration_ms } = await timePhase(() =>
          runPhaseSkillopt({
            engine,
            dryRun,
            once: opts.onceForPhase === 'skillopt',
            ...(cycleSignal ? { signal: cycleSignal } : {}),
          }), 'skillopt',
        );
        result.duration_ms = duration_ms;
        phaseResults.push(result as never);
        progress.finish();
      }
      await safeYield(opts.yieldBetweenPhases);
    }

    // ── Phase 8: embed ──────────────────────────────────────────
    if (phases.includes('embed')) {
      checkAborted(cycleSignal);
      if (!engine) {
        phaseResults.push({
          phase: 'embed',
          status: 'skipped',
          duration_ms: 0,
          summary: 'no database connected',
          details: { reason: 'no_database' },
        });
      } else {
        progress.start('cycle.embed');
        const { result, duration_ms } = await timePhase(() => runPhaseEmbed(engine, dryRun, cycleSignal), 'embed');
        result.duration_ms = duration_ms;
        phaseResults.push(result);
        progress.finish();
      }
      await safeYield(opts.yieldBetweenPhases);
    }

    // ── Phase 9: orphans ────────────────────────────────────────
    if (phases.includes('orphans')) {
      checkAborted(cycleSignal);
      if (!engine) {
        phaseResults.push({
          phase: 'orphans',
          status: 'skipped',
          duration_ms: 0,
          summary: 'no database connected',
          details: { reason: 'no_database' },
        });
      } else {
        progress.start('cycle.orphans');
        const { result, duration_ms } = await timePhase(() => runPhaseOrphans(engine, orphansSourceId), 'orphans');
        result.duration_ms = duration_ms;
        phaseResults.push(result);
        progress.finish();
      }
      await safeYield(opts.yieldBetweenPhases);
    }

    // ── v0.39 T12: schema-suggest ───────────────────────────────
    // Passive trigger of the runSuggest() library (D3 + D4 plan-eng-review).
    // Best-effort: phase failure does not abort the cycle. Writes nothing
    // to user data — output goes to ~/.gbrain/audit/schema-events-*.jsonl
    // (T15) and the disk-derived candidate set surfaced by `gbrain schema
    // review-candidates`.
    if (phases.includes('schema-suggest')) {
      checkAborted(cycleSignal);
      if (!engine) {
        phaseResults.push({
          phase: 'schema-suggest',
          status: 'skipped',
          duration_ms: 0,
          summary: 'no database connected',
          details: { reason: 'no_database' },
        });
      } else {
        progress.start('cycle.schema_suggest');
        try {
          const { runSchemaSuggestPhase } = await import('./cycle/schema-suggest.ts');
          const { result, duration_ms } = await timePhase(async () => {
            const r = await runSchemaSuggestPhase(engine, { sourceId: cycleSourceId, dryRun: !!opts.dryRun });
            return {
              phase: 'schema-suggest' as const,
              status: (r.skipped ? 'skipped' : 'ok') as PhaseStatus,
              duration_ms: 0,
              summary: r.skipped ? `skipped: ${r.reason ?? 'unknown'}` : `${r.suggestions_emitted} suggestions emitted`,
              details: { ...r },
            };
          }, 'schema-suggest');
          result.duration_ms = duration_ms;
          phaseResults.push(result);
        } catch (e) {
          phaseResults.push({
            phase: 'schema-suggest',
            status: 'fail',
            duration_ms: 0,
            summary: `error: ${(e as Error).message}`,
            details: { error: (e as Error).message },
          });
        }
        progress.finish();
      }
      await safeYield(opts.yieldBetweenPhases);
    }

    // Nightly learning: one run id per cycle, handed to the ledger pass (src/core/learning/derive.ts); it never fails the cycle.
    if (phases.includes('learning_derive')) {
      checkAborted(cycleSignal);
      if (!engine) {
        phaseResults.push({ phase: 'learning_derive', status: 'skipped', duration_ms: 0, summary: 'no database connected', details: { reason: 'no_database' } });
      } else {
        progress.start('cycle.learning_derive');
        const { result, duration_ms } = await timePhase(async () => (await import('./learning/derive.ts')).runPhaseLearningDerive(engine, { runId: randomUUID(), dryRun }), 'learning_derive');
        result.duration_ms = duration_ms; phaseResults.push(result); progress.finish();
      }
      await safeYield(opts.yieldBetweenPhases);
    }

    // ── Phase 9: purge (v0.26.5) ────────────────────────────────
    // Hard-delete soft-deleted pages and expired archived sources past the
    // 72h recovery window. Runs last so the rest of the cycle sees the
    // recoverable set; the purge then drops what's truly expired.
    if (phases.includes('purge')) {
      checkAborted(cycleSignal);
      if (!engine) {
        phaseResults.push({
          phase: 'purge',
          status: 'skipped',
          duration_ms: 0,
          summary: 'no database connected',
          details: { reason: 'no_database' },
        });
      } else {
        progress.start('cycle.purge');
        const { result, duration_ms } = await timePhase(() => runPhasePurge(engine, dryRun), 'purge');
        result.duration_ms = duration_ms;
        phaseResults.push(result);
        progress.finish();
      }
      await safeYield(opts.yieldBetweenPhases);
    }

    if (phases.includes('bookkeeping_gc')) {
      checkAborted(cycleSignal);
      if (!engine) {
        phaseResults.push({ phase: 'bookkeeping_gc', status: 'skipped', duration_ms: 0, summary: 'no database connected', details: { reason: 'no_database' } });
      } else {
        progress.start('cycle.bookkeeping_gc');
        const { result, duration_ms } = await timePhase(() => import('./cycle/bookkeeping-gc.ts').then(m => m.runPhaseBookkeepingGc(engine, dryRun))
          .catch((e): PhaseResult => ({ phase: 'bookkeeping_gc', status: 'fail', duration_ms: 0, summary: 'bookkeeping GC failed', details: {}, error: makeErrorFromException(e) })), 'bookkeeping_gc');
        result.duration_ms = duration_ms;
        phaseResults.push(result);
        progress.finish();
      }
      await safeYield(opts.yieldBetweenPhases);
    }
  } catch (e) {
    // W0 (Tier-1 #1): a lock steal aborts the run at the next boundary/raced
    // await. Completed phases' DB writes are durable (persisted-and-resumable
    // per D5.6); report a structured partial instead of throwing so daemon
    // callers (jobs.ts / autopilot) don't have to classify an exception.
    // External aborts (cycleSignal) keep the existing throw-out contract.
    const stolenFired = isLockStolenAbort(stolen?.signal, externalSignal);
    if (stolenFired) {
      lockStolenAbort = true;
      // The reason is the better message when it survived; it is not always
      // there (see isLockStolenAbort), so never dereference it unguarded.
      const why = stolen!.signal.reason instanceof LockStolenError
        ? stolen!.signal.reason.message
        : `lock '${cycleLockId}' was stolen out from under this holder`;
      console.error(`[cycle] aborting: ${why} — ${phaseResults.length} phase(s) completed before the steal; their writes are durable`);
    } else {
      throw e;
    }
  } finally {
    stopRefresher?.();
    // Detach the combined-signal forwarders from the CALLER's signal — the
    // autopilot daemon reuses one shutdown signal across every tick, and
    // undisposed listeners accumulate for the daemon's lifetime.
    combinedSignal?.dispose();
    if (lock) {
      try {
        // Safe after a steal: release() is fenced on (id, pid, acquired_at),
        // so it can never delete the successor's row (deletes 0 rows).
        await lock.release();
      } catch (e) {
        // #1470: best-effort, but never silent — a swallowed release failure
        // strands a row in gbrain_cycle_locks and the next cycle within the
        // TTL skips with a phantom `cycle_already_running`.
        console.error(`[cycle] lock.release() failed: ${e instanceof Error ? e.message : String(e)} — a row may remain in gbrain_cycle_locks until TTL expiry`);
      }
    }
  }

  const duration_ms = Math.round(performance.now() - start);
  const totals = extractTotals(phaseResults);
  const status = deriveStatus(phaseResults, totals);

  // #1972 (Codex #9): a phase that breaks on abort returns status 'ok' with
  // partial counts. If the abort fired during the LAST selected phase, no
  // between-phase checkAborted ran afterward, so without this guard runCycle
  // would compute an ok/partial status AND stamp last_full_cycle_at — marking
  // a cancelled run as a completed full cycle, which makes the next tick skip
  // work it never actually did. Treat an aborted signal as a non-success run:
  // skip the freshness stamp and report status 'partial' with reason 'aborted'.
  const aborted = cycleSignal?.aborted === true;
  if (aborted && isLockStolenAbort(stolen?.signal, externalSignal)) lockStolenAbort = true;

  // #1972 (Decision 7A gating): attribute force-evicts. The minion worker
  // force-evicts a job 30s after abort and logs "handler ignored abort signal";
  // that log doesn't say WHICH phase blocked. Any phase whose wall-clock exceeds
  // that deadline is a force-evict suspect (e.g. a synchronous lint/backlinks on
  // a huge brain). Name it here so the next production pull tells us whether the
  // remaining gap is backlinks (still uninstrumented per Decision 7A) or already
  // covered. Mirrors the 30s grace timer in src/core/minions/worker.ts (the
  // setTimeout that logs "handler ignored abort signal (force-evicted)").
  const FORCE_EVICT_DEADLINE_MS = 30_000;
  for (const pr of phaseResults) {
    if (pr.duration_ms > FORCE_EVICT_DEADLINE_MS) {
      console.warn(
        `[cycle] phase '${pr.phase}' ran ${Math.round(pr.duration_ms / 1000)}s, exceeding the ` +
        `${FORCE_EVICT_DEADLINE_MS / 1000}s worker force-evict deadline — if this cycle is ` +
        `force-evicted on abort, '${pr.phase}' is the likely cause (#1972).`,
      );
    }
  }

  // v0.38 (codex r1 P0-5): persist per-source cycle completion timestamp
  // when the cycle ran successfully against an explicit source. Read by
  // autopilot's per-source freshness gate next tick. Skipped when:
  //   - opts.sourceId is unset (legacy callers — autopilot still here)
  //   - engine is null (no-DB path)
  //   - status is 'failed' or 'skipped' (don't mark a non-run as fresh)
  //   - dryRun (writes are out of scope)
  //
  // #3504: the write is still best-effort in the sense that it never throws out
  // of runCycle and never aborts the run (the phases already did their work).
  // But a failure is no longer invisible: it is recorded on the report and
  // degrades `status` away from success, so a cycle that could not persist its
  // "done" stamp stops claiming it finished. The cost of writing the wrong
  // timestamp post-failure is still higher than missing a successful write, so
  // the stamp itself is unchanged — only the reporting is.
  let stampWriteFailed: { source_id: string; error: string } | undefined;
  if ((opts.stamp ?? 'full') !== 'none' && opts.sourceId && phases.length > 0 && engine && !dryRun && !aborted && (status === 'ok' || status === 'clean' || status === 'partial')) {
    try {
      const nowIso = new Date().toISOString();
      // #2194 fix #3 (the cycle split): `last_source_cycle_at` is the NEW gate
      // for per-source dispatch (source-scoped phases done). We ALSO keep
      // `last_full_cycle_at` current so doctor's cycle-freshness check and any
      // legacy reader stay valid — it's no longer a *gate* for the brain-wide
      // phases (those gate on autopilot.last_global_at), so writing it on a
      // source-only cycle does not re-introduce the freshness poisoning codex
      // flagged in the rejected skip-based design.
      await engine.updateSourceConfig(opts.sourceId, {
        last_source_cycle_at: nowIso,
        ...(opts.stamp === 'source_only' ? {} : { last_full_cycle_at: nowIso }),
        ...sourceCycleWindowStamp(phaseResults, sourceWindow),
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      // Record it so `--json` consumers and the autopilot runner can see it.
      // stderr alone does not survive a cron run, which is how #2251 stayed
      // invisible while every stamp write failed for weeks.
      stampWriteFailed = { source_id: opts.sourceId, error: message };
      console.warn(`[cycle] failed to write last_source_cycle_at for source ${opts.sourceId}: ${message}`);
    }
  }

  // #3504: a stamp-write failure degrades a successful run to 'partial'. It
  // cannot upgrade or downgrade anything else: 'partial' is already non-success,
  // and 'failed'/'skipped' never reach the stamp block at all. `aborted` still
  // wins the reason slot, since an aborted run is the more fundamental fact.
  const degradedByStamp = stampWriteFailed !== undefined && (status === 'ok' || status === 'clean');
  const effectiveStatus: CycleStatus = aborted ? 'partial' : degradedByStamp ? 'partial' : status;

  return {
    schema_version: '1',
    timestamp,
    duration_ms,
    status: effectiveStatus,
    ...(lockStolenAbort ? { reason: 'lock_stolen' } : aborted ? { reason: 'aborted' } : stampWriteFailed ? { reason: 'stamp_write_failed' } : {}),
    ...(stampWriteFailed ? { stamp_write_failed: stampWriteFailed } : {}),
    ...(reapedLocks ? { reaped_dead_holder_locks: reapedLocks } : {}),
    brain_dir: opts.brainDir,
    phases: phaseResults,
    totals,
  };
}

// ─── Totals + status derivation ────────────────────────────────────

function emptyTotals(): CycleReport['totals'] {
  return {
    lint_fixes: 0,
    backlinks_added: 0,
    pages_synced: 0,
    pages_extracted: 0,
    pages_embedded: 0,
    orphans_found: 0,
    transcripts_processed: 0,
    synth_pages_written: 0,
    patterns_written: 0,
    pages_emotional_weight_recomputed: 0,
    edges_resolved: 0,
    edges_ambiguous: 0,
    purged_sources_count: 0,
    purged_pages_count: 0,
    facts_consolidated: 0,
    consolidate_takes_written: 0,
    phantoms_redirected: 0,
    phantoms_ambiguous: 0,
    phantoms_skipped_drift: 0,
  };
}

function extractTotals(phases: PhaseResult[]): CycleReport['totals'] {
  const t = emptyTotals();
  for (const p of phases) {
    if (p.phase === 'lint' && p.details) {
      t.lint_fixes = Number(p.details.fixed ?? 0);
    } else if (p.phase === 'backlinks' && p.details) {
      t.backlinks_added = Number(p.details.added ?? 0);
    } else if (p.phase === 'sync' && p.details) {
      t.pages_synced = Number(p.details.added ?? 0) + Number(p.details.modified ?? 0);
    } else if (p.phase === 'extract' && p.details) {
      // Pages, not links: the targeted/fs pass plus the bounded stale drain.
      t.pages_extracted = Number(p.details.pages_processed ?? 0) + Number(p.details.stale_pages_drained ?? 0);
    } else if (p.phase === 'embed' && p.details) {
      // In dry-run, use would_embed as the "activity" measure; else embedded.
      const dryRun = p.details.dryRun === true;
      t.pages_embedded = dryRun
        ? Number(p.details.would_embed ?? 0)
        : Number(p.details.embedded ?? 0);
    } else if (p.phase === 'orphans' && p.details) {
      t.orphans_found = Number(p.details.total_orphans ?? 0);
    } else if (p.phase === 'synthesize' && p.details) {
      t.transcripts_processed = Number(p.details.transcripts_processed ?? 0);
      t.synth_pages_written = Number(p.details.pages_written ?? 0);
    } else if (p.phase === 'patterns' && p.details) {
      t.patterns_written = Number(p.details.patterns_written ?? 0);
    } else if (p.phase === 'recompute_emotional_weight' && p.details) {
      t.pages_emotional_weight_recomputed = Number(p.details.pages_recomputed ?? 0);
    } else if (p.phase === 'resolve_symbol_edges' && p.details) {
      t.edges_resolved = Number(p.details.edges_resolved ?? 0);
      t.edges_ambiguous = Number(p.details.edges_ambiguous ?? 0);
    } else if (p.phase === 'purge' && p.details) {
      t.purged_sources_count = Number(p.details.purged_sources_count ?? 0);
      t.purged_pages_count = Number(p.details.purged_pages_count ?? 0);
    } else if (p.phase === 'consolidate' && p.details) {
      t.facts_consolidated = Number(p.details.facts_consolidated ?? 0);
      t.consolidate_takes_written = Number(p.details.takes_written ?? 0);
    } else if (p.phase === 'extract_facts' && p.details) {
      // v0.35.5: phantom-redirect counters live inside the extract_facts
      // phase's details block (the pre-pass runs before the main reconcile
      // loop and stamps its counts in the same phase result).
      t.phantoms_redirected = Number(p.details.phantoms_redirected ?? 0);
      t.phantoms_ambiguous = Number(p.details.phantoms_ambiguous ?? 0);
      t.phantoms_skipped_drift = Number(p.details.phantoms_skipped_drift ?? 0);
    }
  }
  return t;
}

export function deriveStatus(phases: PhaseResult[], totals: CycleReport['totals']): CycleStatus {
  // #4250: exclusion bookkeeping records (the implicit source-cycle scope
  // filter's synthetic skips) are not attempted phases and must not dilute
  // failure aggregation. Pre-fix, an implicit source cycle whose SIX real
  // freshness phases ALL failed still carried seventeen exclusion skips, so
  // `allFailed` was false, status became 'partial', and the stamp gate
  // (which accepts 'partial') marked a totally-failed source fresh —
  // suppressing its retry forever. Score only attempted phases; fall back to
  // the full list if somehow every record is an exclusion (unreachable via
  // current callers — SOURCE_FRESHNESS_PHASES is never empty).
  // Exported for test-only consumption; downstream code should NOT call it.
  const attempted = phases.filter(
    p => p.details?.reason !== 'excluded_from_implicit_source_cycle',
  );
  if (attempted.length > 0) phases = attempted;
  if (phases.length === 0) return 'failed';
  // #6242: nothing ran because every selected phase needed the busy maintenance lease.
  if (phases.every(p => p.details?.reason === 'maintenance_lock_busy')) return 'skipped';
  const anyFailed = phases.some(p => p.status === 'fail');
  const allFailed = phases.every(p => p.status === 'fail');
  const anyWarn = phases.some(p => p.status === 'warn');
  if (allFailed) return 'failed';
  if (anyFailed || anyWarn) return 'partial';
  // All phases 'ok' or 'skipped'. Distinguish clean (no activity) from ok (work done).
  const anyWork =
    totals.lint_fixes > 0 ||
    totals.backlinks_added > 0 ||
    totals.pages_synced > 0 ||
    totals.pages_extracted > 0 ||
    totals.pages_embedded > 0 ||
    totals.pages_emotional_weight_recomputed > 0 ||
    // A7: a code brain runs `gbrain dream` specifically to build the call graph
    // (resolve_symbol_edges). Without these, an edges-only cycle reports 'clean'
    // — indistinguishable from "nothing happened" even when N edges resolved.
    totals.edges_resolved > 0 ||
    totals.edges_ambiguous > 0 ||
    // `gbrain dream --input <file>` implies `--phase synthesize` (a
    // synthesize-only cycle never touches sync/embed/etc, so those totals
    // stay zero even on a genuinely productive run). Without these two, a
    // real synthesize outcome — new pages written, or an already-completed
    // transcript quietly reusing its prior job via the queue's
    // idempotency_key dedupe — is indistinguishable from "nothing happened".
    totals.transcripts_processed > 0 ||
    totals.synth_pages_written > 0;
  return anyWork ? 'ok' : 'clean';
}

// ── Test-only export ───────────────────────────────────────
// `__testing` re-exports otherwise-private helpers so unit tests can pin
// behavior at function granularity without going through a full runCycle.
// Not part of the runtime contract.
export const __testing = {
  deriveStatus,
};
