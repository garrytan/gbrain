/** Carrying what the brain added to a connector page into its re-render (shared by every unmanaged connector). */
import { FACTS_FENCE_BEGIN } from '../facts-fence.ts';
import { TAKES_FENCE_BEGIN } from '../takes-fence.ts';
import { conceptPreservationHold, preserveCanonicalFences } from '../cycle/concept-publication.ts';
import { parseMarkdown, serializePageToMarkdown } from '../markdown.ts';
import { assertInlineBody } from '../page-body/page-shape.ts';
import { carryOwnerTranscriptFence, hasOwnerTranscriptFence } from '../published-works/transcript-fence.ts';
import type { Page } from '../types.ts';

export const hasFence = (text: string | null | undefined) => [FACTS_FENCE_BEGIN, TAKES_FENCE_BEGIN].some(begin => (text ?? '').includes(begin));

/**
 * GBRA-133 (#7292): facts and takes fences added on the brain (loop extraction, `remember`) are not part of the
 * provider's render. The managed connector carries them into each re-render (connector-sync.ts); the unmanaged one
 * replaced the page with the bare render, so a re-render dropped the fence from the file and the database and the next
 * `extract_facts` expired its facts. Carry them the same way: a render that brings its own fence owns it, and a stored
 * fence the render cannot carry verbatim (below the timeline sentinel, duplicated, unbalanced, unparseable) refuses
 * `connector_fence_below_timeline` instead of expiring its rows.
 * Also carries GBrain owner-attached transcript fences (`owner-transcript`) with strict precedence over provider captions,
 * and the page's timeline: no connector renders one, so every line in it was added on the brain.
 */
export async function carryStoredFences(sourceId: string, slug: string, relPath: string, existing: Page | null, markdown: string, label: string): Promise<string> {
  if (!existing) return markdown;
  assertInlineBody(existing, label);
  let out = markdown;
  if (hasFence(existing.compiled_truth) || hasFence(existing.timeline)) {
    const parsed = parseMarkdown(out, relPath);
    if (!hasFence(parsed.compiled_truth)) {
      const hold = conceptPreservationHold(existing);
      if (hold) throw (await import('../persistence/connector-sync.ts')).connectorFenceRefusal(sourceId, slug, hold);
      out = serializePageToMarkdown({ ...existing, ...parsed, compiled_truth: preserveCanonicalFences(existing, parsed.compiled_truth),
        type: parsed.typeExplicit ? parsed.type : existing.type }, parsed.tags);
    }
  }
  if (hasOwnerTranscriptFence(existing.compiled_truth)) {
    out = carryOwnerTranscriptFence(existing, out, relPath);
  }
  const timeline = existing.timeline?.trim();
  if (timeline && !parseMarkdown(out, relPath).timeline?.trim()) out = `${out.trimEnd()}\n\n<!-- timeline -->\n\n${timeline}\n`;
  return out;
}
