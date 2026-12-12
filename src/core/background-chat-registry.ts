import type { CyclePhase } from './cycle.ts';

export type BackgroundChatPhaseDisposition =
  | { policy: 'guarded'; sites: readonly string[]; summary: string }
  | { policy: 'delegates_guarded'; sites: readonly string[]; summary: string }
  | { policy: 'none'; reason: string };

/**
 * Exhaustive classification of all 34 cycle phases for per-source
 * `sources.config.background_chat` enforcement (PR 1 of E1 / GST-6448).
 *
 * Every entry matches `ALL_PHASES` and `MANAGED_PHASE_TABLE` 1:1 and is pinned
 * by `test/background-chat-phase-registry.test.ts`. PR 2 extends this registry
 * with all built-in Minion jobs and out-of-band background entry points.
 */
export const BACKGROUND_CHAT_PRODUCERS: {
  readonly phases: Readonly<Record<CyclePhase, BackgroundChatPhaseDisposition>>;
} = {
  phases: {
    // ── 19 guarded chat/decide cycle phases ───────────────────────────────
    grade_takes: {
      policy: 'guarded',
      sites: ['src/core/cycle/grade-takes.ts'],
      summary: 'Filters unresolved takes and evidence by permitted sources, closes empty-sourceIds leak, and wraps LLM calls in send-time preflight.',
    },
    propose_takes: {
      policy: 'guarded',
      sites: ['src/core/cycle/propose-takes.ts'],
      summary: 'Filters candidate pages via backgroundChatPermittedSql and wraps take extraction calls in send-time preflight with clean refusal rollback.',
    },
    calibration_profile: {
      policy: 'guarded',
      sites: ['src/core/cycle/calibration-profile.ts', 'src/core/calibration/voice-gate.ts', 'src/core/owner-holder.ts'],
      summary: 'Filters take/owner inputs by permitted sources, suppresses voice-gate template fallback on policy refusal, and refunds unsent BudgetMeter calls.',
    },
    chronicle: {
      policy: 'guarded',
      sites: ['src/core/cycle/chronicle.ts', 'src/core/chronicle/job.ts', 'src/core/chronicle/execute.ts'],
      summary: 'Checks source policy before claim and slot reservation, and releases exact ledger reservations and attempt rows on mid-flight refusal.',
    },
    drift: {
      policy: 'guarded',
      sites: ['src/core/cycle/drift.ts'],
      summary: 'Filters drift candidates via backgroundChatPermittedSql and wraps drift judge calls in send-time preflight with BudgetMeter refund.',
    },
    edge_contradictions: {
      policy: 'guarded',
      sites: ['src/core/cycle/edge-contradictions.ts'],
      summary: 'Keeps deterministic single-value reconciliation on all sources while gating LLM contradiction judging and cross-source link context.',
    },
    standing_questions: {
      policy: 'guarded',
      sites: ['src/core/questions/phase.ts', 'src/core/questions/refresh.ts'],
      summary: 'Keeps model-free syncQuestionPage running while skipping opted-out pin refreshes, disabling incidental search decide/expansion, and refunding on refusal.',
    },
    synthesize_people: {
      policy: 'guarded',
      sites: ['src/core/people/synthesize.ts'],
      summary: 'Intersects consented sources with background_chat policy, filters disclosure rows, and wraps label calls in send-time preflight.',
    },
    extract_atoms: {
      policy: 'guarded',
      sites: ['src/core/cycle/source-atom-policy.ts', 'src/core/cycle/extract-atoms.ts', 'src/core/cycle/extract-atoms-batch-route.ts', 'src/core/ai/batch/lane.ts'],
      summary: 'Unifies background_chat with legacy extract_atoms config across SQL, batch lane submission, and Rust atom_backlog parity.',
    },
    extract_facts: {
      policy: 'guarded',
      sites: ['src/core/ai/decide/sweep.ts', 'src/core/ai/decide/review-lane.ts'],
      summary: 'Keeps deterministic fence fact reconciliation on all sources while guarding conflictSweepTail and review lanes under send-time preflight.',
    },
    synthesize_concepts: {
      policy: 'guarded',
      sites: ['src/core/cycle/synthesize-concepts.ts'],
      summary: 'Entry-guards source eligibility and wraps concept synthesis chat calls in send-time preflight before concept atom queries.',
    },
    synthesize: {
      policy: 'guarded',
      sites: ['src/core/cycle/synthesize.ts', 'src/core/cycle/synthesize-background-chat.ts', 'src/core/cycle/synthesize-verify.ts', 'src/core/cycle/synthesize-child-verify.ts', 'src/core/cycle/synthesize-source-routing.ts'],
      summary: 'Skips opted-out sources in synthesis rotation, stamps child source_incarnation, and wraps triage, verification, and postprocess calls in preflight.',
    },
    patterns: {
      policy: 'guarded',
      sites: ['src/core/cycle/patterns.ts', 'src/core/minions/handlers/subagent-background-chat.ts'],
      summary: 'Checks source eligibility before gathering reflections or submitting child subagents and stamps source_incarnation for replay verification.',
    },
    conversation_facts_backfill: {
      policy: 'guarded',
      sites: ['src/core/cycle/conversation-facts-backfill.ts', 'src/core/facts/conversation-owner-guard.ts', 'src/core/facts/conversation-window-extract.ts', 'src/commands/extract-conversation-facts.ts'],
      summary: 'Unions withheld sources with legacy exclude_sources, tracks contributing owner-card refs, and wraps extraction and slot tagging in preflight.',
    },
    enrich_thin: {
      policy: 'guarded',
      sites: ['src/core/cycle/enrich-thin.ts', 'src/commands/enrich.ts'],
      summary: 'Filters candidate sources via background_chat policy, disables incidental search decide/expansion in background mode, and wraps enrichment in preflight.',
    },
    facts_drain: {
      policy: 'guarded',
      sites: ['src/core/minions/handlers/facts-absorb.ts', 'src/core/facts/backstop.ts'],
      summary: 'Guards facts-absorb and backstop chat extraction with explicit opt-out skip, invalid_source_config deferral, and kind-scoped preflight.',
    },
    fence_repair: {
      policy: 'guarded',
      sites: ['src/core/cycle/fence-repair.ts', 'src/core/repair/fences.ts', 'src/core/fence-repair/repair-tiers.ts'],
      summary: 'Keeps model-free Tier 1 and Tier 2 fence repairs running on all sources while gating Tier 3 and tail LLM calls under unattended cycle mode.',
    },
    content_repair: {
      policy: 'guarded',
      sites: ['src/core/cycle/content-repair.ts', 'src/core/repair/slug-conflicts.ts', 'src/core/content-repair/llm.ts'],
      summary: 'Keeps deterministic slug-conflict repairs running on all sources while gating model judgment calls under unattended cycle mode.',
    },
    skillopt: {
      policy: 'guarded',
      sites: ['src/core/skillopt/cycle-phase.ts', 'src/core/skillopt/background-chat.ts', 'src/core/skillopt/orchestrator.ts', 'src/core/skillopt/rollout.ts', 'src/core/skillopt/write-capture.ts'],
      summary: 'Verifies Turn-0 provenance across skill, benchmark, and held-out files, intersects rollout and write-capture tool scopes without widening, and runs under preflight.',
    },

    // ── 1 sync-delegated phase ────────────────────────────────────────────
    sync: {
      policy: 'delegates_guarded',
      sites: ['src/core/import-background-chat.ts', 'src/core/import-file.ts', 'src/core/embed-stale-images.ts', 'src/core/facts/f6-incremental.ts'],
      summary: 'File sync itself remains active for opted-out sources; reachable import guardrails, opt-in image OCR, stale-image OCR selection, and F6 incremental extraction enforce background_chat.',
    },

    // ── 14 model-free / embedding-only phases (zero chat or decide calls) ─
    lint: { policy: 'none', reason: 'Deterministic filesystem markdown lint only; makes zero chat, decide, or guardrail LLM calls.' },
    backlinks: { policy: 'none', reason: 'Deterministic filesystem backlink audit only; makes zero chat, decide, or guardrail LLM calls.' },
    unindexed_files: { policy: 'none', reason: 'Schedules committed files for next sync via op_checkpoints only; makes zero chat or decide calls.' },
    extract: { policy: 'none', reason: 'Deterministic link and timeline extraction only; makes zero chat, decide, or guardrail LLM calls.' },
    resolve_symbol_edges: { policy: 'none', reason: 'Deterministic code AST symbol-edge resolution on chunks only; makes zero chat or decide calls.' },
    recompute_emotional_weight: { policy: 'none', reason: 'Deterministic SQL scoring into pages.emotional_weight only; makes zero chat or decide calls.' },
    consolidate: { policy: 'none', reason: 'Deterministic embedding-cosine clustering only; makes zero chat, decide, or guardrail LLM calls.' },
    claim_conflicts: { policy: 'none', reason: 'Keyless deterministic SQL claim-conflict detection only; makes zero chat or decide calls.' },
    embed: { policy: 'none', reason: 'Embedding projection requests only (kind embedding); explicitly out of scope so opted-out sources stay searchable.' },
    orphans: { policy: 'none', reason: 'Read-only deterministic orphan page report only; makes zero chat, decide, or guardrail LLM calls.' },
    'schema-suggest': { policy: 'none', reason: 'Deterministic frontmatter and field statistical scan only; makes zero chat or decide calls.' },
    learning_derive: { policy: 'none', reason: 'Deterministic pointer-only learning_items ledger writes only; makes zero chat or decide calls.' },
    purge: { policy: 'none', reason: 'Deterministic tombstone hard-delete and origin-carry cleanup only; makes zero chat or decide calls.' },
    bookkeeping_gc: { policy: 'none', reason: 'Deterministic retention garbage collection on bookkeeping tables and files only; makes zero chat or decide calls.' },
  },
};
