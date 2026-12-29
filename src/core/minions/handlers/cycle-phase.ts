/**
 * Phase-wrapper Minion job handlers (built-in; registered by registerBuiltinHandlers in
 * src/commands/jobs.ts for synthesize, patterns, extract_facts,
 * resolve_symbol_edges and recompute_emotional_weight).
 */
import type { BrainEngine } from '../../engine.ts';
import type { MinionHandler } from '../types.ts';

/**
 * Phase-wrapper handlers: thin wrappers over `runPhase` (src/core/executor/phases.ts),
 * which runs the phase through runCycle({ phases: [name] }). Cycle owns the
 * lock + abort signal + progress reporter per D10; the same function runs a
 * phase without a queue for any other executor.
 */
export function makeCyclePhaseHandler(engine: BrainEngine, phase: string): MinionHandler {
  return async (job: any) => {
    const { runPhase } = await import('../../executor/phases.ts');
    // v0.41.38 (codex P2 review): no configured checkout means none (NOT cwd '.'), matching the autopilot-cycle handler
    // + `gbrain dream`; runPhase resolves job.data.repoPath, then sync.repo_path, absolute only (#7630).
    const outcome = await runPhase(engine, phase, {
      repoPath: typeof job.data.repoPath === 'string' ? job.data.repoPath : null,
      signal: job.signal,
      deadlineAtMs: job.deadlineAtMs, // #2781: phases budget sub-work from remaining time
      privateQueueOwnerJobId: job.id,
    });
    return { phase, status: outcome.status, report: outcome.report };
  };
}
