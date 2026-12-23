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
import { denyOnlyAccessLabels, isRestrictedFrontmatter, mergeStrictestAccessLabels } from '../../core/import-identity.ts';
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
import { isPathContained } from '../../core/path-confine.ts';
import { bytePathHoldGone } from '../../core/sync-byte-paths.ts';
import { CLASSIC_FILE_HOLD_CODES, classifyClassicFile, classifyPreservedSourcePath, isUnchangedSinceHead, type ClassicFileHold } from '../../core/classic-file-holds.ts';
import { listSkipWorktreePaths } from '../../core/sync-reconcile.ts';
import { chainVacatedOrigins, classicDbOnlyVerdict, destinationSlugOf, emitClassicDbOnlyNotices, hasClassicDbOnlyConfig, isOriginAbsentOnDisk, isWithinDbOnlyMove, orderChainedRenames, type ClassicDbOnlyScope } from './db-only.ts';
import { denyBagSimilarityScore, denyOriginContainmentScore, hasDistinctiveDenyOverlap, prepareChainText, truncateUtf8Bytes } from './db-only-chain.ts';
import { renamePageOntoSlug } from './rename-collision.ts';
import { normalizeSlug } from '../../core/utils.ts';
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
  /** Chained held rename origins carried forward from an intermediate path `b` onto `c` so revision checks stay active. */
  readonly carriedRenames: Map<string, SyncRename>;
  /** Intermediate held path `b` superseded by chained destination `c`, cleared only after `c` succeeds. */
  readonly carriedFrom: Map<string, string>;
  /** Accumulated candidate rename origins recorded for a path during this run (for multi-origin ties). */
  readonly recordedOrigins: Map<string, SyncRename[]>;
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
  return {
    sourceId: id, incarnation: row.incarnation, runId: `legacy-${randomUUID()}`, observedAt: new Date().toISOString(), policy,
    active: policy.mode === 'hold', existing: new Map((listed[0]?.holds ?? []).map(record => [record.path, record])), retryPaths: new Set(retry), undone: new Set(), carriedRenames: new Map(), carriedFrom: new Map(), recordedOrigins: new Map(),
    rescreen: [], gone: [], retryTaken: [], heldPaths: [], recoveredPaths: [], counts: { screened: 0, commentValues: 0 }, fences: importFenceTally(id),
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
        if (classic) {
          if (holds.active) holds.rescreen.push(path);
          if (holds.retryPaths.has(path)) holds.retryTaken.push(path);
          continue;
        }
      }
      holds.gone.push(path);
      if (holds.retryPaths.has(path)) holds.retryTaken.push(path);
      continue;
    }
    if (!holds.active) continue;
    const due = holdRescreenDue(record, holds.retryPaths.has(path)) || record.meta.key === 'excluded_rename' || record.meta.key === 'excluded_copy' || currentVersion(filePath) !== record.upstream_version;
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
/** Deduplicated candidate origins recorded on a hold (primary rename_from plus any tied rename_origins). */
export function allHoldOrigins(record: GitHoldRecord | undefined, extra?: ReadonlyArray<SyncRename>): SyncRename[] {
  const seen = new Set<number>();
  const out: SyncRename[] = [];
  const add = (o: SyncRename | undefined) => {
    if (!o || seen.has(o.pageId)) return;
    seen.add(o.pageId);
    out.push(o);
  };
  if (record?.meta.rename_from) add(record.meta.rename_from);
  for (const o of record?.meta.rename_origins ?? []) add(o);
  for (const o of extra ?? []) add(o);
  return out;
}

export async function recordLegacyHold(engine: BrainEngine, holds: LegacyHolds, input: {
  path: string; refusal: Pick<ContentRefusal, 'message' | 'key' | 'line'> & { code: GitHoldCode; reason?: GitHoldReason };
  upstreamVersion: string | null; renameFrom?: SyncRename; renameOrigins?: ReadonlyArray<SyncRename>; copyOf?: SyncRename; replaceRenameFrom?: boolean;
}): Promise<void> {
  const { path, refusal } = input;
  const existingRec = holds.existing.get(path);
  const copyOf = input.copyOf ?? existingRec?.meta.copy_of;
  const priorOrigins = input.replaceRenameFrom ? [] : [
    ...(holds.recordedOrigins.get(path) ?? []),
    ...allHoldOrigins(existingRec),
  ];
  const mergedOrigins: SyncRename[] = [];
  const seenIds = new Set<number>();
  for (const o of [...priorOrigins, ...(input.renameFrom ? [input.renameFrom] : []), ...(input.renameOrigins ?? [])]) {
    if (!seenIds.has(o.pageId)) { seenIds.add(o.pageId); mergedOrigins.push(o); }
  }
  const renameFrom = input.replaceRenameFrom
    ? (input.renameFrom ?? mergedOrigins[0])
    : (input.renameFrom ?? existingRec?.meta.rename_from ?? mergedOrigins[0]);
  if (mergedOrigins.length > 0) holds.recordedOrigins.set(path, mergedOrigins);
  const derived = resolveSlugForPath(path) || null;
  const [page] = renameFrom ? [] : await engine.executeRaw<{ id: number | string; slug: string }>(
    `SELECT id, slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND (source_path=$2 OR slug=$3)
      ORDER BY (source_path=$2) DESC LIMIT 1`, [holds.sourceId, path, derived ?? '']);
  await engine.transaction(tx => writeGitHold(tx, {
    source_id: holds.sourceId, incarnation: holds.incarnation, path, source_path: path,
    slug: renameFrom?.slug ?? page?.slug ?? derived, page_id: renameFrom ? renameFrom.pageId : page ? Number(page.id) : null,
    code: refusal.code, message: refusal.message, upstream_version: input.upstreamVersion, observed_at: holds.observedAt,
    run_id: holds.runId, mode: 'legacy',
    meta: {
      ...(refusal.reason ? { reason: refusal.reason } : {}),
      ...(refusal.key ? { key: refusal.key } : {}),
      ...(refusal.line !== undefined ? { line: refusal.line } : {}),
      recovery_version: RECOVERY_VERSION,
      ...(renameFrom ? { rename_from: renameFrom } : {}),
      ...(mergedOrigins.length > 1 ? { rename_origins: mergedOrigins } : {}),
      ...(copyOf ? { copy_of: copyOf } : {}),
    },
  }));
  holds.heldPaths.push(path);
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
export async function wouldHoldFields(engine: BrainEngine, holds: LegacyHolds | null, root: string, paths: string[], activePack?: SyncActivePack): Promise<Partial<SyncResult>> {
  if (!holds?.active) return { dry_run: true };
  const now = new Date().toISOString();
  const refused: Array<{ path: string; screen: HoldScreen & { refusal: ContentRefusal } }> = [];
  for (const path of new Set(paths)) {
    const filePath = fileUnderRoot(root, path);
    if (!filePath) continue;
    const screen = screenLegacyFile(filePath, path, activePack);
    if (screen.refusal) refused.push({ path, screen: screen as HoldScreen & { refusal: ContentRefusal } });
  }
  const pages = refused.length ? await engine.executeRaw<{ id: number | string; slug: string; source_path: string }>(
    'SELECT id, slug, source_path FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND source_path = ANY($2::text[])',
    [holds.sourceId, refused.map(entry => entry.path)]) : [];
  const pageByPath = new Map(pages.map(page => [page.source_path, page]));
  const items: GitHoldItem[] = refused.map(({ path, screen }) => {
    const page = pageByPath.get(path);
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
export async function markUndoneRenames(engine: BrainEngine, holds: LegacyHolds, root: string): Promise<void> {
  for (const [path, record] of holds.existing) {
    // Astra P10-OV-3: never auto-undo an unresolved tie/collision (origin_unknown) hold just because originals reappear on disk.
    if (record.meta.reason === 'origin_unknown') continue;
    const origins = allHoldOrigins(record);
    if (origins.length === 0 || isCodeFilePath(path) || !isUnchangedSinceHead(root, path)) continue;
    const now = pageFacts(root, path);
    if (!now) continue;
    let allRestored = true;
    for (const origin of origins) {
      if (!isUnchangedSinceHead(root, origin.sourcePath)) { allRestored = false; break; }
      const page = await engine.getPage(origin.slug, { sourceId: holds.sourceId });
      if (page?.id !== origin.pageId || page.body_storage === 'segmented') { allRestored = false; break; }
      const before = pageFacts(root, origin.sourcePath);
      const own = { id: page.frontmatter?.id ?? null, title: page.title, text: `${page.compiled_truth}\n${page.timeline ?? ''}` };
      if (!before || before.id !== own.id || before.title !== own.title || before.text !== own.text
        || (now.id !== null && now.id === own.id) || now.title === own.title || now.text === own.text) {
        allRestored = false;
        break;
      }
    }
    if (allRestored) holds.undone.add(path);
  }
}

/** The rename the hold on `path` still owes its page, unless it is undone or a label-only excluded_copy hold. */
export const owedRename = (holds: LegacyHolds, path: string): SyncRename | undefined => {
  if (holds.undone.has(path)) return undefined;
  const rec = holds.existing.get(path);
  return rec?.meta.key === 'excluded_copy' ? undefined : rec?.meta.rename_from;
};

/** The id, title and text sync would import from the file at `path`; null when it is missing, too large or unreadable. */
function pageFacts(root: string, path: string): { id: unknown; title: string; text: string } | null {
  const filePath = fileUnderRoot(root, path);
  if (!filePath || typeof currentVersion(filePath) !== 'string') return null;
  try {
    const file = parseMarkdown(readImportContent(filePath)!.content, path);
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
/** Map from active held destination path to its recorded rename origin (for identity confirmation of second renames). */
export interface HeldOriginInfo {
  readonly sourcePath: string;
  readonly slug: string;
  readonly originUnknown?: boolean;
  readonly heldKey?: string;
  readonly allOrigins?: SyncRename[];
}

export function heldRenameOriginsMap(holds: LegacyHolds | null | undefined): Map<string, HeldOriginInfo> {
  const out = new Map<string, HeldOriginInfo>();
  if (!holds) return out;
  for (const [path, record] of holds.existing) {
    const origin = owedRename(holds, path);
    if (!origin) continue;
    const isUnknown = record.meta.reason === 'origin_unknown';
    out.set(path, {
      sourcePath: origin.sourcePath,
      slug: origin.slug,
      ...(isUnknown ? { originUnknown: true, heldKey: record.meta.key, allOrigins: allHoldOrigins(record) } : {}),
    });
  }
  return out;
}

/** Extends a held-origins map with confirmed renames from an earlier batch so a subsequent batch confirms edited second legs against the live origin. */
export function extendRenameOrigins(
  base: ReadonlyMap<string, HeldOriginInfo>,
  renames: ReadonlyArray<{ readonly from: string; readonly to: string }>,
  sourcePathOf: (path: string) => string = p => p,
): Map<string, HeldOriginInfo> {
  const out = new Map(base);
  for (const r of renames) {
    const mf = sourcePathOf(r.from);
    const mt = sourcePathOf(r.to);
    const prev = out.get(r.from) ?? out.get(mf);
    const origin: HeldOriginInfo = prev ?? { sourcePath: mf, slug: resolveSlugForPath(mf) };
    out.set(r.to, origin);
    if (mt !== r.to) out.set(mt, origin);
  }
  return out;
}

export function applyHoldsToManifest(holds: LegacyHolds | null, filtered: { added: string[]; modified: string[]; renamed: Array<{ from: string; to: string }> }): void {
  if (!holds || holds.existing.size === 0) return;
  const pending = (path: string) => holds.existing.get(path)?.meta.reason === 'origin_unknown' ? undefined : owedRename(holds, path);
  // Pass 1: carry held origins forward (`b -> c` becomes `a -> c`) BEFORE superseding reused destinations (`x -> b`).
  for (const rename of filtered.renamed) {
    const origin = pending(rename.from);
    if (!origin) continue;
    holds.carriedRenames.set(rename.to, origin);
    holds.carriedFrom.set(rename.to, rename.from);
    holds.undone.add(rename.from);
    rename.from = origin.sourcePath;
  }
  // Pass 2: supersede any stale hold on `rename.to` that owes a DIFFERENT origin (`git rm b; git mv x b`).
  for (const rename of filtered.renamed) {
    const onDest = owedRename(holds, rename.to);
    if (onDest && onDest.sourcePath !== rename.from && rename.from !== rename.to) {
      holds.undone.add(rename.to);
    }
  }
  const renamedTos = new Set(filtered.renamed.map(r => r.to));
  const lists = holds.active ? [filtered.added, filtered.modified, holds.rescreen] : [filtered.added, filtered.modified];
  for (const list of lists) {
    for (let i = list.length - 1; i >= 0; i--) {
      const p = list[i]!;
      if (renamedTos.has(p)) { list.splice(i, 1); continue; }
      const origin = pending(p);
      if (!origin) continue;
      filtered.renamed.push({ from: origin.sourcePath, to: p });
      renamedTos.add(p);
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
/**
 * #13034: persists a durable `rename_held` / `storage_invalid` hold for a rename
 * destination whose origin's `storage.db_only` status cannot be decided because
 * `gbrain.yml` is invalid or ambiguous. Records `rename_from` (page id + revision)
 * so subsequent edits, `sync --full`, and post-fix replays preserve identity and
 * DB-only privacy labels instead of publishing unlabelled copies.
 */
export function storageInvalidRenameFailure(
  pair: { from: string; to: string; oldSlug?: string; reason?: 'storage_invalid' | 'origin_unknown' | 'ignored'; key?: string },
): { path: string; error: string; storageInvalid: boolean; noAutoSkip: boolean } {
  const isOrdinaryAmbiguous = pair.reason === 'origin_unknown' && pair.key !== 'live_destination';
  const error = pair.key === 'live_destination'
    ? `${pair.to} replaces live page ${resolveSlugForPath(pair.to) || pair.to} while protected origin ${pair.oldSlug ?? pair.from} is also live under sync.holds=fail; reconcile the collision or switch sync.holds to hold.`
    : (pair.key === 'excluded_rename' || pair.key === 'excluded_copy')
      ? `${pair.to} (rename/copy of protected ${pair.oldSlug ?? pair.from}) was excluded under sync.holds=fail and cannot be durably held; sync without --exclude or switch sync.holds to hold.`
      : isOrdinaryAmbiguous
        ? `${pair.to} (possible rename of ${pair.oldSlug ?? pair.from}) matched multiple candidate origins equally under sync.holds=fail; disambiguate the rename or switch sync.holds to hold and sync again.`
        : `${pair.to} (renamed from ${pair.oldSlug ?? pair.from}) could not be durably held while gbrain.yml's storage config is invalid or ambiguous about db_only (sync.holds=fail); fix gbrain.yml and sync again.`;
  return { path: pair.to, storageInvalid: !isOrdinaryAmbiguous, noAutoSkip: true, error };
}

export async function isHeldRenameCurrent(engine: BrainEngine, sourceId: string, origin: SyncRename): Promise<boolean> {
  const current = await currentPage(engine, sourceId, { id: origin.pageId });
  return !!current && current.slug === origin.slug && current.revision === origin.revision;
}

export async function holdStorageInvalidRename(
  engine: BrainEngine,
  holds: LegacyHolds | null,
  input: { root: string; from: string; to: string; oldSlug?: string; reason?: 'storage_invalid' | 'origin_unknown' | 'ignored'; key?: string; renameFromOverride?: SyncRename; renameOrigins?: ReadonlyArray<SyncRename>; copyOf?: SyncRename; force?: boolean },
): Promise<boolean> {
  if (!holds || (!holds.active && !input.force)) return false;
  const fromRec = holds.existing.get(input.from);
  const isCopyOnly = input.key === 'excluded_copy';
  const copyOf = input.copyOf ?? (isCopyOnly ? input.renameFromOverride : undefined) ?? fromRec?.meta.copy_of;
  const chainedFrom = isCopyOnly ? undefined : (input.renameFromOverride ?? owedRename(holds, input.from));
  const existingTo = isCopyOnly ? undefined : owedRename(holds, input.to);
  const isMultiOriginTie = !isCopyOnly && input.reason === 'origin_unknown' && input.key !== 'live_destination';
  const sameDestHold = existingTo && (isMultiOriginTie || existingTo.sourcePath === input.from || (input.oldSlug !== undefined && existingTo.slug === input.oldSlug)) ? existingTo : undefined;
  const supersedeDest = !!(existingTo && !sameDestHold && input.from !== input.to);
  if (supersedeDest) holds.undone.add(input.to);
  const pending = isCopyOnly ? undefined : (chainedFrom ?? (isMultiOriginTie ? undefined : sameDestHold) ?? pendingRename(holds, input.from, input.to));
  const page = isCopyOnly || pending
    ? undefined
    : input.oldSlug
      ? await currentPage(engine, holds.sourceId, { slug: input.oldSlug })
      : undefined;
  const renameFrom = isCopyOnly ? undefined : (pending ?? (page ? { sourcePath: input.from, slug: page.slug, pageId: page.id, revision: page.revision } : undefined));
  const carriedOrigins = isCopyOnly ? [] : [
    ...(fromRec && !holds.undone.has(input.from) ? allHoldOrigins(fromRec) : []),
    ...(input.renameOrigins ?? []),
    ...(renameFrom ? [renameFrom] : []),
  ];
  const filePath = fileUnderRoot(input.root, input.to);
  const reason = input.reason ?? 'storage_invalid';
  const labelOrigin = renameFrom?.slug ?? copyOf?.slug ?? input.oldSlug ?? input.from;
  await recordLegacyHold(engine, holds, {
    path: input.to,
    upstreamVersion: filePath ? currentVersion(filePath) ?? null : null,
    renameFrom,
    renameOrigins: carriedOrigins,
    copyOf,
    replaceRenameFrom: supersedeDest,
    refusal: {
      code: 'rename_held',
      reason,
      ...(input.key ? { key: input.key } : {}),
      message: input.key === 'live_destination'
        ? `${input.to} replaces live page ${resolveSlugForPath(input.to) || input.to} while rename origin ${labelOrigin} is also live; delete or rename one of them and sync again.`
        : (input.key === 'excluded_rename' || input.key === 'excluded_copy')
          ? `${input.to} is a rename/copy of protected ${labelOrigin} excluded in this sync; it will import safely when no longer excluded.`
          : reason === 'origin_unknown'
            ? `${input.to} matched multiple candidate rename origins (including ${labelOrigin}); resolve the ambiguous origin and sync again.`
            : `${input.to} is a rename of ${labelOrigin}, and gbrain.yml's storage config is invalid or ambiguous about db_only; fix gbrain.yml and sync again.`,
    },
  });
  if (!isCopyOnly && (chainedFrom || (fromRec && !holds.undone.has(input.from))) && input.from !== input.to) {
    holds.undone.add(input.from);
    holds.carriedFrom.set(input.to, input.from);
    if (!holds.gone.includes(input.from)) holds.gone.push(input.from);
  }
  return true;
}

export async function holdStorageInvalidRenames(
  engine: BrainEngine,
  holds: LegacyHolds | null,
  root: string,
  pairs: ReadonlyArray<{ from: string; to: string; oldSlug?: string; reason?: 'storage_invalid' | 'origin_unknown' | 'ignored'; key?: string; renameFromOverride?: SyncRename; renameOrigins?: ReadonlyArray<SyncRename>; copyOf?: SyncRename }>,
): Promise<Array<{ path: string; error: string; storageInvalid: boolean; noAutoSkip: boolean }>> {
  const failed: Array<{ path: string; error: string; storageInvalid: boolean; noAutoSkip: boolean }> = [];
  for (const pair of orderChainedRenames(pairs)) {
    if (!(await holdStorageInvalidRename(engine, holds, { root, ...pair }))) {
      failed.push(storageInvalidRenameFailure(pair));
    }
  }
  return failed;
}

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

/** The rename a carried chain, hold on `to`, or hold on an earlier destination of `from` still owes (always matching `from`). */
export function findPendingRename(holds: LegacyHolds | null, from: string, to: string): SyncRename | undefined {
  if (!holds) return undefined;
  const carried = holds.carriedRenames.get(to);
  if (carried && carried.sourcePath === from) return carried;
  const onTo = owedRename(holds, to);
  if (onTo && onTo.sourcePath === from) return onTo;
  for (const path of holds.existing.keys()) {
    const owed = owedRename(holds, path);
    if (owed && owed.sourcePath === from) return owed;
  }
  return undefined;
}
const pendingRename = (holds: LegacyHolds, from: string, to: string): SyncRename | undefined => findPendingRename(holds, from, to);

/**
 * #13034: evaluates durable `origin_unknown` holds on incremental sync without
 * auto-promoting unconfirmed moves: clears once the origin is gone, promotes a
 * `live_destination` collision only after the colliding destination is removed,
 * and otherwise keeps the destination held (or fails under `sync.holds=fail`).
 */
export async function inheritDeletedHoldLabels(
  engine: BrainEngine,
  holds: LegacyHolds | null,
  scope: ClassicDbOnlyScope | undefined,
  path: string,
  filePath: string,
): Promise<void> {
  if (!holds || !scope) return;
  const record = holds.existing.get(path);
  const origins = allHoldOrigins(record);
  if (!record || origins.length === 0) return;
  const fileUnchanged = record.upstream_version !== null && existsSync(filePath) && currentVersion(filePath) === record.upstream_version;
  const merged = await collectDeletedHoldOriginLabels(engine, holds.sourceId, origins, filePath, fileUnchanged);
  if (merged) attachInheritedLabels(scope, path, merged);
}

/**
 * Opus P12-RT-N1 / N2: label-only inheritance for `excluded_copy` holds.
 * Never renames or moves the origin page; attaches full labels only on exact body copy, else deny-only private.
 */
export async function inheritExcludedCopyLabels(
  engine: BrainEngine,
  holds: LegacyHolds | null,
  scope: ClassicDbOnlyScope | undefined,
  holdPath: string,
  filePath: string,
  targetPath: string = holdPath,
): Promise<void> {
  if (!holds || !scope) return;
  const record = holds.existing.get(holdPath);
  const origin = record?.meta.copy_of;
  if (!record || !origin) return;
  const current = await currentPage(engine, holds.sourceId, { id: origin.pageId });
  if (!current) {
    const fileUnchanged = record.upstream_version !== null && existsSync(filePath) && currentVersion(filePath) === record.upstream_version;
    const merged = await collectDeletedHoldOriginLabels(engine, holds.sourceId, [origin], filePath, fileUnchanged);
    if (merged) attachInheritedLabels(scope, targetPath, merged);
    return;
  }
  const curPage = await engine.getPage(current.slug, { sourceId: holds.sourceId });
  const curFm = curPage?.frontmatter as Record<string, unknown> | undefined;
  if (!curPage || !curFm || !isRestrictedFrontmatter(curFm)) return;
  let exactBody = false;
  try {
    const filePrep = prepareChainText(truncateUtf8Bytes(readSourceFileSync(filePath, 'utf-8')));
    const curBody = truncateUtf8Bytes([curPage.compiled_truth ?? '', curPage.timeline ?? ''].filter(Boolean).join('\n'));
    const curId = typeof curFm.id === 'string' && curFm.id.trim() ? curFm.id.trim() : null;
    const curPrep = prepareChainText(curBody, { title: curPage.title ?? null, fmId: curId });
    exactBody = curPrep.exactNorm.length > 0 && curPrep.exactNorm === filePrep.exactNorm;
  } catch { // silent-read-ok: unreadable file fails closed deny-only below
  }
  const labels = exactBody ? curFm : denyOnlyAccessLabels(curFm);
  if (labels) attachInheritedLabels(scope, targetPath, labels);
}

async function collectDeletedHoldOriginLabels(
  engine: BrainEngine,
  sourceId: string,
  origins: ReadonlyArray<SyncRename>,
  filePath: string,
  fileUnchanged: boolean,
): Promise<Record<string, unknown> | undefined> {
  const merged: Record<string, unknown> = {};
  let any = false;
  let missingRow = false;
  const restricted: Array<{ fm: Record<string, unknown>; body: string; title: string | null; fmId: string | null }> = [];
  for (const o of origins) {
    const page = await engine.getPage(o.slug, { sourceId, includeDeleted: true });
    // Astra + Opus #3 (P9-RT-2): a different page reusing a purged origin's slug is NOT the held origin.
    if (!page || Number(page.id) !== o.pageId) { missingRow = true; continue; }
    const fm = page.frontmatter as Record<string, unknown> | undefined;
    if (fm && isRestrictedFrontmatter(fm)) {
      restricted.push({
        fm,
        body: truncateUtf8Bytes([page.compiled_truth ?? '', page.timeline ?? ''].filter(Boolean).join('\n')),
        title: page.title ?? null,
        fmId: typeof fm.id === 'string' && fm.id.trim() ? fm.id.trim() : null,
      });
    }
  }
  if (missingRow) {
    merged.visibility = 'private';
    any = true;
  }
  if (restricted.length > 0) {
    if (fileUnchanged) {
      for (const r of restricted) {
        if (mergeStrictestAccessLabels(merged, r.fm)) any = true;
      }
    } else {
      let curPrep: ReturnType<typeof prepareChainText> | null = null;
      try {
        curPrep = prepareChainText(truncateUtf8Bytes(readSourceFileSync(filePath, 'utf-8')));
      } catch { // silent-read-ok: unreadable replacement fails closed private below
      }
      for (const r of restricted) {
        const deny = denyOnlyAccessLabels(r.fm);
        if (!deny) continue;
        if (!curPrep) {
          if (mergeStrictestAccessLabels(merged, deny)) any = true;
          continue;
        }
        const oPrep = prepareChainText(r.body, { title: r.title, fmId: r.fmId });
        // Opus P11-OV-N1: the hold already proved provenance, so any shared distinctive body/heading/CJK token or empty body fails closed private.
        const overlaps = oPrep.denyTotal === 0
          || !!(oPrep.fmId && oPrep.fmId === curPrep.fmId)
          || (oPrep.exactNorm.length > 0 && oPrep.exactNorm === curPrep.exactNorm)
          || hasDistinctiveDenyOverlap(oPrep, curPrep)
          || denyBagSimilarityScore(oPrep, curPrep) >= 35
          || denyOriginContainmentScore(oPrep, curPrep) >= 50;
        if (overlaps && mergeStrictestAccessLabels(merged, deny)) any = true;
      }
    }
  }
  return any ? merged : undefined;
}

export function attachInheritedLabels(scope: ClassicDbOnlyScope | undefined, path: string, labels: Record<string, unknown>): void {
  if (!scope) return;
  const map = scope.inheritedLabelsByPath ? new Map(scope.inheritedLabelsByPath) : new Map<string, Record<string, unknown>>();
  const cur = { ...(map.get(path) ?? {}) };
  if (mergeStrictestAccessLabels(cur, labels)) {
    map.set(path, cur);
    scope.inheritedLabelsByPath = map;
  }
}

export async function reconcileOriginUnknownHolds(
  engine: BrainEngine,
  holds: LegacyHolds | null,
  root: string,
  filtered: { added: string[]; modified: string[]; renamed: Array<{ from: string; to: string }> },
  opts?: { excluded?: (path: string) => boolean; dbOnlyScope?: ClassicDbOnlyScope },
): Promise<Array<{ path: string; error: string; storageInvalid: boolean; noAutoSkip: boolean }>> {
  const failed: Array<{ path: string; error: string; storageInvalid: boolean; noAutoSkip: boolean }> = [];
  if (!holds || holds.existing.size === 0) return failed;
  const removeFrom = (list: string[], p: string) => { const idx = list.indexOf(p); if (idx >= 0) list.splice(idx, 1); };
  for (let i = filtered.renamed.length - 1; i >= 0; i--) {
    const r = filtered.renamed[i]!;
    const fromRec = holds.existing.get(r.from);
    if (!fromRec || fromRec.meta.reason !== 'origin_unknown' || holds.undone.has(r.from)) continue;
    const origins = allHoldOrigins(fromRec);
    const primary = origins[0];
    if (!primary) continue;
    filtered.renamed.splice(i, 1);
    removeFrom(filtered.added, r.to);
    removeFrom(filtered.modified, r.to);
    removeFrom(holds.rescreen, r.to);
    const carried = await holdStorageInvalidRename(engine, holds, {
      root, from: r.from, to: r.to, oldSlug: primary.slug, reason: 'origin_unknown',
      key: fromRec.meta.key, renameFromOverride: primary, renameOrigins: origins,
    });
    if (!carried) {
      failed.push(storageInvalidRenameFailure({ from: primary.sourcePath, to: r.to, oldSlug: primary.slug, reason: 'origin_unknown', key: fromRec.meta.key ?? 'live_destination' }));
    }
  }
  for (const [path, record] of holds.existing) {
    if (record.meta.reason !== 'origin_unknown' || holds.undone.has(path)) continue;
    if (opts?.excluded?.(path)) continue;
    const origins = allHoldOrigins(record);
    const origin = origins[0];
    const filePath = fileUnderRoot(root, path);
    if (!filePath || !origin) continue;
    const liveOrigins: SyncRename[] = [];
    for (const o of origins) {
      if (await currentPage(engine, holds.sourceId, { id: o.pageId })) liveOrigins.push(o);
    }
    const destSlug = destinationSlugOf(root, path);
    const destPage = destSlug ? await engine.getPage(destSlug, { sourceId: holds.sourceId }) : null;
    if (liveOrigins.length === 0) {
      const fileUnchanged = record.upstream_version !== null && currentVersion(filePath) === record.upstream_version;
      if (record.meta.key === 'live_destination' && fileUnchanged && destPage && !origins.some(o => o.pageId === Number(destPage.id))) {
        removeFrom(filtered.added, path);
        removeFrom(filtered.modified, path);
        removeFrom(holds.rescreen, path);
        if (!holds.active) failed.push(storageInvalidRenameFailure({ from: origin.sourcePath, to: path, oldSlug: origin.slug, reason: 'origin_unknown', key: 'live_destination' }));
        else if (!holds.heldPaths.includes(path)) holds.heldPaths.push(path);
        continue;
      }
      const merged = await collectDeletedHoldOriginLabels(engine, holds.sourceId, origins, filePath, fileUnchanged);
      if (merged) attachInheritedLabels(opts?.dbOnlyScope, path, merged);
      // Astra #4: leave the durable hold in place until imports.ts commits the labelled write.
      holds.undone.add(path);
      removeFrom(holds.rescreen, path);
      if (!filtered.added.includes(path) && !filtered.modified.includes(path) && !filtered.renamed.some(r => r.to === path)) {
        filtered.modified.push(path);
      }
      continue;
    }
    if (record.meta.key === 'live_destination' && origins.length === 1 && liveOrigins.length === 1 && (!destPage || Number(destPage.id) === origin.pageId)) {
      removeFrom(filtered.added, path);
      removeFrom(filtered.modified, path);
      removeFrom(holds.rescreen, path);
      holds.carriedRenames.set(path, origin);
      if (!filtered.renamed.some(r => r.to === path)) filtered.renamed.push({ from: origin.sourcePath, to: path });
      continue;
    }
    removeFrom(filtered.added, path);
    removeFrom(filtered.modified, path);
    removeFrom(holds.rescreen, path);
    if (!holds.active) {
      failed.push(storageInvalidRenameFailure({ from: origin.sourcePath, to: path, oldSlug: origin.slug, reason: 'origin_unknown', key: record.meta.key }));
    } else if (!holds.heldPaths.includes(path)) {
      holds.heldPaths.push(path);
    }
  }
  return failed;
}

async function currentPage(engine: BrainEngine, sourceId: string, where: { id: number } | { slug: string }): Promise<{ id: number; slug: string; revision: string } | undefined> {
  const [row] = await engine.executeRaw<{ id: number | string; slug: string; revision: string }>(
    `SELECT id, slug, knowledge_revision::text AS revision FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND ${'id' in where ? 'id=$2' : 'slug=$2'}`,
    [sourceId, 'id' in where ? where.id : where.slug]);
  return row ? { id: Number(row.id), slug: row.slug, revision: row.revision } : undefined;
}

export async function liveHoldOrigins(engine: BrainEngine, sourceId: string, record: GitHoldRecord): Promise<SyncRename[]> {
  const live: SyncRename[] = [];
  for (const o of allHoldOrigins(record)) {
    if (await currentPage(engine, sourceId, { id: o.pageId })) live.push(o);
  }
  return live;
}

/**
 * E13: screens a rename destination before the old page's slug or origin
 * moves. True when the destination is held: the old page keeps its slug and
 * origin, and the hold records the rename so the page moves with its id once
 * the file imports. A pending rename whose old page changed since stays held
 * as `rename_held` instead of overwriting those changes.
 */
export async function holdRenameDestination(engine: BrainEngine, holds: LegacyHolds | null,
  input: { from: string; to: string; filePath: string; oldSlug: string | undefined; activePack?: SyncActivePack; classicDest?: ClassicFileHold | null; isPathSafe?: boolean }): Promise<boolean> {
  if (!holds?.active) return false;
  const pending = pendingRename(holds, input.from, input.to);
  if (input.classicDest) {
    const page = pending || input.oldSlug === undefined ? undefined : await currentPage(engine, holds.sourceId, { slug: input.oldSlug });
    const renameFrom = pending ?? (page ? { sourcePath: input.from, slug: page.slug, pageId: page.id, revision: page.revision } : undefined);
    await recordLegacyHold(engine, holds, { path: input.to, refusal: input.classicDest, upstreamVersion: null, renameFrom });
    return true;
  }
  if (input.isPathSafe === false || !existsSync(input.filePath)) return false;
  const screen = screenLegacyFile(input.filePath, input.to, input.activePack);
  if (screen.refusal) {
    const page = pending || input.oldSlug === undefined ? undefined : await currentPage(engine, holds.sourceId, { slug: input.oldSlug });
    const renameFrom = pending ?? (page ? { sourcePath: input.from, slug: page.slug, pageId: page.id, revision: page.revision } : undefined);
    await recordLegacyHold(engine, holds, { path: input.to, refusal: screen.refusal, upstreamVersion: screen.upstreamVersion, renameFrom });
    return true;
  }
  if (!pending) return false;
  const current = await currentPage(engine, holds.sourceId, { id: pending.pageId });
  if (!current || (current.slug === pending.slug && current.revision === pending.revision)) return false;
  await holdChangedRename(engine, holds, input.to, pending, screen.upstreamVersion);
  return true;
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
export interface MoveHeldRenamesResult {
  readonly heldPaths: string[];
  readonly failedFiles: Array<{ path: string; error: string; storageInvalid?: boolean; noAutoSkip?: boolean }>;
  readonly storageInvalidFailure: boolean;
  readonly noAutoSkip: boolean;
}

export async function moveHeldRenames(
  engine: BrainEngine,
  holds: LegacyHolds | null,
  root: string,
  gitRoot: string = root,
  dbOnlyScope?: ClassicDbOnlyScope,
  opts?: { skipPaths?: ReadonlySet<string>; excluded?: (path: string) => boolean },
): Promise<MoveHeldRenamesResult> {
  const heldPaths: string[] = [];
  const failedFiles: Array<{ path: string; error: string; storageInvalid?: boolean; noAutoSkip?: boolean }> = [];
  let storageInvalidFailure = false;
  let noAutoSkip = false;
  if (!holds || holds.existing.size === 0) return { heldPaths, failedFiles, storageInvalidFailure, noAutoSkip };
  await markUndoneRenames(engine, holds, root);
  const candidates: Array<{ from: string; to: string; record: GitHoldRecord; origin: SyncRename; filePath: string }> = [];
  for (const record of holds.existing.values()) {
    if (opts?.skipPaths?.has(record.path) || opts?.excluded?.(record.path)) continue;
    const filePath = fileUnderRoot(root, record.path);
    if (!filePath || classifyClassicFile(root, record.path, gitRoot)) continue;
    if (record.meta.copy_of) {
      await inheritExcludedCopyLabels(engine, holds, dbOnlyScope, record.path, filePath);
    }
    const origin = owedRename(holds, record.path);
    if (!origin) continue;
    candidates.push({ from: origin.sourcePath, to: record.path, record, origin, filePath });
  }
  const chainVacated = chainVacatedOrigins(candidates, root);
  const protectFailed = async (
    record: GitHoldRecord,
    origin: SyncRename,
    upstreamVersion: string | null,
    kind: 'storage_invalid' | 'changed',
  ): Promise<void> => {
    heldPaths.push(record.path);
    if (holds.active) {
      if (kind === 'storage_invalid') {
        await recordLegacyHold(engine, holds, {
          path: record.path,
          upstreamVersion,
          renameFrom: origin,
          refusal: {
            code: 'rename_held',
            reason: 'storage_invalid',
            message: `${record.path} is a held rename of ${origin.slug}, and gbrain.yml's storage config is invalid or ambiguous about db_only; fix gbrain.yml and run gbrain sync --full again.`,
          },
        });
      } else {
        await holdChangedRename(engine, holds, record.path, origin, upstreamVersion);
      }
      return;
    }
    const fail = kind === 'storage_invalid'
      ? storageInvalidRenameFailure({ from: origin.sourcePath, to: record.path, oldSlug: origin.slug })
      : { path: record.path, error: `${record.path} (held rename of ${origin.slug}) could not move safely under sync.holds=fail; reconcile the conflict or switch sync.holds to hold.`, storageInvalid: true, noAutoSkip: true };
    failedFiles.push(fail);
    if (fail.storageInvalid) storageInvalidFailure = true;
    noAutoSkip = true;
  };
  for (const { record, origin, filePath } of orderChainedRenames(candidates)) {
    if (record.meta.reason === 'origin_unknown') {
      const origins = allHoldOrigins(record);
      const liveOrigins: SyncRename[] = [];
      for (const o of origins) {
        if (await currentPage(engine, holds.sourceId, { id: o.pageId })) liveOrigins.push(o);
      }
      const destSlug = destinationSlugOf(root, record.path);
      const destPage = destSlug ? await engine.getPage(destSlug, { sourceId: holds.sourceId }) : null;
      if (liveOrigins.length === 0) {
        const fileUnchanged = record.upstream_version !== null && currentVersion(filePath) === record.upstream_version;
        if (record.meta.key === 'live_destination' && fileUnchanged && destPage && !origins.some(o => o.pageId === Number(destPage.id))) {
          heldPaths.push(record.path);
          if (!holds.active) {
            const f = storageInvalidRenameFailure({ from: origin.sourcePath, to: record.path, oldSlug: origin.slug, reason: 'origin_unknown', key: 'live_destination' });
            failedFiles.push(f);
            if (f.storageInvalid) storageInvalidFailure = true;
            noAutoSkip = true;
          } else holds.heldPaths.push(record.path);
          continue;
        }
        const merged = await collectDeletedHoldOriginLabels(engine, holds.sourceId, origins, filePath, fileUnchanged);
        if (merged) attachInheritedLabels(dbOnlyScope, record.path, merged);
        continue;
      }
      if (!(record.meta.key === 'live_destination' && origins.length === 1 && liveOrigins.length === 1 && (!destPage || Number(destPage.id) === origin.pageId))) {
        heldPaths.push(record.path);
        if (!holds.active) {
          const f = storageInvalidRenameFailure({ from: origin.sourcePath, to: record.path, oldSlug: origin.slug, reason: 'origin_unknown', key: record.meta.key });
          failedFiles.push(f);
          if (f.storageInvalid) storageInvalidFailure = true;
          noAutoSkip = true;
        } else holds.heldPaths.push(record.path);
        continue;
      }
    }
    const current = await currentPage(engine, holds.sourceId, { id: origin.pageId });
    if (!current) {
      await inheritDeletedHoldLabels(engine, holds, dbOnlyScope, record.path, filePath);
      continue;
    }
    const screen = screenLegacyFile(filePath, record.path);
    if (screen.refusal) continue;
    const hasDbOnly = !!(dbOnlyScope && hasClassicDbOnlyConfig(dbOnlyScope));
    const verdict = hasDbOnly ? classicDbOnlyVerdict(dbOnlyScope, origin.slug, { recordedPath: origin.sourcePath }) : false;
    if (verdict !== false) {
      const vacated = chainVacated.has(origin.sourcePath);
      if (!isWithinDbOnlyMove(verdict, origin.slug, dbOnlyScope!, record.path, root, origin.sourcePath, root, vacated)) {
        emitClassicDbOnlyNotices(verdict === true ? [origin.slug] : [], verdict === 'unknown' ? [origin.slug] : []);
        if (verdict === 'unknown') {
          await protectFailed(record, origin, screen.upstreamVersion, 'storage_invalid');
        } else if (destinationSlugOf(root, record.path) === normalizeSlug(origin.slug) || vacated) {
          await protectFailed(record, origin, screen.upstreamVersion, 'changed');
        } else {
          const origPage = await engine.getPage(current.slug, { sourceId: holds.sourceId });
          const origFm = origPage?.frontmatter as Record<string, unknown> | undefined;
          if (!origPage) attachInheritedLabels(dbOnlyScope, record.path, { visibility: 'private' });
          else if (origFm && isRestrictedFrontmatter(origFm)) attachInheritedLabels(dbOnlyScope, record.path, origFm);
        }
        continue;
      }
    }
    // Opus P12-RT-N2: outside db_only (verdict === false), never rename a page from an excluded_rename hold while its origin file still exists on disk.
    if (verdict === false && record.meta.key === 'excluded_rename' && !isOriginAbsentOnDisk(root, origin.sourcePath) && !chainVacated.has(origin.sourcePath)) {
      const curPage = await engine.getPage(current.slug, { sourceId: holds.sourceId });
      const curFm = curPage?.frontmatter as Record<string, unknown> | undefined;
      const deny = denyOnlyAccessLabels(curFm);
      if (deny) attachInheritedLabels(dbOnlyScope, record.path, deny);
      continue;
    }
    if (current.slug !== origin.slug || current.revision !== origin.revision) {
      if (record.meta.key === 'excluded_rename' && current.slug !== origin.slug) {
        const curPage = await engine.getPage(current.slug, { sourceId: holds.sourceId });
        if (curPage?.source_path && !isOriginAbsentOnDisk(root, curPage.source_path)) {
          const curFm = curPage.frontmatter as Record<string, unknown> | undefined;
          if (curFm && isRestrictedFrontmatter(curFm)) attachInheritedLabels(dbOnlyScope, record.path, curFm);
          continue;
        }
      }
      await protectFailed(record, origin, screen.upstreamVersion, 'changed');
      continue;
    }
    const slug = destinationSlugOf(root, record.path);
    if (!slug || slug === normalizeSlug(origin.slug)) {
      if (verdict !== false) await protectFailed(record, origin, screen.upstreamVersion, 'changed');
      continue;
    }
    try {
      const outcome = await renamePageOntoSlug(engine, { sourceId: holds.sourceId, oldSlug: origin.slug, newSlug: slug, to: record.path });
      if (outcome !== 'renamed' && verdict !== false) {
        const after = await currentPage(engine, holds.sourceId, { id: origin.pageId });
        if (after?.slug !== slug || after.revision !== origin.revision) await protectFailed(record, origin, screen.upstreamVersion, 'changed');
      }
    } catch { // silent-read-ok: hold/fail protected destination rather than publishing unlabelled copy on move failure
      if (verdict !== false) await protectFailed(record, origin, screen.upstreamVersion, 'changed');
    }
  }
  return { heldPaths, failedFiles, storageInvalidFailure, noAutoSkip };
}

/**
 * Full sync is authoritative for the tree it walked: a held path it walked
 * without holding or failing (imported, unchanged or no longer refused), or
 * whose file is gone, clears; every retry request was re-screened.
 * #13029: unwalked paths that remain held under classic file rules (sparse
 * skip-worktree, symlink, symlinked ancestor, non-regular, permission denied)
 * keep their holds so widening the cone or replacing the symlink imports them.
 */
export async function settleFullSyncHolds(
  engine: BrainEngine,
  holds: LegacyHolds | null,
  input: { root: string; gitRoot?: string; walked: ReadonlySet<string>; failed: ReadonlySet<string>; unreadableDirs?: ReadonlyArray<UncheckablePath>; excluded?: (path: string) => boolean; preserveRenameHolds?: boolean },
): Promise<void> {
  if (!holds) return;
  const gitRoot = input.gitRoot ?? input.root;
  const getGit = makeSkipWorktreeLookup(input.root);
  for (const [path, record] of holds.existing) {
    if (input.failed.has(path) || input.excluded?.(path)) continue;
    const byteGone = bytePathHoldGone(input.root, path);
    if (byteGone !== null) {
      if (byteGone) await clearLegacyHold(engine, holds, path);
      continue;
    }
    if (input.walked.has(path)) {
      await clearLegacyHold(engine, holds, path);
      continue;
    }
    if (input.preserveRenameHolds && (record.meta.rename_from || record.meta.copy_of)) continue;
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
  if (input.preserveRenameHolds) {
    for (let i = holds.gone.length - 1; i >= 0; i--) {
      const m = holds.existing.get(holds.gone[i]!)?.meta;
      if (m?.rename_from || m?.copy_of) holds.gone.splice(i, 1);
    }
  }
  holds.retryTaken.push(...holds.retryPaths);
  await settleLegacyHolds(engine, holds);
}

/** Origins of pages a held rename still owes; a full walk never deletes them. */
export async function heldRenameOrigins(engine: BrainEngine, sourceId: string): Promise<Set<string>> {
  const listed = await readGitSourceHolds(engine, { sourceIds: [sourceId] });
  return new Set((listed[0]?.holds ?? []).filter(record => record.meta.key !== 'excluded_copy').flatMap(record => allHoldOrigins(record).map(o => o.sourcePath)));
}
