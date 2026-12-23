/**
 * gbrain#13603: the two settings extract_atoms needs before it may send
 * anything, the conversation exclusions and the per-run budget. A value that
 * cannot be read or understood stops the run: `budget_usd 0` is an off
 * switch, so a failed read must not turn into the default budget.
 */
import type { BrainEngine } from '../engine.ts';
import type { PhaseResult } from '../cycle.ts';
import { opError, OperationError } from '../ops/contract.ts';
import type { Page } from '../types.ts';
import { isConversationPage, isExcludedConversation, isExcludedPage, loadConversationExclusions, readSendSetting } from './conversation-exclusions.ts';
import { transcriptNames } from './transcript-discovery.ts';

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
    const budgetUsd = raw === '' ? null : raw.trim() ? Number(raw) : NaN;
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

export type AtomSendItem = { kind: 'transcript'; filePath: string; content: string; root?: { path: string } } | { kind: 'page'; slug: string; content: string; contentHash: string; identity?: { pageId: number; revision: string } };

/**
 * Whether an item may still be sent, read right before its model call and
 * again when it joins a batch: a run can take hours, and the exclusions or the
 * page can change meanwhile. Both what was captured (`item.content`) and the
 * page as it is now are tested. A stored page (`item.identity`) that is gone or
 * has another revision by now (a retype changes no content hash) is not sent at all: its title, timeline and type as captured
 * are no longer here to test, and a changed page is offered again as it is now.
 * Any other item is tested by what was captured, like a transcript. `stop` means the exclusions could not be read,
 * so nothing more is sent.
 */
export async function atomSendDecision(engine: Pick<BrainEngine, 'getConfig'>, item: AtomSendItem, page?: Page | null): Promise<'send' | 'excluded' | 'stop'> {
  let patterns: string[];
  try {
    patterns = await loadConversationExclusions(engine);
  } catch (err) {
    if (!(err instanceof OperationError)) throw err;
    console.error(`[extract_atoms] ${err.message} ${err.suggestion ?? ''}`.trimEnd());
    return 'stop';
  }
  if (patterns.length === 0) return 'send';
  if (item.kind === 'page' && item.identity && (!page || Number(page.id) !== item.identity.pageId || page.knowledge_revision !== item.identity.revision)) return 'excluded';
  const names = item.kind === 'transcript' ? transcriptNames(item.filePath, [item.root?.path]) : [item.slug, page?.title];
  if (page && !isConversationPage(page)) return 'send';
  return isExcludedConversation([item.content], patterns, names) || (page && isExcludedPage(page, patterns)) ? 'excluded' : 'send';
}
