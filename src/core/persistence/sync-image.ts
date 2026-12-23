/**
 * #6529: managed sync's image branch. With `GBRAIN_EMBEDDING_MULTIMODAL=true`
 * (`isMultimodalEnabled`, the predicate `embed --stale --images` and the import walker use), a frozen
 * image entry is imported through the coordinated image importer
 * (`importImageFile` with `prepare`, as `gbrain import` does in
 * import-prepare.ts) instead of being held as `managed_image_sync_unsupported`.
 * The frozen content is the image's bytes as base64 (never a UTF-8 decode);
 * `rawHash` stays the sha256 of the file bytes, so the publication's
 * working-tree check (`syncRawHash`) and the hash no-op work unchanged. OCR
 * and the multimodal vector are provider work the owner does at preparation,
 * inside the sync preparation budget; `--no-embed` skips both. The page's
 * `source_path` is recorded on every publication, a hash no-op included.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { importImageFile } from '../import-file.ts';
import type { OperationError } from '../ops/contract.ts';
import type { RegistryCode } from '../error-registry.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { ownerImportTrust } from '../trust/channel.ts';
import { enterClaimStep, type ClaimPhaseClock } from './claim-phase.ts';
import { sha256 } from './digest.ts';
import type { PreparedMutation } from './coordinator.ts';
import type { WriteRequest } from './model.ts';
import type { PreparedContentImport } from './prepared-import.ts';
import { bindOrigin } from './origin-guard.ts';
import {
  attachRenamedImagePage,
  deleteRenamedImageAssetFile,
  folderAccessWidened,
  hasExposedForeignSlugAttachments,
  hasUnprotectedDerivedFromDependents,
  isImageHoldOrigin,
  previewImageRenameWidensFolderAccess,
  readImageFolderAccessState,
  rebindRenamedImageSlugAttachments,
  type ImageRefusalOrigin,
} from '../engine-sql/image-files.ts';

/** The frozen intent fields of an image entry: the bytes as base64 and their hash (`rawHash` and `content` agree on a committed, clean file). */
export function frozenImageIntent(bytes: Buffer): { content: string; contentHash: string } {
  return { content: bytes.toString('base64'), contentHash: sha256(bytes) };
}

/** An image's "same content" is its byte hash: the preparer's no-op verdict would cost provider work. */
export function sameImageBytes(bytes: Buffer | null, page: { content_hash?: string | null } | undefined): boolean {
  return !!bytes && page?.content_hash === sha256(bytes);
}

export interface ManagedSyncImageContext {
  root: string;
  snapshot: PageSnapshot | null;
  /** A Git rename: the existing image page moves in place to the new slug, preserving attachments and page-id rows. */
  renamedFrom?: { slug: string; sourcePath?: string; pageId?: number; revision?: string };
  noEmbed: boolean;
  companyApproval: boolean;
  /** The sync-wide validation (cursor, authority, file hash, origin); runs with the import's own under the apply transaction. */
  validate: (tx: BrainEngine) => Promise<void>;
  /** Clears the path's hold (if any) when the import commits. */
  releaseHold: (tx: BrainEngine) => Promise<void>;
  /** #6712 PR 1: records the page's import provenance (revision, disk bytes, parser) in the publishing transaction. */
  recordProvenance: (tx: BrainEngine) => Promise<void>;
  /** The caller's publication refusal, so the image branch names requests, retries and codes the way the text branch does. */
  refuse: (code: RegistryCode, message: string, cause: string, detail?: { origin: ImageRefusalOrigin }) => OperationError;
  clock?: ClaimPhaseClock;
  /** A no-op screen without admission (`sameContentAtOrigin`, the waiver): never provider work. */
  screening?: boolean;
}

/**
 * Prepares one frozen image import: the coordinated importer decides a hash
 * no-op (the same bytes, a complete index) before any provider call, OCRs and
 * embeds otherwise, and hands back the guarded apply. The text embedding of
 * the image's caption chunk is deferred to `embed --stale`, as `gbrain import`
 * defers it. A renamed image moves its existing page in place via `updateSlug`
 * (preserving `pages.id`, user-uploaded attachments, page-id rows, and slug
 * bindings across subsequent purges) and replaces only its own repo-asset row.
 */
export async function prepareManagedSyncImage(engine: BrainEngine, row: WriteRequest, p: { content: string; sourcePath: string; path: string; rawHash: string | null; lineEndingOnly?: boolean },
  ctx: ManagedSyncImageContext): Promise<PreparedMutation> {
  const { snapshot, refuse } = ctx;
  if (ctx.companyApproval) throw refuse('profile_incompatible', 'Company source approval permits only committed Markdown content.',
    `A company-brain source imports only committed Markdown, and ${row.slug} is an image; remove it from the approved revision.`);
  if (ctx.screening) throw refuse('invalid_params', 'An image import is prepared only under its admitted request.',
    `${row.slug} is an image: its preparation does provider work, so it is never screened without admission.`);
  const bytes = Buffer.from(p.content, 'base64');
  const contentHash = sha256(bytes);
  if (snapshot && !p.lineEndingOnly && p.rawHash !== contentHash && snapshot.page.content_hash !== p.rawHash) {
    throw refuse('source_changed', 'Newer image bytes disagree with the pinned import.',
      `The working tree holds newer bytes for ${row.slug} than the pinned import; sync did not overwrite them. Preserve the local edit and commit it.`);
  }
  const filePath = join(ctx.root, p.path);
  if (!existsSync(filePath)) throw refuse('source_changed', 'The imported image left the working tree.',
    `${p.path} is no longer in the working tree of ${row.source_id}, so nothing was imported from it; commit the removal or restore the file, then sync again.`);
  const source = { sourceId: row.source_id };
  const renamedSnapshot = ctx.renamedFrom
    ? await engine.readPageSnapshot(ctx.renamedFrom.slug, { ...source, includeDeleted: true })
    : null;
  if (ctx.renamedFrom && (!renamedSnapshot || renamedSnapshot.page.deleted_at != null
    || (ctx.renamedFrom.pageId !== undefined && renamedSnapshot.page.id !== ctx.renamedFrom.pageId)
    || (ctx.renamedFrom.revision !== undefined && renamedSnapshot.revision !== ctx.renamedFrom.revision))) {
    throw refuse('revision_conflict', 'The renamed page changed after sync admission.',
      `Page ${ctx.renamedFrom.slug}, which this file was renamed from, changed or was deleted after the sync was admitted.`);
  }
  if (ctx.renamedFrom) {
    if (await hasExposedForeignSlugAttachments(engine, row.source_id, ctx.renamedFrom.slug)) {
      throw refuse(
        'invalid_params',
        'Renaming this image would leave an attachment without access protection.',
        `Another source or page at ${ctx.renamedFrom.slug} has a slug-only or page-bound attachment whose read protection depended on this slug. Bind, isolate, or remove that attachment first, then sync again.`,
        { origin: 'image_rename_foreign_attachment' },
      );
    }
    if (await hasUnprotectedDerivedFromDependents(engine, row.source_id, ctx.renamedFrom.slug)) {
      throw refuse(
        'invalid_params',
        'Renaming this private image would remove derived_from privacy protection from a dependent page.',
        `Another page in ${row.source_id} lists ${ctx.renamedFrom.slug} in derived_from without its own visibility: private label. Mark the dependent page private or update derived_from first, then sync again.`,
        { origin: 'image_rename_derived_from' },
      );
    }
    if (await previewImageRenameWidensFolderAccess(engine, row.source_id, ctx.renamedFrom.slug, row.slug)) {
      throw refuse(
        'invalid_params',
        'Renaming this image leaves a restricted folder policy and would widen access to retained data.',
        `Moving ${ctx.renamedFrom.slug} to ${row.slug} drops folder-level access coverage on its retained attachments and raw data. Keep the image under the same folder policy or adjust access rules first, then sync again.`,
        { origin: 'image_rename_folder_access' },
      );
    }
  }
  let prepared: Omit<PreparedContentImport, 'parsedPage'> | undefined;
  enterClaimStep(ctx.clock, 'image_import', undefined, 'db');
  const importOpts = { sourceId: row.source_id, noEmbed: ctx.noEmbed, bytes,
    prepare: async (value: Omit<PreparedContentImport, 'parsedPage'>) => { prepared = value; return value.result; } };
  if (renamedSnapshot) attachRenamedImagePage(importOpts, renamedSnapshot.page);
  const result = await importImageFile(engine, filePath, p.sourcePath, importOpts);
  if (!prepared || prepared.slug !== row.slug) {
    const detail = isImageHoldOrigin(result.skip_reason) ? { origin: result.skip_reason } : undefined;
    throw refuse('invalid_params', result.error ?? 'The image could not be prepared.',
      `${p.sourcePath} could not be prepared as page ${row.slug}${result.error ? ` (${result.error})` : ''}; fix the file, then sync again.`, detail);
  }
  const ready = prepared;
  if (ready.observedRevision !== (snapshot?.revision ?? null)) throw refuse('revision_conflict', 'The image page changed during preparation.',
    `Page ${row.slug} changed while this sync was being prepared.`);
  const mutation: PreparedMutation = { observedRevision: ready.observedRevision, trust: await ownerImportTrust(engine, row, null, p.sourcePath),
    ...(ctx.renamedFrom ? { additionalPageKeys: [{ sourceId: row.source_id, slug: ctx.renamedFrom.slug }] } : {}),
    validate: async tx => { await ctx.validate(tx); await ready.validate(tx); },
    noop: ready.noop && !ctx.renamedFrom, contentUnchanged: ready.noop && !ctx.renamedFrom, deferEmbedding: true, apply: async tx => {
      let movedPreimage: PageSnapshot | null = null;
      if (ctx.renamedFrom) {
        const lockedRenamed = await tx.readPageSnapshot(ctx.renamedFrom.slug, { ...source, includeDeleted: true });
        if (!lockedRenamed || lockedRenamed.page.deleted_at != null
          || (ctx.renamedFrom.pageId !== undefined && lockedRenamed.page.id !== ctx.renamedFrom.pageId)
          || (ctx.renamedFrom.revision !== undefined && lockedRenamed.revision !== ctx.renamedFrom.revision)) {
          throw refuse('revision_conflict', 'The renamed page changed after sync admission.',
            `Page ${ctx.renamedFrom.slug}, which this file was renamed from, changed or was deleted after the sync was admitted.`);
        }
        if (await hasExposedForeignSlugAttachments(tx, row.source_id, ctx.renamedFrom.slug)) {
          throw refuse(
            'invalid_params',
            'Renaming this image would leave an attachment without access protection.',
            `Another source or page at ${ctx.renamedFrom.slug} has a slug-only or page-bound attachment whose read protection depended on this slug. Bind, isolate, or remove that attachment first, then sync again.`,
            { origin: 'image_rename_foreign_attachment' },
          );
        }
        if (await hasUnprotectedDerivedFromDependents(tx, row.source_id, ctx.renamedFrom.slug)) {
          throw refuse(
            'invalid_params',
            'Renaming this private image would remove derived_from privacy protection from a dependent page.',
            `Another page in ${row.source_id} lists ${ctx.renamedFrom.slug} in derived_from without its own visibility: private label. Mark the dependent page private or update derived_from first, then sync again.`,
            { origin: 'image_rename_derived_from' },
          );
        }
        const beforeFolderAccess = await readImageFolderAccessState(tx, row.source_id, ctx.renamedFrom.slug);
        if (await tx.updateSlug(ctx.renamedFrom.slug, row.slug, source) !== 1) {
          throw refuse('page_identity_changed', 'The renamed page could not move to its new slug.',
            `Page ${ctx.renamedFrom.slug} could not move to ${row.slug}.`);
        }
        const afterFolderAccess = await readImageFolderAccessState(tx, row.source_id, row.slug, { stampedOnly: true });
        if (!beforeFolderAccess || !afterFolderAccess || folderAccessWidened(beforeFolderAccess, afterFolderAccess)) {
          throw refuse(
            'invalid_params',
            'Renaming this image leaves a restricted folder policy and would widen access to retained data.',
            `Moving ${ctx.renamedFrom.slug} to ${row.slug} drops folder-level access coverage on its retained attachments and raw data. Keep the image under the same folder policy or adjust access rules first, then sync again.`,
            { origin: 'image_rename_folder_access' },
          );
        }
        movedPreimage = await tx.readPageSnapshot(row.slug, { ...source, includeDeleted: true });
        if (!movedPreimage || movedPreimage.page.deleted_at != null) {
          throw refuse('page_identity_changed', 'The renamed page could not be read at its new slug.',
            `Page ${ctx.renamedFrom.slug} moved to ${row.slug}, but the moved row could not be read.`);
        }
        await deleteRenamedImageAssetFile(tx, row.source_id, movedPreimage.page.id, ctx.renamedFrom.slug, [
          ctx.renamedFrom.sourcePath,
          movedPreimage.page.source_path,
          ctx.renamedFrom.slug,
        ]);
        await rebindRenamedImageSlugAttachments(tx, row.source_id, movedPreimage.page.id, ctx.renamedFrom.slug, row.slug);
      }
      await ready.apply(tx, movedPreimage);
      await bindOrigin(tx, { sourceId: row.source_id, slug: row.slug, sourcePath: p.sourcePath, liveOnly: true });
      await ctx.releaseHold(tx);
      await ctx.recordProvenance(tx);
      mutation.postimage = await tx.readPageSnapshot(row.slug, { ...source, includeDeleted: true });
      return { status: ctx.renamedFrom ? 'renamed' : ready.noop ? 'skipped' : snapshot ? 'updated' : 'created', slug: row.slug, source_id: row.source_id,
        chunks: ready.result.chunks, noop: ready.noop && !ctx.renamedFrom, imported_file: true, ...(ctx.renamedFrom ? { renamed_from: ctx.renamedFrom.slug } : {}) };
    } };
  return mutation;
}
