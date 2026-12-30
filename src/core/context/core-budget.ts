/**
 * What context_pack puts in `text` ahead of its cards, within `budget_tokens`: the brief the caller asked for by name
 * (`counterparty`), then the always-loaded core block in the room the brief leaves. The `brief` and `core` fields keep
 * the whole of both.
 */
import { estimateTokens } from '../search/token-budget.ts';
import { decomposeCoreBlock } from './session-start-output.ts';

/** `room` is what the budget leaves after the pack's envelope; null means no budget, and nothing is cut. */
export function packHeadWithinBudget(brief: string, core: { text: string; pages: ReadonlyArray<{ chars: number }> } | null, room: number | null): { briefText: string; coreText: string } {
  const coreText = core?.text ?? '';
  if (room === null) return { briefText: brief, coreText };
  const briefText = estimateTokens(brief) <= room ? brief : noteWithin('[brief omitted: over budget_tokens; the brief field has its items]', room);
  return { briefText, coreText: coreTextWithinBudget(coreText, core?.pages ?? [], room - estimateTokens(briefText)) };
}

const noteWithin = (note: string, room: number): string => (estimateTokens(note) <= room ? note : '');

/**
 * The rendered core block cut to `room` tokens, as the session-start hook fits it to its cap: whole core pages in
 * priority order, then a line naming how many were left out; when no page fits, only a line saying the core was
 * left out (or nothing, when even that line does not fit). A block that fits is returned unchanged.
 */
function coreTextWithinBudget(text: string, pages: ReadonlyArray<{ chars: number }>, room: number): string {
  if (!text || estimateTokens(text) <= room) return text;
  const core = decomposeCoreBlock(text, pages);
  for (let keep = core.pages.length - 1; keep > 0; keep--) {
    const fitted = [core.prelude, ...core.pages.slice(0, keep),
      `[core trimmed to budget_tokens: ${core.pages.length - keep} page(s) left out; the core field and gbrain core show have them]`,
      ...(core.footer ? [core.footer] : [])].filter(Boolean).join('\n\n');
    if (estimateTokens(fitted) <= room) return fitted;
  }
  return noteWithin('[core omitted: over budget_tokens; the core field and gbrain core show have it]', room);
}
