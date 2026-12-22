/**
 * Shared machinery of the API-backed connector sweeps (the meetings and slack
 * kinds, autoplan T30): the coverage window and its committed boundary, the
 * provider rate-limit record the scheduler reads, and the publication of one
 * page in either record mode.
 *
 * Coverage: a run works one window [from, to). `to` is pinned to the run
 * start and persisted with the window, so an interrupted run resumes the same
 * window before a new one opens. The boundary (`committed_to`) advances to
 * `to` only when the caller has covered the whole window. The next window
 * starts `lookbackDays` before the boundary, so late edits and deletions in
 * recent items converge.
 *
 * Records (D5): `git` mode commits each page through the door before its
 * database row (managed: the coordinator; unmanaged: the commit-push door,
 * then the import); `database` mode imports database-only with no directory.
 * A private page stays database-only on a Git-recorded source, and one that
 * became private leaves the checkout. A page whose content changed upstream,
 * or that was deleted upstream, retires the facts extracted from it.
 */
import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import type { BrainEngine } from '../engine.ts';
import type { SyncOpts, SyncResult } from '../../commands/sync.ts';
import { OperationError } from '../ops/contract.ts';
import type { ManagedConnectorSync } from '../persistence/connector-sync.ts';
import { carryStoredFences } from './fence-carry.ts';
import { ConnectorAccessDeniedError, ConnectorAuthError, ConnectorRateLimitedError, ConnectorRunLimitError } from './client.ts';
import { atomicWriteFileSync } from '../atomic-write.ts';
import { isWriteTargetContained } from '../path-confine.ts';
import { slugifyPath } from '../sync.ts';
import { assertInlineBody, isSegmentedPage } from '../page-body/page-shape.ts';
import { connectorFactsSession, retireFactsFromPage } from '../facts/retire.ts';
import { dropOwnText, gitUnavailable, headBlob, ownTextOf, textSha, type GitRunner, type OwnText } from './own-text.ts';
import { sameContentAnyKeyOrder } from '../page-state/import-guard.ts';
import { CONNECTOR_AUTHOR_PREFIX } from '../persistence/content-author-schema.ts';
import { parseMarkdown, serializePageToMarkdown } from '../markdown.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, parseFactsFence } from '../facts-fence.ts';
import { isSeparatorRow, parseRowCells } from '../fence-shared.ts';
import { protectedRegions } from '../fence-scan.ts';
import { literalPathspecs } from '../git-env.ts';
import { folderRestricted, isDerivationPrivate } from '../search/private-visibility.ts';
import { contentHash } from '../utils.ts';
import type { PreparedContentImport } from '../persistence/prepared-import.ts';
import type { Page } from '../types.ts';

export const DAY_MS = 86_400_000;

export interface CoverageWindow { from: string; to: string; done: string[] }
export interface CoverageState { committed_to: string | null; window: CoverageWindow | null }

/**
 * The window this run works: the persisted one when an earlier run did not finish it, else
 * [boundary - lookback, runStart) after the first sync and [runStart - history, runStart) before it.
 * `alignFrom` moves `from` back to a boundary the caller needs (the start of a day page).
 */
export function openCoverageWindow(state: CoverageState, opts: { runStart: number; historyDays: number; lookbackDays: number; alignFrom?: (ms: number) => number }): CoverageWindow {
  if (state.window) return state.window;
  const from = state.committed_to ? Date.parse(state.committed_to) - opts.lookbackDays * DAY_MS : opts.runStart - opts.historyDays * DAY_MS;
  state.window = { from: new Date(opts.alignFrom ? opts.alignFrom(from) : from).toISOString(), to: new Date(opts.runStart).toISOString(), done: [] };
  return state.window;
}

/** The window is covered: the boundary moves to its end. Returns the horizon before which no later window reaches. */
export function closeCoverageWindow(state: CoverageState, lookbackDays: number): number {
  const to = state.window!.to;
  state.committed_to = to;
  state.window = null;
  return Date.parse(to) - (lookbackDays + 1) * DAY_MS;
}

/** An unmanaged dry run: these sources fetch and publish in one pass, so a preview calls no provider and writes nothing. */
export function connectorDryRunResult(label: string, sourceId: string): SyncResult {
  process.stderr.write(`[sync] ${sourceId}: a ${label} source has no preview; nothing was fetched or written. Run gbrain sync --source ${sourceId} without --dry-run to sync it.\n`);
  return { status: 'dry_run', fromCommit: null, toCommit: '', added: 0, modified: 0, deleted: 0, renamed: 0, chunksCreated: 0, embedded: 0, pagesAffected: [] };
}

/**
 * The run's lease or its source is gone (the lock was lost, or the source was archived, replaced or reconfigured
 * mid-run): nothing more is written under it, so no item or feed handler holds this error and carries on.
 */
export function isLeaseLoss(error: unknown): boolean {
  return ((error as { name?: string } | null)?.name ?? '').startsWith('Lock') || (error instanceof OperationError && error.code === 'source_changed');
}

/** Errors that stop the whole run (credential, permission, quota, budget, cancel) rather than hold one item. */
export function runScoped(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  return error instanceof ConnectorAuthError || error instanceof ConnectorAccessDeniedError || error instanceof ConnectorRateLimitedError
    || error instanceof ConnectorRunLimitError || name === 'AbortError' || name === 'TimeoutError' || name === 'LockStolenError' || name === 'ConnectorWaitBudgetStop';
}

/** Records the provider's reset time so the scheduler does not resubmit before it (D1). */
export async function recordRateLimit(engine: BrainEngine, sourceId: string, retryAt: number): Promise<void> {
  await engine.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES('connector-rate-limit',$1,$2::text::jsonb)
    ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys,updated_at=now()`,
  [sourceId, JSON.stringify([{ version: 1, retry_at: new Date(retryAt).toISOString() }])]).catch(() => undefined);
}

export function connectorBindingMissing(label: string, sourceId: string): OperationError {
  return new OperationError('connector_binding_missing',
    `${label} source ${sourceId} records to Git, but its checkout is not available; the item was held, not written database-only.`,
    `Restore the source's Git checkout (gbrain sources status ${sourceId}), then retry the held items: gbrain sources retry-held ${sourceId}. To record this source in the database instead, change its record mode explicitly.`,
    'docs/guides/meeting-and-slack-sources.md#connector_binding_missing');
}

/** A page path inside the source directory, as the checkout root names it (the commit door takes checkout-relative paths). */
function checkoutPath(root: string, dir: string, relPath: string): string {
  return relative(realpathSync(root), join(realpathSync(dir), relPath)).split('\\').join('/');
}

/** The git checkout that holds an unmanaged git-mode source's directory, or null. */
export async function gitCheckoutOf(dir: string | null): Promise<string | null> {
  if (!dir || !existsSync(dir)) return null;
  try {
    const { checkoutRoot } = await import('../git/commit-push.ts');
    return checkoutRoot(dir);
  } catch { return null; }
}

export interface PublishSummary {
  added: number; modified: number; deleted: number; chunksCreated: number; embedded: number; pagesAffected: string[]; factsRetired: number;
}

export interface StagedConnectorWrite {
  slug: string;
  relPath: string;
  filePath: string;
  markdown: string;
  created: boolean;
  expectedFileSha: string | null;
  retireReason: string;
  onStage?: (stage: 'committed' | 'imported') => Promise<void> | void;
}

/** One read of a working-tree file: the byte SHA and the text both come from the same buffer, so what was checked is what the SHA names. */
function readWorkingFile(filePath: string): { sha: string; text: string } | null {
  let bytes: Buffer;
  try {
    bytes = readFileSync(filePath);
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return null;
    throw error;
  }
  return { sha: createHash('sha256').update(bytes).digest('hex'), text: bytes.toString('utf8') };
}

function sha256FileIfExists(filePath: string): string | null {
  return readWorkingFile(filePath)?.sha ?? null;
}

/** The content hash the index stores for a page, computed from markdown text. */
function markdownContentHash(text: string, relPath: string): string {
  return contentHash({ ...parseMarkdown(text, relPath) });
}

/** The blob `git add` would store for the working-tree file ('' when there is no file). */
function diskBlob(git: GitRunner, root: string, path: string): string {
  const disk = git(root, ['hash-object', '--', path]);
  if (disk.code === 0) return disk.stdout.trim();
  if (!existsSync(join(root, path))) return '';
  throw gitUnavailable(root, 'hash-object', disk.stderr);
}

/** The blobs the index holds at the path: none for one that is untracked or staged as deleted, several during a merge. */
function stagedBlobs(git: GitRunner, root: string, path: string): string[] {
  const index = git(root, ['ls-files', '--stage', '-z', '--', ...literalPathspecs([path])]);
  if (index.code !== 0) throw gitUnavailable(root, 'ls-files', index.stderr);
  return index.stdout.split('\0').filter(Boolean).map(entry => entry.split(' ')[1]!);
}

/** A committed or staged blob as the checkout would hold it at `path`. */
function blobText(git: GitRunner, root: string, path: string, blob: string): string {
  const shown = git(root, ['cat-file', '--filters', '--path', path, blob]);
  if (shown.code !== 0) throw gitUnavailable(root, 'cat-file', shown.stderr);
  return shown.stdout;
}

/** A connector file as Git and the disk hold it, read once: what a write or a removal would overwrite. */
interface FileVersions { head: string; disk: { sha: string; text: string } | null; diskBlob: string; staged: string[] }

function readVersions(git: GitRunner, root: string, path: string, disk: FileVersions['disk']): FileVersions {
  return { head: headBlob(git, root, path), disk, diskBlob: disk ? diskBlob(git, root, path) : '', staged: stagedBlobs(git, root, path) };
}

/** Whether anything at the path changed since `was` was read; checked again under the commit lock. */
function versionsMoved(git: GitRunner, root: string, path: string, filePath: string, was: FileVersions): boolean {
  return sha256FileIfExists(filePath) !== (was.disk?.sha ?? null) || headBlob(git, root, path) !== was.head || stagedBlobs(git, root, path).join() !== was.staged.join();
}

/**
 * Whether replacing or removing the file loses nothing: the version on disk and every staged one is in the latest
 * commit, or is byte for byte the incoming render or a text gbrain recorded writing on top of that commit
 * (own-text.ts). Anything else is a person's, however small the difference and wherever in the file it is.
 */
function losesNothing(git: GitRunner, root: string, path: string, at: FileVersions, own: OwnText, incoming: string | null): boolean {
  const incomingSha = incoming === null ? null : textSha(incoming);
  const known = (sha: string) => sha === incomingSha || own(sha, at.head);
  const diskSafe = !at.disk || (at.head !== '' && at.diskBlob === at.head) || known(at.disk.sha);
  return diskSafe && at.staged.every(blob => blob === at.head || blob === at.diskBlob || known(textSha(blobText(git, root, path, blob))));
}

/** True when the file on disk is the blob HEAD has at its path and nothing else is staged there. */
function isCommittedBlob(at: FileVersions): boolean {
  return at.head !== '' && at.diskBlob === at.head && at.staged.every(blob => blob === at.head);
}

/** The message of the newest commit that touched the path ('' when there is none). */
function lastCommitMessage(git: GitRunner, root: string, path: string): string {
  const commit = git(root, ['rev-list', '-n', '1', 'HEAD', '--', ...literalPathspecs([path])]);
  const raw = commit.code === 0 && commit.stdout.trim() ? git(root, ['cat-file', 'commit', commit.stdout.trim()]) : null;
  const body = raw && raw.code === 0 ? raw.stdout.indexOf('\n\n') : -1;
  return body === -1 ? '' : raw!.stdout.slice(body + 2);
}

/**
 * The guard before gbrain writes or removes the file of a page on an unmanaged Git-recorded source; throws
 * `revision_conflict` and changes nothing when that could lose someone's work.
 *  - Every version on disk and in the index must pass losesNothing.
 *  - `base` is set for an item that is back after its deletion was found: what was committed of its page then. A later
 *    commit that is not gbrain's own text belongs to whoever made it.
 *  - `strict` (a staged batch, or a page the brain has no row for): the committed file must also be this connector's: it
 *    parses to the indexed page, or this connector committed it last (`<tag>(<source>):`, a commit that landed before
 *    its database import). Equal parsed content never stands in for committed bytes: a YAML comment is in no content hash.
 */
async function assertReplaceable(
  ctx: ConnectorPublishCtx,
  root: string,
  page: { relPath: string; slug: string; indexed: boolean; strict: boolean; indexedHash?: string | null; base?: string },
  disk: { sha: string; text: string } | null,
  incoming: string | null,
): Promise<FileVersions> {
  const { relPath, indexed, indexedHash, base } = page;
  const { git } = await import('../git/git-run.ts');
  const path = checkoutPath(root, ctx.dir!, relPath);
  const at = readVersions(git, root, path, disk);
  const own = await ownTextOf(ctx.engine, ctx.sourceId, page.slug);
  const later = base !== undefined && at.head !== '' && !isItemVersion(git, root, path, at, own, base);
  if (losesNothing(git, root, path, at, own, incoming) && !later) {
    if (!page.strict || base !== undefined || !disk || disk.text === incoming) return at;
    if (indexedHash && markdownContentHash(disk.text, relPath) === indexedHash) return at;
    if (lastCommitMessage(git, root, path).startsWith(`${ctx.tag}(${ctx.sourceId}):`)) return at;
  }
  if (later) {
    throw new OperationError('revision_conflict', `${relPath} was committed again after its item was found deleted, so it is no longer the connector's file.`,
      `Move or remove ${relPath} and commit that before re-running gbrain sync --source ${ctx.sourceId}.`);
  }
  if (indexed && !page.strict) {
    throw new OperationError('revision_conflict', `Working-tree file ${relPath} has uncommitted local edits.`,
      `Commit or discard local edits to ${relPath}, staged ones too, then re-run gbrain sync --source ${ctx.sourceId} (or gbrain sources retry-held ${ctx.sourceId} if the item is held).`);
  }
  throw new OperationError(
    'revision_conflict',
    indexed ? `Working-tree file ${relPath} has unindexed local edits.` : `Unindexed file ${relPath} already exists in the working tree.`,
    indexed
      ? `Import or discard local edits to ${relPath} before re-running gbrain sync --source ${ctx.sourceId}.`
      : `Move or remove ${relPath} (commit it first to keep its bytes in history) before re-running gbrain sync --source ${ctx.sourceId}.`,
  );
}

/** Whether the latest commit still holds the item's page: `base`, or gbrain's own text on top of it that another writer committed. */
function isItemVersion(git: GitRunner, root: string, path: string, at: FileVersions, own: OwnText, base: string): boolean {
  return at.head === base || (at.head !== '' && own(textSha(blobText(git, root, path, at.head)), base));
}

/** `page` when it is the item's own page: it carries the item's identity in its frontmatter (always so when the caller names none). */
const itemPage = (page: Page | null, identity?: Record<string, string>): Page | null =>
  page && Object.entries(identity ?? {}).every(([key, value]) => page.frontmatter?.[key] === value) ? page : null;

async function isIncomingUnchanged(
  engine: BrainEngine,
  sourceId: string,
  existing: Awaited<ReturnType<BrainEngine['getPage']>>,
  markdown: string,
  relPath: string,
): Promise<boolean> {
  if (!existing || existing.deleted_at) return false;
  if (existing.content_hash && markdownContentHash(markdown, relPath) === existing.content_hash) return true;
  return sameContentAnyKeyOrder(engine, existing, null, parseMarkdown(markdown, relPath), sourceId);
}

export interface StagedConnectorRemoval {
  relPath: string;
  filePath: string;
  expectedFileSha: string | null;
  commitMessage: string;
}

/** Opt-in staged batch buffer for unmanaged Git connector runs (0 bytes before privacy/gate pass, 1 commit per flush). */
export interface StagedConnectorGitBatch {
  writes: StagedConnectorWrite[];
  removals: StagedConnectorRemoval[];
}

export function createStagedConnectorGitBatch(): StagedConnectorGitBatch {
  return { writes: [], removals: [] };
}

export interface ConnectorPublishCtx {
  engine: BrainEngine; sourceId: string; managed: ManagedConnectorSync | null; summary: PublishSummary;
  /** The kind as people name it in messages ("Meetings", "Slack"), and the lower-case tag in commit subjects and logs. */
  label: string; tag: string;
  record: 'git' | 'database'; dir: string | null;
  /** An unmanaged import passes the external-untrusted write gate, as every managed connector import does. */
  gated?: boolean;
  /** Opt-in staged unmanaged-Git mode: screens fences/privacy/writeGate before touching disk, batches into 1 Git commit. */
  stagedGit?: StagedConnectorGitBatch;
}

export interface ConnectorPage {
  relPath: string;
  /** Rendered through `connectorRender`. */
  markdown: string;
  /** Commit message when the page is committed; the subject when a page that became private leaves the checkout. */
  commitMessage: string;
  privateMessage: string;
  /** Recorded on the retired facts when the page changed. */
  retireReason: string;
  /** The item's own frontmatter keys, which tell its page and file from another one at the same path. */
  identity?: Record<string, string>;
  /** Set for an item that is back after its deletion was found: what committedPageBlob returned then, null when Git could not say. */
  base?: string | null;
  /** Optional stage callback for staged unmanaged-Git mode. */
  onStage?: (stage: 'committed' | 'imported') => Promise<void> | void;
}

const FACTS_PAIR = [{ begin: FACTS_FENCE_BEGIN, end: FACTS_FENCE_END }] as const;

function markerCount(text: string, marker: string): number {
  let count = 0;
  for (let at = text.indexOf(marker); at !== -1; at = text.indexOf(marker, at + marker.length)) count++;
  return count;
}

/**
 * Whether every nonblank line between the fence markers is a table row the parser read: the header, a separator, or
 * one of the `factCount` rows it returned. The parser skips a line it cannot read as a row without a warning (a row
 * that lost its leading pipe, prose, a comment), and that line's text would still be committed.
 */
function factsFenceFullyRead(inner: string, factCount: number): boolean {
  let header = false;
  let rows = 0;
  for (const line of inner.split('\n')) {
    if (!line.trim()) continue;
    const cells = parseRowCells(line);
    if (!cells) return false;
    if (!header) header = true;
    else if (!isSeparatorRow(cells)) rows++;
  }
  return rows === factCount;
}

/**
 * True unless the text's facts fence is provably all-world: no marker at all, or exactly one balanced fence that
 * parses without a warning, holds only world rows, and has no line the parser did not read. The parser reports a
 * malformed fence as warnings with few or no rows instead of throwing, and skips an unreadable line in silence, so a
 * warning, an unread line, a repeated or unpaired marker, or a marker quoted in code all hold the page out of Git: a
 * private row can sit behind any of them.
 */
function hasPrivateFactsRow(text: string | null | undefined): boolean {
  if (!text || (!text.includes(FACTS_FENCE_BEGIN) && !text.includes(FACTS_FENCE_END))) return false;
  try {
    if (markerCount(text, FACTS_FENCE_BEGIN) !== 1 || markerCount(text, FACTS_FENCE_END) !== 1) return true;
    const { regions, truncatedAt } = protectedRegions(text, FACTS_PAIR);
    if (truncatedAt !== -1 || regions.length !== 1) return true;
    const parsed = parseFactsFence(text.slice(regions[0]!.start, regions[0]!.end));
    if (parsed.warnings.length > 0 || parsed.facts.some((f) => f.visibility !== 'world')) return true;
    return !factsFenceFullyRead(text.slice(text.indexOf(FACTS_FENCE_BEGIN) + FACTS_FENCE_BEGIN.length, text.indexOf(FACTS_FENCE_END)), parsed.facts.length);
  } catch {
    return true;
  }
}

/**
 * Queues the removal of a private or quarantined page's working-tree file. The file is read once and must hold bytes
 * the removal cannot lose (assertReplaceable), so an operator's uncommitted or unindexed edit refuses
 * `revision_conflict` instead of being deleted. A write staged for the page earlier in the batch is dropped, and a path
 * queued twice keeps its first preimage.
 */
async function stagePrivateRemoval(
  ctx: ConnectorPublishCtx,
  root: string,
  target: { slug: string; relPath: string; filePath: string; markdown: string; indexedHash: string | null | undefined; indexed: boolean; commitMessage: string },
): Promise<void> {
  const batch = ctx.stagedGit!;
  const { relPath, filePath, commitMessage } = target;
  const queued = batch.removals.some((r) => r.relPath === relPath);
  const writeIdx = batch.writes.findIndex((w) => w.slug === target.slug);
  if (writeIdx >= 0) {
    const [dropped] = batch.writes.splice(writeIdx, 1);
    if (!queued && dropped!.expectedFileSha !== null) batch.removals.push({ relPath, filePath, expectedFileSha: dropped!.expectedFileSha, commitMessage });
    return;
  }
  if (queued) return;
  if (!ctx.dir) return;
  const disk = readWorkingFile(filePath);
  const at = await assertReplaceable(ctx, root, { relPath, slug: target.slug, indexed: target.indexed, strict: true, indexedHash: target.indexedHash }, disk, target.markdown);
  // A file missing from the checkout and still in the latest commit is an earlier removal whose commit failed.
  if (disk || at.head) batch.removals.push({ relPath, filePath, expectedFileSha: disk?.sha ?? null, commitMessage });
}

/** Publishes one page in the source's record mode; counts it and retires the facts of a changed page. */
export async function publishConnectorPage(ctx: ConnectorPublishCtx, page: ConnectorPage): Promise<'added' | 'modified' | 'unchanged'> {
  const { engine, sourceId, managed, summary } = ctx;
  const { relPath } = page;
  const slug = slugifyPath(relPath);
  let markdown = page.markdown;
  let status: 'imported' | 'skipped';
  let created: boolean;
  let unchangedContent = false;
  if (managed) {
    if (ctx.record === 'git' && !managed.bound) throw connectorBindingMissing(ctx.label, sourceId);
    const result = await managed.importMarkdown(relPath, markdown);
    status = result.status; created = result.created;
    summary.chunksCreated += result.chunks;
  } else if (ctx.stagedGit) {
    const existing = await engine.getPage(slug, { sourceId });
    if (existing) assertInlineBody(existing, `${ctx.tag} staged connector publish`);
    markdown = await carryStoredFences(sourceId, slug, relPath, existing, markdown, `${ctx.tag} connector fence carry`);
    const parsed = parseMarkdown(markdown, relPath);
    const folderRestr = await folderRestricted(engine, sourceId, slug);
    const hasPrivateFence = hasPrivateFactsRow(parsed.compiled_truth) || hasPrivateFactsRow(parsed.timeline)
      || (existing ? (hasPrivateFactsRow(existing.compiled_truth) || hasPrivateFactsRow(existing.timeline)) : false);
    const isPrivate = hasPrivateFence
      || isDerivationPrivate({ type: parsed.type, frontmatter: parsed.frontmatter, folder_restricted: folderRestr })
      || (existing ? isDerivationPrivate({ type: existing.type, frontmatter: existing.frontmatter, folder_restricted: folderRestr }) : false);

    const { importFromContent } = await import('../import-file.ts');
    const existingFm = (existing?.frontmatter ?? {}) as Record<string, unknown>;
    if (existing && isPrivate) {
      const mergedFm: Record<string, unknown> = { ...parsed.frontmatter };
      for (const key of ['visibility', 'readable_by', 'readers', 'private_reason', 'access', 'confidentiality', 'pinned_question'] as const) {
        if (existingFm[key] !== undefined) mergedFm[key] = existingFm[key];
      }
      // A privacy alias counts only while `visibility` is absent, so the render's `visibility: world` must not appear on a page that had none.
      if (existingFm.visibility === undefined) delete mergedFm.visibility;
      markdown = serializePageToMarkdown({
        ...existing,
        type: parsed.type,
        title: parsed.title,
        compiled_truth: parsed.compiled_truth,
        timeline: parsed.timeline || '',
        frontmatter: mergedFm,
      }, parsed.tags);
    }
    const importOpts = {
      noEmbed: true,
      sourceId,
      sourcePath: relPath,
      preserveGateMarkers: true,
      holdNoncanonicalPrivate: true,
      content_author: `${CONNECTOR_AUTHOR_PREFIX}${ctx.tag}`,
      ...(ctx.gated ? { writeGate: { tier: 'external_untrusted' as const, origin: { channel: `connector:${ctx.tag}`, connector: ctx.tag, source_uri: relPath }, requestId: null } } : {}),
    };
    let prepared: PreparedContentImport | undefined;
    const screenRes = await importFromContent(engine, slug, markdown, {
      ...importOpts,
      holdNoncanonicalPrivate: true,
      prepare: async (p) => { prepared = p; return p.result; },
    });
    if (screenRes.status === 'error' || screenRes.error) throw new Error(screenRes.error ?? `Import failed for ${relPath}`);
    const quarantined = screenRes.quarantined === true;
    const isNoop = prepared ? prepared.noop : screenRes.status === 'skipped';

    if (ctx.record === 'git') {
      const root = await gitCheckoutOf(ctx.dir);
      if (!root || !ctx.dir) throw connectorBindingMissing(ctx.label, sourceId);
      const filePath = join(ctx.dir, relPath);
      if (!isWriteTargetContained(filePath, ctx.dir)) throw new OperationError('invalid_params', `${relPath} resolves outside the source directory.`, 'This is a gbrain defect; report it.');
      if (isPrivate || quarantined) {
        await stagePrivateRemoval(ctx, root, { slug, relPath, filePath, markdown, indexedHash: existing?.content_hash, indexed: !!existing, commitMessage: page.privateMessage });
        // DB-only import so 0 bytes are written to working tree or Git history (markdown already carries preserved access frontmatter).
        const dbRes = await importFromContent(engine, slug, markdown, { ...importOpts, holdNoncanonicalPrivate: true });
        if (dbRes.status === 'error' || dbRes.error) throw new Error(dbRes.error ?? `Import failed for ${relPath}`);
        status = dbRes.status === 'imported' ? 'imported' : 'skipped';
        created = !existing;
        summary.chunksCreated += dbRes.chunks;
      } else if (isNoop) {
        return 'unchanged';
      } else {
        const idx = ctx.stagedGit.writes.findIndex((w) => w.slug === slug);
        const removalIdx = ctx.stagedGit.removals.findIndex((r) => r.relPath === relPath);
        let expectedFileSha: string | null;
        if (idx >= 0) expectedFileSha = ctx.stagedGit.writes[idx]!.expectedFileSha;
        else if (removalIdx >= 0) expectedFileSha = ctx.stagedGit.removals[removalIdx]!.expectedFileSha;
        else {
          // One read: the bytes that pass the check are the bytes the flush expects to find.
          const disk = readWorkingFile(filePath);
          if (!existing || existing.content_hash) {
            await assertReplaceable(ctx, root, { relPath, slug, indexed: !!existing, strict: true, indexedHash: existing?.content_hash }, disk, markdown);
          }
          expectedFileSha = disk?.sha ?? null;
        }
        if (removalIdx >= 0) ctx.stagedGit.removals.splice(removalIdx, 1);
        const entry: StagedConnectorWrite = { slug, relPath, filePath, markdown, created: !existing, expectedFileSha, retireReason: page.retireReason, onStage: page.onStage };
        if (idx >= 0) ctx.stagedGit.writes[idx] = entry;
        else ctx.stagedGit.writes.push(entry);
        return existing ? 'modified' : 'added';
      }
    } else {
      if (isNoop) return 'unchanged';
      const dbRes = await importFromContent(engine, slug, markdown, { ...importOpts, holdNoncanonicalPrivate: true });
      if (dbRes.status === 'error' || dbRes.error) throw new Error(dbRes.error ?? `Import failed for ${relPath}`);
      status = dbRes.status === 'imported' ? 'imported' : 'skipped';
      created = !existing;
      summary.chunksCreated += dbRes.chunks;
      await page.onStage?.('imported');
    }
  } else {
    const existing = await engine.getPage(slug, { sourceId });
    markdown = await carryStoredFences(sourceId, slug, relPath, existing, markdown, `${ctx.tag} connector fence carry`);
    const isPrivate = /^visibility: private$/m.test(markdown.split('\n---\n')[0] ?? '');
    if (ctx.record === 'git') {
      const root = await gitCheckoutOf(ctx.dir);
      if (!root || !ctx.dir) throw connectorBindingMissing(ctx.label, sourceId);
      const filePath = join(ctx.dir, relPath);
      if (!isWriteTargetContained(filePath, ctx.dir)) throw new OperationError('invalid_params', `${relPath} resolves outside the source directory.`, 'This is a gbrain defect; report it.');
      unchangedContent = !isPrivate && existsSync(filePath) && await isIncomingUnchanged(engine, sourceId, existing, markdown, relPath);
      if (!unchangedContent) {
        const [{ commitPathsLocked }, { git }] = await Promise.all([import('../git/commit-push.ts'), import('../git/git-run.ts')]);
        const relCheckout = checkoutPath(root, ctx.dir, relPath);
        if (isPrivate) {
          const disk = readWorkingFile(filePath);
          const head = headBlob(git, root, relCheckout);
          const text = disk?.text ?? (head && blobText(git, root, relCheckout, head));
          // A page that is private already has no file here, so one that does not name the item is someone else's.
          const known = itemPage(existing, page.identity);
          if (text && page.identity && (!known || known.frontmatter?.visibility === 'private') && !carriesIdentity(text, relPath, page.identity)) {
            process.stderr.write(`[${ctx.tag}] ${sourceId}: ${relPath} is private and stays in the database only; the file at that path is not its page and was kept\n`);
          } else if (disk || head) {
            if (!isCommittedBlob(readVersions(git, root, relCheckout, disk)) && disk) {
              process.stderr.write(`[${ctx.tag}] ${sourceId}: ${relPath} became private and was removed from the checkout (it had uncommitted local edits)\n`);
            }
            rmSync(filePath, { force: true });
            commitPathsLocked(ctx.dir, [relCheckout], page.privateMessage, { lockWaitMs: 30_000, withoutRenamePartners: true });
            await dropOwnText(engine, sourceId, slug);
          }
        } else {
          const disk = readWorkingFile(filePath);
          const base = page.base === null ? await committedPageBlob(ctx, relPath, { late: true }) : page.base;
          const at = await assertReplaceable(ctx, root, { relPath, slug, indexed: !!existing, strict: !existing, base }, disk, markdown);
          const writtenSha = createHash('sha256').update(markdown, 'utf8').digest('hex');
          let wrote = false;
          commitPathsLocked(ctx.dir, [relCheckout], page.commitMessage, {
            lockWaitMs: 30_000,
            notePendingOnError: false,
            withoutRenamePartners: true,
            beforeCommit: () => {
              if (versionsMoved(git, root, relCheckout, filePath, at)) {
                throw new OperationError(
                  'revision_conflict',
                  `Working-tree file ${relPath} changed before sync could commit.`,
                  `Commit or discard local changes to ${relPath} and re-run gbrain sync --source ${sourceId}.`,
                );
              }
              mkdirSync(join(filePath, '..'), { recursive: true, mode: 0o700 });
              atomicWriteFileSync(filePath, markdown, { mode: 0o600 });
              wrote = true;
            },
            onCommitError: () => {
              const now = readWorkingFile(filePath);
              let landed = false;
              // silent-read-ok: Git cannot say whether the commit landed, so the bytes it was to replace come back
              try { landed = isCommittedBlob(readVersions(git, root, relCheckout, now)); } catch { landed = false; }
              if (wrote && !landed && sha256FileIfExists(filePath) === writtenSha) {
                if (disk) atomicWriteFileSync(filePath, disk.text, { mode: 0o600 });
                else rmSync(filePath, { force: true });
              }
            },
          });
        }
      }
    }
    const { importFromContent } = await import('../import-file.ts');
    const result = await importFromContent(engine, slug, markdown, { noEmbed: true, sourceId, sourcePath: relPath, preserveGateMarkers: true, holdNoncanonicalPrivate: true,
      content_author: `${CONNECTOR_AUTHOR_PREFIX}${ctx.tag}`,
      ...(ctx.gated ? { writeGate: { tier: 'external_untrusted' as const, origin: { channel: `connector:${ctx.tag}`, connector: ctx.tag, source_uri: relPath }, requestId: null } } : {}) });
    if (result.status === 'error' || result.error) throw new Error(result.error ?? `Import failed for ${relPath}`);
    status = result.status === 'imported' ? 'imported' : 'skipped';
    created = !existing;
    summary.chunksCreated += result.chunks;
  }
  if (status !== 'imported') return 'unchanged';
  summary.pagesAffected.push(slug);
  if (created) { summary.added++; return 'added'; }
  summary.modified++;
  if (!unchangedContent) {
    const retired = await retireFactsFromPage(engine, { sourceId, slug, reason: page.retireReason, managed: !!managed });
    summary.factsRetired += retired.retired;
  }
  return 'modified';
}

/**
 * Flush a staged unmanaged-Git batch: re-verifies lease if supplied, writes accepted files and removes
 * turned-private files, creates ONE batched `commitPathsLocked` commit, then imports every accepted page to DB.
 */
export async function flushStagedConnectorGit(
  ctx: ConnectorPublishCtx,
  commitMessage: string,
  opts: { assertLease?: () => Promise<void> } = {},
): Promise<{ committed: number; imported: number }> {
  const batch = ctx.stagedGit;
  if (!batch || (batch.writes.length === 0 && batch.removals.length === 0)) {
    return { committed: 0, imported: 0 };
  }
  if (ctx.managed || ctx.record !== 'git') return { committed: 0, imported: 0 };
  await opts.assertLease?.();
  const root = await gitCheckoutOf(ctx.dir);
  if (!root || !ctx.dir) throw connectorBindingMissing(ctx.label, ctx.sourceId);

  const commitPaths: string[] = [];
  const written = new Set(batch.writes.map((w) => w.relPath));
  const removalsToApply = new Map<string, StagedConnectorRemoval>();
  for (const r of batch.removals) {
    if (written.has(r.relPath) || removalsToApply.has(r.relPath)) continue;
    if (isWriteTargetContained(r.filePath, ctx.dir) && (existsSync(r.filePath) || r.expectedFileSha === null)) {
      removalsToApply.set(r.relPath, r);
      commitPaths.push(checkoutPath(root, ctx.dir, r.relPath));
    }
  }
  for (const w of batch.writes) {
    if (!isWriteTargetContained(w.filePath, ctx.dir)) {
      throw new OperationError('invalid_params', `${w.relPath} resolves outside the source directory.`, 'This is a gbrain defect; report it.');
    }
    commitPaths.push(checkoutPath(root, ctx.dir, w.relPath));
  }
  if (commitPaths.length > 0) {
    const uniquePaths = [...new Set(commitPaths)];
    const { commitPathsLocked } = await import('../git/commit-push.ts');
    commitPathsLocked(ctx.dir, uniquePaths, commitMessage, {
      lockWaitMs: 30_000,
      withoutRenamePartners: true,
      beforeCommit: () => {
        // Every path is checked against its staged preimage before any file changes, so a conflict leaves the tree as it was.
        for (const w of batch.writes) {
          const liveSha = sha256FileIfExists(w.filePath);
          if (liveSha !== w.expectedFileSha) {
            throw new OperationError(
              'revision_conflict',
              `Working-tree file ${w.relPath} changed while the staged batch was running.`,
              `Commit or discard local changes to ${w.relPath} and re-run gbrain sync --source ${ctx.sourceId}.`,
            );
          }
        }
        for (const r of removalsToApply.values()) {
          const liveSha = sha256FileIfExists(r.filePath);
          if (liveSha !== r.expectedFileSha) {
            throw new OperationError(
              'revision_conflict',
              `Working-tree file ${r.relPath} changed before private removal could commit.`,
              `Commit or discard local changes to ${r.relPath} and re-run gbrain sync --source ${ctx.sourceId}.`,
            );
          }
        }
        for (const r of removalsToApply.values()) rmSync(r.filePath, { force: true });
        for (const w of batch.writes) {
          mkdirSync(join(w.filePath, '..'), { recursive: true, mode: 0o700 });
          atomicWriteFileSync(w.filePath, w.markdown, { mode: 0o600 });
        }
      },
    });
  }
  const writes = [...batch.writes];
  batch.writes.length = 0;
  batch.removals.length = 0;

  let imported = 0;
  const { importFromContent } = await import('../import-file.ts');
  for (const w of writes) {
    await w.onStage?.('committed');
    const result = await importFromContent(ctx.engine, w.slug, w.markdown, {
      noEmbed: true,
      sourceId: ctx.sourceId,
      sourcePath: w.relPath,
      preserveGateMarkers: true,
      holdNoncanonicalPrivate: true,
      content_author: `${CONNECTOR_AUTHOR_PREFIX}${ctx.tag}`,
      ...(ctx.gated ? { writeGate: { tier: 'external_untrusted' as const, origin: { channel: `connector:${ctx.tag}`, connector: ctx.tag, source_uri: w.relPath }, requestId: null } } : {}),
    });
    if (result.status === 'error' || result.error) throw new Error(result.error ?? `Import failed for ${w.relPath}`);
    ctx.summary.chunksCreated += result.chunks;
    if (result.status === 'imported') {
      ctx.summary.pagesAffected.push(w.slug);
      if (w.created) ctx.summary.added++;
      else {
        ctx.summary.modified++;
        const retired = await retireFactsFromPage(ctx.engine, { sourceId: ctx.sourceId, slug: w.slug, reason: w.retireReason, managed: false });
        ctx.summary.factsRetired += retired.retired;
      }
      imported++;
    }
    await w.onStage?.('imported');
  }
  return { committed: commitPaths.length, imported };
}

/** Whether the file's frontmatter names the item, whatever else was edited in it. */
function carriesIdentity(text: string, relPath: string, identity: Record<string, string>): boolean {
  const { frontmatter } = parseMarkdown(text, relPath);
  return Object.entries(identity).every(([key, value]) => frontmatter[key] === value);
}

/** The checkout and path of an unmanaged Git-recorded page file; null when the path leaves the source folder. */
async function pageFile(ctx: ConnectorPublishCtx, relPath: string): Promise<{ git: GitRunner; root: string; path: string; filePath: string } | null> {
  if (!ctx.dir) throw connectorBindingMissing(ctx.label, ctx.sourceId);
  const root = await gitCheckoutOf(ctx.dir);
  if (!root) throw connectorBindingMissing(ctx.label, ctx.sourceId);
  const filePath = join(ctx.dir, relPath);
  if (!isWriteTargetContained(filePath, ctx.dir)) return null;
  const { git } = await import('../git/git-run.ts');
  return { git, root, path: checkoutPath(root, ctx.dir, relPath), filePath };
}

/**
 * What is committed of an item's page: the version its deletion may remove, and no later one. '' when nothing is, or
 * when the item has no page in the brain and the file was last committed by someone else. A caller that retries records
 * it before it calls deleteConnectorPage, so an interrupted run never takes a later commit for the page. `late`: the
 * deletion was found in an earlier run that could not record this, so a person may have committed since, and only a
 * version this connector committed or gbrain wrote counts.
 */
export async function committedPageBlob(ctx: ConnectorPublishCtx, relPath: string, opts: { identity?: Record<string, string>; late?: boolean } = {}): Promise<string> {
  const file = await pageFile(ctx, relPath);
  if (!file) return '';
  const { git, root, path } = file;
  const slug = slugifyPath(relPath);
  const head = headBlob(git, root, path);
  if (!head) return '';
  if (lastCommitMessage(git, root, path).startsWith(`${ctx.tag}(${ctx.sourceId}):`)) return head;
  if (!opts.late) return itemPage(await ctx.engine.getPage(slug, { sourceId: ctx.sourceId }), opts.identity) ? head : '';
  return (await ownTextOf(ctx.engine, ctx.sourceId, slug)).anyBase(textSha(blobText(git, root, path, head))) ? head : '';
}

/**
 * Takes a deleted item's page out of the checkout and the latest commit when the commit still holds the item's version
 * (`base`, isItemVersion) and nothing uncommitted would be lost (losesNothing). A file already missing from the checkout
 * (an interrupted removal) is still removed from the latest commit. 'waits': an uncommitted edit is in the way, and the
 * removal can finish once it is discarded. 'kept': the file is the operator's now. Throws when Git cannot answer or the
 * commit fails, with the file restored so the next run finds it.
 */
async function removePageFile(ctx: ConnectorPublishCtx, relPath: string, commitMessage: string, base: string): Promise<'gone' | 'waits' | 'kept'> {
  const file = await pageFile(ctx, relPath);
  if (!file) return 'gone';
  const { git, root, path, filePath } = file;
  const slug = slugifyPath(relPath);
  const disk = readWorkingFile(filePath);
  const at = readVersions(git, root, path, disk);
  if (disk || at.head) {
    const own = await ownTextOf(ctx.engine, ctx.sourceId, slug);
    if (!base || !isItemVersion(git, root, path, at, own, base)) return 'kept';
    if (!losesNothing(git, root, path, at, own, null)) return 'waits';
    const { commitPathsLocked } = await import('../git/commit-push.ts');
    let removed = false;
    commitPathsLocked(ctx.dir!, [path], commitMessage, {
      lockWaitMs: 30_000,
      notePendingOnError: false,
      withoutRenamePartners: true,
      beforeCommit: () => {
        if (versionsMoved(git, root, path, filePath, at)) {
          throw new OperationError(
            'revision_conflict',
            `Working-tree file ${relPath} changed before removal could commit.`,
            `Commit or discard local changes to ${relPath} and re-run gbrain sync --source ${ctx.sourceId}.`,
          );
        }
        if (!disk) return;
        rmSync(filePath);
        removed = true;
      },
      onCommitError: () => {
        if (removed && !existsSync(filePath) && headBlob(git, root, path)) atomicWriteFileSync(filePath, disk!.text, { mode: 0o600 });
      },
    });
  }
  await dropOwnText(ctx.engine, ctx.sourceId, slug);
  return 'gone';
}

/**
 * Deletes one page whose item was deleted upstream, and retires its facts. `soft` (apple-contacts) soft-deletes the
 * database row, so `gbrain restore` brings it back within the purge window; the default removes it. `identity` limits it
 * to the item's own page. Returns false when the file stays for an uncommitted edit: a caller that recorded `base`
 * (committedPageBlob) keeps the item and calls again, and the removal finishes once the edit is discarded.
 */
export async function deleteConnectorPage(ctx: ConnectorPublishCtx, relPath: string, commitMessage: string, retireReason: string,
  opts: { soft?: boolean; identity?: Record<string, string>; base?: string } = {}): Promise<boolean> {
  const { engine, sourceId, managed, summary } = ctx;
  const slug = slugifyPath(relPath);
  if (managed) {
    const retired = await retireFactsFromPage(engine, { sourceId, slug, reason: retireReason, managed: true });
    summary.factsRetired += retired.retired;
    if (await managed.delete(slug, relPath)) summary.deleted++;
    return true;
  }
  const stored = await engine.getPage(slug, { sourceId });
  const page = itemPage(stored, opts.identity);
  let file: 'gone' | 'waits' | 'kept' = 'gone';
  try {
    if (ctx.record === 'git') file = await removePageFile(ctx, relPath, commitMessage, opts.base ?? await committedPageBlob(ctx, relPath, { identity: opts.identity }));
  } finally {
    if (page || !stored) {
      const retired = await retireFactsFromPage(engine, { sourceId, slug, reason: retireReason, managed: false });
      summary.factsRetired += retired.retired;
    }
  }
  if (page) {
    if (file !== 'gone') {
      const why = file === 'waits' ? `it has uncommitted local edits${opts.base === undefined ? '' : '; discard them and the next sync removes it'}`
        : 'it has uncommitted local edits or was committed again since the deletion was found';
      process.stderr.write(`[${ctx.tag}] ${sourceId}: ${relPath} was removed upstream; its page and facts were removed from the brain, while the file was kept because ${why}\n`);
    }
    if (opts.soft) {
      const { maintenanceTransaction } = await import('../persistence/attribution.ts');
      await maintenanceTransaction(engine, tx => tx.softDeletePages([slug], { sourceId }));
    }
    else await engine.deletePages([slug], { sourceId });
    summary.deleted++;
  }
  return file !== 'waits';
}

/**
 * Restore a soft-deleted unmanaged connector page inside a maintenance transaction (within the purge window).
 * Managed sources re-ingest on next sync once their suppression tombstone is cleared.
 */
export async function restoreConnectorPage(engine: BrainEngine, sourceId: string, slug: string): Promise<boolean> {
  const { maintenanceTransaction } = await import('../persistence/attribution.ts');
  return maintenanceTransaction(engine, tx => tx.restorePage(slug, { sourceId }));
}

/** A connector run queues fact extraction for at most this many pages; the cycle's backfill covers the rest. */
export const CONNECTOR_FACTS_PAGE_LIMIT = 50;

/** Facts and embeddings for the pages a run published (the connector path has no sync finalize). */
export async function afterConnectorPublish(ctx: Pick<ConnectorPublishCtx, 'engine' | 'sourceId' | 'summary' | 'managed' | 'tag'>, opts: SyncOpts): Promise<void> {
  const { engine, sourceId, summary, managed } = ctx;
  if (!summary.pagesAffected.length) return;
  const overLimit = summary.pagesAffected.length > CONNECTOR_FACTS_PAGE_LIMIT;
  // #9552: on a managed brain each import's publication queued its own fact extraction (connector-sync.ts).
  if (!opts.noExtract && !overLimit && !managed) {
    const { runFactsBackstop } = await import('../facts/backstop.ts');
    let failed = 0;
    let firstError = '';
    for (const slug of summary.pagesAffected) {
      try {
        const page = await engine.getPage(slug, { sourceId });
        if (!page || isSegmentedPage(page)) continue;
        await runFactsBackstop({ slug, type: page.type, compiled_truth: page.compiled_truth ?? '', frontmatter: page.frontmatter ?? {} },
          { engine, sourceId, sessionId: connectorFactsSession(sourceId, slug), source: 'sync:import', mode: 'queue', notabilityFilter: 'high-only', sourceSlug: slug });
      } catch (error) {
        failed++;
        firstError ||= error instanceof Error ? error.message : String(error);
        const { writeFactsAbsorbFailure } = await import('../facts/absorb-log.ts');
        await writeFactsAbsorbFailure(engine, slug, error, sourceId);
      }
    }
    if (failed) process.stderr.write(`[${ctx.tag}] ${sourceId}: fact extraction was not queued for ${failed} page(s): ${firstError}\n`);
  } else if (!opts.noExtract && overLimit) {
    process.stderr.write(`[${ctx.tag}] ${summary.pagesAffected.length} pages changed; ${managed ? `facts were queued for the first ${CONNECTOR_FACTS_PAGE_LIMIT}, the rest` : 'facts'} are extracted by the cycle's backfill\n`);
  }
  if (managed || opts.noEmbed || summary.pagesAffected.length > 100) return;
  try {
    const { runEmbedCore } = await import('../../commands/embed.ts');
    await runEmbedCore(engine, { slugs: summary.pagesAffected, sourceId });
    summary.embedded = summary.pagesAffected.length;
  } catch { /* embed is best-effort */ }
}
