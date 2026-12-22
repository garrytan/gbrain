/**
 * Managed connector sync move-carry & strict-private helpers (#13087).
 *
 * Extracted from connector-sync.ts to keep connector publication preparation
 * modular while carrying privacy labels, timeline rows, fences, tags, and
 * cross-slug database references atomically when a connector item moves slugs.
 */
import type { BrainEngine } from '../engine.ts';
import type { SchemaPackManifest } from '../schema-pack/manifest-v1.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import type { WriteRequest } from './model.ts';
import type { ConnectorKind } from './connector-identity.ts';
import type { RegistryCode } from '../error-registry.ts';
import { parseMarkdown } from '../markdown.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import { materializeTimeline } from './canonical-projections.ts';
import { preparePrivateTransition } from './page-prepare.ts';
import { materializedSnapshot } from './segmented-apply.ts';
import { sourceCanonicalGit } from './git-door.ts';
import { isPrivacyPrivatePage } from '../search/private-visibility.ts';
import { conceptPreservationHold, preserveCanonicalFences } from '../cycle/concept-publication.ts';
import { FACTS_FENCE_BEGIN } from '../facts-fence.ts';
import { TAKES_FENCE_BEGIN } from '../takes-fence.ts';
import { intentCarriesPurgedContent } from './purged-intent.ts';
import { carryOwnerTranscriptFence } from '../published-works/transcript-fence.ts';
import { carryLinksFenceText, movedTimelinePolicy } from '../connectors/fence-carry.ts';
import { applyCarriedPrivacyFrontmatter, assertMoveKeepsReaders, migrateMovedConnectorPage, withReadersLeftBehind } from '../connectors/page-move.ts';

/**
 * G6: on a strict (canonical: git) source a private page is a declared database-only class and is never committed
 * (docs/designs/GIT_CANONICAL_MEMORY.md), so a connector import of one (a calendar event the provider marks private,
 * or a re-render of a page already private) publishes no file. Submission and publication decide it the same way.
 */
export async function strictPrivateImport(
  engine: BrainEngine,
  sourceId: string,
  content: string,
  sourcePath: string,
  snapshot: PageSnapshot | null,
  movedSnapshot: PageSnapshot | null = null,
): Promise<boolean> {
  const parsed = parseMarkdown(content, sourcePath);
  const carry = (snapshot && snapshot.page.deleted_at == null ? snapshot : null) ?? movedSnapshot ?? snapshot;
  const frontmatter = { ...parsed.frontmatter };
  applyCarriedPrivacyFrontmatter(carry?.page ?? null, frontmatter);
  return isPrivacyPrivatePage({ type: parsed.type, frontmatter }) && await sourceCanonicalGit(engine, sourceId);
}

/**
 * #7971: the file target of a strict private import, or null when the import is not one. A page turning private (its
 * stored snapshot is live and public) gets the removal of the file it still has in the worktree or at HEAD, which the
 * door commits with the publication (G7a, preparePrivateTransition), so the public file leaves HEAD and no private byte
 * is committed. A page already private, or one without a file, publishes no file.
 */
export async function strictPrivateFile(
  engine: BrainEngine,
  row: Pick<WriteRequest, 'source_id' | 'worktree_id' | 'slug'>,
  content: string,
  sourcePath: string,
  snapshot: PageSnapshot | null,
  movedSnapshot: PageSnapshot | null = null,
): Promise<{ file: Awaited<ReturnType<typeof preparePrivateTransition>> | undefined } | null> {
  if (!await strictPrivateImport(engine, row.source_id, content, sourcePath, snapshot, movedSnapshot)) return null;
  const turning = snapshot && !snapshot.page.deleted_at && !isPrivacyPrivatePage({ type: snapshot.page.type, frontmatter: snapshot.page.frontmatter });
  return { file: turning ? await preparePrivateTransition(engine, row, snapshot) : undefined };
}

export async function prepareMovedConnectorContent(
  engine: BrainEngine,
  opts: {
    row: WriteRequest;
    connector: ConnectorKind;
    sourcePath: string;
    rawContent: string;
    carryFrom?: string;
    rawPurgeContent?: string;
    snapshot: PageSnapshot | null;
    activePack?: SchemaPackManifest;
    serialize: (page: Parameters<typeof carryOwnerTranscriptFence>[0] & Record<string, unknown>, tags: string[]) => string;
    makeRefusal: (code: RegistryCode, message: string, row: WriteRequest, cause: string) => OperationError;
    makeFenceRefusal: (sourceId: string, slug: string, hold: string) => OperationError;
  },
): Promise<{ moved: PageSnapshot | null; carry: PageSnapshot | null; content: string }> {
  const { row, connector, sourcePath, rawContent, carryFrom, rawPurgeContent, snapshot, activePack, serialize, makeRefusal, makeFenceRefusal } = opts;
  const liveSnapshot = snapshot && snapshot.page.deleted_at == null ? snapshot : null;
  const moved = !liveSnapshot && typeof carryFrom === 'string' && carryFrom !== row.slug
    ? await materializedSnapshot(engine, await engine.readPageSnapshot(carryFrom, { sourceId: row.source_id }))
    : null;
  // #13087: screen the un-carried provider render against page purge tombstones before carrying fences/privacy from moved.
  if ((moved || typeof rawPurgeContent === 'string')
    && await intentCarriesPurgedContent(engine, { source_id: row.source_id, slug: row.slug, intent: { content: rawContent, rawPurgeContent } }, { facts: false, pages: true, activePack })) {
    throw opError(
      'purged_content',
      'purged_content: this page content was purged from this source and cannot be saved again.',
      `The replacement render for ${row.slug} in ${row.source_id} matches a page purge tombstone, so nothing was written and the moved page stayed intact. To allow it back in, run gbrain pages unpurge ${row.slug} --source ${row.source_id}.`,
    );
  }
  // A soft-deleted page the same item returns to keeps its fences and labels; one whose slug a moved page takes does not.
  const carry = moved ? { ...moved, page: await withReadersLeftBehind(engine, row.source_id, moved.page, moved.page.slug, row.slug) } : snapshot;
  const parsed = parseMarkdown(rawContent, row.slug, { activePack });
  if (parsed.slug !== row.slug) {
    throw makeRefusal('invalid_params', 'The connector content changes its page identity.', row,
      `The provider content's frontmatter names a slug other than ${row.slug}.`);
  }
  // #5567: carry materialized and database-only timeline rows forward into the connector render.
  const carried = await materializeTimeline(engine, parsed, row.slug, carry, 'preserving', moved ? movedTimelinePolicy(parsed, row.slug) : undefined);
  const hasFence = (text: string | null | undefined) => [FACTS_FENCE_BEGIN, TAKES_FENCE_BEGIN].some(begin => (text ?? '').includes(begin));
  const storedFence = carry && !hasFence(parsed.compiled_truth) && (hasFence(carry.page.compiled_truth) || hasFence(carry.page.timeline));
  const hold = storedFence ? conceptPreservationHold(carry!.page) : null;
  if (hold) throw makeFenceRefusal(row.source_id, row.slug, hold);
  const fenced = storedFence && hasFence(carry!.page.compiled_truth)
    ? preserveCanonicalFences(carry!.page, parsed.compiled_truth) : parsed.compiled_truth;
  const withLinks = carry ? carryLinksFenceText(carry.page.compiled_truth, carry.page.timeline, fenced) : fenced;
  const content = carryOwnerTranscriptFence(
    connector === 'published-works' ? (carry?.page ?? null) : null,
    (carried.materialized || withLinks !== parsed.compiled_truth) && carry
      ? serialize({ ...carry.page, ...parsed, compiled_truth: withLinks, timeline: carried.timeline, type: parsed.typeExplicit ? parsed.type : carry.page.type }, parsed.tags)
      : rawContent,
    sourcePath,
  );
  return { moved, carry, content };
}

export async function assertMovedSnapshotUnchanged(
  tx: BrainEngine,
  row: WriteRequest,
  moved: PageSnapshot | null,
  makeRefusal: (code: RegistryCode, message: string, row: WriteRequest, cause: string) => OperationError,
): Promise<void> {
  if (!moved) return;
  const currentMoved = await tx.readPageSnapshot(moved.page.slug, { sourceId: row.source_id });
  if (!currentMoved || Number(currentMoved.page.id) !== Number(moved.page.id) || currentMoved.revision !== moved.revision) {
    throw makeRefusal('revision_conflict', 'The moved connector page changed during preparation.', row,
      `Page ${moved.page.slug} in ${row.source_id} changed while its replacement ${row.slug} was being prepared.`);
  }
}

export async function applyMovedConnectorMigration(
  tx: BrainEngine,
  sourceId: string,
  slug: string,
  moved: PageSnapshot | null,
  installedPageId: number | undefined,
  clearStaleTargetTags: boolean,
  keepTargetTags: readonly string[] = [],
): Promise<void> {
  if (!moved) return;
  const targetPageId = installedPageId ?? (await tx.readPageSnapshot(slug, { sourceId }))?.page.id;
  if (targetPageId != null && Number(targetPageId) !== Number(moved.page.id)) {
    await assertMoveKeepsReaders(tx, sourceId, moved.page.slug, slug);
    await migrateMovedConnectorPage(tx, sourceId, moved.page.slug, slug, {
      fromPageId: Number(moved.page.id),
      toPageId: Number(targetPageId),
      clearStaleTargetTags,
      keepTargetTags,
    });
  }
}
