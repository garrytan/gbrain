/** Carrying what the brain added to a connector page into its re-render (shared by every unmanaged connector). */
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, parseFactsFence, replaceOrInsertFactsFence } from '../facts-fence.ts';
import type { StoredBody } from '../facts/file-body-guard.ts';
import { parseTakesFence, TAKES_FENCE_BEGIN } from '../takes-fence.ts';
import { conceptPreservationHold, preserveCanonicalFences } from '../cycle/concept-publication.ts';
import { parseMarkdown, serializePageToMarkdown } from '../markdown.ts';
import { assertInlineBody, bodyUnread, isSegmentedPage } from '../page-body/page-shape.ts';
import { carryOwnerTranscriptFence, hasOwnerTranscriptFence } from '../published-works/transcript-fence.ts';
import type { BrainEngine } from '../engine.ts';
import { loadFenceChunkOverlay } from '../eligibility/fence-overlay.ts';
import { hasOwnText } from '../google/own-text.ts';
import { pagesLeftFor } from './owner-labels.ts';
import type { Page } from '../types.ts';

/** The stored page a connector renders over, its body whole: one stored in segments is read back as strings, up to 24 MiB (#13252), and marked as such; its `body_bytes` still says it was in segments. `hidden`: also a page a sync hid, whose additions go into the render of an item that comes back. */
export async function storedConnectorPage(engine: BrainEngine, sourceId: string, slug: string, site: string, hidden = false): Promise<Page | null> {
  const page = await engine.getPage(slug, { sourceId, includeDeleted: hidden });
  const movable = async (page: Page) => page.deleted_at ? { ...page, ...await withFencesInBody(page) } : page;
  if (!page || !isSegmentedPage(page)) return page && movable(page);
  const { wholeBodySnapshot } = await import('../persistence/segmented-apply.ts');
  const whole = (await wholeBodySnapshot(engine, await engine.readPageSnapshot(slug, { sourceId, includeDeleted: hidden }), site))?.page;
  return whole ? movable({ ...whole, body_storage: 'inline', body_bytes: page.body_bytes }) : null;
}

/**
 * The live page an item leaves because `render` gives it another name, body whole, with its tags; null when it leaves none.
 * Its additions go into the render, and its records follow when it is retired (#13087). `'kept'`: it leaves one whose text
 * would show more than readers get there, or whose tables can't be read, so that page stays and the render takes no
 * additions, from an older page either.
 * `leftFor`: the item's earlier pages (pagesLeftFor), read once for this and carryOwnText.
 */
export async function pageItemLeaves(engine: BrainEngine, sourceId: string, slug: string, leftFor: readonly string[], site: string): Promise<{ page: Page; tags: string[] } | 'kept' | null> {
  let kept = false;
  for (const left of leftFor) {
    const page = left === slug ? null : await storedConnectorPage(engine, sourceId, left, site);
    if (!page) continue;
    Object.assign(page, await withFencesInBody(page));
    if (!conceptPreservationHold(page) && !await holdsBackRows(engine, sourceId, page)) return { page, tags: await engine.getTags(left, { sourceId }) };
    kept = true;
  }
  return kept ? 'kept' : null;
}

/** A page's text with its facts and takes tables above the timeline, where a render can carry them: `gbrain takes add` puts a table below a dated entry. Null when it has none there, or none that can be moved whole. No repair reaches a hidden page, so one that comes back needs this too. */
export async function withFencesInBody(page: Page): Promise<{ compiled_truth: string; timeline: string } | null> {
  return !bodyUnread(page) && hasFence(page.timeline) ? (await import('../repair/connector-fences.ts')).relocateTimelineFences(page) : null;
}

/** Whether readers get less of the page's facts table than its text says; a copy of that text would show them the rest. */
const holdsBackRows = async (engine: BrainEngine, sourceId: string, page: Page): Promise<boolean> =>
  !!(await loadFenceChunkOverlay(engine, { sourceId, slug: page.slug, compiled_truth: page.compiled_truth, timeline: page.timeline }, { hideHeld: true }))?.omit.size;

/**
 * Whether what `from` holds can go to `to`, the page its item has now: the text of `to` has every row of the facts and
 * takes tables of `from` as it stands there, no row the database keeps under one of those numbers says otherwise, and `to`
 * has every tag and every line somebody wrote on `from`. Otherwise `from` stays live, as with two earlier pages that both hold facts. False too when `to` is gone.
 */
export async function canHandOver(engine: BrainEngine, sourceId: string, from: string, to: string): Promise<boolean> {
  const old = await storedConnectorPage(engine, sourceId, from, 'Google connector hand-over'), now = await storedConnectorPage(engine, sourceId, to, 'Google connector hand-over');
  if (!now) return false;
  if (!old) return true;
  if (conceptPreservationHold({ ...old, ...await withFencesInBody(old) }) || await holdsBackRows(engine, sourceId, old)) return false;
  // Compared as text: on a brain that does not manage its writes, the rows of the new text are read into tables later.
  const rows = (page: Page) => {
    const parts = [page.compiled_truth, page.timeline ?? ''].map(text => ({ facts: parseFactsFence(text), takes: parseTakesFence(text) }));
    if (parts.some(part => part.facts.warnings.length || part.takes.warnings.length)) return null;
    return new Map(parts.flatMap(({ facts, takes }) => [
      ...facts.facts.map(f => [`facts ${f.rowNum}`, { claim: f.claim, active: f.active, closed: f.visibility === 'private' }] as const),
      ...takes.takes.map(t => [`takes ${t.rowNum}`, { claim: t.claim, active: t.active, closed: false }] as const)]) as Array<[string, { claim: string; active: boolean; closed: boolean }]>);
  };
  const before = rows(old), after = rows(now);
  if (!before || !after) return false;
  for (const [key, row] of before) {
    const there = after.get(key);
    if (!there || there.claim !== row.claim || there.active !== row.active || there.closed !== row.closed) return false;
  }
  const stored = await engine.executeRaw<{ key: string; text: string; here: boolean; active: boolean; closed: boolean }>(`SELECT 'facts ' || row_num AS key, fact AS text, source_markdown_slug = $2 AS here,
      expired_at IS NULL AS active, visibility = 'private' AS closed FROM facts WHERE source_id = $1 AND source_markdown_slug IN ($2, $3) AND row_num IS NOT NULL
    UNION ALL SELECT 'takes ' || row_num, claim, page_id = $4, active, false FROM takes WHERE page_id IN ($4, $5)`, [sourceId, from, to, old.id, now.id]);
  const there = new Map(stored.filter(row => !row.here).map(row => [row.key, row]));
  for (const row of stored) {
    if (!row.here) continue;
    if (row.active && !before.has(row.key)) return false;
    const other = there.get(row.key);
    if (other && (other.text !== row.text || other.active !== row.active || other.closed && !row.closed)) return false;
  }
  const tags = new Set(await engine.getTags(to, { sourceId }));
  return (await engine.getTags(from, { sourceId })).every(tag => tags.has(tag)) && hasOwnText(engine, old, now);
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

/**
 * The render of an unmanaged connector with what the brain added to the item's page: the live one here, the one it leaves
 * because it got another name, or its hidden one. `leftFor`: the pages renderWithOwnText takes the item's notes from.
 * The managed connector does the same (connector-sync.ts).
 */
export async function carryItemAdditions(engine: BrainEngine, sourceId: string, slug: string, relPath: string, existing: Page | null, markdown: string, label: string): Promise<{ markdown: string; leftFor: string[] }> {
  const earlier = await pagesLeftFor(engine, sourceId, parseMarkdown(markdown, relPath).frontmatter, slug);
  const leaves = await pageItemLeaves(engine, sourceId, slug, earlier, label);
  // A sync stopped between writing this page and hiding the earlier one leaves both: the tags go along again, so the earlier page can still be handed over.
  const left = leaves === 'kept' || existing && leaves && !await canHandOver(engine, sourceId, leaves.page.slug, slug) ? null : leaves;
  markdown = await carryStoredFences(sourceId, slug, relPath, existing ?? left?.page ?? (leaves === 'kept' ? null : await storedConnectorPage(engine, sourceId, slug, label, true)), markdown, label);
  const parsed = parseMarkdown(markdown, relPath);
  if (left?.tags.some(tag => !parsed.tags.includes(tag))) {
    parsed.tags = [...new Set([...parsed.tags, ...left.tags])].sort();
    markdown = serializePageToMarkdown({ ...left.page, ...parsed, type: parsed.typeExplicit ? parsed.type : left.page.type } as Page, parsed.tags);
  }
  return { markdown, leftFor: existing ? [] : earlier };
}

/** What the sync says when canHandOver is false for the page an item leaves. */
export const keptApart = (tag: string, slug: string, movedTo: string): string =>
  `[${tag}] ${slug} stays next to ${movedTo}: both are pages of one item, and each holds notes, facts, takes or tags the other lacks`;
