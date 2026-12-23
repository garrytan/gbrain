/** Carrying gbrain's own fences into a connector re-render (shared by the unmanaged Google and meetings sweeps). */
import { isDeepStrictEqual } from 'node:util';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, replaceOrInsertFactsFence } from '../facts-fence.ts';
import type { StoredBody } from '../facts/file-body-guard.ts';
import { TAKES_FENCE_BEGIN } from '../takes-fence.ts';
import { conceptPreservationHold, preserveCanonicalFences } from '../cycle/concept-publication.ts';
import { parseMarkdown, serializePageToMarkdown } from '../markdown.ts';
import { assertInlineBody } from '../page-body/page-shape.ts';
import { isPrivacyPrivatePage, isPrivatePage } from '../search/private-visibility.ts';
import { carryOwnerTranscriptFence, hasOwnerTranscriptFence } from '../published-works/transcript-fence.ts';
import type { BrainEngine } from '../engine.ts';
import { assertTimelineRowsShown, bodyHasTimelineEntries, materializeTimeline, type TimelineWritePolicy } from '../persistence/canonical-projections.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';
import { intentCarriesPurgedContent } from '../persistence/purged-intent.ts';
import { opError } from '../ops/contract.ts';
import { ITEM_ID_KEYS, pagesCarryingItem } from './page-names.ts';
import type { Page } from '../types.ts';

export const hasFence = (text: string | null | undefined) => [FACTS_FENCE_BEGIN, TAKES_FENCE_BEGIN].some(begin => (text ?? '').includes(begin));

/**
 * GBRA-133 (#7292): facts and takes fences added on the brain (loop extraction, `remember`) are not part of the
 * provider's render. The managed connector carries them into each re-render (connector-sync.ts); the unmanaged one
 * replaced the page with the bare render, so a re-render dropped the fence from the file and the database and the next
 * `extract_facts` expired its facts. Carry them the same way: a render that brings its own fence owns it, and a stored
 * fence the render cannot carry verbatim (below the timeline sentinel, duplicated, unbalanced, unparseable) refuses
 * `connector_fence_below_timeline` instead of expiring its rows.
 * Carries the page's access labels (storedAccessLabels) and a contact's or event's timeline (addedTimelinePolicy) too.
 * Also carries GBrain owner-attached transcript fences (`owner-transcript`) with strict precedence over provider captions.
 * A purge is matched on the page's whole text, so a purged render refuses here: with something carried into it, it would
 * no longer match and the purged text would come back.
 * `rows`: the timeline entries now in the text (a contact's or event's only), for publishCarried. `entries: false` adds none,
 * for a page that is staged and published later.
 */
export async function carryStoredFences(engine: BrainEngine, sourceId: string, slug: string, relPath: string, existing: Page | null, markdown: string, label: string, opts: { entries?: boolean } = {}): Promise<{ markdown: string; rows: number[] }> {
  const out = await withStoredAdditions(engine, sourceId, slug, relPath, existing, markdown, label, opts.entries !== false);
  if (out.markdown !== markdown && await intentCarriesPurgedContent(engine, { source_id: sourceId, slug, intent: { content: markdown } }, { facts: false, pages: true })) {
    throw opError('purged_content', 'purged_content: this page content was purged from this source and cannot be saved again',
      `Its page was left as it is. To let the content back in: gbrain pages unpurge ${slug} --source ${sourceId}`);
  }
  return out;
}

/**
 * Publishes a text `rows` of the page `slug` were carried into. While the text is prepared, one of them can be deleted, alone or
 * with its page, or `get_timeline` can start to leave it out (what it came from was purged), and the text must not show it then.
 * Asked before anything is written, with the page and its rows locked, and again before the commit.
 */
export async function publishCarried<T>(engine: BrainEngine, sourceId: string, slug: string, rows: readonly number[], publish: (engine: BrainEngine) => Promise<T>): Promise<T> {
  if (!rows.length) return publish(engine);
  return maintenanceTransaction(engine, async tx => {
    await assertTimelineRowsShown(tx, rows, { sourceId, slug });
    const published = await publish(tx);
    await assertTimelineRowsShown(tx, rows);
    return published;
  });
}

async function withStoredAdditions(engine: BrainEngine, sourceId: string, slug: string, relPath: string, existing: Page | null, markdown: string, label: string, timelineToo: boolean): Promise<{ markdown: string; rows: number[] }> {
  if (!existing) return { markdown, rows: [] };
  assertInlineBody(existing, label);
  const render = parseMarkdown(markdown, relPath);
  const labels = storedAccessLabels(existing, render.frontmatter);
  let out = Object.keys(labels).length ? withFrontmatter(existing, render, labels, render.tags) : markdown;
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
  const parsed = parseMarkdown(out, relPath);
  const policy = timelineToo ? addedTimelinePolicy(parsed, slug) : undefined;
  const prior = policy ? await engine.readPageSnapshot(slug, { sourceId }) : null;
  if (!prior) return { markdown: out, rows: [] };
  const { timeline, materialized, rows } = await materializeTimeline(engine, parsed, slug, prior, 'preserving', policy);
  return { rows, markdown: materialized ? serializePageToMarkdown({ ...existing, ...parsed, timeline, type: parsed.typeExplicit ? parsed.type : existing.type }, parsed.tags) : out };
}

/**
 * #13087: a contact's or event's render has no dated entries, so every entry on its page was added on the brain, in its text
 * or beside it, and a re-render keeps them all. Undefined for a render that brings its own, and for other connectors.
 */
export function addedTimelinePolicy(render: ReturnType<typeof parseMarkdown>, slug: string): TimelineWritePolicy | undefined {
  return ITEM_ID_KEYS.some(key => render.frontmatter[key] !== undefined) && !bodyHasTimelineEntries(render, slug)
    ? { section: 'omitted', drop: false, preserveOmitted: true } : undefined;
}

const ACCESS_KEYS = ['readable_by', 'readers', 'private_reason', 'access', 'confidentiality', 'pinned_question'] as const;

/**
 * The access labels someone put on the stored page that a provider's render lacks (#13087): a re-render keeps the page's
 * named readers and its private label, and never makes it readable by more people than before.
 */
export function storedAccessLabels(stored: { type?: string | null; frontmatter?: unknown } | null | undefined, rendered: Record<string, unknown>): Record<string, unknown> {
  if (!stored || !isPrivatePage(stored)) return {};
  const own = (stored.frontmatter ?? {}) as Record<string, unknown>;
  const labels: Record<string, unknown> = Object.fromEntries(ACCESS_KEYS.filter(key => own[key] !== undefined && rendered[key] === undefined).map(key => [key, own[key]]));
  if (isPrivacyPrivatePage(stored) && rendered.visibility !== 'private') labels.visibility = 'private';
  return labels;
}

/**
 * The labels a new page of a contact or event starts with (#13087): the same text can be on another page that carries the item's
 * id, live or deleted, which sync didn't recognise or may not bring back, and a new page never makes it readable by more people.
 * A numbered event page (`…-3`) follows the pages at the event's lower numbers too. The new page is private when
 * those pages have different labels, or one is under an access rule that doesn't cover the new name.
 */
export async function itemAccessLabels(engine: BrainEngine, sourceId: string, slug: string, rendered: Record<string, unknown>): Promise<Record<string, unknown>> {
  const idKey = ITEM_ID_KEYS.find(key => typeof rendered[key] === 'string');
  if (!idKey || rendered.visibility === 'private') return {};
  const numbered = idKey === 'event_id' ? slug.match(/^(.*-[0-9a-f]{8})-(\d+)$/) : null;
  const lower = numbered ? Array.from({ length: Number(numbered[2]) - 1 }, (_, i) => (i ? `${numbered[1]}-${i + 1}` : numbered[1]!)) : [];
  const restricted = (await pagesCarryingItem(engine, sourceId, idKey, rendered[idKey] as string, slug, lower)).filter(page => page.ruled || isPrivatePage(page));
  if (!restricted.length) return {};
  const [labels, ...others] = restricted.map(page => storedAccessLabels(page, rendered));
  return !restricted.some(page => page.ruled) && Object.keys(labels!).length && others.every(other => isDeepStrictEqual(other, labels)) ? labels! : { visibility: 'private' };
}

/**
 * GST-7148: tags added on the brain are not part of the provider's render. A checkout file written without them stops
 * matching the page, so every later update of it is refused as `file_database_drift`. Returns `markdown` with `tags` in its
 * frontmatter; the stored rows keep saying who added them.
 */
export function withAddedTags(existing: Page, tags: readonly string[], markdown: string, relPath: string): string {
  if (!tags.length) return markdown;
  const parsed = parseMarkdown(markdown, relPath);
  return tags.every(tag => parsed.tags.includes(tag)) ? markdown : withFrontmatter(existing, parsed, {}, [...new Set([...parsed.tags, ...tags])]);
}

function withFrontmatter(existing: Page, parsed: ReturnType<typeof parseMarkdown>, labels: Record<string, unknown>, tags: string[]): string {
  return serializePageToMarkdown({ ...existing, ...parsed, frontmatter: { ...parsed.frontmatter, ...labels }, type: parsed.typeExplicit ? parsed.type : existing.type }, tags);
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
