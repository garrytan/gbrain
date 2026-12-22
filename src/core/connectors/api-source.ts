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
import { connectorFactsSession, importConnectorUpdate, recordConnectorUpdate, rereadCommand, retireFactsFromPage, retireRewrittenPage } from '../facts/retire.ts';
import { sameContentAnyKeyOrder } from '../page-state/import-guard.ts';
import { CONNECTOR_AUTHOR_PREFIX } from '../persistence/content-author-schema.ts';
import { parseMarkdown, serializePageToMarkdown } from '../markdown.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, parseFactsFence } from '../facts-fence.ts';
import { isSeparatorRow, parseRowCells } from '../fence-shared.ts';
import { protectedRegions } from '../fence-scan.ts';
import { literalPathspecs } from '../git-env.ts';
import { folderRestricted, isDerivationPrivate } from '../search/private-visibility.ts';
import { contentHash } from '../utils.ts';
import { probeDerivedCoverageSchemaSql } from '../engine-sql/derived-coverage.ts';
import type { Page } from '../types.ts';
import type { PreparedContentImport } from '../persistence/prepared-import.ts';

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
  /** Pages edited or partly deleted upstream this run, whose facts were retired to be read again. */
  rewritten?: string[];
}

export interface StagedConnectorWrite {
  slug: string;
  relPath: string;
  filePath: string;
  markdown: string;
  created: boolean;
  expectedFileSha: string | null;
  retireReason: string;
  onlyGrew?: ConnectorPage['onlyGrew'];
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

type GitRunner = typeof import('../git/git-run.ts').git;

/**
 * True when the working-tree file holds exactly the blob HEAD has at its path (hashed as `git add` would), so its
 * bytes stay in Git history whatever replaces them. An untracked file, or one with any uncommitted change, is not.
 */
function isCommittedBlob(git: GitRunner, root: string, path: string): boolean {
  const head = git(root, ['rev-parse', '--verify', '--quiet', `HEAD:${path}`]);
  const disk = git(root, ['hash-object', '--', path]);
  return head.code === 0 && disk.code === 0 && head.stdout.trim() !== '' && head.stdout.trim() === disk.stdout.trim();
}

/** The message of the newest commit that touched the path ('' when there is none). */
function lastCommitMessage(git: GitRunner, root: string, path: string): string {
  const commit = git(root, ['rev-list', '-n', '1', 'HEAD', '--', ...literalPathspecs([path])]);
  const raw = commit.code === 0 && commit.stdout.trim() ? git(root, ['cat-file', 'commit', commit.stdout.trim()]) : null;
  const body = raw && raw.code === 0 ? raw.stdout.indexOf('\n\n') : -1;
  return body === -1 ? '' : raw!.stdout.slice(body + 2);
}

/**
 * Whether the staged batch may replace or delete the file now at `filePath` without losing anyone's bytes. The file
 * is byte-for-byte the incoming render (a write that reached the tree before its commit), or it is the blob HEAD
 * holds and either parses to the indexed page or was last committed by this connector (`<tag>(<source>):`, a commit
 * that landed before its database import). Equal parsed content is never enough: a YAML comment is in no content
 * hash, so a file that only parses the same and is not in HEAD is an operator's work and refuses `revision_conflict`.
 */
async function assertReplaceableWorkingFile(
  ctx: ConnectorPublishCtx,
  root: string,
  relPath: string,
  disk: { sha: string; text: string },
  incoming: string | null,
  indexedHash: string | null | undefined,
  indexed: boolean,
): Promise<void> {
  if (incoming !== null && disk.text === incoming) return;
  if (ctx.dir) {
    const { git } = await import('../git/git-run.ts');
    const path = checkoutPath(root, ctx.dir, relPath);
    if (isCommittedBlob(git, root, path)) {
      if (indexedHash && markdownContentHash(disk.text, relPath) === indexedHash) return;
      if (lastCommitMessage(git, root, path).startsWith(`${ctx.tag}(${ctx.sourceId}):`)) return;
    }
  }
  throw new OperationError(
    'revision_conflict',
    indexed ? `Working-tree file ${relPath} has unindexed local edits.` : `Unindexed file ${relPath} already exists in the working tree.`,
    indexed
      ? `Import or discard local edits to ${relPath} before re-running gbrain sync --source ${ctx.sourceId}.`
      : `Move or remove ${relPath} (commit it first to keep its bytes in history) before re-running gbrain sync --source ${ctx.sourceId}.`,
  );
}

/**
 * Unmanaged one-commit-per-page working-tree guard (meetings, Slack, and direct deletes):
 * refuses to overwrite or delete uncommitted working-tree edits, while letting an already-indexed
 * page whose file matches HEAD be replaced (its prior committed bytes remain in Git history).
 */
async function assertNoUncommittedLocalEdit(
  ctx: ConnectorPublishCtx,
  root: string,
  relPath: string,
  disk: { sha: string; text: string },
  incoming: string | null,
  indexed: { content_hash?: string | null } | null,
): Promise<void> {
  if (incoming !== null && disk.text === incoming) return;
  if (indexed) {
    if (ctx.dir) {
      const { git } = await import('../git/git-run.ts');
      if (isCommittedBlob(git, root, checkoutPath(root, ctx.dir, relPath))) return;
    }
    throw new OperationError(
      'revision_conflict',
      `Working-tree file ${relPath} has uncommitted local edits.`,
      `Commit or discard local edits to ${relPath}, then re-run gbrain sync --source ${ctx.sourceId} (or gbrain sources retry-held ${ctx.sourceId} if the item is held).`,
    );
  }
  await assertReplaceableWorkingFile(ctx, root, relPath, disk, incoming, null, false);
}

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
  /** Set for a page that grows by whole items: whether `after` is `before` with items added and none changed (recordConnectorUpdate). */
  onlyGrew?: (before: string, after: string) => boolean;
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
 * the removal cannot lose (assertReplaceableWorkingFile), so an operator's uncommitted or unindexed edit refuses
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
  const disk = readWorkingFile(filePath);
  if (!disk) return;
  await assertReplaceableWorkingFile(ctx, root, relPath, disk, target.markdown, target.indexedHash, target.indexed);
  batch.removals.push({ relPath, filePath, expectedFileSha: disk.sha, commitMessage });
}

/** Publishes one page in the source's record mode; counts it and retires the facts of a changed page. */
export async function publishConnectorPage(ctx: ConnectorPublishCtx, page: ConnectorPage): Promise<'added' | 'modified' | 'unchanged'> {
  const { engine, sourceId, managed, summary } = ctx;
  const { relPath } = page;
  const slug = slugifyPath(relPath);
  let markdown = page.markdown;
  const before = await engine.getPage(slug, { sourceId });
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
        const dbRes = await importConnectorUpdate(engine, updateOf(ctx, { ...page, slug, markdown }, before), () => importFromContent(engine, slug, markdown, { ...importOpts, holdNoncanonicalPrivate: true }));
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
          if (disk && (!existing || existing.content_hash)) {
            await assertReplaceableWorkingFile(ctx, root, relPath, disk, markdown, existing?.content_hash, !!existing);
          }
          expectedFileSha = disk?.sha ?? null;
        }
        if (removalIdx >= 0) ctx.stagedGit.removals.splice(removalIdx, 1);
        const entry: StagedConnectorWrite = { slug, relPath, filePath, markdown, created: !existing, expectedFileSha, retireReason: page.retireReason, onlyGrew: page.onlyGrew, onStage: page.onStage };
        if (idx >= 0) ctx.stagedGit.writes[idx] = entry;
        else ctx.stagedGit.writes.push(entry);
        return existing ? 'modified' : 'added';
      }
    } else {
      if (isNoop) return 'unchanged';
      const dbRes = await importConnectorUpdate(engine, updateOf(ctx, { ...page, slug, markdown }, before), () => importFromContent(engine, slug, markdown, { ...importOpts, holdNoncanonicalPrivate: true }));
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
          if (existsSync(filePath)) {
            if (!isCommittedBlob(git, root, relCheckout)) {
              process.stderr.write(`[${ctx.tag}] ${sourceId}: ${relPath} became private and was removed from the checkout (it had uncommitted local edits)\n`);
            }
            rmSync(filePath);
            commitPathsLocked(ctx.dir, [relCheckout], page.privateMessage, { lockWaitMs: 30_000 });
          }
        } else {
          const disk = readWorkingFile(filePath);
          if (disk) await assertNoUncommittedLocalEdit(ctx, root, relPath, disk, markdown, existing);
          const expectedFileSha = disk?.sha ?? null;
          const writtenSha = createHash('sha256').update(markdown, 'utf8').digest('hex');
          let wrote = false;
          commitPathsLocked(ctx.dir, [relCheckout], page.commitMessage, {
            lockWaitMs: 30_000,
            notePendingOnError: false,
            beforeCommit: () => {
              if (sha256FileIfExists(filePath) !== expectedFileSha) {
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
              if (wrote && !isCommittedBlob(git, root, relCheckout) && sha256FileIfExists(filePath) === writtenSha) {
                if (disk) atomicWriteFileSync(filePath, disk.text, { mode: 0o600 });
                else rmSync(filePath, { force: true });
              }
            },
          });
        }
      }
    }
    const { importFromContent } = await import('../import-file.ts');
    const result = await importConnectorUpdate(engine, unchangedContent ? null : updateOf(ctx, { ...page, slug, markdown }, before), () => importFromContent(engine, slug, markdown, { noEmbed: true, sourceId, sourcePath: relPath, preserveGateMarkers: true, holdNoncanonicalPrivate: true,
      content_author: `${CONNECTOR_AUTHOR_PREFIX}${ctx.tag}`,
      ...(ctx.gated ? { writeGate: { tier: 'external_untrusted' as const, origin: { channel: `connector:${ctx.tag}`, connector: ctx.tag, source_uri: relPath }, requestId: null } } : {}) }));
    if (result.status === 'error' || result.error) throw new Error(result.error ?? `Import failed for ${relPath}`);
    status = result.status === 'imported' ? 'imported' : 'skipped';
    created = !existing;
    summary.chunksCreated += result.chunks;
  }
  if (status !== 'imported') return 'unchanged';
  summary.pagesAffected.push(slug);
  if (created) { summary.added++; return 'added'; }
  summary.modified++;
  if (!unchangedContent && before) await settleUpdatedFacts(ctx, { ...page, slug, markdown }, before);
  return 'modified';
}

type UpdatedPage = Pick<ConnectorPage, 'relPath' | 'markdown' | 'retireReason' | 'onlyGrew'> & { slug: string };

/** What an unmanaged import changes on a page the source already has. */
function updateOf(ctx: ConnectorPublishCtx, page: UpdatedPage, before: Page | null) {
  if (!before) return null;
  const after = parseMarkdown(page.markdown, page.relPath);
  return { sourceId: ctx.sourceId, slug: page.slug, before, after: after.compiled_truth, onlyGrew: page.onlyGrew, readersChanged: before.frontmatter?.visibility !== after.frontmatter.visibility };
}

/** Retires the facts an edit or a deletion upstream outdated. A managed publication recorded the change itself (connector-sync.ts). */
async function settleUpdatedFacts(ctx: ConnectorPublishCtx, page: UpdatedPage, before: Page): Promise<void> {
  const { engine, sourceId, summary } = ctx;
  if (!ctx.managed) await recordConnectorUpdate(engine, updateOf(ctx, page, before)!);
  const { readUnreadMark } = await import('../extraction-watermark.ts');
  if (!await readUnreadMark(engine, sourceId, page.slug)) return;
  (summary.rewritten ??= []).push(page.slug);
  summary.factsRetired += (await retireRewrittenPage(engine, sourceId, page.slug, page.retireReason)).retired;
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
    if (isWriteTargetContained(r.filePath, ctx.dir) && existsSync(r.filePath)) {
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
    const before = await ctx.engine.getPage(w.slug, { sourceId: ctx.sourceId });
    const result = await importConnectorUpdate(ctx.engine, updateOf(ctx, w, before), () => importFromContent(ctx.engine, w.slug, w.markdown, {
      noEmbed: true,
      sourceId: ctx.sourceId,
      sourcePath: w.relPath,
      preserveGateMarkers: true,
      holdNoncanonicalPrivate: true,
      content_author: `${CONNECTOR_AUTHOR_PREFIX}${ctx.tag}`,
      ...(ctx.gated ? { writeGate: { tier: 'external_untrusted' as const, origin: { channel: `connector:${ctx.tag}`, connector: ctx.tag, source_uri: w.relPath }, requestId: null } } : {}),
    }));
    if (result.status === 'error' || result.error) throw new Error(result.error ?? `Import failed for ${w.relPath}`);
    ctx.summary.chunksCreated += result.chunks;
    if (result.status === 'imported') {
      ctx.summary.pagesAffected.push(w.slug);
      if (w.created) ctx.summary.added++;
      else {
        ctx.summary.modified++;
        if (before) await settleUpdatedFacts(ctx, w, before);
      }
      imported++;
    }
    await w.onStage?.('imported');
  }
  return { committed: commitPaths.length, imported };
}

/**
 * Deletes one page whose item was deleted upstream, after retiring its facts. `soft` (apple-contacts) soft-deletes the
 * database row, so `gbrain restore` brings it back within the purge window; the default removes it.
 */
export async function deleteConnectorPage(ctx: ConnectorPublishCtx, relPath: string, commitMessage: string, retireReason: string, opts: { soft?: boolean } = {}): Promise<void> {
  const { engine, sourceId, managed, summary } = ctx;
  const slug = slugifyPath(relPath);
  if (managed) {
    const retired = await retireFactsFromPage(engine, { sourceId, slug, reason: retireReason, managed: true });
    summary.factsRetired += retired.retired;
    if (await managed.delete(slug, relPath)) summary.deleted++;
    return;
  }
  try {
    if (ctx.record === 'git') {
      if (!ctx.dir) throw connectorBindingMissing(ctx.label, sourceId);
      const root = await gitCheckoutOf(ctx.dir);
      if (!root) throw connectorBindingMissing(ctx.label, sourceId);
      const filePath = join(ctx.dir, relPath);
      let keepUncommittedFile = false;
      if (isWriteTargetContained(filePath, ctx.dir)) {
        const disk = readWorkingFile(filePath);
        if (disk) {
          const existing = await engine.getPage(slug, { sourceId });
          try {
            await assertNoUncommittedLocalEdit(ctx, root, relPath, disk, null, existing);
            const [{ commitPathsLocked }, { git }] = await Promise.all([import('../git/commit-push.ts'), import('../git/git-run.ts')]);
            const relCheckout = checkoutPath(root, ctx.dir, relPath);
            let removed = false;
            commitPathsLocked(ctx.dir, [relCheckout], commitMessage, {
              lockWaitMs: 30_000,
              notePendingOnError: false,
              beforeCommit: () => {
                if (sha256FileIfExists(filePath) !== disk.sha) {
                  throw new OperationError(
                    'revision_conflict',
                    `Working-tree file ${relPath} changed before removal could commit.`,
                    `Commit or discard local changes to ${relPath} and re-run gbrain sync --source ${sourceId}.`,
                  );
                }
                rmSync(filePath);
                removed = true;
              },
              onCommitError: () => {
                if (removed && !existsSync(filePath) && git(root, ['cat-file', '-e', `HEAD:${relCheckout}`]).code === 0) {
                  atomicWriteFileSync(filePath, disk.text, { mode: 0o600 });
                }
              },
            });
          } catch (error) {
            if (!(error instanceof OperationError) || error.code !== 'revision_conflict') throw error;
            keepUncommittedFile = true;
          }
        }
      }
      if (keepUncommittedFile) {
        process.stderr.write(`[${ctx.tag}] ${sourceId}: ${relPath} was removed upstream; its page and facts were removed from the brain, while the file was kept because it has uncommitted local edits\n`);
      }
    }
  } finally {
    const retired = await retireFactsFromPage(engine, { sourceId, slug, reason: retireReason, managed: false });
    summary.factsRetired += retired.retired;
  }
  const rows = await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL', [sourceId, slug]);
  if (rows.length) {
    if (opts.soft) {
      const { maintenanceTransaction } = await import('../persistence/attribution.ts');
      await maintenanceTransaction(engine, tx => tx.softDeletePages([slug], { sourceId }));
    }
    else await engine.deletePages([slug], { sourceId });
    summary.deleted++;
  }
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

/**
 * The edited pages still waiting for a new read: facts an earlier run could not retire (it stopped, or its publication
 * landed after it) are retired now. `ready` can be read (the model has not declined it); a page whose old facts stay is named and waits for the next run.
 */
async function retireLeftoverFacts(ctx: Pick<ConnectorPublishCtx, 'engine' | 'sourceId' | 'summary' | 'tag'>): Promise<{ ready: string[]; stuck: Set<string> }> {
  const { engine, sourceId, summary } = ctx;
  const ready: string[] = [], stuck = new Set<string>();
  if (!await probeDerivedCoverageSchemaSql(engine).catch(() => false)) return { ready, stuck };
  const rows = await engine.executeRaw<{ slug: string; declined: boolean }>(`SELECT p.slug, COALESCE(s.outcome = 'skipped_policy', false) AS declined FROM page_extraction_state s JOIN pages p ON p.id = s.page_id AND p.source_id = $1 AND p.deleted_at IS NULL
    WHERE s.pipeline = 'facts_backstop' AND s.input_truncated->>'kind' = 'unread' ORDER BY p.slug DESC`, [sourceId]);
  for (const { slug, declined } of rows) {
    try {
      summary.factsRetired += (await retireRewrittenPage(engine, sourceId, slug)).retired;
      if (!declined) ready.push(slug);
    } catch (error) {
      if (runScoped(error) || isLeaseLoss(error)) throw error;
      stuck.add(slug);
      process.stderr.write(`[${ctx.tag}] ${sourceId}: ${slug} was edited, but its old facts could not all be removed (${error instanceof Error ? error.message : String(error)}); the next sync tries again\n`);
    }
  }
  return { ready, stuck };
}

/** Says which edited pages are not read again in full: what was not read keeps no facts, until the command shown reads it. */
async function reportUnreadEdits(ctx: Pick<ConnectorPublishCtx, 'engine' | 'sourceId' | 'summary' | 'managed' | 'tag'>, opts: SyncOpts, queued: ReadonlySet<string>): Promise<void> {
  const { engine, sourceId, summary, managed } = ctx;
  const rewritten = summary.rewritten ?? [];
  if (!rewritten.length) return;
  const say = (what: string) => process.stderr.write(`[${ctx.tag}] ${sourceId}: ${what}\n`);
  const [{ isFactsExtractionEnabled }, { FULL_READ_WINDOW_LIMIT, fullReadWindows }] = await Promise.all([import('../facts/extract.ts'), import('../facts/backstop-segments.ts')]);
  const off = opts.noExtract ? '--no-extract' : !await isFactsExtractionEnabled(engine) ? 'facts.extraction_enabled is off' : null;
  const past = off ? rewritten : rewritten.filter(slug => managed ? summary.pagesAffected.indexOf(slug) >= CONNECTOR_FACTS_PAGE_LIMIT : !queued.has(slug) && summary.pagesAffected.length > CONNECTOR_FACTS_PAGE_LIMIT);
  if (past.length) say(`${past.length} edited page(s) were not read again (${off ?? `more than ${CONNECTOR_FACTS_PAGE_LIMIT} pages changed`}); the facts they had were removed: ${past.slice(0, 5).join(', ')}. Read one again (paid): ${rereadCommand(sourceId, past[0]!)}`);
  for (const slug of rewritten.filter(s => !past.includes(s))) {
    const page = await engine.getPage(slug, { sourceId });
    if (!page) continue;
    if (isSegmentedPage(page)) say(managed ? `${slug} was edited and is over 1 MiB: its facts were removed and it is read again up to the page's spending limit (derive.max_usd_per_page); what the limit leaves unread has no facts until this reads it (paid): ${rereadCommand(sourceId, slug)}`
      : `${slug} was edited and is over 1 MiB, which is not read for facts; the facts it had were removed`);
    else if (fullReadWindows(page.compiled_truth).skipped) say(`${slug} was edited and is too long to read again whole: only its first part and its newest ${FULL_READ_WINDOW_LIMIT - 1} parts of up to 8,000 characters are read, and the facts of the middle are missing until this reads it (paid): ${rereadCommand(sourceId, slug)}`);
  }
}

/** Facts and embeddings for the pages a run published (the connector path has no sync finalize). */
export async function afterConnectorPublish(ctx: Pick<ConnectorPublishCtx, 'engine' | 'sourceId' | 'summary' | 'managed' | 'tag'>, opts: SyncOpts): Promise<void> {
  const { engine, sourceId, summary, managed } = ctx;
  const { ready, stuck } = await retireLeftoverFacts(ctx);
  // An unmanaged run that stopped after an edit never queued its read; a managed publication queued it itself.
  const waiting = managed || opts.noExtract ? [] : ready.filter(slug => !summary.pagesAffected.includes(slug));
  if (!summary.pagesAffected.length && !waiting.length) return;
  const overLimit = summary.pagesAffected.length > CONNECTOR_FACTS_PAGE_LIMIT;
  // #9552: on a managed brain each import's publication queued its own fact extraction (connector-sync.ts).
  const queue = (overLimit ? waiting : [...summary.pagesAffected, ...waiting]).filter(slug => !stuck.has(slug)).slice(0, CONNECTOR_FACTS_PAGE_LIMIT);
  if (!opts.noExtract && !managed) {
    const { runFactsBackstop } = await import('../facts/backstop.ts');
    let failed = 0;
    let firstError = '';
    for (const slug of queue) {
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
  }
  if (!opts.noExtract && overLimit) {
    process.stderr.write(`[${ctx.tag}] ${summary.pagesAffected.length} pages changed; ${managed ? `facts were queued for the first ${CONNECTOR_FACTS_PAGE_LIMIT}, the rest` : 'facts'} are extracted by the cycle's backfill\n`);
  }
  await reportUnreadEdits(ctx, opts, new Set(queue));
  if (managed || !summary.pagesAffected.length || opts.noEmbed || summary.pagesAffected.length > 100) return;
  try {
    const { runEmbedCore } = await import('../../commands/embed.ts');
    await runEmbedCore(engine, { slugs: summary.pagesAffected, sourceId });
    summary.embedded = summary.pagesAffected.length;
  } catch { /* embed is best-effort */ }
}
