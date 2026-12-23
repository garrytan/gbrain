/**
 * The file half of `gbrain secrets restore` (#13299). A publish redaction writes its marker into the page's Markdown
 * file as well as the page, so a restore that stops at the database leaves the two apart: a managed brain then refuses
 * every write to the page (`source_changed`), and importing the file brings the marker back. A managed file goes
 * through the canonical reconcile with the page winning; a file in a plain checkout is edited in place. Both replace
 * only the exact bytes the preview compared, so a save that lands in between stays.
 * Where gbrain does not commit pages itself, the result carries the command that commits the files. Only a file that
 * says what its page says, marker aside, is written. Any other keeps its bytes and is listed with what finishes it.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { replaceUnchangedFileSync } from '../atomic-write.ts';
import type { BrainEngine } from '../engine.ts';
import type { Page } from '../types.ts';
import { withPageLock } from '../page-lock.ts';
import { LEDGER_DIR, ledgerLocation } from '../git/commit-ledger.ts';
import { isHostAbsolutePath, isSymlinkLeaf, isWriteTargetContained, msysToNativePath } from '../path-confine.ts';
import { readManagedMode } from '../persistence/managed-mode.ts';
import { fallbackSourceRoot, resolvePageWriteTarget, scannerSlugRootMode } from '../write-through.ts';
import { storedIdOf } from './spool.ts';
import { entryRow, markerOf, openEntry, STORE_MARKER } from './store.ts';

/** A page file that holds the marker. `keep`: why it stays as it is (null: the restore writes it). */
export interface MarkedFile { slug: string; path: string; sha256: string; keep: string | null }
export interface FileSet {
  managed: boolean;
  root: string | null;
  /** `elsewhere`: the source's files are not on this machine, so none was looked at. `none`: the source has no files. */
  checkout: 'here' | 'elsewhere' | 'none';
  files: MarkedFile[];
}
export interface FilesResult {
  checkout: FileSet['checkout'];
  /** `previous`: where a plain checkout's file is kept as it was. */
  restored: Array<{ slug: string; path: string; previous?: string }>;
  /** Files that still hold the marker, each with why and what finishes it. */
  left: Array<{ slug: string; path: string; reason: string; next: string }>;
  /** The command that commits the restored files, where gbrain does not commit them itself. */
  commit: string | null;
}

/** Where a plain checkout's file is kept as it was: `<git common dir>/gbrain/replaced/<id>-<name>`, or beside it outside Git. */
function replacedFilePath(path: string): string {
  const common = ledgerLocation(dirname(path))?.common, name = `${randomUUID()}-${basename(path)}`;
  return common ? join(common, LEDGER_DIR, 'replaced', name) : join(dirname(path), `.${name}`);
}

const CHANGED = 'it changed since the preview';
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
/** The bytes as text that encodes back to the same bytes, or null. */
function exactText(data: Buffer): string | null {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data); } catch { return null; }
}

/** Where this host keeps the source's page files, null when another host does, undefined when the source has none. */
export async function pageFileRoot(engine: BrainEngine, sourceId: string, managed: boolean): Promise<string | null | undefined> {
  if (managed) {
    const binding = await (await import('../persistence/ownership.ts')).getWorktreeBinding(engine, sourceId);
    if (binding) return binding.local_path ? here(join(binding.local_path, binding.relative_path)) : null;
  }
  const own = (await engine.readSourceRow(sourceId))?.local_path;
  if (own) return isHostAbsolutePath(msysToNativePath(own)) ? here(msysToNativePath(own)) : null;
  const root = managed ? undefined : await fallbackSourceRoot(engine, sourceId);
  return root ? here(root) : root;
}
const here = (root: string) => existsSync(root) ? realpathSync(root) : null;

/**
 * `text` with every other marker written as the page writes it. The file can name a value by its spool id where the page
 * names it by the store's, and an earlier restore can have put a value back in the page only.
 */
async function asPageMarks(engine: BrainEngine, sourceId: string, text: string, page: Page): Promise<string> {
  const stored = JSON.stringify([page.title, page.compiled_truth, page.timeline, page.frontmatter]);
  const shown = new Map<string, string>();
  for (const [marker, , id] of text.matchAll(STORE_MARKER)) {
    if (shown.has(marker) || stored.includes(marker)) continue;
    try {
      const row = await entryRow(engine, await storedIdOf(engine, id!));
      const own = markerOf(row.rule, row.id);
      if (row.source_id === sourceId) shown.set(marker, !stored.includes(own) && row.status === 'allowed' ? openEntry(row) : own);
    } catch { /* silent-read-ok: a marker the store cannot open stays as it is, so the file is listed as different */ }
  }
  return text.replace(STORE_MARKER, marker => shown.get(marker) ?? marker);
}

/** The files of `slugs` that hold a `marker`, and whether each says what its page says, before or after the page's own restore. */
export async function markedFiles(engine: BrainEngine, sourceId: string, slugs: readonly string[], marker: RegExp, pageMarker: string, value: string): Promise<FileSet> {
  const managed = await readManagedMode(engine, { refusal: { subject: 'secrets restore' } });
  const root = await pageFileRoot(engine, sourceId, managed);
  if (!root) return { managed, root: null, checkout: root === null ? 'elsewhere' : 'none', files: [] };
  const { fileMatchesSnapshot } = await import('../persistence/page-prepare.ts');
  const { slugPathFile } = await import('../persistence/unbound-pages.ts');
  const { materializedSnapshot } = await import('../persistence/segmented-apply.ts');
  const { recordedReconcilePath } = await import('../persistence/file-claims.ts');
  const mode = await scannerSlugRootMode(engine, sourceId, root);
  const fallback = !managed && !(await engine.readSourceRow(sourceId))?.local_path;
  const files: MarkedFile[] = [];
  for (const slug of slugs) {
    const snapshot = await materializedSnapshot(engine, await engine.readPageSnapshot(slug, { sourceId }));
    if (!snapshot || snapshot.page.deleted_at) continue;
    const target = fallback ? await resolvePageWriteTarget(engine, slug, sourceId) : null;
    if (target?.ok === false) continue;
    const path = target?.filePath ?? recordedReconcilePath(root, snapshot.page, mode) ?? slugPathFile(root, slug, mode);
    if (!isWriteTargetContained(path, root) || !existsSync(path)) continue;
    const data = readFileSync(path);
    if (!data.toString('latin1').match(marker)) continue;
    const text = exactText(data);
    const says = async (shown: string | null) => fileMatchesSnapshot(engine, slug, await asPageMarks(engine, sourceId, shown === null ? text! : text!.replace(marker, () => shown), snapshot.page), snapshot, snapshot.page.source_path ?? `${slug}.md`);
    const keep = isSymlinkLeaf(path) ? 'it is a symbolic link'
      : text === null ? 'it is not UTF-8 text'
      : await says(value) || await says(pageMarker) || await says(null) ? null
      : 'it differs from the page in more than the marker';
    files.push({ slug, path, sha256: sha256(data), keep });
  }
  return { managed, root, checkout: 'here', files };
}

/** Rewrites the files a preview listed, once their pages hold the original. Never throws: what it cannot finish it lists. */
export async function restoreFiles(engine: BrainEngine, sourceId: string, id: string, set: FileSet, marker: RegExp, value: string): Promise<FilesResult> {
  const out: FilesResult = { checkout: set.checkout, restored: [], left: [], commit: null };
  const next = (slug: string) => `Put the original in its place in the file (gbrain secrets reveal ${id} prints it), then ${set.managed
    ? `preview gbrain repair file-drift --source ${sourceId} --slug ${slug} --prefer file` : 'commit the file'}. Or settle the file's other changes and run gbrain secrets restore ${id} again.`;
  for (const file of set.files) {
    let reason = file.keep, previous: string | undefined;
    try {
      if (reason === null) {
        if (set.managed) reason = await rewriteManaged(engine, sourceId, set.root!, file);
        else ({ reason, previous } = await rewritePlain(file, marker, value));
      }
      if (reason === null && readFileSync(file.path, 'utf8').match(marker)) reason = 'the write has not reached it yet';
    } catch (error) { reason = (error as NodeJS.ErrnoException).code === 'ENOENT' ? CHANGED : (error as Error).message; }
    if (reason === null) out.restored.push({ slug: file.slug, path: file.path, ...(previous ? { previous } : {}) });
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

/** Edits a plain checkout's file in place. `reason` null: it did, and the file as it was is at `previous`. */
async function rewritePlain(file: MarkedFile, marker: RegExp, value: string): Promise<{ reason: string | null; previous?: string }> {
  return withPageLock(file.slug, async () => {
    const data = readFileSync(file.path);
    if (isSymlinkLeaf(file.path) || sha256(data) !== file.sha256) return { reason: CHANGED };
    // An editor does not take the page lock, so the write itself leaves any other bytes in place.
    const { replaced, edited, previous } = replaceUnchangedFileSync(file.path, data, Buffer.from(exactText(data)!.replace(marker, () => value)), replacedFilePath(file.path));
    if (replaced) return { reason: null, previous: previous! };
    return { reason: previous ? `${edited ? 'two saves' : 'another save'} landed at the same moment; the earlier text is in ${previous}` : CHANGED };
  }, { timeoutMs: 5_000 });
}

/** Publishes the page over its file through the canonical reconcile, bound to the previewed bytes. Null when it did, else why not; a refusal throws. */
async function rewriteManaged(engine: BrainEngine, sourceId: string, root: string, file: MarkedFile): Promise<string | null> {
  const { asLocalCli, prepareDriftPage } = await import('../repair/file-drift.ts');
  const { runReconcileApply } = await import('../persistence/reconcile.ts');
  return asLocalCli(engine, async () => {
    const page = await prepareDriftPage(engine, sourceId, file.slug, 'database', new Date().toISOString());
    const { raw_file_hash, relative_path } = page.preview.preconditions;
    if (raw_file_hash !== file.sha256 || join(root, relative_path) !== file.path) return CHANGED;
    // The restore's own preview showed these bytes, and `--apply --expect` agreed to replace them.
    await runReconcileApply(engine, { source_id: sourceId, slug: file.slug, preview: page.preview, request_id: randomUUID() },
      page.discards ? { discardFileHash: file.sha256 } : {});
    return null;
  });
}
