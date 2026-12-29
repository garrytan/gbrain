/**
 * Maintenance phases as plain functions: `runPhase(engine, name, ctx)` runs one
 * dream-cycle phase synchronously, with the same code the Minions phase
 * handlers run (they are thin wrappers over it, see
 * src/core/minions/handlers/cycle-phase.ts). Any executor, or an operation
 * answering a caller, can run a phase without a queue.
 *
 * `runCycle` stays the single source of truth for phase semantics: it owns the
 * gbrain_cycle_locks leases, the abort signal and the per-phase reporting.
 * This module adds the catalogue (what each phase is, whether it spends on a
 * model, whether it spawns subagents) and the job-free entry point.
 */
import { isAbsolute } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import type { CyclePhase, CycleReport, PhaseResult } from '../cycle.ts';
import { PHASE_SCOPE, type PhaseScope } from '../cycle/phase-scope.ts';

export interface PhaseInfo {
  phase: CyclePhase;
  description: string;
  scope: PhaseScope;
  /** The phase calls a paid model (chat or embeddings) when it has work. */
  spends_llm: boolean;
  /** The phase spawns subagent jobs (an agent loop) rather than single model calls. */
  spawns_subagents: boolean;
}

const D: Record<CyclePhase, [string, boolean, boolean]> = {
  lint: ['Lint pages and report (or fix) frontmatter and link problems', false, false],
  backlinks: ['Check and fix back-links between pages', false, false],
  sync: ['Import new and changed files from the source repository', false, false],
  fence_repair: ['Repair held and stored malformed facts/takes fences', false, false],
  content_repair: ['Repair slug conflicts and other content-repair kinds', false, false],
  unindexed_files: ['Schedule committed files that have no page for a re-screen', false, false],
  synthesize: ['Synthesize reflections and pages from new conversation transcripts', true, true],
  extract: ['Extract links and timeline entries from changed pages', false, false],
  extract_facts: ['Reconcile the facts index from page facts fences', false, false],
  extract_atoms: ['Extract atom pages from transcripts, articles and meetings (pack-gated)', true, false],
  resolve_symbol_edges: ['Resolve code symbol edges', false, false],
  patterns: ['Find cross-session patterns in recent reflections', true, true],
  synthesize_concepts: ['Synthesize concept pages from atoms (pack-gated)', true, false],
  recompute_emotional_weight: ['Recompute page emotional weight from tags and takes', false, false],
  propose_takes: ['Propose gradeable takes from prose for review', true, false],
  grade_takes: ['Grade unresolved takes against evidence', true, false],
  calibration_profile: ['Aggregate resolved takes into a calibration profile', true, false],
  edge_contradictions: ['Flag conflicting temporal typed edges', true, false],
  claim_conflicts: ['File keyless typed-claim conflicts as decide proposals', false, false],
  synthesize_people: ['Label people candidates with a model (default off)', true, false],
  drift: ['Judge soft-band takes against recent evidence and write a drift report', true, false],
  standing_questions: ['Refresh pinned standing questions', true, false],
  chronicle: ['Extract Life Chronicle events from meetings, conversations and calendar pages', true, false],
  facts_drain: ['Run queued facts-absorb work inline, bounded per run and per day', true, false],
  conversation_facts_backfill: ['Backfill facts from older conversation pages', true, false],
  skillopt: ['Optimize skills from recorded outcomes', true, false],
  embed: ['Embed pages and chunks that have no current embedding', true, false],
  orphans: ['Find and report orphan pages', false, false],
  'schema-suggest': ['Suggest schema-pack changes from page usage', false, false],
  learning_derive: ['Record what this cycle learned in the learning ledger', false, false],
  purge: ['Hard-delete soft-deleted pages and expired archived sources past the recovery window', false, false],
  bookkeeping_gc: ['Collect retention-bound bookkeeping rows and files', false, false],
};

/** Every cycle phase, in cycle order, with its catalogue entry. */
export async function listPhases(): Promise<PhaseInfo[]> {
  const { ALL_PHASES } = await import('../cycle.ts');
  return ALL_PHASES.map(phaseInfo);
}

export function phaseInfo(phase: CyclePhase): PhaseInfo {
  const [description, spends_llm, spawns_subagents] = D[phase];
  return { phase, description, scope: PHASE_SCOPE[phase], spends_llm, spawns_subagents };
}

export function isKnownPhase(name: string): name is CyclePhase {
  return Object.hasOwn(D, name);
}

export interface PhaseRunContext {
  sourceId?: string;
  signal?: AbortSignal;
  /** Absolute wall-clock deadline (epoch ms); phases budget bounded sub-work from it. */
  deadlineAtMs?: number | null;
  dryRun?: boolean;
  /** The checkout; defaults to `sync.repo_path` (absolute only), else none. */
  repoPath?: string | null;
  /** Owner id for phase-created private dream-inline queues (a Minions job id). */
  privateQueueOwnerJobId?: number | null;
  /** Fail-closed: anything but strict false is treated as a remote caller. */
  remote?: boolean;
  /** propose_takes as the only phase of a short slice: its own budget instead of the cycle's (see ProposeTakesOpts.slice). */
  proposeTakesSlice?: { budgetMs: number; minCallMs: number };
}

export interface PhaseRunOutcome {
  phase: CyclePhase;
  status: CycleReport['status'];
  /** The phase's own result row, when the cycle ran it. */
  result: PhaseResult | null;
  report: CycleReport;
}

/** The checkout a phase runs against: an explicit absolute path, else `sync.repo_path` when absolute, else none. */
export async function resolvePhaseRepoPath(engine: BrainEngine, explicit?: string | null): Promise<string | null> {
  const configured: string | null = typeof explicit === 'string'
    ? explicit
    : ((await engine.getConfig('sync.repo_path')) ?? null);
  // #7630: a relative path names whatever directory the process runs from, so it is no checkout either.
  return configured && isAbsolute(configured) ? configured : null;
}

/** Runs one phase now, in this process, through runCycle (which owns the leases). */
export async function runPhase(engine: BrainEngine, phase: string, ctx: PhaseRunContext = {}): Promise<PhaseRunOutcome> {
  if (!isKnownPhase(phase)) throw new Error(`unknown maintenance phase "${phase}"`);
  const { runCycle } = await import('../cycle.ts');
  const report = await runCycle(engine, {
    brainDir: await resolvePhaseRepoPath(engine, ctx.repoPath),
    phases: [phase],
    signal: ctx.signal,
    deadlineAtMs: ctx.deadlineAtMs ?? null,
    ...(ctx.dryRun ? { dryRun: true } : {}),
    ...(ctx.sourceId ? { sourceId: ctx.sourceId } : {}),
    ...(ctx.privateQueueOwnerJobId != null ? { privateQueueOwnerJobId: ctx.privateQueueOwnerJobId } : {}),
    ...(ctx.remote !== undefined ? { remote: ctx.remote } : {}),
    ...(ctx.proposeTakesSlice ? { proposeTakesSlice: ctx.proposeTakesSlice } : {}),
  });
  return { phase, status: report.status, result: report.phases.find(p => p.phase === phase) ?? null, report };
}
