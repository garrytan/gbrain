/**
 * What a source's files say at one Git revision, or in a folder without Git, compared with what the brain holds now. A receipt may tie a page to a
 * revision only when the committed file carries the page's current text, and a deletion only when the file is gone from it.
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { readExportPages, readExportWithdrawals, type ExportSnapshot, type ExportWithdrawal } from '../export-snapshot.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { compareInlineExportFile, compareSegmentedExportBlob, isGitCheckout, readBlobs, readHeadTree, worktreeBlobOid, type HeadTree, type ObjectFormat, type TreeBlob } from '../persistence/git-gap.ts';
import { isPathContained } from '../path-confine.ts';
import { existingHostIdFor } from '../persistence/identity.ts';
import { getWorktreeBinding, type WorktreeBinding } from '../persistence/ownership.ts';
import { SYNC_READ_BOUND } from '../persistence/sync-blobs.ts';
import { loadSyncEligibility, type SyncEligibility } from '../persistence/sync-discovery.ts';
import { sameImageBytes } from '../persistence/sync-image.ts';
import { isImageFilePath, METAFILE_HEAD_BYTES, resolveSlugForPath } from '../sync.ts';
import { scannerSlugRootMode } from '../write-through.ts';
import { readNeedsRederivePageIdsSql, readSourcePageFilesSql, type PageFileRow, type PageReceiptRow, type SourceReceiptRow } from '../engine-sql/revision-receipt.ts';

export type FileMismatch =
  /** The revision holds other text at the page's path. */
  | 'text_not_in_revision'
  /** The revision holds no file at the page's path. */
  | 'file_not_in_revision'
  /** The committed file cannot be compared with the page: too large, not a regular file, not readable text, or neither Markdown nor an image. */
  | 'file_not_comparable'
  /** The brain dropped the page, but the revision still holds its file. */
  | 'file_still_in_revision'
  /** This machine has no checkout of the source, and nothing shows that the source has no Git. */
  | 'no_checkout'
  /** The source has a Git checkout, but no commit of it has been synced. */
  | 'no_synced_commit'
  /** The source has no Git, and its folder holds no file at the page's path. */
  | 'file_not_in_folder'
  /** The source has no Git, and the file in its folder holds other text. */
  | 'text_not_in_file'
  /** The checkout does not have the commit. */
  | 'revision_not_readable';

type PageFile = Pick<PageReceiptRow, 'id' | 'slug' | 'source_path'>;

const BATCH_PAGES = 256;
const BATCH_BYTES = 64 * 1024 * 1024;
const MARKDOWN = /\.mdx?$/i;

/** Settings that say a source came from Git, or that a restore cut it off from its files. */
const FILES_ELSEWHERE = ['remote_url', 'managed_clone', 'url_clone', 'restore_detached'] as const;

/** Whether a source that never synced a commit clearly has no Git: a plain folder with files in it, or a source that names no folder and shows no sign of having had one. */
function hasNoGit(root: string | null, config: Record<string, unknown>, binding: WorktreeBinding | null): boolean {
  if (config.canonical === 'git' || binding?.git_durability === 'enabled' || FILES_ELSEWHERE.some((key) => config[key])) return false;
  if (!root) return binding === null && !config.slug_root_mode;
  for (let dir = root; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return false;
    if (dirname(dir) === dir) break;
  }
  try {
    return readdirSync(root).length > 0;
  } catch {
    // silent-read-ok: a folder that is missing or cannot be read proves nothing, and the receipt says no_checkout.
    return false;
  }
}

/** Whether a file carries a page's current text, title and other stored details; null when it does. */
async function compareFile(tx: BrainEngine, snapshot: ExportSnapshot, withdrawals: ExportWithdrawal[], path: string, blob: TreeBlob, format: ObjectFormat, read: () => Buffer): Promise<'differs' | 'file_not_comparable' | null> {
  if (isSegmentedPage(snapshot.page)) {
    if (!MARKDOWN.test(path)) return 'file_not_comparable';
    return (await compareSegmentedExportBlob(tx, snapshot, withdrawals, blob, format)).state === 'equal' ? null : 'differs';
  }
  if (isImageFilePath(path)) return sameImageBytes(read(), snapshot.page) ? null : 'differs';
  if (!MARKDOWN.test(path)) return 'file_not_comparable';
  const { state } = compareInlineExportFile(read(), path, snapshot);
  return state === 'equal' ? null : state === 'differs' ? 'differs' : 'file_not_comparable';
}

/** The folder of a source without Git. Its files can be compared with pages one by one, but nothing says which files it should have. */
export class PlainFolder {
  constructor(
    private readonly sourceId: string,
    private readonly root: string,
  ) {}

  /** Every given live page whose current text its file does not hold, with the reason. */
  async compare(tx: BrainEngine, pages: readonly PageFile[]): Promise<Map<number, FileMismatch>> {
    const out = new Map<number, FileMismatch>();
    const rederiving = await readNeedsRederivePageIdsSql(tx, pages.map((page) => page.id));
    for (const page of pages) if (rederiving.has(page.id)) out.set(page.id, 'file_not_comparable');
    const open = pages.filter((page) => !rederiving.has(page.id));
    const withdrawals = open.length > 0 ? await readExportWithdrawals(tx, this.sourceId) : [];
    for (let start = 0; start < open.length; start += BATCH_PAGES) {
      const batch = open.slice(start, start + BATCH_PAGES);
      const snapshots = await readExportPages(tx, batch.map((page) => ({ id: String(page.id), source_id: this.sourceId, slug: page.slug })), withdrawals);
      for (const [i, page] of batch.entries()) {
        const mismatch = await this.compareOne(tx, snapshots[i]!, withdrawals, page.source_path ?? `${page.slug}.md`);
        if (mismatch) out.set(page.id, mismatch);
      }
    }
    return out;
  }

  private async compareOne(tx: BrainEngine, snapshot: ExportSnapshot, withdrawals: ExportWithdrawal[], recorded: string): Promise<FileMismatch | null> {
    const file = join(this.root, recorded);
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > SYNC_READ_BOUND || !isPathContained(file, this.root)) return 'file_not_comparable';
      const oid = isSegmentedPage(snapshot.page) ? await worktreeBlobOid(file, 'sha1') : '';
      if (oid === null || oid === 'other') return 'file_not_comparable';
      const state = await compareFile(tx, snapshot, withdrawals, recorded, { oid, size: stat.size, mode: '100644' }, 'sha1', () => readFileSync(file));
      return state === 'differs' ? 'text_not_in_file' : state;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return 'file_not_in_folder';
      if (code === 'EACCES' || code === 'EPERM' || code === 'EIO') return 'file_not_comparable';
      throw error;
    }
  }
}

export class RevisionFiles {
  private withdrawals: ExportWithdrawal[] | undefined;
  private sourcePages: Promise<PageFileRow[]> | undefined;
  private slugPaths: Map<string, string[]> | undefined;

  private constructor(
    private readonly sourceId: string,
    private readonly root: string,
    private readonly tree: HeadTree,
    private readonly sourceRooted: boolean,
    private readonly eligibility: SyncEligibility,
  ) {}

  /** The files of the source's synced commit, or why they cannot be read here; the folder of a source without Git, or null when it has none. Git answers from the commit alone, never from the working tree. */
  static async open(engine: BrainEngine, source: SourceReceiptRow): Promise<RevisionFiles | PlainFolder | FileMismatch | null> {
    const binding = await getWorktreeBinding(engine, source.id, existingHostIdFor(engine));
    const root = binding?.local_path ? join(binding.local_path, binding.relative_path ?? '') : source.local_path;
    if (source.last_commit === null) {
      // The default source may record no folder of its own and use the brain's.
      const folder = root || (source.id === 'default' ? await engine.getConfig('sync.repo_path') : null);
      if (folder && isGitCheckout(folder)) return 'no_synced_commit';
      if (!hasNoGit(folder, source.config ?? {}, binding)) return 'no_checkout';
      return folder ? new PlainFolder(source.id, folder) : null;
    }
    if (!root || !isGitCheckout(root)) return 'no_checkout';
    const tree = await readHeadTree(root, source.last_commit);
    if (!tree?.commit) return 'revision_not_readable';
    const eligibility = await loadSyncEligibility(engine, { root, gitRoot: tree.gitRoot, sourceId: source.id, source: { last_commit: tree.commit, config: source.config ?? {} } });
    return new RevisionFiles(source.id, root, tree, (await scannerSlugRootMode(engine, source.id, root)) === 'source-root', eligibility);
  }

  /** Paths in the repository by the slug their file name imports to. */
  private pathsBySlug(slug: string): string[] {
    if (!this.slugPaths) {
      this.slugPaths = new Map();
      for (const path of this.tree.blobs.keys()) {
        const key = resolveSlugForPath(this.recordedPath(path));
        const paths = this.slugPaths.get(key);
        if (paths) paths.push(path);
        else this.slugPaths.set(key, [path]);
      }
    }
    return this.slugPaths.get(slug) ?? [];
  }

  /**
   * A page's path in the repository. Pages record it from the repository root, or from the source's folder when slugs are
   * rooted there; one that records none is found by its slug.
   */
  private gitPath(page: Pick<PageFile, 'slug' | 'source_path'>): string {
    const recorded = page.source_path ?? `${page.slug}.md`;
    const path = this.sourceRooted && this.eligibility.scope ? `${this.eligibility.scope}/${recorded}` : recorded;
    const named = page.source_path === null && !this.tree.blobs.has(path) ? this.pathsBySlug(page.slug) : [];
    return named.length === 1 ? named[0]! : path;
  }

  private recordedPath(gitPath: string): string {
    return this.sourceRooted && this.eligibility.scope ? relative(this.eligibility.scope, gitPath) : gitPath;
  }

  /** Every given live page whose current text the revision does not hold, with the reason. */
  async compare(tx: BrainEngine, pages: readonly PageFile[]): Promise<Map<number, FileMismatch>> {
    const out = new Map<number, FileMismatch>();
    const found: Array<{ page: PageFile; blob: TreeBlob }> = [];
    // The export view leaves out a page waiting to be derived again.
    const rederiving = await readNeedsRederivePageIdsSql(tx, pages.map((page) => page.id));
    for (const page of pages) {
      const blob = this.tree.blobs.get(this.gitPath(page));
      if (rederiving.has(page.id)) out.set(page.id, 'file_not_comparable');
      else if (!blob) out.set(page.id, 'file_not_in_revision');
      else if ((blob.mode !== '100644' && blob.mode !== '100755') || blob.size > SYNC_READ_BOUND) out.set(page.id, 'file_not_comparable');
      else found.push({ page, blob });
    }
    for (let start = 0; start < found.length; ) {
      let end = start;
      let bytes = 0;
      while (end < found.length && end - start < BATCH_PAGES && (end === start || bytes + found[end]!.blob.size <= BATCH_BYTES)) bytes += found[end++]!.blob.size;
      const batch = found.slice(start, end);
      start = end;
      this.withdrawals ??= await readExportWithdrawals(tx, this.sourceId);
      const snapshots = await readExportPages(tx, batch.map(({ page }) => ({ id: String(page.id), source_id: this.sourceId, slug: page.slug })), this.withdrawals);
      const inline = batch.filter((_, i) => !isSegmentedPage(snapshots[i]!.page)).map(({ blob }) => blob);
      const contents = await readBlobs(this.root, inline);
      for (const [i, { page, blob }] of batch.entries()) {
        const mismatch = contents ? await this.compareOne(tx, snapshots[i]!, page, blob, contents) : 'revision_not_readable';
        if (mismatch) out.set(page.id, mismatch);
      }
    }
    return out;
  }

  private async compareOne(tx: BrainEngine, snapshot: ExportSnapshot, page: PageFile, blob: TreeBlob, contents: Map<string, Buffer>): Promise<FileMismatch | null> {
    const state = await compareFile(tx, snapshot, this.withdrawals!, this.recordedPath(this.gitPath(page)), blob, this.tree.format, () => contents.get(blob.oid)!);
    return state === 'differs' ? 'text_not_in_revision' : state;
  }

  private pages(tx: BrainEngine): Promise<PageFileRow[]> {
    return (this.sourcePages ??= readSourcePageFilesSql(tx, this.sourceId));
  }

  /**
   * Whether the revision still holds the file of a page the brain dropped. A tombstone records its path; the record of a
   * page that is gone has only a slug, so any file that imports to that slug counts, and none found proves nothing. A file that carries the current text of the page now at its
   * path belongs to that page.
   */
  async stillHolds(tx: BrainEngine, dropped: { slug: string; source_path: string | null }): Promise<boolean> {
    const candidates = dropped.source_path
      ? [this.gitPath(dropped)].filter((path) => this.tree.blobs.has(path))
      : this.pathsBySlug(dropped.slug);
    if (candidates.length === 0) return false;
    const owners = new Map((await this.pages(tx)).filter((page) => !page.deleted).map((page) => [this.gitPath(page), page]));
    const owned = candidates.map((path) => owners.get(path));
    if (owned.includes(undefined)) return true;
    return (await this.compare(tx, owned as PageFile[])).size > 0;
  }

  /** Recorded paths of the files sync imports from this revision that no page, live or deleted, records as its own. */
  async withoutPage(tx: BrainEngine): Promise<string[]> {
    const owned = new Set((await this.pages(tx)).map((page) => this.gitPath(page)));
    const open = [...this.tree.blobs].filter(([path, blob]) => (blob.mode === '100644' || blob.mode === '100755') && !owned.has(path));
    this.eligibility.metafileHeads.prime(open.filter(([, blob]) => blob.size <= METAFILE_HEAD_BYTES).map(([path, blob]) => ({ path, oid: blob.oid, size: blob.size })));
    return open.filter(([path]) => this.eligibility.eligible(path)).map(([path]) => this.recordedPath(path));
  }

  /**
   * The other path that `path` could mean in a source that is a folder of its repository: pages record paths from one of
   * the two roots, and the same words read from the other root may name a different file.
   */
  otherReading(path: string): string | null {
    const { scope } = this.eligibility;
    if (!scope) return null;
    return !this.sourceRooted ? `${scope}/${path}` : path.startsWith(`${scope}/`) ? path.slice(scope.length + 1) : null;
  }

  /** Whether the revision holds a file at a recorded path, or a page, live or deleted, records it. */
  async knows(tx: BrainEngine, recordedPath: string): Promise<boolean> {
    return this.has(recordedPath) || (await this.pages(tx)).some((page) => page.source_path === recordedPath);
  }

  /** Whether the revision holds a file at a recorded path. */
  has(recordedPath: string): boolean {
    return this.tree.blobs.has(this.gitPath({ slug: '', source_path: recordedPath }));
  }
}
