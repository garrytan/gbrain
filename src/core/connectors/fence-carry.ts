/** Carrying gbrain's own fences into a connector re-render (shared by the unmanaged Google and meetings sweeps). */
import { FACTS_FENCE_BEGIN } from '../facts-fence.ts';
import { TAKES_FENCE_BEGIN } from '../takes-fence.ts';
import { locateLinksFence, replaceOrInsertLinksFence } from '../links-fence.ts';
import { conceptPreservationHold, preserveCanonicalFences } from '../cycle/concept-publication.ts';
import { parseMarkdown, serializePageToMarkdown } from '../markdown.ts';
import { assertInlineBody } from '../page-body/page-shape.ts';
import { bodyHasTimelineEntries, materializedHistoryRanges, materializeTimeline, type TimelineWritePolicy } from '../persistence/canonical-projections.ts';
import type { BrainEngine } from '../engine.ts';
import { carryOwnerTranscriptFence, hasOwnerTranscriptFence } from '../published-works/transcript-fence.ts';
import type { Page } from '../types.ts';

export const hasFence = (text: string | null | undefined) => [FACTS_FENCE_BEGIN, TAKES_FENCE_BEGIN].some(begin => (text ?? '').includes(begin));

/** Carry a stored `## Links` fence block from prior section text into `targetBody` when `targetBody` lacks one. */
export function carryLinksFenceText(
  priorPrimary: string | null | undefined,
  priorSecondary: string | null | undefined,
  targetBody: string,
): string {
  if (locateLinksFence(targetBody)) return targetBody;
  for (const text of [priorPrimary, priorSecondary]) {
    if (!text) continue;
    const loc = locateLinksFence(text);
    if (loc) return replaceOrInsertLinksFence(targetBody, text.slice(loc.start, loc.end));
  }
  return targetBody;
}

/**
 * GBRA-133 (#7292): facts, takes, and links fences added on the brain (loop extraction, `remember`, `add_link`) are not
 * part of the provider's render. The managed connector carries them into each re-render (connector-sync.ts); the unmanaged
 * one replaced the page with the bare render, so a re-render dropped the fence from the file and the database and the next
 * `extract_facts` expired its facts. Carry them the same way: a render that brings its own fence owns it, and a stored
 * fence the render cannot carry verbatim (below the timeline sentinel, duplicated, unbalanced, unparseable) refuses
 * `connector_fence_below_timeline` instead of expiring its rows.
 * Also carries GBrain owner-attached transcript fences (`owner-transcript`) with strict precedence over provider captions.
 */
export async function carryStoredFences(sourceId: string, slug: string, relPath: string, existing: Page | null, markdown: string, label: string): Promise<string> {
  if (!existing) return markdown;
  assertInlineBody(existing, label);
  let out = markdown;
  const hasStoredConceptFence = hasFence(existing.compiled_truth) || hasFence(existing.timeline);
  const hasStoredLinksFence = Boolean(locateLinksFence(existing.compiled_truth) || (existing.timeline && locateLinksFence(existing.timeline)));
  if (hasStoredConceptFence || hasStoredLinksFence) {
    const parsed = parseMarkdown(out, relPath);
    let nextBody = parsed.compiled_truth;
    if (hasStoredConceptFence && !hasFence(nextBody)) {
      const hold = conceptPreservationHold(existing);
      if (hold) throw (await import('../persistence/connector-sync.ts')).connectorFenceRefusal(sourceId, slug, hold);
      nextBody = preserveCanonicalFences(existing, nextBody);
    }
    if (hasStoredLinksFence) {
      nextBody = carryLinksFenceText(existing.compiled_truth, existing.timeline, nextBody);
    }
    if (nextBody !== parsed.compiled_truth) {
      out = serializePageToMarkdown({ ...existing, ...parsed, compiled_truth: nextBody,
        type: parsed.typeExplicit ? parsed.type : existing.type }, parsed.tags);
    }
  }
  if (hasOwnerTranscriptFence(existing.compiled_truth)) {
    out = carryOwnerTranscriptFence(existing, out, relPath);
  }
  return out;
}

/**
 * #13087: how a moved page's timeline is written into its replacement. A render with no dated entries says nothing about
 * the entries the old page held, so those are kept; one that renders its own owns them, as in a re-render in place.
 */
export function movedTimelinePolicy(render: Parameters<typeof bodyHasTimelineEntries>[0], slug: string): TimelineWritePolicy | undefined {
  return bodyHasTimelineEntries(render, slug) ? undefined : { section: 'omitted', drop: false, preserveOmitted: true };
}

/**
 * #13087: writes the stored timeline rows a moved page holds into the unmanaged re-render, as the managed connector does
 * (connector-sync-move.ts). Without them the next extraction reads the moved page_versions, finds the entries missing from
 * the text and retracts their rows. A page re-rendered in place keeps the entries an earlier move wrote back.
 */
export async function carryStoredTimeline(engine: BrainEngine, sourceId: string, slug: string, relPath: string, existing: Page | null, markdown: string): Promise<string> {
  if (!existing) return markdown;
  const moved = existing.slug !== slug;
  if (!moved && !materializedHistoryRanges(`${existing.compiled_truth}\n${existing.timeline ?? ''}`).length) return markdown;
  const prior = await engine.readPageSnapshot(existing.slug, { sourceId });
  if (!prior) return markdown;
  assertInlineBody(prior.page, 'connector timeline carry');
  const parsed = parseMarkdown(markdown, relPath);
  const { timeline, materialized } = await materializeTimeline(engine, parsed, slug, prior, 'preserving', moved ? movedTimelinePolicy(parsed, slug) : undefined);
  if (!materialized) return markdown;
  return serializePageToMarkdown({ ...existing, ...parsed, timeline, type: parsed.typeExplicit ? parsed.type : existing.type }, parsed.tags);
}
