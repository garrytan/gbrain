/** Carrying what the brain added to a connector page into its re-render (shared by every unmanaged connector). */
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, replaceOrInsertFactsFence } from '../facts-fence.ts';
import type { StoredBody } from '../facts/file-body-guard.ts';
import { TAKES_FENCE_BEGIN } from '../takes-fence.ts';
import { conceptPreservationHold, preserveCanonicalFences } from '../cycle/concept-publication.ts';
import { parseMarkdown, serializePageToMarkdown } from '../markdown.ts';
import { assertInlineBody, isSegmentedPage } from '../page-body/page-shape.ts';
import { carryOwnerTranscriptFence, hasOwnerTranscriptFence } from '../published-works/transcript-fence.ts';
import type { BrainEngine } from '../engine.ts';
import { pagesLeftFor } from './owner-labels.ts';
import type { Page } from '../types.ts';

/** The stored page a connector renders over, its body whole: one stored in segments is read back as strings, up to 24 MiB (#13252), and marked as such; its `body_bytes` still says it was in segments. `hidden`: also a page a sync hid, whose additions go into the render of an item that comes back. */
export async function storedConnectorPage(engine: BrainEngine, sourceId: string, slug: string, site: string, hidden = false): Promise<Page | null> {
  const page = await engine.getPage(slug, { sourceId, includeDeleted: hidden });
  if (!page || !isSegmentedPage(page)) return page;
  const { wholeBodySnapshot } = await import('../persistence/segmented-apply.ts');
  const whole = (await wholeBodySnapshot(engine, await engine.readPageSnapshot(slug, { sourceId, includeDeleted: hidden }), site))?.page;
  return whole ? { ...whole, body_storage: 'inline', body_bytes: page.body_bytes } : null;
}

/** The live page an item leaves because `render` gives it another name, body whole, with its tags; null when it leaves none. Its additions go into the render, and its records follow when it is retired (#13087). */
export async function pageItemLeaves(engine: BrainEngine, sourceId: string, slug: string, render: Record<string, unknown>, site: string): Promise<{ page: Page; tags: string[] } | null> {
  for (const left of await pagesLeftFor(engine, sourceId, render, slug)) {
    const page = left === slug ? null : await storedConnectorPage(engine, sourceId, left, site);
    if (page) return { page, tags: await engine.getTags(left, { sourceId }) };
  }
  return null;
}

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

/**
 * GBRA-133 (#7292, #8645): the checkout file with one stored state's `## Facts` fence put back, for `replaceableFile`;
 * null when it has a fence of its own.
 */
export function withStoredFactsFence(fileBytes: string, state: StoredBody): string | null {
  const body = state.compiled_truth ?? '';
  const start = body.indexOf(FACTS_FENCE_BEGIN);
  const stop = start === -1 ? -1 : body.indexOf(FACTS_FENCE_END, start + FACTS_FENCE_BEGIN.length);
  const block = stop === -1 ? null : body.slice(start, stop + FACTS_FENCE_END.length);
  return block === null || hasFence(fileBytes) ? null : replaceOrInsertFactsFence(fileBytes, block);
}
