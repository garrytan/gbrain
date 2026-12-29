/**
 * #5988 legacy (unmanaged) sync holds. A file whose content gbrain refuses
 * deterministically (unreadable or ambiguous frontmatter, a frontmatter slug
 * naming another page, over-size, an operator content reject) is held in the
 * shared Git hold store instead of failing the run: it stays out of
 * `failedFiles` and the #1939 auto-skip streak, never gates the bookmark, and
 * is re-screened on later runs until it imports, is deleted, or a newer gbrain
 * can read it. `sync.holds=fail` keeps today's fail-closed behavior, and
 * company-brain sources never hold (their approved manifest keeps blocking).
 */
import { createHash, randomUUID } from 'crypto';
import { importFenceTally } from '../../core/fence-repair/report.ts';
import { recordSyncRunTrend } from '../../core/fence-repair/census-store.ts';
import { existsSync, lstatSync } from 'fs';
import { join, resolve } from 'path';
import type { SyncResult } from '../sync.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { serr } from '../../core/console-prefix.ts';
import { currentCompanyBrainSync } from '../../core/company-brain/profile.ts';
import { RECOVERY_VERSION } from '../../core/frontmatter-recovery.ts';
import { importSizeLimit, contentRefusalFromReceipt, isContentRefusal, type ContentRefusal } from '../../core/import-screen.ts';
import { slugConflictHoldMessage, type ImportResult } from '../../core/import-file.ts';
import { FrontmatterLanguageError } from '../../core/data-frontmatter.ts';
import { classifyImportHold, parseMarkdown, sourceGitScope } from '../../core/markdown.ts';
import { noncanonicalPrivateHold } from '../../core/persistence/visibility-request.ts';
import { noncanonicalReadersHold } from '../../core/persistence/readers-request.ts';
import { readSourceFileSync } from '../../core/minions/source-filesystem.ts';
import type { SyncRename } from '../../core/persistence/sync-discovery.ts';
import {
  addRecovered, buildHoldReport, clearGitHold, clearGitHoldRetryPaths, gitHoldItem, holdRescreenDue, readGitHoldRetryPaths, readGitSourceHolds,
  readSyncHoldPolicy, recoveredReport, writeGitHold, type GitHoldCode, type GitHoldItem, type GitHoldRecord, type GitHoldReason, type SyncHoldPolicy,
} from '../../core/persistence/sync-holds.ts';
import { DEFAULT_SOURCE_ID, hasMalformedPathSegment, isCodeFilePath, resolveSlugForPath, sanitizePathForDisplay, slugifyPath } from '../../core/sync.ts';
import type { SyncActivePack } from './sync-run.ts';
import { isPrivacyPrivatePage, privateSnapshotFilterFragment } from '../../core/search/private-visibility.ts';
import { normalizeReaders } from '../../core/access/principals.ts';
import { isPathContained } from '../../core/path-confine.ts';
import { bytePathHoldGone } from '../../core/sync-byte-paths.ts';
import { CLASSIC_FILE_HOLD_CODES, classifyClassicFile, classifyPreservedSourcePath, committedAt, committedText, isUnchangedSinceHead, sourceFileRemains, type ClassicFileHold } from '../../core/classic-file-holds.ts';
import { isSameFile } from '../../core/import-identity.ts';
import { listSkipWorktreePaths } from '../../core/sync-reconcile.ts';
import { renamePageOntoSlug } from './rename-collision.ts';
import { probeUncheckablePath, type UncheckablePath } from './uncheckable.ts';

/** The file at a repo-relative path from git or a hold row, or null when it is missing or resolves outside the source root. */
function fileUnderRoot(root: string, path: string): string | null {
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- path is a repo-relative path from git or a hold row; isPathContained realpaths both sides and rejects anything outside root
  const filePath = join(root, path);
  return isPathContained(filePath, root) ? filePath : null;
}

export interface LegacyHolds {
  readonly sourceId: string;
  readonly incarnation: string;
  readonly runId: string;
  /** The run's start: every hold it writes or clears is conditional on it. */
  readonly observedAt: string;
  readonly policy: SyncHoldPolicy;
  /** New holds may be written; false under `sync.holds=fail`, where content refusals fail the run as before. */
  readonly active: boolean;
  /** Holds outstanding when the run started, by path. */
  readonly existing: ReadonlyMap<string, GitHoldRecord>;
  /** Of those, the ones whose recorded rename is undone in this run's tree: it does not apply this run, and stays recorded. */
  readonly undone: Set<string>;
  /** The source's files by page path, once the run knows its folder and filters. */
  pageFiles?: () => Promise<string[]>;
  /** The source's live pages without a file that are private or name readers, by page name; read once per run. */
  limitedPages?: Promise<Map<string, LimitedPage>>;
  /** Files skipped earlier for another file's page name, which this run's deletes and renames may free. */
  readonly waiting: Set<string>;
  /** Pages that held renames still owe a move: page name to the renamed file's old path. */
  readonly leaving: Map<string, string>;
  readonly retryPaths: ReadonlySet<string>;
  /** Held paths this run re-screens though Git did not touch them. */
  readonly rescreen: string[];
  /** Held paths whose file is gone or no longer synced: cleared when the run settles. */
  readonly gone: string[];
  /** Retry requests this run took into its manifest. */
  readonly retryTaken: string[];
  /** Paths held this run; their failure-ledger rows resolve. */
  readonly heldPaths: string[];
  readonly recoveredPaths: string[];
  readonly counts: { screened: number; commentValues: number };
  /** #6188: fences Tier 1 normalized, and fences stored as written with issues (T5). */
  readonly fences: ReturnType<typeof importFenceTally>;
}

type LimitedPage = { type: string | null; frontmatter: Record<string, unknown> };
export type HoldScreen = { refusal: ContentRefusal | null; upstreamVersion: string | null };

/** The run's hold state, or null when holds do not apply (company-brain source, no source row). */
export async function openLegacyHolds(engine: BrainEngine, sourceId: string | undefined): Promise<LegacyHolds | null> {
  if (currentCompanyBrainSync(sourceId)) return null;
  const id = sourceId ?? DEFAULT_SOURCE_ID;
  const [row] = await engine.executeRaw<{ incarnation: string | null }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [id]).catch(() => []);
  if (!row?.incarnation) return null;
  const policy = await readSyncHoldPolicy(engine);
  const listed = await readGitSourceHolds(engine, { sourceIds: [id] });
  const retry = await readGitHoldRetryPaths(engine, id, row.incarnation);
  const held = listed[0]?.holds ?? [];
  return {
    sourceId: id, incarnation: row.incarnation, runId: `legacy-${randomUUID()}`, observedAt: new Date().toISOString(), policy,
    active: policy.mode === 'hold', existing: new Map(held.map(record => [record.path, record])), retryPaths: new Set(retry), undone: new Set(),
    waiting: new Set(), leaving: new Map(held.flatMap(({ meta }) => meta.rename_from ? [[meta.rename_from.slug, meta.rename_from.sourcePath] as const] : [])), rescreen: [], gone: [], retryTaken: [], heldPaths: [], recoveredPaths: [], counts: { screened: 0, commentValues: 0 }, fences: importFenceTally(id),
  };
}

/** sha256 of the exact string legacy import reads (BOM stripped), or null when the file is over the size limit. */
function readImportContent(filePath: string): { content: string; upstreamVersion: string } | null {
  if (lstatSync(filePath).size > importSizeLimit(filePath)) return null;
  const content = readSourceFileSync(filePath, 'utf-8').replace(/^\uFEFF/, '');
  return { content, upstreamVersion: createHash('sha256').update(content).digest('hex') };
}

function currentVersion(filePath: string): string | null | undefined {
  try { return readImportContent(filePath)?.upstreamVersion ?? null; } catch { return undefined; }
}

/**
 * Picks the held paths this run re-screens though Git did not touch them:
 * changed bytes, or what the shared `holdRescreenDue` predicate names (a
 * retry request, an older frontmatter reader or fence screen, and holds whose
 * verdict depends on database state or the working tree). A held file that is
 * gone or no longer synced clears.
 * GBRA-133: a symlink, permission or absent-from-worktree hold is re-classified
 * every run and re-screened when its verdict changed (the link replaced by a
 * file, a chmod, a restore), with no commit needed; gone when the path left
 * the commit. `gitRoot` bounds a symlink target as in or out of the repository.
 * `selected` is null for a path outside this run's scope (left alone).
 */
/** Lazily read the repo's skip-worktree set once per hold-settlement pass so N held sparse files never spawn 2N git calls. */
function makeSkipWorktreeLookup(root: string): () => { inGit: boolean; skipWorktree: ReadonlySet<string> | null } {
  let cached: { inGit: boolean; skipWorktree: ReadonlySet<string> | null } | undefined;
  return () => {
    if (!cached) {
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- root is the synced source root directory
      const inGit = sourceGitScope(resolve(root)) !== null;
      cached = { inGit, skipWorktree: inGit ? listSkipWorktreePaths(root) : null };
    }
    return cached;
  };
}

/** #12522: the hold of a file renamed onto a page name another file has. */
const nameTaken = (record: GitHoldRecord): boolean => record.meta.reason === 'page_name_taken';

/** `rename_held` is not a content refusal, so `sync.holds=fail` writes and replays it too. */
const replays = (holds: LegacyHolds, record: GitHoldRecord): boolean => holds.active || record.code === 'rename_held';

/** Whether a page's recorded file still has that page: it is in the source, or a rename of it is held or part of this run. */
export function keepsItsPage(holds: LegacyHolds | null, root: string, renamed: ReadonlyArray<{ from: string }>): (origin: string) => boolean {
  return origin => sourceFileRemains(root, origin) || renamed.some(rename => rename.from === origin) || [...holds?.leaving.values() ?? []].includes(origin);
}

/** True while `path` is on disk or committed. A file that is only off disk (sparse checkout, uncommitted delete) keeps waiting for its page name. */
const stillInSource = (root: string, path: string): boolean => fileUnderRoot(root, path) !== null || classifyClassicFile(root, path) !== null;

export function planHoldRescreen(holds: LegacyHolds, input: { root: string; gitRoot?: string; touched: ReadonlySet<string>; selected: (path: string) => boolean | null; unreadableDirs?: ReadonlyArray<UncheckablePath> }): void {
  const getGit = makeSkipWorktreeLookup(input.root);
  for (const path of holds.retryPaths) if (!holds.existing.has(path)) holds.retryTaken.push(path);
  for (const [path, record] of holds.existing) {
    // GBRA-133: an unsupported_path hold stays while its exact bytes name a file, and clears once they do not.
    const byteGone = bytePathHoldGone(input.root, path);
    if (byteGone !== null) {
      if (byteGone) holds.gone.push(path);
      if (holds.retryPaths.has(path)) holds.retryTaken.push(path);
      continue;
    }
    if (input.touched.has(path)) {
      if (holds.retryPaths.has(path)) holds.retryTaken.push(path);
      continue;
    }
    const selected = input.selected(path);
    if (selected === null) continue;
    if (CLASSIC_FILE_HOLD_CODES.has(record.code)) {
      const { inGit, skipWorktree } = selected ? getGit() : { inGit: false, skipWorktree: null };
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- path is a repo-relative hold path; lstat reads metadata only
      const present = (() => { try { return !!lstatSync(join(input.root, path)); } catch { return false; } })();
      if (selected && inGit && skipWorktree === null && !present && record.code === 'absent_from_worktree' && record.meta.reason === 'skip_worktree') {
        continue;
      }
      const now = selected ? classifyClassicFile(input.root, path, input.gitRoot ?? input.root, { skipWorktree }) : null;
      if (!selected || (!now && !present)) {
        if (selected && probeUncheckablePath(input.root, path, input.unreadableDirs) !== null) continue;
        holds.gone.push(path);
      } else if (!holds.active || (now && now.code === record.code && now.reason === record.meta.reason && !holds.retryPaths.has(path))) {
        continue;
      } else {
        holds.rescreen.push(path);
      }
      if (holds.retryPaths.has(path)) holds.retryTaken.push(path);
      continue;
    }
    const filePath = fileUnderRoot(input.root, path);
    if (!selected || !filePath) {
      if (selected && probeUncheckablePath(input.root, path, input.unreadableDirs) !== null) continue;
      if (selected) {
        const { inGit, skipWorktree } = getGit();
        if (inGit && skipWorktree === null) continue;
        const classic = classifyPreservedSourcePath(input.root, path, { gitRoot: input.gitRoot ?? input.root, skipWorktree });
        if (classic || (nameTaken(record) && stillInSource(input.root, path))) {
          if (holds.active) holds.rescreen.push(path);
          if (holds.retryPaths.has(path)) holds.retryTaken.push(path);
          continue;
        }
      }
      holds.gone.push(path);
      if (holds.retryPaths.has(path)) holds.retryTaken.push(path);
      continue;
    }
    if (!replays(holds, record)) continue;
    const due = holdRescreenDue(record, holds.retryPaths.has(path)) || currentVersion(filePath) !== record.upstream_version;
    if (!due) continue;
    holds.rescreen.push(path);
    if (holds.retryPaths.has(path)) holds.retryTaken.push(path);
  }
}

/**
 * The legacy import's content screen, read-only: the size, frontmatter and
 * slug checks `importFromFile` applies, for a rename destination before any
 * page moves and for dry runs. Code files and malformed names screen by size only.
 */
export function screenLegacyFile(filePath: string, relPath: string, activePack?: SyncActivePack): HoldScreen {
  let read: ReturnType<typeof readImportContent>;
  try {
    if (lstatSync(filePath).isSymbolicLink()) return { refusal: null, upstreamVersion: null };
    read = readImportContent(filePath);
  } catch {
    return { refusal: null, upstreamVersion: null };
  }
  if (!read) return { refusal: { code: 'file_too_large', message: `File too large (${lstatSync(filePath).size} bytes, max ${importSizeLimit(filePath)}).` }, upstreamVersion: null };
  if (hasMalformedPathSegment(relPath) || isCodeFilePath(relPath)) return { refusal: null, upstreamVersion: read.upstreamVersion };
  const parsed = parseMarkdown(read.content, relPath, { validate: true, ...(activePack ? { activePack } : {}) });
  const refusal = classifyImportHold(parsed, { expectedSlug: slugifyPath(relPath) || null, createsPage: true, slugConflictMessage: (_found, expected) => slugConflictHoldMessage(relPath, expected) })
    ?? noncanonicalPrivateHold(read.content, parsed.frontmatter) ?? noncanonicalReadersHold(read.content, parsed.frontmatter);
  return { refusal, upstreamVersion: read.upstreamVersion };
}

/**
 * The content refusal behind an import outcome; transient and conflict errors return null and keep failing.
 * #6188 (T5): legacy sync never holds for a fence; a fence refusal keeps today's outcome.
 */
export function legacyRefusal(result: Pick<ImportResult, 'status' | 'error' | 'refusal'>): ContentRefusal | null {
  if (result.status === 'imported') return null;
  if (result.refusal) return result.refusal.code === 'invalid_fence' ? null : result.refusal;
  const error = result.error ?? '';
  if (/^Content rejected by sanity gate: /.test(error)) return { code: 'content_rejected', message: error };
  if (/^purged_content: /.test(error)) return { code: 'purged_content', message: error };
  if (/^Refused by the write gate: /.test(error)) return { code: 'write_gate_rejected', message: error };
  const typed = isContentRefusal('invalid_params', error) ? contentRefusalFromReceipt('invalid_params', error) : null;
  if (!typed || typed.code === 'invalid_fence') return null;
  const { suggestion: _suggestion, ...refusal } = typed;
  return { ...refusal, message: error };
}

/** Records a hold for `path` (keeping a pending rename's identity) and reports it on stderr. */
export async function recordLegacyHold(engine: BrainEngine, holds: LegacyHolds, input: {
  path: string; refusal: Pick<ContentRefusal, 'message' | 'key' | 'line'> & { code: GitHoldCode; reason?: GitHoldReason };
  upstreamVersion: string | null; renameFrom?: SyncRename;
}): Promise<void> {
  const { path, refusal } = input;
  const renameFrom = input.renameFrom ?? holds.existing.get(path)?.meta.rename_from;
  const derived = resolveSlugForPath(path) || null;
  const [page] = renameFrom ? [] : await engine.executeRaw<{ id: number | string; slug: string }>(
    `SELECT id, slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND (source_path=$2 OR slug=$3)
      ORDER BY (source_path=$2) DESC LIMIT 1`, [holds.sourceId, path, derived ?? '']);
  await engine.transaction(tx => writeGitHold(tx, {
    source_id: holds.sourceId, incarnation: holds.incarnation, path, source_path: path,
    slug: renameFrom?.slug ?? page?.slug ?? derived, page_id: renameFrom ? renameFrom.pageId : page ? Number(page.id) : null,
    code: refusal.code, message: refusal.message, upstream_version: input.upstreamVersion, observed_at: holds.observedAt,
    run_id: holds.runId, mode: 'legacy',
    meta: { ...(refusal.reason ? { reason: refusal.reason } : {}), ...(refusal.key ? { key: refusal.key } : {}),
      ...(refusal.line !== undefined ? { line: refusal.line } : {}), recovery_version: RECOVERY_VERSION, ...(renameFrom ? { rename_from: renameFrom } : {}) },
  }));
  holds.heldPaths.push(path);
  if (renameFrom) holds.leaving.set(renameFrom.slug, renameFrom.sourcePath);
  serr(`  Held ${sanitizePathForDisplay(path)} (${refusal.code}${refusal.reason ? `/${refusal.reason}` : ''}): not imported, the sync continues.`);
}

/** Holds the refused import result of `path`; false when it is not a content refusal (or holds are off). */
export async function holdRefusedImport(engine: BrainEngine, holds: LegacyHolds | null, path: string, filePath: string,
  result: Pick<ImportResult, 'status' | 'error' | 'refusal'>): Promise<boolean> {
  const refusal = holds?.active ? legacyRefusal(result) : null;
  if (!holds || !refusal) return false;
  try {
    const upstreamVersion = refusal.code === 'file_too_large' || !existsSync(filePath) ? null : readImportContent(filePath)?.upstreamVersion ?? null;
    await recordLegacyHold(engine, holds, { path, refusal, upstreamVersion });
    return true;
  } catch (e) {
    serr(`  Could not record the hold for ${sanitizePathForDisplay(path)} (${e instanceof Error ? e.message : String(e)}); it counts as a failure this run.`);
    return false;
  }
}

/** GBRA-133: holds a path classic sync cannot read as a regular file (or that is absent from the working tree); false when the hold cannot be recorded. */
export async function holdClassicFile(engine: BrainEngine, holds: LegacyHolds, path: string, refusal: ClassicFileHold): Promise<boolean> {
  try {
    await recordLegacyHold(engine, holds, { path, refusal, upstreamVersion: null });
    return true;
  } catch (e) {
    serr(`  Could not record the hold for ${sanitizePathForDisplay(path)} (${e instanceof Error ? e.message : String(e)}); it counts as a failure this run.`);
    return false;
  }
}

/** Bookkeeping for a screened import: the escalation denominator and the recovered-frontmatter tally. */
export function noteScreenedImport(holds: LegacyHolds | null, path: string, result: Pick<ImportResult, 'status' | 'frontmatter_recovery' | 'fences_normalized' | 'fence_issues'>): void {
  if (!holds) return;
  holds.counts.screened++;
  holds.fences.note(path, result);
  if (result.status !== 'imported' || !result.frontmatter_recovery) return;
  if (result.frontmatter_recovery.quoted) holds.recoveredPaths.push(path);
  if (result.frontmatter_recovery.comment_value) holds.counts.commentValues++;
}

/** Clears `path`'s hold after its import, no-op or deletion committed. */
export async function clearLegacyHold(engine: BrainEngine, holds: LegacyHolds | null, path: string): Promise<void> {
  if (!holds?.existing.has(path) || holds.heldPaths.includes(path)) return;
  await engine.transaction(tx => clearGitHold(tx, { sourceId: holds.sourceId, incarnation: holds.incarnation, path, observedAt: holds.observedAt }));
}

/** End of run: clear holds of gone files and of `paths` (deleted or renamed away), and drop the retry requests taken. */
export async function settleLegacyHolds(engine: BrainEngine, holds: LegacyHolds | null, paths: string[] = []): Promise<void> {
  if (!holds) return;
  for (const path of new Set([...holds.gone, ...paths])) await clearLegacyHold(engine, holds, path);
  await clearGitHoldRetryPaths(engine, holds.sourceId, holds.incarnation, [...new Set(holds.retryTaken)]);
}

/** The hold and recovered-frontmatter fields of the run's result. */
export async function legacyHoldFields(engine: BrainEngine, holds: LegacyHolds | null): Promise<Partial<SyncResult>> {
  if (!holds) return {};
  const report = await buildHoldReport(engine, { sourceId: holds.sourceId, incarnation: holds.incarnation, runId: holds.runId, remote: false,
    policy: holds.policy, screened: holds.counts.screened });
  const recovered = holds.recoveredPaths.length || holds.counts.commentValues
    ? recoveredReport(holds.sourceId, addRecovered(undefined, { paths: holds.recoveredPaths, commentValues: holds.counts.commentValues })) : undefined;
  const fences = holds.fences.fields();
  const normalized = fences.fences_normalized;
  if (normalized) await recordSyncRunTrend(engine, { sourceId: holds.sourceId, runId: holds.runId, day: new Date().toISOString().slice(0, 10), count: normalized.count,
    byClass: normalized.by_class as Record<string, number>, writers: Object.fromEntries(normalized.writers.map(w => [w.writer, w.count])) });
  return { ...report, ...(recovered ? { recovered_frontmatter: recovered } : {}), ...fences };
}

/** Dry run: the files this run would hold, read-only (no hold row is written or changed). */
export async function wouldHoldFields(engine: BrainEngine, holds: LegacyHolds | null, root: string, paths: string[], activePack?: SyncActivePack,
  renames: Array<{ from: string; to: string }> = []): Promise<Partial<SyncResult>> {
  if (!holds) return { dry_run: true };
  const now = new Date().toISOString();
  type HeldRefusal = Omit<ContentRefusal, 'code' | 'reason'> & { code: GitHoldCode; reason?: GitHoldReason };
  const refused: Array<{ path: string; screen: { upstreamVersion: string | null; refusal: HeldRefusal }; page?: SyncRename }> = [];
  for (const path of holds.active ? new Set(paths) : []) {
    const filePath = fileUnderRoot(root, path);
    if (!filePath) continue;
    const screen = screenLegacyFile(filePath, path, activePack);
    const limited = screen.refusal ? null : await opensLimitedPage(engine, holds, root, path);
    const refusal: HeldRefusal | null = limited ? { code: 'rename_held', reason: 'page_name_taken', message: limited } : screen.refusal;
    if (refusal) refused.push({ path, screen: { ...screen, refusal } });
  }
  for (const { from, to } of renames) {
    const slug = refused.some(entry => entry.path === to) ? undefined : (await engine.resolveSlugsByPaths([from], { sourceId: holds.sourceId })).get(from);
    const page = slug === undefined ? undefined : await currentPage(engine, holds.sourceId, { slug });
    const origin = page && { sourcePath: from, slug: page.slug, pageId: page.id, revision: page.revision };
    const taken = origin && await nameTakenBy(engine, holds.sourceId, root, to, origin.pageId);
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- the page's recorded file and Git's own path, joined to the source root only to see whether they exist and to read their hash
    if (taken && sourceFileRemains(root, taken.file)) refused.push({ path: to, page: origin, screen: { upstreamVersion: currentVersion(join(root, to)) ?? null, refusal: takenNameRefusal(to, origin, taken) } });
  }
  const pages = refused.length ? await engine.executeRaw<{ id: number | string; slug: string; source_path: string }>(
    'SELECT id, slug, source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND source_path = ANY($2::text[])',
    [holds.sourceId, refused.map(entry => entry.path)]) : [];
  const pageByPath = new Map(pages.map(page => [page.source_path, page]));
  const items: GitHoldItem[] = refused.map(({ path, screen, page: origin }) => {
    const page = origin ? { id: origin.pageId, slug: origin.slug } : pageByPath.get(path);
    const { refusal } = screen;
    return gitHoldItem({ version: 1, source_id: holds.sourceId, incarnation: holds.incarnation, path, source_path: path,
      slug: page?.slug ?? (resolveSlugForPath(path) || null), page_id: page ? Number(page.id) : null, code: refusal.code, message: refusal.message,
      upstream_version: screen.upstreamVersion, observed_at: now, held_at: holds.existing.get(path)?.held_at ?? now, updated_at: now, run_id: null, mode: 'legacy',
      meta: { ...(refusal.reason ? { reason: refusal.reason } : {}), ...(refusal.key ? { key: refusal.key } : {}),
        ...(refusal.line !== undefined ? { line: refusal.line } : {}), recovery_version: RECOVERY_VERSION } });
  });
  return { dry_run: true, would_hold: items.slice(0, holds.policy.cap), would_hold_count: items.length };
}

/**
 * #12406: a held rename is undone while its from-path is committed again with the page's own id, title and text, and the
 * file committed at its to-path shares none of them. This run then does not move the page onto that unrelated file. The hold
 * keeps the rename if the file is held again, so a later run decides anew. Short of this proof (either file missing or edited
 * since HEAD, a new file at the from-path, a page too large to compare) the rename applies as before.
 */
export async function markUndoneRenames(engine: BrainEngine, holds: LegacyHolds, root: string, dryRun = false): Promise<void> {
  for (const [path, record] of holds.existing) {
    const origin = record.meta.rename_from;
    // #12522: a page belongs to the file it records while that file exists, unless the notes' ids say it moved. Otherwise the
    // rename is over and forgotten here, whatever this run does with the file: a later run would move the page once its own file goes.
    if (origin && nameTaken(record)) {
      if (!sourceFileRemains(root, origin.sourcePath) || !committedAt(root, origin.sourcePath)) continue;
      const own = (await engine.getPage(origin.slug, { sourceId: holds.sourceId }))?.frontmatter?.id ?? null;
      const [before, now] = isCodeFilePath(path) ? [] : [origin.sourcePath, path].map(at => pageFacts(root, at));
      if (own === null || !before || before.id === own || now?.id !== own) await forgetRename(engine, holds, record, dryRun);
      continue;
    }
    if (!origin || isCodeFilePath(path) || ![origin.sourcePath, path].every(at => isUnchangedSinceHead(root, at))) continue;
    const page = await engine.getPage(origin.slug, { sourceId: holds.sourceId });
    if (page?.id !== origin.pageId || page.body_storage === 'segmented') continue;
    const [before, now] = [origin.sourcePath, path].map(at => pageFacts(root, at));
    const own = { id: page.frontmatter?.id ?? null, title: page.title, text: `${page.compiled_truth}\n${page.timeline ?? ''}` };
    if (before && now && before.id === own.id && before.title === own.title && before.text === own.text
      && (now.id === null || now.id !== own.id) && now.title !== own.title && now.text !== own.text) holds.undone.add(path);
  }
}

/** The file of a hold that waited with a renamed page now waits for its page name alone. */
async function forgetRename(engine: BrainEngine, holds: LegacyHolds, { version: _v, held_at: _h, updated_at: _u, ...record }: GitHoldRecord, dryRun: boolean): Promise<void> {
  const { rename_from: origin, ...meta } = record.meta;
  const forgotten = { ...record, slug: resolveSlugForPath(record.path) || null, page_id: null, observed_at: holds.observedAt, meta,
    message: `${record.path} gives the page name of another file, so sync did not import it. It is imported at the first sync after that name is free: rename one of the two files and commit.` };
  if (!dryRun) await engine.transaction(tx => writeGitHold(tx, forgotten));
  (holds.existing as Map<string, GitHoldRecord>).set(record.path, { version: 1, held_at: _h, updated_at: _u, ...forgotten });
  if (origin) holds.leaving.delete(origin.slug);
}

/** The rename the hold on `path` still owes its page, unless it is undone. */
function owedRename(holds: LegacyHolds, path: string): SyncRename | undefined {
  const record = holds.existing.get(path);
  return record && !holds.undone.has(path) && replays(holds, record) ? record.meta.rename_from : undefined;
}

/** The id, title and text sync would import from the file at `path`, as committed when it isn't on disk; null when it is missing, too large or unreadable. */
function pageFacts(root: string, path: string): { id: unknown; title: string; text: string } | null {
  const filePath = fileUnderRoot(root, path);
  if (filePath && typeof currentVersion(filePath) !== 'string') return null;
  const content = filePath ? readImportContent(filePath)!.content : committedText(root, path);
  if (content === null) return null;
  try {
    const file = parseMarkdown(content, path);
    return { id: file.frontmatter.id ?? null, title: file.title, text: `${file.compiled_truth}\n${file.timeline}` };
  } catch (error) { // silent-read-ok: a first line such as `--- draft` names a frontmatter language gbrain doesn't read (#13849); the import screen holds that file
    if (error instanceof FrontmatterLanguageError) return null;
    throw error;
  }
}

/**
 * Folds the holds into the run's manifest: a held rename destination that is
 * re-screened (or touched by Git) becomes a rename from its recorded origin,
 * so the page moves with its id once the file imports; a rename away from a
 * held destination (`a -> b (held) -> c`) carries the original origin forward.
 */
export function applyHoldsToManifest(holds: LegacyHolds | null, filtered: { added: string[]; modified: string[]; renamed: Array<{ from: string; to: string }> }): void {
  if (!holds) return;
  const pending = (path: string) => owedRename(holds, path);
  for (const rename of filtered.renamed) {
    const origin = pending(rename.from);
    if (!origin) continue;
    holds.gone.push(rename.from);
    rename.from = origin.sourcePath;
  }
  for (const list of [filtered.added, filtered.modified, holds.rescreen]) {
    for (let i = list.length - 1; i >= 0; i--) {
      const origin = pending(list[i]!);
      if (!origin) continue;
      filtered.renamed.push({ from: origin.sourcePath, to: list[i]! });
      list.splice(i, 1);
    }
  }
}

/** GBRA-133 S-51: the hold code of a rename pair whose identity the database refused to read. */
const UNREADABLE_RENAME = 'rename_identity_unreadable';

/**
 * GBRA-133 S-51: holds each pair the identity confirmation could not read (SQLSTATE 22021/22P05). `to` is not
 * imported and the page at `from` keeps its id, links, facts and timeline; the hold records that page, so the pair
 * moves with its id if a later decision confirms it.
 */
export async function holdUnreadableRenames(engine: BrainEngine, holds: LegacyHolds, root: string, pairs: Array<{ from: string; to: string; cause: unknown }>): Promise<void> {
  for (const pair of pairs) {
    const [page] = await engine.executeRaw<{ id: number | string; slug: string; revision: string }>(
      `SELECT id, slug, knowledge_revision::text AS revision FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND (source_path=$2 OR slug=$3)
        ORDER BY (source_path=$2) DESC LIMIT 1`, [holds.sourceId, pair.from, resolveSlugForPath(pair.from) || '']);
    const filePath = fileUnderRoot(root, pair.to);
    const state = (pair.cause as { code?: unknown } | null)?.code;
    await recordLegacyHold(engine, holds, {
      path: pair.to, upstreamVersion: filePath ? currentVersion(filePath) ?? null : null,
      renameFrom: page ? { sourcePath: pair.from, slug: page.slug, pageId: Number(page.id), revision: page.revision } : undefined,
      refusal: { code: UNREADABLE_RENAME, message: `${pair.to} replaces ${pair.from} in this sync, but the database refused to compare its title or id`
        + `${typeof state === 'string' ? ` (SQLSTATE ${state})` : ''}, so sync could not tell whether it is the same page; it held ${pair.to} and kept the old page.` },
    });
  }
}

/**
 * GBRA-133 S-51: a held pair whose file this run imports or re-screens is decided again before the hold replay turns
 * it into a rename. Confirmed: the replay moves the page with its id. Downgraded: the old page is deleted and the file
 * imports as a new page, as for any unconfirmed pair. Still unreadable: it stays held and is not imported.
 */
export async function redecideUnreadableRenames(engine: BrainEngine, holds: LegacyHolds, root: string, filtered: { added: string[]; modified: string[]; deleted: string[] },
  decide: (pair: { from: string; to: string; pageId: number }) => Promise<'confirmed' | 'downgraded' | 'held'>): Promise<void> {
  if (!holds.active) return;
  const existing = holds.existing as Map<string, GitHoldRecord>;
  for (const [path, record] of existing) {
    const origin = owedRename(holds, path);
    const lists = [filtered.added, filtered.modified, holds.rescreen];
    if (record.code !== UNREADABLE_RENAME || !origin || !lists.some(list => list.includes(path))) continue;
    const verdict = await decide({ from: origin.sourcePath, to: path, pageId: origin.pageId });
    if (verdict === 'confirmed') continue;
    if (verdict === 'downgraded') {
      const { rename_from: _settled, ...meta } = record.meta;
      existing.set(path, { ...record, meta });
      if (!filtered.deleted.includes(origin.sourcePath)) filtered.deleted.push(origin.sourcePath);
      continue;
    }
    for (const list of lists) { const at = list.indexOf(path); if (at >= 0) list.splice(at, 1); }
    const filePath = fileUnderRoot(root, path);
    await recordLegacyHold(engine, holds, { path, upstreamVersion: filePath ? currentVersion(filePath) ?? null : null, renameFrom: origin,
      refusal: { code: UNREADABLE_RENAME, message: record.message } });
  }
}

/** The rename a hold on `to` (or on an earlier destination of the same origin) still owes. */
function pendingRename(holds: LegacyHolds, from: string, to: string): SyncRename | undefined {
  return [to, ...holds.existing.keys()].map(path => owedRename(holds, path)).find((owed, i) => owed && (i === 0 || owed.sourcePath === from));
}

async function currentPage(engine: BrainEngine, sourceId: string, where: { id: number } | { slug: string }): Promise<{ id: number; slug: string; revision: string } | undefined> {
  const [row] = await engine.executeRaw<{ id: number | string; slug: string; revision: string }>(
    `SELECT id, slug, knowledge_revision::text AS revision FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND ${'id' in where ? 'id=$2' : 'slug=$2'}`,
    [sourceId, 'id' in where ? where.id : where.slug]);
  return row ? { id: Number(row.id), slug: row.slug, revision: row.revision } : undefined;
}

/**
 * E13: screens a rename destination before the old page's slug or origin
 * moves. True when the destination is held: the old page keeps its slug and
 * origin, and the hold records the rename so the page moves with its id once
 * the file imports. A pending rename whose old page changed since stays held
 * as `rename_held` instead of overwriting those changes.
 */
export async function holdRenameDestination(engine: BrainEngine, holds: LegacyHolds | null,
  input: { from: string; to: string; root: string; filePath: string; oldSlug: string | undefined; activePack?: SyncActivePack; classicDest?: ClassicFileHold | null; isPathSafe?: boolean }): Promise<boolean> {
  if (!holds) return false;
  const pending = pendingRename(holds, input.from, input.to);
  const owed = async (): Promise<SyncRename | undefined> => {
    const page = pending || input.oldSlug === undefined ? undefined : await currentPage(engine, holds.sourceId, { slug: input.oldSlug });
    return pending ?? (page ? { sourcePath: input.from, slug: page.slug, pageId: page.id, revision: page.revision } : undefined);
  };
  if (holds.active && input.classicDest) {
    const renameFrom = await owed();
    if (await holdTakenName(engine, holds, input.root, input.to, renameFrom, null)) return true;
    await recordLegacyHold(engine, holds, { path: input.to, refusal: input.classicDest, upstreamVersion: null, renameFrom });
    return true;
  }
  if (input.isPathSafe === false || !existsSync(input.filePath)) return false;
  const screen = screenLegacyFile(input.filePath, input.to, input.activePack);
  if (holds.active && screen.refusal) {
    const renameFrom = await owed();
    await recordLegacyHold(engine, holds, { path: input.to, refusal: screen.refusal, upstreamVersion: screen.upstreamVersion, renameFrom });
    return true;
  }
  if (await holdTakenName(engine, holds, input.root, input.to, await owed(), screen.upstreamVersion)) return true;
  if (!pending) return false;
  const current = await currentPage(engine, holds.sourceId, { id: pending.pageId });
  if (!current || (current.slug === pending.slug && current.revision === pending.revision)) return false;
  await holdChangedRename(engine, holds, input.to, pending, screen.upstreamVersion);
  return true;
}

const readLimitedPages = async (engine: BrainEngine, sourceId: string) => new Map((await engine.executeRaw<LimitedPage & { slug: string }>(
  `SELECT p.slug, p.type, p.frontmatter FROM pages p WHERE p.source_id = $1 AND p.deleted_at IS NULL AND p.source_path IS NULL
    AND (NOT ${privateSnapshotFilterFragment('p')} OR p.frontmatter ? 'readable_by')`, [sourceId])).map(({ slug, ...page }) => [slug, page]));

/** Read once per run; an import reads them before its workers start, over the run's own connection. */
export const limitedPagesOf = (engine: BrainEngine, holds: LegacyHolds) => holds.limitedPages ??= readLimitedPages(engine, holds.sourceId);

/**
 * What the user reads when `path` has the name of a page that has no file and that fewer people may read than the file says;
 * null for any other file. Its import would write over that page, and open the facts, links and data saved on it.
 * A file that can't be read or parsed is null too: its import fails or holds it for that reason, and writes nothing. One too
 * large to be read here counts as open, because a full sync imports it.
 */
async function opensLimitedPage(engine: BrainEngine, holds: LegacyHolds, root: string, path: string): Promise<string | null> {
  const slug = resolveSlugForPath(path);
  const page = slug ? (await limitedPagesOf(engine, holds)).get(slug) : undefined;
  const filePath = page && fileUnderRoot(root, path);
  if (!page || !filePath || currentVersion(filePath) === undefined) return null;
  let file: { frontmatter: Record<string, unknown> } = { frontmatter: {} };
  try {
    if (!isCodeFilePath(path) && /\.mdx?$/i.test(path)) file = parseMarkdown(readImportContent(filePath)?.content ?? '', path);
  } catch (error) { // silent-read-ok: as in pageFacts, the import screen holds a file whose first line names a frontmatter language (#13849)
    if (error instanceof FrontmatterLanguageError) return null;
    throw error;
  }
  const readers = normalizeReaders(page.frontmatter);
  const isOpener = (isPrivacyPrivatePage(page) && !isPrivacyPrivatePage(file)) || (readers && !normalizeReaders(file.frontmatter)?.every(reader => readers.includes(reader)));
  return isOpener ? `${path} gives the page name ${slug}, which a page without a file has, and fewer people may read that page than ${path} says. `
    + `Sync did not import ${path} and left the page as it is. Rename the file and commit, or give it the page's visibility or readable_by to save it over the page.` : null;
}

/** What the user reads when a file was renamed onto a page name another file has. */
const takenNameRefusal = (to: string, from: SyncRename, taken: { slug: string; file: string }) => ({ code: 'rename_held' as const, reason: 'page_name_taken' as const,
  message: `${to} was renamed from ${from.sourcePath}, but page ${taken.slug} belongs to ${taken.file}, which gives the same page name. Sync did not import ${to} and kept page ${from.slug} with everything saved on it. `
    + 'The page moves at the first sync after the name is free: rename one of the two files and commit.' });

/**
 * The other file whose live page has the page name of `to`; null when the name is free, or its page records no file. A holder
 * whose file is gone counts too: its page leaves in its own step of this run, and the renamed page takes the name next time.
 */
async function nameTakenBy(engine: BrainEngine, sourceId: string, root: string, to: string, pageId: number): Promise<{ slug: string; file: string } | null> {
  const slug = resolveSlugForPath(to);
  const page = slug ? await engine.getPage(slug, { sourceId }) : null;
  return page?.source_path && page.id !== pageId && !isSameFile(root, page.source_path, to) ? { slug, file: page.source_path } : null;
}

/** #12522: holds a file renamed onto a page name another file has: nothing is written over that page, and the renamed page stays whole. */
async function holdTakenName(engine: BrainEngine, holds: LegacyHolds, root: string, to: string, renameFrom: SyncRename | undefined, upstreamVersion: string | null): Promise<boolean> {
  if (!renameFrom) return false;
  const taken = await nameTakenBy(engine, holds.sourceId, root, to, renameFrom.pageId);
  const limited = taken ? null : await opensLimitedPage(engine, holds, root, to);
  if (!taken && !limited) return false;
  await recordLegacyHold(engine, holds, { path: to, upstreamVersion, renameFrom, refusal: taken ? takenNameRefusal(to, renameFrom, taken)
    : { code: 'rename_held', reason: 'page_name_taken', message: `${limited} Page ${renameFrom.slug}, which ${to} was renamed from, stays too.` } });
  return true;
}

/**
 * #12522: a file that waited for another file's page name, or that takes the name of a page that waits to move, gets no page
 * while that name's page, live or deleted, records the other file: importing it would hand it everything saved on that page. A
 * deleted page keeps the name until the purge, so that bringing its file back still restores it. This comes before any other
 * hold, which would forget the wait. False when the name is free, or the other file is still there and the import can skip this one:
 * a file sync cannot read keeps the hold it has.
 */
export async function holdWaitingFile(engine: BrainEngine, holds: LegacyHolds, root: string, path: string): Promise<boolean> {
  const record = holds.existing.get(path);
  const slug = resolveSlugForPath(path);
  const limited = await opensLimitedPage(engine, holds, root, path);
  if (limited) {
    const filePath = fileUnderRoot(root, path)!;
    await recordLegacyHold(engine, holds, { path, upstreamVersion: currentVersion(filePath) ?? null, refusal: { code: 'rename_held', reason: 'page_name_taken', message: limited } });
    return true;
  }
  if (!(holds.waiting.has(path) || holds.leaving.has(slug) || (record && nameTaken(record))) || !stillInSource(root, path)) return false;
  const page = slug ? await engine.getPage(slug, { sourceId: holds.sourceId, includeDeleted: true }) : null;
  const other = page?.source_path;
  if (!page || !other || isSameFile(root, other, path)) return false;
  if (!page.deleted_at && sourceFileRemains(root, other)) {
    if (!record || !nameTaken(record) || !classifyClassicFile(root, path)) return false;
    holds.heldPaths.push(path);
    return true;
  }
  const filePath = fileUnderRoot(root, path);
  await recordLegacyHold(engine, holds, { path, upstreamVersion: filePath ? currentVersion(filePath) ?? null : null, refusal: { code: 'rename_held', reason: 'page_name_taken',
    message: `${path} gives the page name ${slug}, which still belongs to the ${page.deleted_at ? `deleted page of ${other}` : `page of ${other}, a renamed file whose page waits to move`}. `
      + `Sync did not import ${path}, because it would get everything saved on that page. It is imported at the first sync after ${page.deleted_at ? 'the deleted page is purged' : 'that page moves'}. To import it now, rename it and commit.`
      + (page.deleted_at ? ` To bring the deleted page back instead, put ${other} back and commit. Purging the deleted page lets ${path} in too, and removes everything saved on that page for good.` : '') } });
  return true;
}

/** `holdWaitingFile` for a renamed file that has no page: a skipped file with another spelling of the same page name still waits. */
export async function holdPagelessRename(engine: BrainEngine, holds: LegacyHolds, root: string, from: string, to: string): Promise<boolean> {
  if (resolveSlugForPath(from) === resolveSlugForPath(to)) holds.waiting.add(to);
  return holdWaitingFile(engine, holds, root, to);
}

/** Holds a rename destination whose old page changed after the rename was recorded: moving it would overwrite those changes. */
async function holdChangedRename(engine: BrainEngine, holds: LegacyHolds, to: string, renameFrom: SyncRename, upstreamVersion: string | null): Promise<void> {
  await recordLegacyHold(engine, holds, { path: to, upstreamVersion, renameFrom, refusal: { code: 'rename_held', reason: 'rename_source_changed',
    message: `${to} is a rename of page ${renameFrom.slug}, which changed after the rename was recorded, so the page was not moved onto the new file.` } });
}

/**
 * Full sync: a held rename destination that now screens clean moves its page
 * (same id) before the walk imports it. One whose old page changed since is
 * held as `rename_held` (the walk skips it), never imported as a second page.
 */
export async function moveHeldRenames(engine: BrainEngine, holds: LegacyHolds | null, root: string, gitRoot: string = root): Promise<void> {
  if (!holds) return;
  await markUndoneRenames(engine, holds, root);
  for (const record of holds.existing.values()) {
    const origin = owedRename(holds, record.path);
    const filePath = fileUnderRoot(root, record.path);
    if (!filePath) continue;
    if (!origin) { await holdWaitingFile(engine, holds, root, record.path); continue; }
    if (classifyClassicFile(root, record.path, gitRoot)) continue;
    const screen = screenLegacyFile(filePath, record.path);
    if (screen.refusal) continue;
    if (await holdTakenName(engine, holds, root, record.path, origin, screen.upstreamVersion)) continue;
    const current = await currentPage(engine, holds.sourceId, { id: origin.pageId });
    if (!current) continue;
    if (current.slug !== origin.slug || current.revision !== origin.revision) {
      await holdChangedRename(engine, holds, record.path, origin, screen.upstreamVersion);
      continue;
    }
    try {
      await renamePageOntoSlug(engine, { sourceId: holds.sourceId, oldSlug: origin.slug, newSlug: resolveSlugForPath(record.path), to: record.path });
    } catch { /* the walk imports the file as an ordinary add; the old page stays until a full walk proves it gone */ }
  }
  const { size } = await limitedPagesOf(engine, holds);
  for (const path of holds.leaving.size || size ? await holds.pageFiles?.() ?? [] : []) if (!holds.heldPaths.includes(path)) await holdWaitingFile(engine, holds, root, path);
}

/**
 * Full sync is authoritative for the tree it walked: a held path it walked
 * without holding or failing (imported, unchanged or no longer refused), or
 * whose file is gone, clears; every retry request was re-screened.
 * #13029: unwalked paths that remain held under classic file rules (sparse
 * skip-worktree, symlink, symlinked ancestor, non-regular, permission denied)
 * keep their holds so widening the cone or replacing the symlink imports them.
 */
export async function settleFullSyncHolds(engine: BrainEngine, holds: LegacyHolds | null, input: { root: string; gitRoot?: string; walked: ReadonlySet<string>; failed: ReadonlySet<string>; unreadableDirs?: ReadonlyArray<UncheckablePath> }): Promise<void> {
  if (!holds) return;
  const gitRoot = input.gitRoot ?? input.root;
  const getGit = makeSkipWorktreeLookup(input.root);
  for (const [path, record] of holds.existing) {
    if (input.failed.has(path)) continue;
    const byteGone = bytePathHoldGone(input.root, path);
    if (byteGone !== null) {
      if (byteGone) await clearLegacyHold(engine, holds, path);
      continue;
    }
    if (input.walked.has(path)) {
      await clearLegacyHold(engine, holds, path);
      continue;
    }
    if (nameTaken(record) && stillInSource(input.root, path)) continue;
    const { inGit, skipWorktree } = getGit();
    const classic = classifyPreservedSourcePath(input.root, path, { gitRoot, skipWorktree });
    if (classic) {
      if (holds.active && (record.code !== classic.code || record.meta.reason !== classic.reason)) {
        await holdClassicFile(engine, holds, path, classic);
      }
      continue;
    }
    if (inGit && skipWorktree === null) continue;
    if (!fileUnderRoot(input.root, path) && probeUncheckablePath(input.root, path, input.unreadableDirs) === null) {
      await clearLegacyHold(engine, holds, path);
    }
  }
  holds.retryTaken.push(...holds.retryPaths);
  await settleLegacyHolds(engine, holds);
}

/** Origins of pages a held rename still owes; a full walk never deletes them. */
export async function heldRenameOrigins(engine: BrainEngine, sourceId: string): Promise<Set<string>> {
  const listed = await readGitSourceHolds(engine, { sourceIds: [sourceId] });
  return new Set((listed[0]?.holds ?? []).flatMap(record => [record.meta.rename_from, record.meta.undone_from].flatMap(r => r ? [r.sourcePath] : [])));
}
