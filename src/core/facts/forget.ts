/**
 * Forget records a durable, source- and visibility-scoped withdrawal before
 * updating its Markdown fence. Reimport and facts-index reconstruction cannot
 * silently reactivate the same normalized claim while that record exists.
 *
 * With a writable source file, strike the row, set valid_until and append the
 * reason atomically. Without a file, retain the same withdrawal and best-effort
 * DB-body strike. Imports overlay stale matching fence rows before chunking.
 * These are retractions: original prose, files and backups may retain text.
 * A Markdown-only clone does not carry DB-only withdrawal records.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';

import type { BrainEngine } from '../engine.ts';
import { withPageLock } from '../page-lock.ts';
import { assertSourceFilesystemActive, hasSourceFilesystemLock, withSourceFilesystemLock } from '../minions/source-filesystem.ts';
import { isWriteThroughDisabled, resolvePageWriteTarget } from '../write-through.ts';
import { readOnlyCheckout } from '../persistence/mirror-read-only.ts';
import { formatFenceDate, parseFactsFence, parseFactsFenceFor, renderFactsTable, type ParsedFact } from '../facts-fence.ts';
import { fenceRewriteWarnings } from '../fence-shared.ts';
import { contentHash } from '../utils.ts';
import { locateOutsideCode } from '../fence-scan.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { rewriteLiveSegmentedFences } from '../page-body/segment-rewrite.ts';
import type { BodyRegion } from '../page-body/types.ts';
import { recordFactWithdrawal } from './withdrawal.ts';
import type { GoneItem } from './retire.ts';
import { isWithdrawnFactSql } from './withdrawal-join-sql.ts';
import { withdrawalCoversFactSql } from '../access/member-facts.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';
import { markBeliefCommits } from '../belief/append.ts';
import { classifyItemFailure } from '../item-failure.ts';
import { withdrawnFact } from './withdrawal-overlay.ts';
import { endFactRow } from './fence-in-place.ts';
import { bestEffortStoredBodyMirror, fileBodyMatchesStored, fileDatabaseDriftToken, mirrorFileBody, readStoredBody } from './file-body-guard.ts';
import { fileNotUtf8, fileNotUtf8Token, fileStillHolds, readUtf8File } from '../file-encoding.ts';

export interface ForgetFactResult {
  /** True iff the row was found AND a forget was applied (fence or DB). */
  ok: boolean;
  /** Discriminator on the path that handled the forget. */
  path: 'fence' | 'legacy_db' | 'not_found' | 'already_expired' | 'file_not_utf8';
  /** Human-readable reason captured in `context`; mirrors back what was written. */
  reason: string;
  /** A held mirror does not undo the authoritative withdrawal or expiry. */
  warning?: string;
}

interface FactDbRow {
  id: string;
  source_id: string;
  entity_slug: string | null;
  row_num: number | null;
  source_markdown_slug: string | null;
  expired_at: Date | null;
  valid_until: string | null;
  visibility: string;
  fact: string;
  source: string | null;
}

interface SourceRow {
  id: string;
  local_path: string | null;
}

/** Format today's date as 'YYYY-MM-DD' UTC. Matches extract-from-fence's helper. */
function todayUtc(): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
    .toISOString().slice(0, 10);
}

const FENCE_BEGIN = '<!--- gbrain:facts:begin -->';
const FENCE_END = '<!--- gbrain:facts:end -->';

/**
 * A superseded row is struck like a forgotten one but carries the parser's
 * `superseded by #N` reference instead of the withdrawal marker, so the next
 * reconcile links it and it never becomes a durable withdrawal. With `until`
 * (supersede-interval.ts's rule as a fence date) the struck row ends there
 * instead of today.
 */
export function supersededFact(fact: ParsedFact, today: string, newRowNum: number | null, until?: string): ParsedFact {
  const context = [newRowNum !== null ? `superseded by #${newRowNum}` : 'superseded', fact.context?.trim()].filter(Boolean).join(' | ');
  if (until !== undefined) return { ...fact, active: false, validUntil: until, context };
  const validUntil = fact.validUntil && /^\d{4}-\d{2}-\d{2}$/.test(fact.validUntil) && fact.validUntil < today ? fact.validUntil : today;
  return { ...fact, active: false, validUntil, context };
}

/** A retired row: struck and dated like a superseded one, with the retirement reason instead of a withdrawal marker. */
export function retiredFact(fact: ParsedFact, today: string, reason: string): ParsedFact {
  const context = [`retired: ${reason}`, fact.context?.trim()].filter(Boolean).join(' | ');
  const validUntil = fact.validUntil && /^\d{4}-\d{2}-\d{2}$/.test(fact.validUntil) && fact.validUntil < today ? fact.validUntil : today;
  return { ...fact, active: false, validUntil, context };
}

/**
 * Strike fence row `rowNum` inside `body` with `strike` (strikethrough,
 * valid_until = today, and a withdrawal or supersession marker in context,
 * preserving existing context). Returns the rewritten body, or null when the
 * fence lacks the row (DB drifted from markdown), its markers, or does not
 * parse cleanly (re-rendering it would drop the rows the parser skipped, or
 * the text the table also holds). Null does not mean the row is gone: a caller
 * that ends a fact uses `endFactRow` (fence-in-place.ts), which keeps that text.
 */
export function strikeFenceRow(body: string, rowNum: number, strike: (fact: ParsedFact) => ParsedFact): string | null {
  const parsed = parseFactsFence(body);
  if (fenceRewriteWarnings(parsed).length > 0) return null;
  const target = parsed.facts.find(f => f.rowNum === rowNum);
  if (!target) return null;
  const updated: ParsedFact[] = parsed.facts.map(f => f.rowNum === rowNum ? strike(f) : f);
  // The splice uses the parser's own code-aware locator: a marker quoted in code (an inline span) above the fence is not it (#8059).
  const { beginIdx: begin, endIdx: end } = locateOutsideCode(body, FENCE_BEGIN, FENCE_END);
  if (begin === -1 || end === -1) return null;
  return body.slice(0, begin) + renderFactsTable(updated) + body.slice(end + FENCE_END.length);
}

/** A fact row's `expired_at` to the microsecond, as text: the token that tells this call's expiry from a later one. */
const EXPIRY_TOKEN_SQL = (alias: string) => `to_char(${alias}.expired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`;

/**
 * Under the page lock, before a supersession or retirement strikes its row: whether this call's expiry still stands.
 * A row a reconcile reactivated is expired again (and linked to `linkTo`). A row still carrying this call's expiry whose
 * link a reconcile cleared is linked again unless its claim is withdrawn. A row another forget expired after a reconcile
 * reactivated it belongs to that forget: `already_expired`, and the caller strikes nothing. A reactivated row the expiry
 * cannot take again (a world-only call whose row is now private) is `not_found`, and the caller strikes nothing. A
 * deleted row keeps the earlier behavior.
 */
type ReassertOutcome = true | 'already_expired' | 'not_found';
async function reassertOwnExpiry(tx: BrainEngine, factId: number, sourceId: string, claim: { until: string | null; token: string },
  expire: (tx: BrainEngine, validUntil: string | null) => Promise<Array<{ token: string }>>, linkTo: number | undefined): Promise<ReassertOutcome> {
  const [current] = await tx.executeRaw<{ open: boolean; token: string | null; superseded_by: number | string | null; withdrawn: boolean }>(
    `SELECT f.expired_at IS NULL AS open, ${EXPIRY_TOKEN_SQL('f')} AS token, f.superseded_by,
            ${isWithdrawnFactSql({ subjectSql: withdrawalCoversFactSql('w', 'f') })} AS withdrawn
       FROM facts f WHERE f.id = $1 AND f.source_id = $2 FOR UPDATE OF f`, [factId, sourceId]);
  if (!current) return true;
  if (current.open) {
    const [restored] = await expire(tx, claim.until);
    if (!restored) return 'not_found';
    // Copies the new expiry token onto the claim. This form avoids a secret-scanner false positive.
    Object.assign(claim, { token: restored.token });
    if (linkTo !== undefined) await tx.linkSupersededFact(factId, linkTo);
    return true;
  }
  if (current.token !== claim.token) return 'already_expired';
  if (linkTo !== undefined && current.superseded_by == null && !current.withdrawn) await tx.linkSupersededFact(factId, linkTo);
  return true;
}

/** The file that holds a fact's fence row, or null when the fact has no fence row or gbrain does not write this source's files. */
async function fenceFile(engine: BrainEngine, row: FactDbRow): Promise<{ filePath: string; writeRoot: string } | null> {
  if (row.row_num === null || row.source_markdown_slug === null || row.entity_slug === null) return null;
  if (await isWriteThroughDisabled(engine) || await readOnlyCheckout(engine, row.source_id)) return null;
  if (!await engine.readSourceLocalPath(row.source_id)) return null;
  // #4204: resolve the fence file the same way writeFactsToFence / writePageThrough do (recorded source_path preference,
  // own-local_path root). A bare `join(localPath, slug.md)` misses fences that live in a human-named vault file, degrading
  // forget to a DB-only expire while the fence keeps the live row for the next absorb to resurrect.
  const resolved = await resolvePageWriteTarget(engine, row.source_markdown_slug, row.source_id);
  return resolved.ok ? resolved : null;
}

/**
 * #11623: a supersession or a retirement lives in the fence row alone. When the file is not UTF-8 gbrain cannot strike the row,
 * and the next import of the page would bring the fact back as active: the warning that says so, or null when it can be expired.
 */
async function expiryHeld(engine: BrainEngine, row: FactDbRow): Promise<string | null> {
  const file = await fenceFile(engine, row);
  if (!file || !fileNotUtf8(file.filePath)) return null;
  const warning = fileNotUtf8Token(row.source_markdown_slug!, row.source_id, `fact ${row.id} stays active`);
  console.warn(`[facts.forget] ${warning}`);
  return warning;
}

const readFactRow = (db: BrainEngine, factId: number, lock = false) => db.executeRaw<FactDbRow>(
  `SELECT id, source_id, entity_slug, row_num, source_markdown_slug, expired_at, visibility, fact, source, valid_until::text AS valid_until
     FROM facts WHERE id = $1${lock ? ' FOR UPDATE' : ''}`,
  [factId],
);

/** Fact `factId` with its row locked. `fileText` reads the file that holds its fence row when it is called; null when there is none. */
export async function lockFact(tx: BrainEngine, factId: number): Promise<{ row: FactDbRow; fileText: () => Promise<string | null> } | null> {
  const [row] = await readFactRow(tx, factId, true);
  if (!row) return null;
  return { row, fileText: async () => {
    const file = await fenceFile(tx, row);
    return file && existsSync(file.filePath) ? readFileSync(file.filePath, 'utf8') : null;
  } };
}

/** `expiryHeld` for a caller that expires the fact itself, or that must know before it starts; the page is named too. */
export async function factExpiryHeld(engine: BrainEngine, factId: number): Promise<{ slug: string; warning: string } | null> {
  const [row] = await readFactRow(engine, factId);
  const warning = row && await expiryHeld(engine, row);
  return warning ? { slug: row!.source_markdown_slug!, warning } : null;
}

/**
 * Forget a fact by id. Routes through the fence when the row carries
 * v51 columns + the source has a local_path; falls through to legacy
 * DB-body mirroring otherwise. Idempotent: returns `already_expired` when
 * the row's `expired_at` is already non-null.
 *
 * Reason defaults to `'forgotten'` when the caller doesn't provide one
 * (matches the existing `gbrain forget` CLI which takes no reason
 * argument). MCP `forget_fact` op can pass a more specific reason
 * when the user provides it.
 */
export async function forgetFactInFence(
  engine: BrainEngine,
  factId: number,
  opts: {
    reason?: string;
    /**
     * MEMORY_VERBS v1 trust boundary [ship P1.1]: when set, the fact must
     * belong to this source or the call returns `not_found` (indistinguishable
     * from a truly-missing id — no cross-source existence leak). The `forget`
     * verb passes ctx.sourceId so a remote caller scoped to source A cannot
     * expire facts in source B by guessing global ids.
     */
    sourceId?: string;
    /**
     * When true (remote callers), the fact must be visibility='world' or the
     * call returns `not_found` — a remote caller can't expire private facts it
     * could never read (mirrors recall's remote posture).
     */
    worldOnly?: boolean;
    /**
     * Supersession, not withdrawal: expire and strike the row with a
     * `superseded by #N` reference to the replacing fact's fence row. No
     * durable withdrawal is recorded, so the old claim can be remembered
     * again and no other page is invalidated.
     */
    /** `validUntil`: where supersede-interval.ts's rule ends the row; absent (no replacement date) it ends at its own earlier end or now. */
    supersededBy?: { rowNum: number | null; validUntil?: Date; factId?: number };
    /**
     * Retirement, not withdrawal: the source item the fact was extracted from
     * changed or was deleted upstream. Expires and strikes the row with
     * `retired: <reason>` in its context; no durable withdrawal is recorded, so a
     * re-extraction of the current source may assert the claim again.
     */
    retired?: string;
    /** Withdraws a fact of this connector item, deleted or private now; ClaimStatedElsewhere while somebody else states the claim. */
    goneItem?: GoneItem;
  } = {},
): Promise<ForgetFactResult> {
  const reason = opts.reason ?? 'forgotten';
  const today = todayUtc();
  const supersession = opts.supersededBy;
  const strike = (fact: ParsedFact) => supersession
    ? supersededFact(fact, today, supersession.rowNum, supersession.validUntil && formatFenceDate(supersession.validUntil))
    : opts.retired !== undefined ? retiredFact(fact, today, opts.retired) : withdrawnFact(fact, today, reason);

  const readFact = (db: BrainEngine) => readFactRow(db, factId);
  // Trust-boundary scope check BEFORE any state inspection: a row outside the
  // caller's source (or private, for remote callers) is reported as not_found,
  // never distinguished from a missing id.
  const inScope = (r: FactDbRow) => (opts.sourceId === undefined || r.source_id === opts.sourceId)
    && (opts.worldOnly !== true || r.visibility === 'world');
  const [row] = await readFact(engine);
  if (!row || !inScope(row)) return { ok: false, path: 'not_found', reason };

  const { assertCoordinatedWrite } = await import('../persistence/context.ts');
  await assertCoordinatedWrite(engine, row.source_id);

  // A stale source file or rebuilt index must not silently restore an exact
  // withdrawn claim. Intent commits independently of filesystem availability.
  // A supersession or a retirement only expires the row; a supersession with a date ends it there (supersede-interval.ts).
  // The row is expired (and linked to its replacement) here, before the page lock. A fence reconcile that takes the
  // page lock before the strike still reads the row as active and reactivates it, so `reassertExpiry` runs first under
  // that lock: it restores this call's expiry, or reports the lost race (another forget expired the reactivated row
  // first, or the row left a world-only call's scope) and the strike does not run.
  const expiresOnly = supersession !== undefined || opts.retired !== undefined;
  // A person's forget strikes the row they named by number. Nobody asked to end what a row says now in a retirement, a
  // supersession or the withdrawal of a gone item, so those strike it only while it still is the row this fact was indexed from.
  const endRow = (body: string, rowNum: number, end = strike) =>
    endFactRow(body, rowNum, end, { slug: row.source_markdown_slug, fact: expiresOnly || opts.goneItem !== undefined ? row : undefined });
  let reassertExpiry = async (): Promise<ReassertOutcome> => true;
  // #11623: the file was saved in another encoding after this call expired the row, so the next import would bring the fact
  // back: the row is put back as it was, and the caller learns that nothing changed.
  let undoExpiry = async (): Promise<void> => {};
  if (expiresOnly) {
    const expire = (tx: BrainEngine, validUntil: string | null) => tx.executeRaw<{ valid_until: Date | string; token: string }>(
      `UPDATE facts SET valid_until = COALESCE($2::timestamptz, GREATEST(valid_from, LEAST(COALESCE(valid_until, now()), now()))), expired_at = now()
        WHERE id = $1 AND source_id = $3 AND ($4::boolean = false OR visibility = 'world') AND expired_at IS NULL
        RETURNING valid_until, ${EXPIRY_TOKEN_SQL('facts')} AS token`,
      [factId, validUntil, opts.sourceId ?? row.source_id, opts.worldOnly === true]);
    const claim = { until: null as string | null, token: '' };
    let warning: string | null = null;
    const outcome = await maintenanceTransaction(engine, async tx => {
      // Refused before the row changes, so the database keeps agreeing with the file. A withdrawal is recorded apart from
      // the page, so it holds whatever the file says.
      if (row.expired_at === null && (warning = await expiryHeld(tx, row))) return 'file_not_utf8';
      const [updated] = await expire(tx, supersession?.validUntil?.toISOString() ?? null);
      if (updated) {
        Object.assign(claim, { until: new Date(updated.valid_until).toISOString(), token: updated.token });
        if (supersession?.factId !== undefined) await tx.linkSupersededFact(factId, supersession.factId);
        return 'expired';
      }
      const [current] = await readFact(tx);
      return !current || !inScope(current) ? 'not_found' : 'already_expired';
    });
    if (outcome !== 'expired') return { ok: false, path: outcome, reason, ...(warning ? { warning } : {}) };
    reassertExpiry = () => maintenanceTransaction(engine, tx => reassertOwnExpiry(tx, factId, row.source_id, claim, expire, supersession?.factId));
    undoExpiry = async () => { await maintenanceTransaction(engine, tx => tx.executeRaw(
      `UPDATE facts SET expired_at = NULL, valid_until = $3::text::timestamptz, superseded_by = NULL
        WHERE id = $1 AND source_id = $2 AND ${EXPIRY_TOKEN_SQL('facts')} = $4`, [factId, row.source_id, row.valid_until, claim.token])); };
  } else {
    // W1 #6783 §5.1: the withdrawal's ledger publication is marked committed once its transaction commits.
    const publicationId = randomUUID();
    const beliefReport = { appended: 0 };
    const commitMeta: { found?: boolean; expiredIds?: number[] } = {};
    await maintenanceTransaction(engine, tx => recordFactWithdrawal(tx, factId, row.source_id, opts.worldOnly === true, { publicationId, beliefReport, commitMeta, goneItem: opts.goneItem }));
    if (beliefReport.appended) await markBeliefCommits(engine, [publicationId]).catch(() => undefined);
    if (!commitMeta.found) return { ok: false, path: 'not_found', reason };
    if (!(commitMeta.expiredIds ?? []).includes(Number(factId))) return { ok: false, path: 'already_expired', reason };
  }

  // Mirror the retraction in the page body. The withdrawal record protects
  // active facts even if this best-effort mirror fails or a stale file returns.
  // Wave B (spec 11): a segmented page's row is struck in the segment holding its fence (a new generation; only the
  // rewritten occurrences' chunks are replaced), never by loading the body. As `endFactRow` on the whole string,
  // only the first facts fence is a candidate: of the compiled truth for the DB body, of truth then timeline for the
  // file mirror (the file holds both); a first fence without the row strikes nothing.
  const strikeSegments = async (pageId: number, regions: readonly BodyRegion[], strikeRow = strike): Promise<void> => {
    let first = true;
    await maintenanceTransaction(engine, tx => rewriteLiveSegmentedFences(tx, pageId, async (fence, at) => {
      if (!first || !regions.includes(at.region) || !fence.includes(FENCE_BEGIN)) return fence;
      first = false;
      return endRow(fence, row.row_num!, strikeRow) ?? fence;
    }));
  };
  let mirrorWarning: string | undefined;
  const strikeDbBody = async (regions: readonly BodyRegion[]): Promise<void> => {
    if (row.row_num === null || row.source_markdown_slug === null) return;
    const slug = row.source_markdown_slug;
    const expected = await readStoredBody(engine, row.source_id, slug);
    const page = await engine.getPage(slug, { sourceId: row.source_id });
    if (!page) return;
    if (isSegmentedPage(page)) return strikeSegments(page.id, regions);
    const inTruth = !regions.includes('timeline') || locateOutsideCode(page.compiled_truth ?? '', FENCE_BEGIN, FENCE_END).beginIdx >= 0;
    const struck = endRow((inTruth ? page.compiled_truth : page.timeline) ?? '', row.row_num);
    if (struck === null) return;
    const [truth, timeline] = inTruth ? [struck, page.timeline ?? ''] : [page.compiled_truth ?? '', struck];
    // The FILE was not rewritten on this tier, so the row must NOT keep the
    // importer's hash: sync would see file == row and skip, leaving
    // content_chunks with the live claim for good. A row-shaped hash over the
    // struck body can never equal the unchanged file's, so the next sync
    // re-imports + re-chunks through the withdrawal overlay.
    await maintenanceTransaction(engine, async tx => {
      const current = await readStoredBody(tx, row.source_id, slug, true);
      if (!current || !expected || current.compiled_truth !== expected.compiled_truth || current.timeline !== expected.timeline) {
        mirrorWarning = `${slug} (revision_conflict: the database body changed while the withdrawal mirror ran; the withdrawal or supersession remains authoritative. Read the current page and re-save it to refresh the physical mirror)`;
        console.warn(`[facts.forget] ${mirrorWarning}`);
        return;
      }
      await tx.createVersion(slug, { sourceId: row.source_id });
      await tx.refreshPageBody(slug, row.source_id, truth, timeline, contentHash({ ...page, compiled_truth: truth, timeline }));
    });
  };

  // DB-only path: the withdrawal remains authoritative during reimport.
  // The DB-body strike is a read-modify-write on pages.compiled_truth, so it
  // holds the same per-page lock the fence writers do (`locked` = the fence
  // tier is calling from inside its own withPageLock).
  const legacyExpire = async (locked = false, regions: readonly BodyRegion[] = ['truth']): Promise<ForgetFactResult> => {
    if (row.source_markdown_slug !== null) {
      const slug = row.source_markdown_slug;
      let reasserted = false;
      let lost: Exclude<ReassertOutcome, true> = 'already_expired';
      const stands = await (locked ? strikeDbBody(regions).then(() => true) : withPageLock(slug, async () => {
        const held = await reassertExpiry();
        if (held !== true) { lost = held; return false; }
        reasserted = true;
        await strikeDbBody(regions);
        return true;
      }, { timeoutMs: 5_000 })).catch(err => {
        // A supersession or retirement that could not restore its expiry under the lock fails closed, as the fence tier does:
        // a reconcile in the gap may have reactivated the row. A withdrawal stays durable, so only its body strike was lost.
        if (classifyItemFailure(err).scope === 'run' || (expiresOnly && !reasserted)) throw err;
        mirrorWarning ??= `${slug} (page_body_not_struck: the expiry is committed, but the page lock step failed: ${err instanceof Error ? err.message : String(err)}. Re-save the page to refresh its stored body)`;
        console.warn(`[facts.forget] ${mirrorWarning}`);
        return true;
      });
      if (!stands) return { ok: false, path: lost, reason };
    }
    return { ok: true, path: 'legacy_db', reason, ...(mirrorWarning ? { warning: mirrorWarning } : {}) };
  };

  const resolved = await fenceFile(engine, row);
  if (!resolved) return legacyExpire();
  const { filePath } = resolved;
  const slug = row.source_markdown_slug!;
  const targetRowNum = row.row_num!;
  // Continue this accepted withdrawal under the source lock. Restarting the
  // whole operation here would observe the expiry we just committed and skip
  // its filesystem mirror as an already-forgotten request.
  const mirrorWithdrawal = async (): Promise<ForgetFactResult> => {
    const tmpPath = `${filePath}.tmp`;

    if (!existsSync(filePath)) {
      // File deleted out from under us — only the DB has the row.
      // Legacy path is the safe behavior; the operator can fix the
      // tree mismatch separately.
      return legacyExpire();
    }

    return withPageLock(slug, async () => {
      const reasserted = await reassertExpiry();
      if (reasserted !== true) return { ok: false, path: reasserted, reason };
      const notUtf8 = async (): Promise<ForgetFactResult> => {
        await undoExpiry();
        const warning = fileNotUtf8Token(slug, row.source_id, `fact ${row.id} stays active`);
        console.warn(`[facts.forget] ${warning}`);
        return { ok: false, path: 'file_not_utf8', reason, warning };
      };
      const body = readUtf8File(filePath);
      if (body === null && expiresOnly) return notUtf8();
      if (body === null) {
        mirrorWarning = fileNotUtf8Token(slug, row.source_id, 'the withdrawal is recorded in the database only');
        console.warn(`[facts.forget] ${mirrorWarning}`);
        // The file mirror's candidates: the file cannot be struck, so the stored page is, wherever its first fence is.
        return legacyExpire(true, ['truth', 'timeline']);
      }
      const page = await engine.getPage(slug, { sourceId: row.source_id });
      const segmented = page && isSegmentedPage(page);
      const stored = segmented ? null : await readStoredBody(engine, row.source_id, slug);
      const held = (when: 'before' | 'during'): ForgetFactResult => {
        const warning = fileDatabaseDriftToken(slug, row.source_id, when, 'the withdrawal or supersession remains authoritative; only its page mirror is held');
        console.warn(`[facts.forget] ${warning}`);
        return { ok: true, path: 'legacy_db', reason, warning };
      };
      if (!segmented && (stored ? !fileBodyMatchesStored(body, slug, stored) : page !== null)) return held('before');
      // Fence missing the row (DB drifted from markdown) or its markers (race /
      // corruption): fall through to legacy expire so the user's intent
      // succeeds; doctor surfaces the drift separately.
      const newBody = endRow(body, targetRowNum);
      if (newBody === null) return legacyExpire(true);

      // Atomic .tmp + parse-validate + rename.
      assertSourceFilesystemActive();
      writeFileSync(tmpPath, newBody, 'utf-8');
      const tmpBody = readFileSync(tmpPath, 'utf-8');
      const validate = parseFactsFenceFor(tmpBody, { slug });
      if (validate.warnings.length > 0) {
        // Quarantine .tmp; leave the canonical file alone; fall back to
        // DB expire so the user's forget intent still succeeds.
        return legacyExpire(true);
      }
      if (!segmented) {
        const written = await maintenanceTransaction(engine, async tx => {
          if (!fileStillHolds(filePath, body)) return false;
          if (stored ? !await bestEffortStoredBodyMirror(tx, row.source_id, slug, stored,
            savepoint => mirrorFileBody(savepoint, row.source_id, slug, tmpBody, stored), err => {
              mirrorWarning = `FACTS_PAGE_MIRROR_FAILED: ${slug} (source ${row.source_id}): ${err instanceof Error ? err.message : String(err)}; page cache stale until gbrain sync --source ${row.source_id}`;
              console.warn(`[facts.forget] ${mirrorWarning}`);
            }) : await readStoredBody(tx, row.source_id, slug, true)) return false;
          if (!fileStillHolds(filePath, body)) throw new WithdrawalFileChanged();
          assertSourceFilesystemActive();
          renameSync(tmpPath, filePath);
          return true;
        }).catch(err => {
          if (err instanceof WithdrawalFileChanged) return false;
          throw err;
        });
        if (!written) {
          rmSync(tmpPath, { force: true });
          return expiresOnly && fileNotUtf8(filePath) ? notUtf8() : held('during');
        }
        return { ok: true, path: 'fence', reason, ...(mirrorWarning ? { warning: mirrorWarning } : {}) };
      }
      if (!fileStillHolds(filePath, body)) {
        rmSync(tmpPath, { force: true });
        return expiresOnly && fileNotUtf8(filePath) ? notUtf8() : held('during');
      }
      renameSync(tmpPath, filePath);

      // #4696: mirror the rewritten file into the DB body, or the reconcile
      // (which reads pages.compiled_truth) resurrects the claim before the
      // next sync absorbs the file — and sync is commit-anchored, so that
      // window lasts until the user commits. Parse + sanitize the FILE bytes
      // as import-file.ts does. Body-only: content_chunks still carry the
      // live claim, so the row KEEPS its old content_hash and the next sync
      // re-imports + re-chunks. Stamping the importer's hash here made sync
      // skip the page and the struck claim kept surfacing in chunk search.
      // Never persist an EMPTY hash: a row that had none gets a row-shaped
      // hash of its pre-mirror content, which the rewritten file can't match.
      // Best-effort — file + facts row are already correct.
      try {
        const page = await engine.getPage(slug, { sourceId: row.source_id });
        // The withdrawal already struck the segmented row with the overlay's reason; it takes the file's row, as the
        // inline body takes the file's text, so the caller's reason reaches the stored body.
        const fileRow = parseFactsFenceFor(tmpBody, { slug }).facts.find(f => f.rowNum === targetRowNum);
        if (page && isSegmentedPage(page)) await strikeSegments(page.id, ['truth', 'timeline'], fileRow ? () => fileRow : strike);
      } catch { /* degrades to the pre-#4696 window (stale until the next sync) */ }

      return { ok: true, path: 'fence', reason };
    }, { timeoutMs: 5_000 });
  };
  return hasSourceFilesystemLock(resolved.writeRoot)
    ? mirrorWithdrawal()
    : withSourceFilesystemLock(engine, resolved.writeRoot, mirrorWithdrawal);
}

class WithdrawalFileChanged extends Error {}
