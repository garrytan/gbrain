/**
 * context_pack's core-memory block within `budget_tokens`: the pack's `text` carries the core block, and the budget
 * bounds `text`, so the block is cut the way the session-start hook fits it to its cap. The pack's `core` field keeps
 * the whole block.
 */
import { estimateTokens } from '../search/token-budget.ts';
import { decomposeCoreBlock } from './session-start-output.ts';

/**
 * The rendered core block cut to `room` tokens, as the session-start hook fits it to its cap: whole core pages in
 * priority order, then a line naming how many were left out; when no page fits, only a line saying the core was
 * left out (or nothing, when even that line does not fit). A block that fits is returned unchanged.
 */
export function coreTextWithinBudget(text: string, pages: ReadonlyArray<{ chars: number }>, room: number): string {
  if (estimateTokens(text) <= room) return text;
  const core = decomposeCoreBlock(text, pages);
  for (let keep = core.pages.length - 1; keep > 0; keep--) {
    const fitted = [core.prelude, ...core.pages.slice(0, keep),
      `[core trimmed to budget_tokens: ${core.pages.length - keep} page(s) left out; the core field and gbrain core show have them]`,
      ...(core.footer ? [core.footer] : [])].filter(Boolean).join('\n\n');
    if (estimateTokens(fitted) <= room) return fitted;
  }
  const omitted = '[core omitted: over budget_tokens; the core field and gbrain core show have it]';
  return estimateTokens(omitted) <= room ? omitted : '';
}
