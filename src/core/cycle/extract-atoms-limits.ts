/**
 * gbrain#13603: the two settings extract_atoms needs before it may send
 * anything, the conversation exclusions and the per-run budget. A value that
 * cannot be read or understood stops the run: `budget_usd 0` is an off
 * switch, so a failed read must not turn into the default budget.
 */
import type { BrainEngine } from '../engine.ts';
import type { PhaseResult } from '../cycle.ts';
import { opError, OperationError } from '../ops/contract.ts';
import { loadConversationExclusions, readSendSetting } from './conversation-exclusions.ts';

export const EXTRACT_ATOMS_BUDGET_KEY = 'cycle.extract_atoms.budget_usd';

export interface AtomSendLimits {
  excludePatterns: string[];
  /** The operator's cap, or null when unset (the caller applies its default). */
  budgetUsd: number | null;
}

export async function readAtomSendLimits(engine: Pick<BrainEngine, 'getConfig'>, sourceId: string): Promise<AtomSendLimits | { refused: PhaseResult }> {
  try {
    const excludePatterns = await loadConversationExclusions(engine);
    const raw = await readSendSetting(engine, EXTRACT_ATOMS_BUDGET_KEY);
    const budgetUsd = raw ? Number(raw) : null;
    if (budgetUsd !== null && !(Number.isFinite(budgetUsd) && budgetUsd >= 0)) {
      throw opError('config_error', `${EXTRACT_ATOMS_BUDGET_KEY} is not an amount in dollars, so nothing was sent to a model.`,
        `Set a number, for example: gbrain config set ${EXTRACT_ATOMS_BUDGET_KEY} 0.30 (0 switches the step off).`);
    }
    return { excludePatterns, budgetUsd };
  } catch (err) {
    if (!(err instanceof OperationError)) throw err;
    console.error(`[extract_atoms] ${err.message} ${err.suggestion ?? ''}`.trimEnd());
    return { refused: { phase: 'extract_atoms', status: 'warn', duration_ms: 0, summary: `extract_atoms: ${err.message}`,
      details: { reason: 'send_limits_unreadable', source_id: sourceId, atoms_extracted: 0, transcripts_processed: 0, pages_processed: 0, fix_hint: err.suggestion } } };
  }
}
