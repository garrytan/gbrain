/**
 * The label mark: a page's privacy label changed on its row and in its file, and nothing else of either (`gbrain repair
 * visibility`). Unlike a label edit that publishes the page again (managed_maintenance_page with label_edit), it reads no
 * body into the import: title, type, tags, text, timeline, chunks, embeddings and facts stay as they are, so a page stored in
 * pieces, a page over the size where an import would split it, and a page with a faulty fence take it like any other, and
 * the fault keeps being reported. A version of the page before it is kept, the trust tier stays, and the label guard moves
 * in the same transaction.
 *
 *   - a managed brain: the maintenance request `managed_maintenance_page_label`, whose file target is the file's own bytes
 *     with the label line changed (page-prepare.ts prepareFileTarget `labelMark`; on a git-canonical source a page that
 *     turns private loses its file instead, as with any other write);
 *   - a brain without managed persistence: repair/label-write.ts writes both in one maintenance transaction.
 */
import type { BrainEngine } from '../engine.ts';
import { serializePageToMarkdown } from '../markdown.ts';
import { opError } from '../ops/contract.ts';
import { bodyUnread, isSegmentedPage, withoutBody } from '../page-body/page-shape.ts';
import { sealPageTextProjection } from '../page-state/text-seal.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { loadActivePackForEngine } from '../schema-pack/engine-resolution.ts';
import { raisePageLabelGuard } from '../trust/page-write.ts';
import { contentHash } from '../utils.ts';
import { scannerSlugRootMode, scannerSourcePath } from '../write-through.ts';
import { withTrustKeep } from './context.ts';
import type { PreparedMutation } from './coordinator.ts';
import { labelEditedFrontmatter, readLabelEdit, type LabelEdit } from './label-edit.ts';
import type { MarkedText } from './label-mark-text.ts';
import type { StreamedFileContent } from './large-file.ts';
import type { WriteRequest } from './model.ts';
import { pageDatabaseOnlyPublication, prepareFileTarget, segmentedContentHash, unreadPageFile } from './page-prepare.ts';
import { bindOrigin } from './origin-guard.ts';
import { sealAppliedPage, segmentedRebuildOwed } from './segmented-apply.ts';

export const LABEL_MARK_INTENT = 'managed_maintenance_page_label';

/** The page's file as gbrain would render it with the edit: what a page with no file yet gets, and what its Git home is judged by. */
export async function labelMarkContent(engine: BrainEngine, snapshot: PageSnapshot, edit: LabelEdit): Promise<string | StreamedFileContent> {
  const frontmatter = labelEditedFrontmatter(snapshot.page.frontmatter ?? {}, edit);
  if (!bodyUnread(snapshot.page)) return serializePageToMarkdown({ ...snapshot.page, frontmatter }, snapshot.tags);
  const content = await unreadPageFile(engine, { ...snapshot, page: { ...withoutBody(snapshot.page), frontmatter } as PageSnapshot['page'] });
  content.frontmatter = frontmatter;
  return content;
}

/**
 * The mark on the row, inside `tx` and under the page's lock, at the revision `snapshot` holds. `marked` is the file's
 * reading before and after, when it has one: a stored content_hash that is the file's own stays the file's own, so the next
 * sync finds the page as the file has it.
 */
export async function applyLabelMark(tx: BrainEngine, snapshot: PageSnapshot, edit: LabelEdit, marked?: MarkedText | null): Promise<void> {
  const { source_id: sourceId, slug } = snapshot.page;
  const pageId = Number(snapshot.page.id);
  const segmented = isSegmentedPage(snapshot.page);
  const [stored] = await tx.executeRaw<{ compiled_truth: string | null; timeline: string | null; content_hash: string | null; sealed: boolean }>(
    'SELECT compiled_truth, timeline, content_hash, text_projection_revision IS NOT DISTINCT FROM knowledge_revision AS sealed FROM pages WHERE id=$1 FOR UPDATE', [pageId]);
  const frontmatter = labelEditedFrontmatter(snapshot.page.frontmatter ?? {}, edit);
  const hash = marked && contentHash(marked.before) === stored!.content_hash ? contentHash(marked.after)
    : segmented ? await segmentedContentHash(tx, snapshot, snapshot.tags, frontmatter)
      : contentHash({ ...snapshot.page, compiled_truth: stored!.compiled_truth ?? '', timeline: stored!.timeline ?? '', frontmatter, tags: snapshot.tags });
  const rebuildOwed = segmented && await segmentedRebuildOwed(tx, pageId);
  await tx.createVersion(slug, { sourceId });
  await withTrustKeep(tx, ['pages'], async () => {
    const [row] = await tx.executeRaw<{ frontmatter: Record<string, unknown> }>(`UPDATE pages SET frontmatter=(COALESCE(frontmatter,'{}'::jsonb) - $2::text[]) || $3::text::jsonb, content_hash=$4, updated_at=now()
      WHERE id=$1 RETURNING frontmatter`, [pageId, edit.remove, JSON.stringify(edit.set), hash]);
    if (Object.entries(edit.set).some(([key, value]) => JSON.stringify(row?.frontmatter?.[key]) !== JSON.stringify(value))) {
      throw opError('storage_error', `${sourceId}:${slug} did not take its label, so nothing was written.`, 'Run gbrain doctor --json and report it to the user.');
    }
  });
  if (segmented) await sealAppliedPage(tx, pageId, { complete: stored!.sealed, rebuildOwed });
  else if (stored!.sealed) await sealPageTextProjection(tx, slug, sourceId);
  await raisePageLabelGuard(tx, sourceId, slug);
}

/** `managed_maintenance_page_label`: `label_edit` at `expected_revision`. */
export async function prepareLabelMark(engine: BrainEngine, row: WriteRequest): Promise<PreparedMutation> {
  const edit = readLabelEdit(row.intent?.label_edit);
  const snapshot = await engine.readPageSnapshot(row.slug, { sourceId: row.source_id });
  if (!edit || !snapshot || snapshot.revision !== row.intent?.expected_revision) throw opError('revision_conflict', `${row.source_id}:${row.slug} changed after it was read, so its label was not written.`,
    'Preview gbrain repair visibility again; the page is listed with its current state.');
  // silent-read-ok: a missing schema pack reads the file untyped, as every other file comparison does.
  const pack = await loadActivePackForEngine(engine, { remote: false, sourceId: row.source_id }).catch(() => null);
  let marked: MarkedText | null = null;
  const file = row.worktree_id ? await prepareFileTarget(engine, row, snapshot, await labelMarkContent(engine, snapshot, edit), undefined,
    { activePack: pack?.manifest, labelMark: { edit, read: reading => { marked = reading; } } }) : undefined;
  const sourcePath = file && file.content !== null && !snapshot.page.source_path ? scannerSourcePath(file.root, file.path, await scannerSlugRootMode(engine, row.source_id, file.root)) : undefined;
  return { observedRevision: snapshot.revision, file, ...await pageDatabaseOnlyPublication(engine, row, file),
    apply: async tx => {
      await applyLabelMark(tx, snapshot, edit, marked);
      if (sourcePath) await bindOrigin(tx, { sourceId: row.source_id, slug: row.slug, sourcePath, onlyIfUnset: true });
      return { status: 'created_or_updated', slug: row.slug, source_id: row.source_id, chunks: 0, noop: false };
    } };
}
