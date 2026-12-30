/**
 * v0.35.5 — phantom-page redirect pass.
 *
 * Runs at the top of `extract_facts` after the legacy-row guard, BEFORE
 * the main reconcile loop. Walks unprefixed-slug pages in the source
 * (e.g. `alice.md` at brain root), tries to resolve each to a canonical
 * prefixed slug (`people/alice-example`), migrates fact rows + disk
 * fence, soft-deletes the phantom, unlinks the `.md`. Bounded at 50
 * phantoms per cycle (configurable via `GBRAIN_PHANTOM_REDIRECT_LIMIT`).
 *
 * Reuses existing infrastructure where it can: `softDeletePage`, the shared
 * write-target resolver (`resolvePageWriteTarget`, so the canonical fence
 * lands in the page's file of record), `recordRenameAlias`, fence parser.
 * The merge is lossless: `resolvePhantomCanonical` bypasses
 * `resolveEntitySlug`'s exact-self-match step and takes a fuzzy hit only
 * with a clear margin, a canonical that disagrees with the single prefix
 * candidate is ambiguous, every phantom fact row moves to the canonical by
 * id (rows appended to the canonical fence take exactly the row numbers
 * written to disk; history and duplicates move expired and detached, never
 * deleted), `superseded by #N` references follow the renumber, the
 * phantom's links move to the canonical page id, and the phantom slug is
 * recorded in `slug_aliases`.
 *
 * Lock contract: single `gbrain-sync` writer-lock acquisition at the top
 * of the pass, held across all up-to-50 phantoms. Single 30s timeout.
 * On contention, the entire pass skips this cycle with one audit entry
 * (`pass_skipped_lock_busy`); next cycle retries.
 *
 * Idempotency: re-run on a half-redirected phantom is safe — the
 * migration UPDATE matches no rows (already migrated), the disk-side
 * fence append dedups by (claim, valid_from), and every other step is
 * idempotent (softDelete is no-op on already-deleted, unlink is ENOENT-
 * safe).
 */

import type { Action } from '../agent-output.ts';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { BrainEngine } from '../engine.ts';
import { contentHash } from '../utils.ts';
import { assertInlineBody } from '../page-body/page-shape.ts';
import type { Page } from '../types.ts';
import {
  resolvePhantomCanonical,
  findPrefixCandidates,
} from '../entities/resolve.ts';
import {
  parseFactsFence,
  renderFactsTable,
  replaceOrInsertFactsFence,
  FACTS_FENCE_BEGIN,
  FACTS_FENCE_END,
  type ParsedFact,
} from '../facts-fence.ts';
import { locateOutsideCode } from '../fence-scan.ts';
import { assertFenceRewritable, FenceRewriteRefusal, fenceRewriteWarnings } from '../fence-shared.ts';
import { parseMarkdown, resolveSourceLocalFilePath, splitBody, serializeMarkdown } from '../markdown.ts';
import { slugifySegment } from '../sync.ts';
import { tryAcquireDbLock, syncLockId, type DbLockHandle } from '../db-lock.ts';
import { isAborted } from '../abort-check.ts';
import { CLOSED_MARKS_SQL, holdsClosedRowsSql, readFromTextSql, unreadPageSql } from '../closed-mark.ts';
import { keepFactReadersWithoutLinks } from '../facts/gone-page-readers.ts';
import { logPhantomEvent, type PhantomOutcome } from '../facts/phantom-audit.ts';
import { MOVE_WITHDRAWAL_SUBJECT_SQL } from '../facts/withdrawal-schema.ts';
import { preserveWithdrawnFenceRows } from '../facts/withdrawal.ts';
import { withHeldFactsFence } from '../facts/unfenced-facts.ts';
import { isWriteTargetContained } from '../path-confine.ts';
import { isWriteThroughDisabled, recordedPathFromFileUri, resolvePageWriteTarget, sanitizeRecordedSourcePath, scannerSlugRootMode } from '../write-through.ts';
import { OperationError } from '../ops/contract.ts';
import { absentCanonicalPath, findLiveFileClaimants } from '../persistence/file-claims.ts';
import { nativeFileTarget } from '../persistence/native-file-target.ts';
import { fileBodyMatchesStored, fileDatabaseDriftToken, mirrorFileBody, readStoredBody, replaceStoredBody, replaceableFile, type StoredBody } from '../facts/file-body-guard.ts';
import { renewSlugAlias } from '../engine-sql/links-fence-targets.ts';
import { recordRenameAlias } from '../page-state/rename-alias.ts';
import { isConnectorPage } from '../facts/connector-pages.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';
import { ItemRun } from '../item-failure.ts';
import { rotationAfter, saveRotation } from '../repair/rotation.ts';
import { phantomHasUnmovedRows, recordPhantomRedirectTombstone, repointMovedFactDerivationInputs } from '../engine-sql/phantom-residue.ts';
import { markMovedOn } from '../persistence/moved-on.ts';
import { lossyRewriteRefusal } from '../lossy-rewrite.ts';

/** Tagged-union outcome of a single phantom-redirect attempt. */
export type RedirectOutcome =
  | 'not_phantom'
  | 'redirected'
  | 'ambiguous'
  | 'drift'
  | 'no_canonical';

/** Result envelope for the single-phantom handler. */
export interface RedirectResult {
  outcome: RedirectOutcome;
  /** Canonical slug, populated only on outcome === 'redirected' (incl. dry-run preview). */
  canonical?: string;
  /** #6982: the `file_database_drift` entry when a file or database body was left in place (with outcome drift, or a kept phantom file). */
  held?: string;
}

export interface PhantomPassResult {
  scanned: number;
  redirected: number;
  ambiguous: number;
  skipped_drift: number;
  no_canonical: number;
  not_phantom: number;
  /**
   * #6650: top-level pages held this pass because they own legacy (unfenced)
   * fact rows: the redirect moves rows by fence position and would strand
   * them on the deleted phantom. Every other phantom of the source proceeds.
   */
  held_legacy_rows: number;
  /** #6982: `<slug> (file_database_drift: …)` entries for pages whose file or database body the pass left in place, each with its fix. */
  held: string[];
  /** True iff the pass was skipped wholesale because the writer lock was busy. */
  lock_busy: boolean;
  /** True iff live root pages remain after this pass's window; the next pass resumes after the last slug examined. */
  more_pending: boolean;
  /** Root pages whose redirect threw an item-scoped error this pass; each is retried when the cursor next reaches it. */
  failures: Array<{ key: string; code: string; message: string; fix: Action }>;
  /** Set when most examined pages failed (item_failures_systemic): the pass stopped and its cursor did not move. */
  stopped?: { code: string; message: string };
  /**
   * Canonical slugs whose disk fence was merged with phantom rows this pass.
   * `extract_facts`'s main reconcile loop UNIONs these into its slug set so
   * the canonical's DB facts derive from the just-merged fence — without
   * this, scenario B (phantom has only-on-disk fence, no DB facts yet) would
   * leave canonical's DB facts stale until the next full-walk cycle.
   *
   * Scenario A (phantom HAD DB facts that migrateFactsToCanonical moved) is
   * also covered: the main loop's reconcile wipes+reinserts the migrated
   * rows from the merged fence, dropping the embedding column. That's the
   * same fence→DB roundtrip extract_facts already performs every cycle, so
   * it's not a phantom-redirect-specific regression.
   */
  touched_canonicals: string[];
}

const DEFAULT_PHANTOM_LIMIT = 50;
/** op_checkpoints op (fingerprint: source id) holding the last root slug a pass examined; '' after a pass reaches the end. */
export const PHANTOM_REDIRECT_CURSOR_OP = 'phantom-redirect-cursor';
const LOCK_TTL_MINUTES = 5;
const LOCK_RETRY_INTERVAL_MS = 1000;
const LOCK_TOTAL_TIMEOUT_MS = 30_000;

/** Empty counters helper (used by the legacy-guard fast-path in extract-facts). */
export function emptyPhantomPassResult(): PhantomPassResult {
  return {
    scanned: 0,
    redirected: 0,
    ambiguous: 0,
    skipped_drift: 0,
    no_canonical: 0,
    not_phantom: 0,
    held_legacy_rows: 0,
    held: [],
    lock_busy: false,
    more_pending: false,
    failures: [],
    touched_canonicals: [],
  };
}

/**
 * Strip frontmatter (already absent from `compiled_truth`), the leading H1
 * heading, and the entire `## Facts` fenced block. Returns the residue
 * with whitespace trimmed. Used by the body-shape gate (codex #2).
 *
 * Real top-level pages have prose / lists / paragraphs that aren't fenced
 * facts and aren't a one-line H1. Phantoms have only the stub shape
 * (`# alice` + maybe a facts fence). Zero-length residue is the gate.
 *
 * The fence strip walks both fence-marker pairs (with the leading
 * `## Facts` heading if present) so a phantom with just a facts table
 * still gates as empty residue.
 */
export function stripFenceAndFrontmatterAndLeadingH1(body: string): string {
  return withoutFactsBlock(body).replace(LEADING_H1_RE, '').trim();
}

/** The leading H1 (`# text` at the very top); phantom stubs open with `# <slug>`. */
const LEADING_H1_RE = /^\s*#\s+([^\n]*)\n?/;

function withoutFactsBlock(body: string): string {
  if (!body) return '';
  let working = body;

  // 1. Strip the entire `## Facts\n\n<fence>...<fence>` block. We grab
  //    the `## Facts` heading too (with surrounding blank lines) so the
  //    section header doesn't count as residue.
  const located = locateOutsideCode(working, FACTS_FENCE_BEGIN, FACTS_FENCE_END);
  const beginIdx = located.beginIdx;
  const endIdx = beginIdx >= 0 ? located.endIdx : -1;
  if (beginIdx !== -1 && endIdx !== -1) {
    // Walk backward from beginIdx to swallow a leading `## Facts\n\n`
    // (or `## facts\n\n` — case-insensitive markdown headings).
    let headingStart = beginIdx;
    // Skip whitespace-only lines before the marker.
    while (headingStart > 0 && working[headingStart - 1] !== '\n') headingStart--;
    const besideMarker = working.slice(headingStart, beginIdx).trim() !== '';
    if (besideMarker) headingStart = beginIdx;
    // Walk back over the blank line(s).
    while (!besideMarker && headingStart > 0) {
      const prevLineEnd = headingStart - 1;
      const prevLineStart = working.lastIndexOf('\n', prevLineEnd - 1) + 1;
      const prevLine = working.slice(prevLineStart, prevLineEnd);
      if (prevLine.trim() === '') {
        headingStart = prevLineStart;
        continue;
      }
      if (/^#{1,6}\s+facts\s*:?\s*$/i.test(prevLine)) {
        headingStart = prevLineStart;
      }
      break;
    }
    working = working.slice(0, headingStart)
      + working.slice(endIdx + FACTS_FENCE_END.length);
  }
  return working;
}

/**
 * The title and first heading of a page that are more than its own name or the canonical page's: a redirect would
 * delete them with the page (`# Alice moved out, door code 4512` in `alice.md`). A name can have signs of its own
 * (`# Harbor & Sons`, `# **Bella**`); any other sign beside it says something (`# Alice?`, `# Alice ❌`).
 */
function ownHeadline(page: Page, canonical: Page | null): string[] {
  const names = [page.slug, canonical?.slug.split('/').pop() ?? '', canonical?.title ?? ''].map(slugifySegment);
  const isName = (text: string) => names.includes(slugifySegment(text)) && !/[^\p{L}\p{M}\p{N}\s'’‘"“”„«»`*&/()!.,_-]/u.test(text);
  return [page.title ?? '', LEADING_H1_RE.exec(withoutFactsBlock(page.compiled_truth ?? ''))?.[1] ?? '']
    .filter(text => text.trim() && !isName(text) && text.trim() !== canonical?.title.trim());
}

/**
 * Block-on-busy lock acquisition with bounded retry. Returns null when
 * total timeout elapses without a successful acquire.
 */
async function acquireLockWithRetry(
  engine: BrainEngine,
  lockId: string,
  signal?: AbortSignal,
): Promise<DbLockHandle | null> {
  const deadline = Date.now() + LOCK_TOTAL_TIMEOUT_MS;
  let handle = await tryAcquireDbLock(engine, lockId, LOCK_TTL_MINUTES);
  while (!handle) {
    // #1972: bail immediately on abort instead of retrying for the full 30s —
    // otherwise this loop alone can blow past the worker's 30s force-evict.
    if (isAborted(signal)) return null;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_INTERVAL_MS));
    handle = await tryAcquireDbLock(engine, lockId, LOCK_TTL_MINUTES);
  }
  return handle;
}

/**
 * Append the phantom's fact rows to the canonical's file of record, dedup-
 * guarded by (claim, valid_from), and mirror the file into the canonical's
 * database body. Atomic via `.tmp` + rename.
 *
 * New rows number from past both the file's and the DB's highest row number
 * (the DB may hold numbers the file lost), and `superseded by #N` references
 * are rewritten to the canonical numbering. Returns the phantom row number
 * -> canonical row number map, including rows that dedup onto an existing
 * canonical fence row (a retry after a crash between the disk write and the
 * DB move finds every row already on disk).
 *
 * #6982: the rows are planned on the file only when its body and timeline
 * equal the canonical's database body, so the mirror can only add them. The
 * canonical row is then locked and re-read in a maintenance transaction: when
 * the database body moved since the comparison, nothing is written and the
 * phantom is held (`file_database_drift`). Otherwise the prior body is kept in
 * page_versions, the body is mirrored and stamped with the hash the importer
 * computes for the new file, and the file is re-read immediately before the
 * `.tmp` is renamed last: a file that moved rolls the transaction back and
 * holds the phantom the same way.
 * A parse-validation failure throws before any DB state has moved.
 */
type PreparedCanonicalPlan =
  | { mode: 'none'; canonicalId: number; renumber: Map<number, number> }
  | { mode: 'body'; canonicalId: number; next: { compiled_truth: string; timeline: string }; expected: StoredBody; renumber: Map<number, number> }
  | { mode: 'file'; canonicalId: number; canonicalPath: string; realCanonicalDir: string; tmpPath: string; bytes: string; newBody: string; stored: StoredBody | null; hash: string | null; renumber: Map<number, number> };

export function inspectRegularFile(filePath: string): 'missing' | 'not_regular' | 'regular' {
  try {
    return fs.lstatSync(filePath).isFile() ? 'regular' : 'not_regular';
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw err;
  }
}

export function pathsReferToSameFile(a: string, b: string): boolean {
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  if (resolvedA === resolvedB) return true;
  const canonicalize = (target: string): string => {
    try { return fs.realpathSync(target); } catch {
      try { return absentCanonicalPath(target); } catch { return target; }
    }
  };
  if (canonicalize(resolvedA) === canonicalize(resolvedB)) return true;
  try {
    const statA = fs.statSync(resolvedA);
    const statB = fs.statSync(resolvedB);
    if (statA.dev === statB.dev && statA.ino === statB.ino) return true;
  } catch { /* one or both absent */ }
  return false;
}

async function resolveCheckoutFileTarget(
  engine: BrainEngine,
  slug: string,
  sourceId: string,
  brainDir: string,
): Promise<
  | { ok: true; filePath: string; root: string; hasRecordedFile: boolean; recordedUri: string | null }
  | { ok: false; skipped: string }
> {
  const writeTarget = await resolvePageWriteTarget(engine, slug, sourceId);
  if (!writeTarget.ok && writeTarget.skipped !== 'no_repo_configured') {
    return { ok: false, skipped: writeTarget.skipped };
  }
  const origin = await engine.readPageFileOrigin(sourceId, slug);
  const root = writeTarget.ok ? writeTarget.scanRoot : brainDir;
  const recordedPath = sanitizeRecordedSourcePath(origin?.source_path);
  const rawUri = origin?.source_uri ?? null;
  const uriPath = recordedPathFromFileUri(rawUri, root);
  const hasRecordedFile = Boolean(origin?.source_path?.trim() || uriPath);
  const recordedUri = uriPath ? rawUri : null;
  if (writeTarget.ok) {
    return { ok: true, filePath: writeTarget.filePath, root, hasRecordedFile, recordedUri };
  }
  const candidate = recordedPath
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- checked by isWriteTargetContained immediately below
    ? resolveSourceLocalFilePath(brainDir, recordedPath, slug) ?? path.join(brainDir, `${slug}.md`)
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- checked by isWriteTargetContained immediately below
    : path.join(brainDir, uriPath ?? `${slug}.md`);
  if (!isWriteTargetContained(candidate, brainDir)) {
    return { ok: false, skipped: 'path_escapes_source_root' };
  }
  return { ok: true, filePath: candidate, root: brainDir, hasRecordedFile, recordedUri };
}

async function mergeIntoCanonicalFile(
  engine: BrainEngine,
  phantomSlug: string,
  canonical: string,
  canonicalId: number,
  sourceId: string,
  canonicalPath: string,
  phantomFacts: ParsedFact[],
  dbMaxRowNum: number,
  canonicalHasRecordedFile = false,
): Promise<PreparedCanonicalPlan | { held: string }> {
  if (canonicalHasRecordedFile && !fs.existsSync(canonicalPath)) {
    return { held: canonicalDriftToken(canonical, phantomSlug, sourceId, 'before') };
  }
  if (phantomFacts.length === 0) return { mode: 'none', canonicalId, renumber: new Map<number, number>() };
  if (!canonicalHasRecordedFile) {
    await materializeCanonicalToDisk(engine, canonical, sourceId, canonicalPath);
  }
  let bytes: string;
  try {
    bytes = fs.readFileSync(canonicalPath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { held: canonicalDriftToken(canonical, phantomSlug, sourceId, 'before') };
    }
    throw err;
  }
  const { body: newBody, renumber } = mergePhantomFenceRows((await withHeldFactsFence(engine, sourceId, canonical, { compiled_truth: bytes })).compiled_truth, phantomFacts, dbMaxRowNum);
  const stored = await readStoredBody(engine, sourceId, canonical);
  if (stored && !fileBodyMatchesStored(bytes, canonical, stored)) return { held: canonicalDriftToken(canonical, phantomSlug, sourceId, 'before') };
  if (newBody === null) return { mode: 'none', canonicalId, renumber };
  if (lossyRewriteRefusal(canonicalPath, newBody)) return { held: canonicalDriftToken(canonical, phantomSlug, sourceId, 'before') };

  let realCanonicalDir: string;
  try {
    realCanonicalDir = fs.realpathSync(path.dirname(canonicalPath));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { held: canonicalDriftToken(canonical, phantomSlug, sourceId, 'before') };
    }
    throw err;
  }
  const tmpPath = path.join(realCanonicalDir, `${path.basename(canonicalPath)}.tmp`);
  fs.writeFileSync(tmpPath, newBody, 'utf-8');
  const reparsed = parseFactsFence(newBody);
  if (reparsed.warnings.length > 0) {
    // Leave .tmp as quarantine evidence; do NOT rename.
    throw new Error(
      `phantom-redirect: rendered fence failed re-parse: ${reparsed.warnings.join('; ')}`,
    );
  }
  let hash: string | null = null;
  if (stored) {
    const parsed = parseMarkdown(newBody, `${canonical}.md`);
    hash = contentHash({ title: parsed.title, type: parsed.type, compiled_truth: parsed.compiled_truth, timeline: parsed.timeline,
      frontmatter: parsed.frontmatter, tags: await engine.getTags(canonical, { sourceId }) });
  }
  return { mode: 'file', canonicalId, canonicalPath, realCanonicalDir, tmpPath, bytes, newBody, stored, hash, renumber };
}

/**
 * #6982, write-through off: prepare the merged canonical body in memory so the
 * canonical row update commits in the same FOR UPDATE transaction as the
 * phantom residue check, withdrawal/fact/link moves, and soft-delete.
 */
async function mergeIntoCanonicalBody(
  engine: BrainEngine,
  canonical: Page | null,
  sourceId: string,
  phantomFacts: ParsedFact[],
  dbMaxRowNum: number,
): Promise<PreparedCanonicalPlan> {
  const expected = canonical && await readStoredBody(engine, sourceId, canonical.slug);
  if (!canonical || !expected) throw new Error('canonical page is gone');
  const { body, renumber } = mergePhantomFenceRows((await withHeldFactsFence(engine, sourceId, canonical.slug, { compiled_truth: expected.compiled_truth ?? '', timeline: expected.timeline })).compiled_truth,
    phantomFacts, dbMaxRowNum);
  if (body === null) return { mode: 'none', canonicalId: canonical.id, renumber };
  return { mode: 'body', canonicalId: canonical.id, next: { compiled_truth: body, timeline: expected.timeline ?? '' }, expected, renumber };
}

async function commitPhantomRedirectTx(
  engine: BrainEngine,
  page: Page,
  canonical: string,
  sourceId: string,
  plan: PreparedCanonicalPlan,
  expectedRevision: string,
  overlaidPhantomTruth: string,
): Promise<{ outcome: 'deleted' | 'gone' | 'changed' | 'residue' | 'canonical_drift'; migrated: number }> {
  const canonicalId = plan.canonicalId;
  const fileMoved = new Error('canonical file changed during the phantom redirect');
  try {
    return await maintenanceTransaction(engine, async tx => {
      // Acquire sources FOR SHARE, page_write_guards, and pages FOR UPDATE in
      // canonical (sourceId, slug) order via lockPageKeys so concurrent writers
      // (autoLink, withdrawal, rename, purge) cannot AB-BA deadlock.
      await tx.lockPageKeys(
        canonical === page.slug
          ? [{ sourceId, slug: page.slug }]
          : [{ sourceId, slug: page.slug }, { sourceId, slug: canonical }],
      );
      const currentSnap = await tx.readPageSnapshot(page.slug, { sourceId });
      if (!currentSnap) return { outcome: 'gone' as const, migrated: 0 };
      if (currentSnap.page.id !== page.id || currentSnap.page.content_hash !== page.content_hash || currentSnap.revision !== expectedRevision) {
        return { outcome: 'changed' as const, migrated: 0 };
      }
      const canonicalCheck = await tx.getPage(canonical, { sourceId });
      if (!canonicalCheck || canonicalCheck.id !== canonicalId) {
        return { outcome: 'canonical_drift' as const, migrated: 0 };
      }
      if (await preserveWithdrawnFenceRows(tx, sourceId, overlaidPhantomTruth, page.slug) !== overlaidPhantomTruth) {
        return { outcome: 'changed' as const, migrated: 0 };
      }
      if (await phantomHasResidue(tx, currentSnap.page)) return { outcome: 'residue' as const, migrated: 0 };

      if (plan.mode === 'body') {
        if (!await replaceStoredBody(tx, sourceId, canonical, plan.next, plan.expected)) {
          return { outcome: 'canonical_drift' as const, migrated: 0 };
        }
      } else if (plan.mode === 'file' && plan.stored) {
        if (!await mirrorFileBody(tx, sourceId, canonical, plan.newBody, plan.stored, plan.hash!)) {
          return { outcome: 'canonical_drift' as const, migrated: 0 };
        }
      }

      const canonicalPage = await tx.getPage(canonical, { sourceId });
      if (!canonicalPage || canonicalPage.id !== canonicalId) {
        return { outcome: 'canonical_drift' as const, migrated: 0 };
      }

      // Withdrawals move first so the withdrawal trigger honors them as the
      // phantom's fact rows take the canonical subject.
      await tx.executeRaw(MOVE_WITHDRAWAL_SUBJECT_SQL, [sourceId, page.slug, canonical]);
      const migrated = await movePhantomFacts(tx, sourceId, page.slug, canonical, plan.renumber, page.id, canonicalPage.id);
      await mergePhantomLinks(tx, page.id, canonicalPage.id);
      await tx.softDeletePage(page.slug, { sourceId });
      await recordPhantomRedirectTombstone(tx, page.id, sourceId, page.slug);
      await renewSlugAlias(tx, sourceId, page.slug);
      await markMovedOn(tx, page.id, canonicalPage.id);
      await recordRenameAlias(tx, sourceId, page.slug, canonical);

      if (plan.mode === 'file') {
        let currentBytes: string;
        try {
          if (inspectRegularFile(plan.canonicalPath) !== 'regular') throw fileMoved;
          if (fs.realpathSync(path.dirname(plan.canonicalPath)) !== plan.realCanonicalDir) throw fileMoved;
          currentBytes = fs.readFileSync(plan.canonicalPath, 'utf-8');
        } catch (err) {
          if (err === fileMoved || (err as NodeJS.ErrnoException).code === 'ENOENT') throw fileMoved;
          throw err;
        }
        if (currentBytes !== plan.bytes) throw fileMoved;
        fs.renameSync(plan.tmpPath, plan.canonicalPath);
      }
      return { outcome: 'deleted' as const, migrated };
    });
  // capability-refusal-ok: only catches local fileMoved sentinel; rethrows every other error
  } catch (err) {
    if (plan.mode === 'file') fs.rmSync(plan.tmpPath, { force: true });
    if (err === fileMoved) return { outcome: 'canonical_drift', migrated: 0 };
    throw err;
  }
}

/** #6982: the hold entry for a phantom whose canonical file and database body differ (or moved during the redirect). */
function canonicalDriftToken(canonical: string, phantomSlug: string, sourceId: string, when: 'before' | 'during'): string {
  return fileDatabaseDriftToken(canonical, sourceId, when, `the phantom ${phantomSlug} was not redirected`, 'the phantom redirect');
}

/** #6982: the hold entry for a phantom whose own file holds content its database row lacks (or changed before the unlink). */
function phantomFileDriftToken(phantomSlug: string, sourceId: string, when: 'before' | 'during'): string {
  return fileDatabaseDriftToken(phantomSlug, sourceId, when, when === 'before' ? 'the phantom was not redirected'
    : 'the redirect moved its rows to the canonical page but kept the file, which sync imports again as a page until the user deletes it', 'the phantom redirect');
}

/** A phantom left in place by a `file_database_drift` hold: audited as drift and reported by the pass. */
function driftHold(phantomSlug: string, sourceId: string, canonical: string, held: string): RedirectResult {
  logPhantomEvent({ phantom_slug: phantomSlug, outcome: 'drift', source_id: sourceId, reason: held.slice(0, 200) });
  return { outcome: 'drift', canonical, held };
}

/**
 * The canonical body with the phantom's rows appended (null when every row
 * dedups onto an existing canonical row) and the phantom -> canonical row
 * number map. Shared by the file writer above and the managed redirect.
 * Throws `FenceRewriteRefusal` when the canonical fence does not parse
 * cleanly; the pass records the phantom as `drift` and moves nothing.
 */
export function mergePhantomFenceRows(
  body: string,
  phantomFacts: ParsedFact[],
  dbMaxRowNum: number,
): { body: string | null; renumber: Map<number, number> } {
  const renumber = new Map<number, number>();
  const parsed = parseFactsFence(body);
  // Re-rendering a canonical fence the parser skipped rows of would delete them.
  assertFenceRewritable('facts', parsed);
  const existingFacts = parsed.facts;

  // Dedup key combines claim + valid_from. We deliberately do NOT include
  // valid_until or status in the key so that a "fact about Alice" already
  // present at canonical doesn't get duplicated even if the strike-through
  // state differs between phantom and canonical (the operator can
  // reconcile manually after redirect).
  // Its typed claim counts, and an active row's end: one sentence can hold two figures.
  const keyOf = (f: ParsedFact) => JSON.stringify([f.claim, f.validFrom ?? '', f.active ? f.validUntil ?? '' : '', f.claimMetric ?? '', f.claimValue ?? null, f.claimUnit ?? '', f.claimPeriod ?? '']);
  const existingByKey = new Map(existingFacts.map((f) => [keyOf(f), f.rowNum]));
  let nextRowNum = Math.max(dbMaxRowNum, 0, ...existingFacts.map((f) => f.rowNum)) + 1;

  const pending: ParsedFact[] = [];
  for (const pf of phantomFacts) {
    const key = keyOf(pf);
    const existing = existingByKey.get(key);
    if (existing !== undefined) {
      renumber.set(pf.rowNum, existing);
      continue;
    }
    renumber.set(pf.rowNum, nextRowNum);
    existingByKey.set(key, nextRowNum);
    pending.push({ ...pf, rowNum: nextRowNum });
    nextRowNum += 1;
  }

  if (pending.length === 0) return { body: null, renumber };

  const merged: ParsedFact[] = [...existingFacts, ...pending.map((f) => {
    const target = f.supersededBy === undefined ? undefined : renumber.get(f.supersededBy);
    if (target === undefined) return f;
    return { ...f, supersededBy: target, context: f.context?.replace(/superseded by #\d+/i, `superseded by #${target}`) };
  })];

  // Shared placement rule (#4756): replace in place, else insert ABOVE the
  // timeline sentinel — never a blind EOF append below `## Timeline`.
  return { body: replaceOrInsertFactsFence(body, renderFactsTable(merged)), renumber };
}

/**
 * Move every phantom fact row to the canonical in one transaction, keeping
 * ids, embeddings and history. A row takes exactly the canonical row number
 * its fence row has on disk, so the canonical's next reconcile matches it
 * instead of replacing it. A row whose number the canonical index already
 * holds (a duplicate of a canonical fact) or that is absent from the fence
 * moves expired and detached (row_num NULL) instead of being deleted.
 * Returns the number of rows that moved into the canonical fence.
 */
export async function movePhantomFacts(
  tx: BrainEngine,
  sourceId: string,
  phantomSlug: string,
  canonicalSlug: string,
  rowMap: ReadonlyMap<number, number>,
  phantomId?: number,
  canonicalId?: number,
): Promise<number> {
  const rows = await tx.executeRaw<{ id: number; row_num: number | null }>(
    'SELECT id, row_num FROM facts WHERE source_id = $1 AND source_markdown_slug = $2',
    [sourceId, phantomSlug],
  );
  const taken = new Set((await tx.executeRaw<{ row_num: number }>(
    'SELECT row_num FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND row_num IS NOT NULL',
    [sourceId, canonicalSlug],
  )).map(r => Number(r.row_num)));
  let moved = 0;
  for (const row of rows) {
    const mapped = row.row_num == null ? undefined : rowMap.get(Number(row.row_num));
    const target = mapped !== undefined && !taken.has(mapped) ? mapped : undefined;
    if (target !== undefined) {
      taken.add(target);
      moved += 1;
    }
    await tx.executeRaw(
      `UPDATE facts SET entity_slug = $3, source_markdown_slug = $3, row_num = $4::integer,
          expired_at = CASE WHEN $4::integer IS NULL THEN COALESCE(expired_at, now()) ELSE expired_at END
        WHERE id = $1 AND source_id = $2`,
      [row.id, sourceId, canonicalSlug, target ?? null],
    );
  }
  if (phantomId !== undefined && canonicalId !== undefined && rows.length > 0) {
    await repointMovedFactDerivationInputs(tx, phantomId, canonicalId, rows.map(r => Number(r.id)));
  }
  return moved;
}

/**
 * Point the phantom's links at the canonical page (a merge between two page
 * ids, not a rename, so nothing else moves them). A link the canonical
 * already carries, or one that would become a self-link, stays on the
 * soft-deleted phantom.
 */
export async function mergePhantomLinks(engine: BrainEngine, phantomId: number, canonicalId: number): Promise<void> {
  await keepFactReadersWithoutLinks(engine, phantomId);
  // The phantom's text isn't read again: its links without marks are closed when a row not everybody reads came with them (closed-mark.ts).
  await engine.executeRaw(
    `UPDATE links l SET origin_field = 'closed_text' FROM pages p
      WHERE p.id = $1 AND (l.origin_page_id = p.id OR l.origin_page_id IS NULL AND l.from_page_id = p.id) AND ${readFromTextSql('l')} AND COALESCE(l.origin_field, '') NOT IN (${CLOSED_MARKS_SQL})
        AND ${unreadPageSql('p')} AND EXISTS (SELECT 1 FROM pages c WHERE c.id IN ($1, $2) AND ${holdsClosedRowsSql('c')})`,
    [phantomId, canonicalId],
  );
  // Of two links that become one, the open one stays.
  await engine.executeRaw(
    `DELETE FROM links d USING links l
      WHERE COALESCE(d.origin_field, '') IN (${CLOSED_MARKS_SQL}) AND COALESCE(l.origin_field, '') NOT IN (${CLOSED_MARKS_SQL}) AND d.link_type = l.link_type
        AND d.link_source IS NOT DISTINCT FROM l.link_source AND d.origin_page_id IS NOT DISTINCT FROM l.origin_page_id
        AND (l.to_page_id = $1 AND l.from_page_id <> $2 AND d.from_page_id = l.from_page_id AND d.to_page_id = $2
          OR l.from_page_id = $1 AND l.to_page_id <> $2 AND d.from_page_id = $2 AND d.to_page_id = l.to_page_id)`,
    [phantomId, canonicalId],
  );
  await engine.executeRaw(
    `UPDATE links l SET to_page_id = $2
      WHERE l.to_page_id = $1 AND l.from_page_id <> $2
        AND NOT EXISTS (SELECT 1 FROM links d
          WHERE d.from_page_id = l.from_page_id AND d.to_page_id = $2 AND d.link_type = l.link_type
            AND d.link_source IS NOT DISTINCT FROM l.link_source
            AND d.origin_page_id IS NOT DISTINCT FROM l.origin_page_id)`,
    [phantomId, canonicalId],
  );
  await engine.executeRaw(
    `UPDATE links l SET from_page_id = $2
      WHERE l.from_page_id = $1 AND l.to_page_id <> $2
        AND NOT EXISTS (SELECT 1 FROM links d
          WHERE d.from_page_id = $2 AND d.to_page_id = l.to_page_id AND d.link_type = l.link_type
            AND d.link_source IS NOT DISTINCT FROM l.link_source
            AND d.origin_page_id IS NOT DISTINCT FROM l.origin_page_id)`,
    [phantomId, canonicalId],
  );
}

/**
 * Check bi-directional drift between phantom's DB body and its disk file.
 * When both exist and disagree on the parsed fence row set (by claim +
 * valid_from), classify as `drift` — operator triages manually.
 *
 * When the disk file is absent, the DB body is the truth; not drift.
 */
function fenceDbDrift(page: Page, phantomPath: string): boolean {
  if (!fs.existsSync(phantomPath)) return false;

  const dbBody = page.compiled_truth ?? '';
  const dbParse = parseFactsFence(dbBody);
  const dbKeys = new Set(dbParse.facts.map((f) => `${f.claim}|${f.validFrom ?? ''}`));

  let diskBody: string;
  try {
    diskBody = fs.readFileSync(phantomPath, 'utf-8');
  } catch {
    // File vanished between exists check and read — treat as DB-only,
    // no drift.
    return false;
  }
  // Strip frontmatter from the disk read so we compare the body portion
  // only. parseMarkdown handles frontmatter + body+timeline split.
  let diskCompiled = diskBody;
  try {
    const parsed = parseMarkdown(diskBody, `${page.slug}.md`);
    diskCompiled = parsed.compiled_truth;
  } catch {
    // Bad markdown on disk — treat as drift (operator should triage).
    return true;
  }
  const diskParse = parseFactsFence(diskCompiled);
  const diskKeys = new Set(diskParse.facts.map((f) => `${f.claim}|${f.validFrom ?? ''}`));

  if (dbKeys.size !== diskKeys.size) return true;
  for (const k of dbKeys) {
    if (!diskKeys.has(k)) return true;
  }
  return false;
}

/**
 * Materialize a DB-only canonical page to disk by serializing its full
 * page state (frontmatter + body + timeline). Reuses `serializeMarkdown`
 * so the output round-trips through `parseMarkdown` cleanly.
 */
async function materializeCanonicalToDisk(
  engine: BrainEngine,
  canonicalSlug: string,
  sourceId: string,
  canonicalPath: string,
): Promise<void> {
  if (fs.existsSync(canonicalPath)) return;
  const canonicalPage = await engine.getPage(canonicalSlug, { sourceId });
  if (!canonicalPage) {
    // Canonical doesn't exist in DB either. Materialize a minimal stub
    // so the subsequent fence append has somewhere to land.
    fs.mkdirSync(path.dirname(canonicalPath), { recursive: true });
    const titleFromSlug = canonicalSlug.split('/').pop() ?? canonicalSlug;
    const stubBody = serializeMarkdown(
      {},
      `# ${titleFromSlug}\n`,
      '',
      { type: 'concept', title: titleFromSlug, tags: [] },
    );
    fs.writeFileSync(canonicalPath, stubBody, 'utf-8');
    return;
  }
  const tags = await engine.getTags(canonicalSlug, { sourceId });
  const body = serializeMarkdown(
    canonicalPage.frontmatter ?? {},
    canonicalPage.compiled_truth ?? '',
    canonicalPage.timeline ?? '',
    {
      type: canonicalPage.type,
      title: canonicalPage.title,
      tags,
    },
  );
  fs.mkdirSync(path.dirname(canonicalPath), { recursive: true });
  fs.writeFileSync(canonicalPath, body, 'utf-8');
}

/** Frontmatter a bare phantom stub may carry; any other key is residue. */
const PHANTOM_STUB_FRONTMATTER = new Set(['title', 'type', 'tags']);

function hasNonEmptyFrontmatterTags(tags: unknown): boolean {
  if (Array.isArray(tags)) return tags.some(t => typeof t === 'string' ? t.trim().length > 0 : t != null);
  if (typeof tags === 'string') return tags.trim().length > 0;
  return false;
}

/**
 * Anything a redirect would lose: body beyond the fence, timeline text, custom
 * frontmatter, non-empty tags, or any unmoved database row (attachments,
 * raw_data, entity_identities, takes, tags, timeline_entries, link_transitions,
 * aliases, open_loops, holds, etc.).
 */
export async function phantomHasResidue(engine: BrainEngine, page: Page): Promise<boolean> {
  if (page.body_storage === 'segmented') return true;
  const residue = stripFenceAndFrontmatterAndLeadingH1(page.compiled_truth ?? '')
    + (page.timeline ?? '').trim()
    + Object.keys(page.frontmatter ?? {}).filter(key => !PHANTOM_STUB_FRONTMATTER.has(key)).join(',');
  if (residue.length > 0) return true;
  if (hasNonEmptyFrontmatterTags(page.frontmatter?.tags)) return true;
  const fenceRowNums = parseFactsFence(page.compiled_truth ?? '').facts.map(f => f.rowNum);
  return phantomHasUnmovedRows(engine, page.id, page.source_id ?? 'default', page.slug, fenceRowNums);
}

function unlinkVerifiedClassicStubFile(args: {
  slug: string;
  sourceId: string;
  phantomPath: string;
  phantomRoot: string;
  expectedFileBytes: string | null;
  canonicalFilePath: string | null;
  verifiedPhantomClaimRoot: string | null;
  verifiedCanonicalPhantomPath: string | null;
}): string | undefined {
  const {
    slug,
    sourceId,
    phantomPath,
    phantomRoot,
    expectedFileBytes,
    canonicalFilePath,
    verifiedPhantomClaimRoot,
    verifiedCanonicalPhantomPath,
  } = args;
  let stat: fs.Stats | null = null;
  try { stat = fs.lstatSync(phantomPath); } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      return phantomFileDriftToken(slug, sourceId, 'during');
    }
  }
  if (!stat) return undefined;

  let targetToUnlink = phantomPath;
  let preUnlinkSafe = stat.isFile()
    && isWriteTargetContained(phantomPath, phantomRoot)
    && (canonicalFilePath === null || !pathsReferToSameFile(phantomPath, canonicalFilePath));
  if (preUnlinkSafe && verifiedPhantomClaimRoot && verifiedCanonicalPhantomPath) {
    try {
      const currentRoot = fs.realpathSync(phantomRoot);
      const relToRoot = path.relative(path.resolve(phantomRoot), path.resolve(phantomPath));
      const recheckedNative = nativeFileTarget(currentRoot, path.join(currentRoot, relToRoot));
      const currentCanonical = fs.realpathSync(recheckedNative);
      preUnlinkSafe = currentRoot === verifiedPhantomClaimRoot
        && currentCanonical === verifiedCanonicalPhantomPath;
      if (preUnlinkSafe) targetToUnlink = recheckedNative;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      preUnlinkSafe = false;
    }
  }
  if (!preUnlinkSafe) return phantomFileDriftToken(slug, sourceId, 'during');

  let current: string | null = null;
  try {
    current = fs.readFileSync(targetToUnlink, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return phantomFileDriftToken(slug, sourceId, 'during');
  }
  if (current !== expectedFileBytes) return phantomFileDriftToken(slug, sourceId, 'during');

  try {
    fs.unlinkSync(targetToUnlink);
  } catch (err) {
    // ENOENT is fine (someone else got there first). Anything else
    // is logged but doesn't unwind the redirect — the next sync will
    // notice the dangling .md and soft-delete-on-disk-miss it.
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `[gbrain] phantom-redirect: unlink ${phantomPath} failed (${msg}); cycle continues\n`,
      );
    }
  }
  return undefined;
}

/**
 * Single-phantom redirect. Caller (the pass) is responsible for the
 * outer lock + the audit-log cap.
 */
export async function tryRedirectPhantom(
  engine: BrainEngine,
  page: Page,
  sourceId: string,
  brainDir: string,
  dryRun: boolean,
): Promise<RedirectResult> {
  // Predicate (D2): unprefixed AND alive (deleted_at filter done by caller).
  if (page.slug.includes('/')) return { outcome: 'not_phantom' };

  // A3 + codex #2: strict zero-residue body-shape gate. Real top-level
  // pages have prose; phantoms have only the stub-shape `# slug` + maybe
  // a facts fence. Only fence rows migrate, so anything else the page holds
  // (timeline text or rows, custom frontmatter) is residue that a redirect
  // would delete.
  if (await phantomHasResidue(engine, page)) {
    logPhantomEvent({
      phantom_slug: page.slug,
      outcome: 'not_phantom_has_residue',
      source_id: sourceId,
    });
    return { outcome: 'not_phantom' };
  }

  // Codex #1: phantom-specific resolver bypasses exact-self-match.
  const canonical = await resolvePhantomCanonical(engine, sourceId, page.slug, { type: page.type });
  if (!canonical) {
    logPhantomEvent({
      phantom_slug: page.slug,
      outcome: 'no_canonical',
      source_id: sourceId,
    });
    return { outcome: 'no_canonical' };
  }

  // D5 + codex #11: standalone ambiguity query. A canonical that is not the
  // single prefix candidate (e.g. a fuzzy hit on another page) is ambiguous
  // too.
  const candidates = await findPrefixCandidates(engine, sourceId, page.slug);
  if (candidates.length > 1 || (candidates.length === 1 && candidates[0].slug !== canonical)) {
    logPhantomEvent({
      phantom_slug: page.slug,
      outcome: 'ambiguous',
      candidates,
      source_id: sourceId,
    });
    return { outcome: 'ambiguous', canonical };
  }

  if (ownHeadline(page, await engine.getPage(canonical, { sourceId })).length > 0) {
    logPhantomEvent({ phantom_slug: page.slug, canonical_slug: canonical, outcome: 'not_phantom_has_residue', source_id: sourceId,
      reason: 'its title or heading says more than a name' });
    return { outcome: 'not_phantom' };
  }

  // Only parsed rows move and the phantom is then deleted, so a phantom fence
  // the parser skipped rows of would lose them: leave it for a person.
  if (fenceRewriteWarnings(parseFactsFence(page.compiled_truth ?? '')).length > 0) {
    logPhantomEvent({
      phantom_slug: page.slug,
      outcome: 'drift',
      source_id: sourceId,
      reason: 'phantom facts fence does not parse cleanly',
    });
    return { outcome: 'drift', canonical };
  }

  // The rows would move into the canonical page's file, which takes none on a page a connector writes: the phantom keeps them.
  if ((parseFactsFence(page.compiled_truth ?? '').facts.length > 0 || await engine.maxFenceRowNum(sourceId, page.slug) > 0)
    && await isConnectorPage(engine, sourceId, canonical)) {
    logPhantomEvent({ phantom_slug: page.slug, outcome: 'no_canonical', source_id: sourceId, reason: `${canonical} is a page a connector writes` });
    return { outcome: 'no_canonical' };
  }

  // Managed brains resolve their own worktree binding (or run unbound for
  // connector sources), so never gate them behind classic checkout resolution.
  if (await managedPersistenceEnabled(engine)) {
    if (dryRun) return { outcome: 'redirected', canonical };
    const { redirectManagedPhantom } = await import('./phantom-redirect-managed.ts');
    return redirectManagedPhantom(engine, page, canonical, sourceId);
  }

  // ─── Classic mode: DB-only vs checkout write-through ──────────────
  // #6982: with write-through off the database is the copy of record, so the
  // rows merge into the canonical's database body and no file is read, written
  // or removed. Otherwise both phantom and canonical checkout files are
  // resolved within the source's confined root before any mutation.
  const writeThroughOff = await isWriteThroughDisabled(engine);
  let phantomPath: string | null = null;
  let phantomRoot: string | null = null;
  let phantomRecordedUri: string | null = null;
  let verifiedPhantomClaimRoot: string | null = null;
  let verifiedCanonicalPhantomPath: string | null = null;
  let canonicalFilePath: string | null = null;
  let phantomFile: { ok: true; expectedFileBytes: string | null } | null = null;
  if (!writeThroughOff) {
    const resolvedPhantom = await resolveCheckoutFileTarget(engine, page.slug, sourceId, brainDir);
    if (!resolvedPhantom.ok) {
      logPhantomEvent({
        phantom_slug: page.slug,
        outcome: 'drift',
        source_id: sourceId,
        reason: `phantom write target unavailable: ${resolvedPhantom.skipped}`,
      });
      return { outcome: 'drift', canonical };
    }
    if (inspectRegularFile(resolvedPhantom.filePath) === 'not_regular') {
      logPhantomEvent({
        phantom_slug: page.slug,
        outcome: 'drift',
        source_id: sourceId,
        reason: 'phantom file target is not a regular file',
      });
      return { outcome: 'drift', canonical };
    }
    // Round 27/29/30: bi-directional drift check (confined regular file only).
    if (fenceDbDrift(page, resolvedPhantom.filePath)) {
      logPhantomEvent({
        phantom_slug: page.slug,
        outcome: 'drift',
        source_id: sourceId,
      });
      return { outcome: 'drift', canonical };
    }
    if (dryRun) return { outcome: 'redirected', canonical };
    phantomPath = resolvedPhantom.filePath;
    phantomRoot = resolvedPhantom.root;
    phantomRecordedUri = resolvedPhantom.recordedUri;
    const checked = await replaceableFile(engine, sourceId, page.slug, phantomPath);
    if (!checked.ok || (resolvedPhantom.hasRecordedFile && checked.expectedFileBytes === null)) {
      return driftHold(page.slug, sourceId, canonical, phantomFileDriftToken(page.slug, sourceId, 'before'));
    }
    phantomFile = checked;
  } else if (dryRun) {
    return { outcome: 'redirected', canonical };
  }

  const expectedSnap = await engine.readPageSnapshot(page.slug, { sourceId });
  if (!expectedSnap || expectedSnap.page.id !== page.id || expectedSnap.page.content_hash !== page.content_hash) {
    logPhantomEvent({ phantom_slug: page.slug, outcome: 'drift', source_id: sourceId, reason: 'phantom changed before commit' });
    return { outcome: 'drift', canonical };
  }
  const target = await engine.getPage(canonical, { sourceId });
  if (!target) {
    logPhantomEvent({ phantom_slug: page.slug, outcome: 'drift', source_id: sourceId, reason: 'canonical disappeared before redirect' });
    return { outcome: 'drift', canonical };
  }
  assertInlineBody(target, 'phantom redirect');
  const overlaidPhantomTruth = await preserveWithdrawnFenceRows(engine, sourceId, page.compiled_truth ?? '', page.slug);
  const phantomFence = parseFactsFence(overlaidPhantomTruth);
  const [dbMax] = await engine.executeRaw<{ n: number | string | null }>(
    'SELECT MAX(row_num) AS n FROM facts WHERE source_id = $1 AND source_markdown_slug = $2',
    [sourceId, canonical],
  );
  let plan: PreparedCanonicalPlan | { held: string };
  if (writeThroughOff) plan = await mergeIntoCanonicalBody(engine, target, sourceId, phantomFence.facts, Number(dbMax?.n ?? 0));
  else {
    // The canonical file is the page's file of record (recorded source_path,
    // own-local_path roots), resolved like every other fence writer. Only a
    // brain with no configured root falls back to the pass's brainDir.
    const canonicalTarget = await resolveCheckoutFileTarget(engine, canonical, sourceId, brainDir);
    if (!canonicalTarget.ok) {
      logPhantomEvent({
        phantom_slug: page.slug,
        outcome: 'drift',
        source_id: sourceId,
        reason: `canonical write target unavailable: ${canonicalTarget.skipped}`,
      });
      return { outcome: 'drift', canonical };
    }
    if (inspectRegularFile(canonicalTarget.filePath) === 'not_regular') {
      logPhantomEvent({
        phantom_slug: page.slug,
        outcome: 'drift',
        source_id: sourceId,
        reason: 'canonical file target is not a regular file',
      });
      return { outcome: 'drift', canonical };
    }
    canonicalFilePath = canonicalTarget.filePath;
    if (phantomPath && pathsReferToSameFile(phantomPath, canonicalFilePath)) {
      logPhantomEvent({
        phantom_slug: page.slug,
        outcome: 'drift',
        source_id: sourceId,
        reason: 'phantom file path resolves to canonical file',
      });
      return { outcome: 'drift', canonical };
    }
    if (phantomPath && phantomRoot && phantomFile && phantomFile.expectedFileBytes !== null) {
      let claimants: Awaited<ReturnType<typeof findLiveFileClaimants>>;
      try {
        const claimRoot = fs.realpathSync(phantomRoot);
        const relToRoot = path.relative(path.resolve(phantomRoot), path.resolve(phantomPath));
        const nativePhantomPath = nativeFileTarget(claimRoot, path.join(claimRoot, relToRoot));
        const canonicalPhantomPath = fs.realpathSync(nativePhantomPath);
        const mode = await scannerSlugRootMode(engine, sourceId, claimRoot);
        claimants = await findLiveFileClaimants(engine, {
          sourceId,
          slug: page.slug,
          pageId: page.id,
          root: claimRoot,
          mode,
          path: nativePhantomPath,
          canonicalPath: canonicalPhantomPath,
          recordedUri: phantomRecordedUri,
        });
        verifiedPhantomClaimRoot = claimRoot;
        verifiedCanonicalPhantomPath = canonicalPhantomPath;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return driftHold(page.slug, sourceId, canonical, phantomFileDriftToken(page.slug, sourceId, 'before'));
        }
        if (err instanceof OperationError) {
          logPhantomEvent({
            phantom_slug: page.slug,
            outcome: 'drift',
            source_id: sourceId,
            reason: err.message,
          });
          return { outcome: 'drift', canonical };
        }
        throw err;
      }
      if (claimants.length > 0) {
        logPhantomEvent({
          phantom_slug: page.slug,
          outcome: 'drift',
          source_id: sourceId,
          reason: `phantom file is also claimed by live page(s): ${claimants.map(c => c.slug).join(', ')}`,
        });
        return { outcome: 'drift', canonical };
      }
    }
    plan = await mergeIntoCanonicalFile(
      engine,
      page.slug,
      canonical,
      target.id,
      sourceId,
      canonicalFilePath,
      phantomFence.facts,
      Number(dbMax?.n ?? 0),
      canonicalTarget.hasRecordedFile,
    );
  }
  if ('held' in plan) return driftHold(page.slug, sourceId, canonical, plan.held);

  // Round 19/20 + #13009: execute canonical body/file mirror, phantom FOR UPDATE
  // re-verification, withdrawals, facts, links, soft-delete, and rename alias in
  // one atomic transaction so any concurrent drift or residue arrival aborts
  // cleanly without partial canonical updates or withdrawal resurrection.
  const softDeleteResult = await commitPhantomRedirectTx(engine, page, canonical, sourceId, plan, expectedSnap.revision, overlaidPhantomTruth);
  if (softDeleteResult.outcome !== 'deleted') {
    if (plan.mode === 'file') fs.rmSync(plan.tmpPath, { force: true });
    if (softDeleteResult.outcome === 'canonical_drift') {
      return driftHold(page.slug, sourceId, canonical, writeThroughOff
        ? fileDatabaseDriftToken(canonical, sourceId, 'during', 'the phantom was not redirected; the next cycle retries', 'the phantom redirect')
        : canonicalDriftToken(canonical, page.slug, sourceId, 'during'));
    }
    logPhantomEvent({
      phantom_slug: page.slug,
      outcome: 'drift',
      source_id: sourceId,
      reason: softDeleteResult.outcome === 'residue'
        ? 'phantom gained unmoved data before soft-delete'
        : softDeleteResult.outcome === 'changed'
          ? 'phantom changed before soft-delete'
          : 'phantom disappeared before soft-delete',
    });
    return { outcome: 'drift', canonical };
  }
  const migrated = softDeleteResult.migrated;
  const held = phantomFile && phantomPath && phantomRoot
    ? unlinkVerifiedClassicStubFile({
        slug: page.slug,
        sourceId,
        phantomPath,
        phantomRoot,
        expectedFileBytes: phantomFile.expectedFileBytes,
        canonicalFilePath,
        verifiedPhantomClaimRoot,
        verifiedCanonicalPhantomPath,
      })
    : undefined;

  logPhantomEvent({
    phantom_slug: page.slug,
    canonical_slug: canonical,
    outcome: 'redirected',
    fact_count: migrated,
    source_id: sourceId,
  });
  return { outcome: 'redirected', canonical, ...(held ? { held } : {}) };
}

/**
 * The per-cycle phantom-redirect pass. Runs INSIDE `runExtractFacts` after
 * the legacy-row guard fires its empty fast-path. Single per-cycle lock
 * acquisition with bounded retry; if lock is busy the entire pass is
 * skipped this cycle (next cycle retries cleanly).
 */
export async function runPhantomRedirectPass(
  engine: BrainEngine,
  brainDir: string,
  sourceId: string,
  dryRun: boolean,
  signal?: AbortSignal,
  holdSlugs: ReadonlySet<string> = new Set(),
): Promise<PhantomPassResult> {
  const result = emptyPhantomPassResult();
  const limitRaw = process.env.GBRAIN_PHANTOM_REDIRECT_LIMIT;
  const limit = (() => {
    if (limitRaw === undefined || limitRaw === '') return DEFAULT_PHANTOM_LIMIT;
    const n = parseInt(limitRaw, 10);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_PHANTOM_LIMIT;
  })();

  // Bounded-retry lock acquisition. tryAcquireDbLock returns null on
  // contention; we loop with 1s backoff up to 30s total.
  // v0.40 D16: per-source lock matching performSync's posture. Phantom + same-
  // source sync still serialize; cross-source parallel sync proceeds unblocked.
  const lock = dryRun ? null : await acquireLockWithRetry(engine, syncLockId(sourceId), signal);
  if (!dryRun && !lock) {
    logPhantomEvent({ outcome: 'pass_skipped_lock_busy', source_id: sourceId });
    result.lock_busy = true;
    return result;
  }

  try {
    // Find unprefixed phantoms in this source. We over-fetch by 1 so
    // `more_pending` reflects whether the cap actually clipped work.
    // #6650: held phantoms are excluded before the cap, so they never use up
    // the pass's candidate positions. GBRA-130 A-24: a root page that is not a
    // phantom stays live, so the pass resumes after the last slug the previous
    // pass examined and wraps at the end; otherwise 50+ root notes would fill
    // the window every run and a phantom sorting after them would never be seen.
    const held = [...holdSlugs].filter(slug => !slug.includes('/'));
    result.held_legacy_rows = held.length;
    const after = await rotationAfter(engine, PHANTOM_REDIRECT_CURSOR_OP, sourceId) ?? '';
    const rows = await engine.executeRaw<{ slug: string }>(
      `SELECT slug FROM pages
       WHERE source_id = $1
         AND deleted_at IS NULL
         AND slug NOT LIKE '%/%'
         AND slug <> ALL($3::text[])
         AND slug > $4
       ORDER BY slug ASC
       LIMIT $2`,
      [sourceId, limit + 1, held, after],
    );
    result.more_pending = rows.length > limit;

    const touchedSet = new Set<string>();
    const run = new ItemRun('extract_facts.phantom_redirect');
    let examined: string | null = null;
    for (let i = 0; i < Math.min(rows.length, limit); i++) {
      // #1972: bail between phantoms on abort (each is independently committed).
      if (isAborted(signal)) break;
      const slug = rows[i].slug;
      const page = await engine.getPage(slug, { sourceId });
      examined = slug;
      if (!page) continue;
      result.scanned += 1;

      let redirectResult: RedirectResult;
      try {
        redirectResult = await tryRedirectPhantom(engine, page, sourceId, brainDir, dryRun);
        run.succeed();
      } catch (err) {
        const { failure, systemic } = run.record(slug, err);
        process.stderr.write(`[gbrain] phantom-redirect: ${slug} failed (${failure.code}: ${failure.message}); skipping\n`);
        logPhantomEvent({
          phantom_slug: slug,
          outcome: 'drift',
          source_id: sourceId,
          reason: `exception: ${failure.message.slice(0, 200)}`,
        });
        result.failures.push({ key: slug, code: failure.code, message: failure.message,
          fix: { argv: ['gbrain', 'dream', '--phase', 'extract_facts', '--source', sourceId], consent: [], actor: 'agent', requires_exclusive: false,
            why: `Reruns the facts phase for ${sourceId}; the phantom pass retries ${slug} after its cursor wraps.` } });
        if (systemic) {
          result.stopped = { code: 'item_failures_systemic', message: systemic.message };
          break;
        }
        redirectResult = { outcome: 'drift' };
      }

      if (redirectResult.held) result.held.push(redirectResult.held);
      switch (redirectResult.outcome) {
        case 'redirected':
          result.redirected += 1;
          // Track the canonical so the main reconcile loop can pick it up
          // (scenario B fix: phantom had only-on-disk fence; canonical's
          // DB facts now need to derive from the merged disk fence).
          if (!dryRun && redirectResult.canonical) {
            touchedSet.add(redirectResult.canonical);
          }
          break;
        case 'ambiguous':    result.ambiguous += 1; break;
        case 'drift':        result.skipped_drift += 1; break;
        case 'no_canonical': result.no_canonical += 1; break;
        case 'not_phantom':  result.not_phantom += 1; break;
      }
    }
    result.touched_canonicals = Array.from(touchedSet).sort();
    const next = !isAborted(signal) && rows.length <= limit ? '' : examined;
    if (!dryRun && !result.stopped && next !== null && next !== after) await saveRotation(engine, PHANTOM_REDIRECT_CURSOR_OP, sourceId, next);
  } finally {
    if (lock) {
      try {
        await lock.release();
      } catch {
        // TTL expiry will reclaim eventually.
      }
    }
  }

  return result;
}

// Re-export type for cycle.ts consumers.
export type { PhantomOutcome };
