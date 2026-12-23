/**
 * The file half of `gbrain secrets restore` (#13299). A publish redaction writes its marker into the page's Markdown
 * file as well as the page, so a restore that stops at the database leaves the two apart: a managed brain then refuses
 * every write to the page (`source_changed`), and importing the file brings the marker back. A managed file goes
 * through `repair file-drift --prefer database`, as any page write does; a file in a plain checkout is edited in place.
 * Where gbrain does not commit pages itself, the result carries the command that commits the files. Only a file that
 * says what its page says, marker aside, is written. Any other keeps its bytes and is listed with what finishes it.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../atomic-write.ts';
import type { BrainEngine } from '../engine.ts';
import { resolveSourceLocalFilePath } from '../markdown.ts';
import { isSymlinkLeaf, isWriteTargetContained } from '../path-confine.ts';
import { readManagedMode } from '../persistence/managed-mode.ts';
import { scannerSlugRootMode } from '../write-through.ts';

/** A page file that holds the marker. `keep`: why it stays as it is (null: the restore writes it). */
export interface MarkedFile { slug: string; path: string; sha256: string; keep: string | null }
export interface FileSet {
  managed: boolean;
  /** `elsewhere`: the source's files are not on this machine, so none was looked at. `none`: the source has no files. */
  checkout: 'here' | 'elsewhere' | 'none';
  files: MarkedFile[];
}
export interface FilesResult {
  checkout: FileSet['checkout'];
  restored: Array<{ slug: string; path: string }>;
  /** Files that still hold the marker, each with why and what finishes it. */
  left: Array<{ slug: string; path: string; reason: string; next: string }>;
  /** The command that commits the restored files, where gbrain does not commit them itself. */
  commit: string | null;
}

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
/** The bytes as text that encodes back to the same bytes, or null. */
function exactText(data: Buffer): string | null {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data); } catch { return null; }
}

/** Where this host keeps the source's page files, null when another host does, undefined when the source has none. */
async function pageFileRoot(engine: BrainEngine, sourceId: string, managed: boolean): Promise<string | null | undefined> {
  if (managed) {
    const binding = await (await import('../persistence/ownership.ts')).getWorktreeBinding(engine, sourceId);
    if (binding) return binding.local_path ? join(binding.local_path, binding.relative_path) : null;
  }
  const source = await engine.readSourceRow(sourceId);
  if (!source?.local_path) return undefined;
  return existsSync(source.local_path) ? source.local_path : null;
}

/** The files of `slugs` that hold a `marker`, and whether each says what its page says, before or after the page's own restore. */
export async function markedFiles(engine: BrainEngine, sourceId: string, slugs: readonly string[], marker: RegExp, pageMarker: string, value: string): Promise<FileSet> {
  const managed = await readManagedMode(engine, { refusal: { subject: 'secrets restore' } });
  const root = await pageFileRoot(engine, sourceId, managed);
  if (!root) return { managed, checkout: root === null ? 'elsewhere' : 'none', files: [] };
  const { fileMatchesSnapshot } = await import('../persistence/page-prepare.ts');
  const { slugPathFile } = await import('../persistence/unbound-pages.ts');
  const mode = await scannerSlugRootMode(engine, sourceId, root);
  const files: MarkedFile[] = [];
  for (const slug of slugs) {
    const snapshot = await engine.readPageSnapshot(slug, { sourceId });
    if (!snapshot || snapshot.page.deleted_at) continue;
    const path = resolveSourceLocalFilePath(root, snapshot.page.source_path, slug, mode) ?? slugPathFile(root, slug, mode);
    if (!isWriteTargetContained(path, root) || !existsSync(path)) continue;
    const data = readFileSync(path);
    if (!data.toString('latin1').match(marker)) continue;
    const text = exactText(data);
    const says = async (body: string) => fileMatchesSnapshot(engine, slug, body, snapshot, snapshot.page.source_path ?? `${slug}.md`);
    const keep = isSymlinkLeaf(path) ? 'it is a symbolic link'
      : text === null ? 'it is not UTF-8 text'
      : await says(text.replace(marker, () => value)) || await says(text.replace(marker, () => pageMarker)) ? null
      : 'it differs from the page in more than the marker';
    files.push({ slug, path, sha256: sha256(data), keep });
  }
  return { managed, checkout: 'here', files };
}

/** Rewrites the files a preview listed, once their pages hold the original. Never throws: what it cannot finish it lists. */
export async function restoreFiles(engine: BrainEngine, sourceId: string, id: string, set: FileSet, marker: RegExp, value: string): Promise<FilesResult> {
  const out: FilesResult = { checkout: set.checkout, restored: [], left: [], commit: null };
  // silent-read-ok: a file that cannot be read is not the previewed one, and is listed as changed
  const same = (file: MarkedFile) => { try { return sha256(readFileSync(file.path)) === file.sha256; } catch { return false; } };
  const next = (slug: string) => `Put the original in its place in the file (gbrain secrets reveal ${id} prints it), then ${set.managed
    ? `preview gbrain repair file-drift --source ${sourceId} --slug ${slug} --prefer file` : 'commit the file'}. Or settle the file's other changes and run gbrain secrets restore ${id} again.`;
  for (const file of set.files) {
    let reason = file.keep;
    try {
      if (reason === null && !same(file)) reason = 'it changed since the preview';
      if (reason === null && set.managed) reason = await rewriteManaged(engine, sourceId, file.slug, () => same(file));
      else if (reason === null) atomicWriteFileSync(file.path, exactText(readFileSync(file.path))!.replace(marker, () => value));
      if (reason === null && readFileSync(file.path, 'utf8').match(marker)) reason = 'the write has not reached it yet';
    } catch (error) { reason = (error as Error).message; }
    if (reason === null) out.restored.push({ slug: file.slug, path: file.path });
    else out.left.push({ slug: file.slug, path: file.path, reason, next: next(file.slug) });
  }
  if (out.restored.length && !(set.managed && await commitsPages(engine, sourceId))) {
    try {
      const { checkoutRoot, commitPushCommand } = await import('../git/commit-push.ts');
      const top = checkoutRoot(join(out.restored[0]!.path, '..'));
      out.commit = commitPushCommand(top, out.restored.map(file => file.path), [`Restore ${id}`]);
    } catch { /* not a Git checkout, so there is nothing to commit */ }
  }
  return out;
}

/** Whether a page write in this managed source commits its file. */
async function commitsPages(engine: BrainEngine, sourceId: string): Promise<boolean> {
  try {
    const binding = await (await import('../persistence/ownership.ts')).getWorktreeBinding(engine, sourceId);
    return !!binding?.local_path && (await (await import('../persistence/git-durability-policy.ts')).gitDurabilityPolicy(binding, binding.local_path)).durable;
  } catch { return false; } // silent-read-ok: the result then carries the commit command, which is safe to run either way
}

/** Publishes the page over its file through the canonical reconcile. Null when it did, else why not. */
async function rewriteManaged(engine: BrainEngine, sourceId: string, slug: string, same: () => boolean): Promise<string | null> {
  const { repairRunner } = await import('../repair/registry.ts');
  const { resolveRepairScope } = await import('../repair/core.ts');
  const scope = await resolveRepairScope(engine, sourceId);
  const run = async (expect?: string) => (await repairRunner(engine, { apply: expect !== undefined, noEmbed: true, logger: { info() {}, warn() {}, error() {} } }))
    .run('file-drift', scope, { explicit: true, sourceFlag: sourceId, slugs: [slug], prefer: 'database', ...(expect !== undefined ? { expect } : {}) });
  const preview = await run();
  if (!preview.preview_hash || !preview.affected) return preview.listing?.[0]?.detail ?? 'the page and the file could not be compared';
  // The preview pins the bytes it read, and the apply refuses any others.
  if (!same()) return 'it changed since the preview';
  const applied = await run(preview.preview_hash);
  return applied.failed[0]?.message ?? applied.stopped?.message ?? null;
}
