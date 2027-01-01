import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, lstatSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { importFromContent, type ImportResult } from '../core/import-file.ts';
import { anotherFolderRefusal, anotherNote } from '../core/import-identity.ts';
import { settledWrite } from '../core/settled-transaction.ts';
import { opError, type OperationContext } from '../core/ops/contract.ts';
import { DOCUMENT_IMPORT_AUTHOR, verifiedContentAuthor } from '../core/persistence/content-author-schema.ts';
import { reservedSkillPathRefusal } from '../core/persistence/import-prepare.ts';
import { managedPersistenceEnabled } from '../core/persistence/ownership.ts';
import { submitPageMutation } from '../core/persistence/page-mutations.ts';
import { slugifyPath } from '../core/sync.ts';
import { FOLDER_OF_DOCUMENT } from '../core/types.ts';
import { validateSlug } from '../core/utils.ts';
import {
  DEFAULT_CONVERSION_LIMITS,
  defaultDocumentConverterRegistry,
  DocumentConversionError,
  parseZipMaxRatioConfig,
  readOptionalEngineConfig,
  type ConversionBudgetLimits,
} from '../core/converters/index.ts';

export const CONVERTIBLE_DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  '.docx',
  '.xlsx',
  '.pptx',
  '.csv',
  '.tsv',
  '.svg',
]);

export function isConvertibleDocumentPath(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  return CONVERTIBLE_DOCUMENT_EXTENSIONS.has(ext);
}

export function deriveConvertedDocumentSlug(
  relativePath: string,
  explicitSlug?: string,
): string {
  let slug: string;
  if (explicitSlug && explicitSlug.trim().length > 0) {
    slug = validateSlug(explicitSlug.trim());
  } else {
    const normalized = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
    const ext = extname(normalized);
    const stem = ext ? normalized.slice(0, normalized.length - ext.length) : normalized;
    const extSuffix = ext ? ext.slice(1).toLowerCase().replace(/[^a-z0-9]+/g, '') : 'doc';
    const distinctRel = extSuffix ? `${stem}-${extSuffix}.md` : `${stem}-doc.md`;
    const candidate = slugifyPath(distinctRel);
    if (!candidate) {
      throw opError(
        'invalid_params',
        `Document path "${relativePath}" produces no usable slug.`,
        'Pass an explicit --slug value or rename the file with letters or digits before importing.',
      );
    }
    slug = validateSlug(candidate);
  }

  const reserved = reservedSkillPathRefusal(`${slug}.md`);
  if (reserved) throw reserved;
  return slug;
}

async function readBoundedDocumentFile(
  filePath: string,
  maxBytes: number,
): Promise<Buffer> {
  const lst = lstatSync(filePath);
  if (lst.isSymbolicLink()) {
    throw opError(
      'invalid_params',
      `Refusing to import symlinked document "${basename(filePath)}".`,
      'Pass the real document path directly rather than a symbolic link.',
    );
  }
  const flags =
    typeof fsConstants.O_NOFOLLOW === 'number'
      ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
      : fsConstants.O_RDONLY;
  const handle = await open(filePath, flags);
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw opError(
        'invalid_params',
        `Document path "${basename(filePath)}" is not a regular file.`,
        'Provide a regular document file to import.',
      );
    }
    if (st.size > maxBytes) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        `Document "${basename(filePath)}" (${st.size} bytes) exceeds the ${maxBytes}-byte converter limit.`,
        'Split or shrink the file so it stays under 32 MiB before importing.',
        'input_size_limit',
      );
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.alloc(64 * 1024);
    let pos = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new DocumentConversionError(
          'document_limit_exceeded',
          `Document "${basename(filePath)}" grew past the ${maxBytes}-byte converter limit while reading.`,
          'Split or shrink the file so it stays under 32 MiB before importing.',
          'input_size_limit',
        );
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      pos += bytesRead;
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
}

export interface AdmitConvertedDocumentOptions {
  readonly sourceId?: string;
  readonly noEmbed?: boolean;
  readonly slug?: string;
  readonly isDirectoryImport?: boolean;
  /** The imported folder, which a document's path is relative to. */
  readonly folder?: string;
  /** True: a note that holds the document of another folder is refused, not replaced. False: this folder takes it (`--fresh`). */
  readonly keepOtherFolders?: boolean;
  readonly limitOverrides?: Partial<ConversionBudgetLimits>;
  readonly logger?: OperationContext['logger'];
}

/**
 * A folder import names a document by its path inside the folder, so a folder that moved keeps its notes, and two folders
 * can hold different documents under one name. The import log says which folder the note's document came from: in a row of its
 * own, or, for a document imported before those were written, in the row of its import. A row of its own counts only for the
 * very document the note holds (`sha`): an import that another one got ahead of wrote a row and then was refused. Where that
 * names no folder, or two that hold the same bytes, the newest row decides: that of an import comes at its end and lists
 * only what it saved.
 */
async function folderOfDocument(engine: BrainEngine, sourceId: string, slug: string, sha: string | null): Promise<string | null> {
  const folders = await engine.executeRaw<{ folder: string; named: boolean }>(
    `SELECT source_ref AS folder, bool_or(source_type = '${FOLDER_OF_DOCUMENT}' AND summary = $3) AS named FROM ingest_log
      WHERE source_id = $1 AND (source_type = 'directory' OR source_type = '${FOLDER_OF_DOCUMENT}' AND summary IN ($3, $4))
        AND pages_updated @> jsonb_build_array($2::text) GROUP BY source_ref ORDER BY max(id) DESC`, [sourceId, slug, documentRow(slug, sha), documentRow(slug)]);
  const named = folders.filter(row => row.named);
  return (named.length === 1 ? named[0] : folders[0])?.folder ?? null;
}

/** The first rows did not say which document they were written for. */
const documentRow = (slug: string, sha: string | null = null) => `Document ${slug}${sha === null ? '' : ` ${sha}`}`;

/** Written before the note is, so that an import somebody stops, or a crash, leaves no note whose folder is unknown. */
const recordFolder = (engine: BrainEngine, sourceId: string, slug: string, sha: string, folder: string) => settledWrite(engine, eng => eng.logIngest({
  source_type: FOLDER_OF_DOCUMENT, source_ref: folder, source_id: sourceId, pages_updated: [slug], summary: documentRow(slug, sha) }));

export async function admitConvertedDocumentFile(
  engine: BrainEngine,
  filePath: string,
  relativePath: string,
  opts: AdmitConvertedDocumentOptions = {},
): Promise<ImportResult> {
  const sid = opts.sourceId ?? 'default';
  const maxZipRatio = parseZipMaxRatioConfig(
    await readOptionalEngineConfig(engine, 'ingestion.zip_max_ratio'),
  );
  const limits: Partial<ConversionBudgetLimits> = {
    maxCompressionRatio: maxZipRatio,
    ...opts.limitOverrides,
  };
  const maxInputBytes = limits.maxInputBytes ?? DEFAULT_CONVERSION_LIMITS.maxInputBytes;

  const normalizedRel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const expectedOriginId = opts.isDirectoryImport
    ? (normalizedRel.length <= 120
        ? `rel:${normalizedRel}`
        : `rel_sha256:${createHash('sha256').update(normalizedRel, 'utf8').digest('hex').slice(0, 32)}`)
    : `path_sha256:${createHash('sha256').update(resolve(filePath), 'utf8').digest('hex').slice(0, 32)}`;

  const rawBytes = await readBoundedDocumentFile(filePath, maxInputBytes);
  const { serialized } = await defaultDocumentConverterRegistry.convertAndSerialize(
    rawBytes,
    {
      filename: basename(filePath),
      extension: extname(filePath).toLowerCase(),
      originalOriginId: expectedOriginId,
    },
    limits,
  );

  const targetSlug = deriveConvertedDocumentSlug(relativePath, opts.slug);

  const snapshot = await engine.readPageSnapshot(targetSlug, { sourceId: sid, includeDeleted: true });
  const existing = snapshot?.page ?? (await engine.getPage(targetSlug, { sourceId: sid, includeDeleted: true }));

  const observedRevision: string | null = snapshot?.revision ?? existing?.knowledge_revision ?? null;
  const fm = (existing?.frontmatter ?? {}) as Record<string, unknown>;
  const existingConvertedFrom = typeof fm.converted_from === 'string' && fm.converted_from.length > 0 ? fm.converted_from : null;
  const existingOriginalFilename = typeof fm.original_filename === 'string' && fm.original_filename.length > 0 ? fm.original_filename : null;
  const existingOriginId = typeof fm.original_origin_id === 'string' && fm.original_origin_id.length > 0 ? fm.original_origin_id : null;
  const existingOriginalSha = typeof fm.original_sha256 === 'string' ? fm.original_sha256 : null;

  const ownedBySameDocument =
    existingConvertedFrom !== null &&
    existingOriginalFilename !== null &&
    existingOriginalFilename === serialized.originalFilename &&
    existingOriginId !== null &&
    existingOriginId === expectedOriginId;

  const folder = opts.isDirectoryImport && opts.folder ? { here: opts.folder, last: await folderOfDocument(engine, sid, targetSlug, existingOriginalSha) } : null;
  if (existing && !existing.deleted_at) {
    if (!ownedBySameDocument) {
      throw opError(
        'slug_conflict',
        `Refusing to overwrite unrelated existing page "${targetSlug}" when importing "${serialized.originalFilename}".`,
        'Pass an explicit --slug that does not collide with an existing note, or rename the source document before importing.',
        { reason: 'unrelated_page_exists' },
      );
    }

    if (
      existingOriginalSha === serialized.originalSha256 &&
      existing.content_hash === serialized.serializedSha256
    ) {
      if (folder && (folder.last === null || opts.keepOtherFolders === false && folder.last !== folder.here)) await recordFolder(engine, sid, targetSlug, serialized.originalSha256, folder.here);
      return { slug: targetSlug, status: 'skipped', chunks: 0, error: 'unchanged' };
    }

    const other = opts.keepOtherFolders && folder?.last && existingOriginalSha !== serialized.originalSha256
      ? anotherNote(join(folder.last, normalizedRel), filePath) : null;
    if (other) throw anotherFolderRefusal(targetSlug, sid, resolve(filePath), other);

    // The page's author is this importer only while its text is still what the last import wrote.
    const author = observedRevision === null ? null : await verifiedContentAuthor(engine, existing.id, observedRevision);
    if (author !== DOCUMENT_IMPORT_AUTHOR) {
      if (existingOriginalSha !== serialized.originalSha256) {
        throw opError(
          'slug_conflict',
          `The note "${targetSlug}" in source "${sid}" was edited after "${serialized.originalFilename}" was imported. The note was kept, and the document was not imported. To have both, import this file again with the same options and --slug <new slug>. To replace the note instead, copy what you need from it, delete it, and import the document again.`,
          'Ask the user whether to import the document into a second note, or to delete the edited note and import the document again.',
          { reason: 'note_edited' },
        );
      }
      process.stderr.write(
        `[import-document] Kept the note "${targetSlug}": it was edited after "${serialized.originalFilename}" was imported, and the document has not changed.\n`,
      );
      return { slug: targetSlug, status: 'skipped', chunks: 0, error: 'unchanged' };
    }
  }
  // A deleted note of this document is replaced at the revision read here, as a live one is.
  const expectedRevision = ownedBySameDocument ? observedRevision ?? undefined : undefined;

  // A copy with the same bytes leaves the note to the folder it came from.
  if (folder && (folder.last === null || existingOriginalSha !== serialized.originalSha256 || opts.keepOtherFolders === false && folder.last !== folder.here)) await recordFolder(engine, sid, targetSlug, serialized.originalSha256, folder.here);

  const managed = await managedPersistenceEnabled(engine);
  if (managed) {
    const ctx: OperationContext = {
      engine,
      config: { engine: engine.kind } as OperationContext['config'],
      sourceId: sid,
      remote: false,
      dryRun: false,
      logger: opts.logger ?? {
        info: () => {},
        warn: (msg: string) => process.stderr.write(`[import-document] WARN: ${msg}\n`),
        error: (msg: string) => process.stderr.write(`[import-document] ERROR: ${msg}\n`),
      },
    };
    const response = await submitPageMutation(ctx, {
      operation: 'put_page',
      documentImport: true,
      params: {
        slug: targetSlug,
        content: serialized.markdown,
        content_origin: 'tool_output',
        source_kind: 'document-import',
        source_uri: serialized.originalFilename,
        ingested_via: DOCUMENT_IMPORT_AUTHOR,
        ...(opts.noEmbed ? { defer_embedding: true } : {}),
        ...(expectedRevision ? { expected_revision: expectedRevision } : {}),
        request_id: randomUUID(),
      },
    });
    const noop = response.noop === true || response.status === 'unchanged' || response.status === 'skipped';
    return {
      slug: String(response.slug ?? targetSlug),
      status: noop ? 'skipped' : 'imported',
      chunks: Number(response.chunks ?? 0),
      ...(noop ? { error: 'unchanged' } : {}),
    };
  }

  return importFromContent(engine, targetSlug, serialized.markdown, {
    noEmbed: opts.noEmbed,
    sourceId: opts.sourceId,
    source_kind: 'document-import',
    source_uri: serialized.originalFilename,
    ingested_via: DOCUMENT_IMPORT_AUTHOR,
    remote: false,
    expectedBaseRevision: observedRevision,
    replacesPage: true,
    holdNoncanonicalPrivate: true,
    writeGate: {
      tier: 'external_untrusted',
      origin: {
        channel: 'import:document',
        source_uri: serialized.originalFilename,
        source_kind: 'document-import',
      },
      requestId: null,
    },
  });
}
