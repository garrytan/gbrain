/**
 * v0.32 — Per-source last-run cursor for `gbrain recall --since-last-run`.
 *
 * Two cursor variants per source (Codex round 2 #8):
 *   'briefing' → $GBRAIN_HOME/.gbrain/recall-cursors/<source>[.<conn>].json (via configDir())
 *   'watch'    → $GBRAIN_HOME/.gbrain/recall-cursors/<source>[.<conn>].watch.json (via configDir())
 *
 * Local brains omit `<conn>` (`<source>.json`). Remote thin-client brains include
 * a 16-hex SHA-256 fingerprint of `mcp_url|oauth_client_id` so principal/host
 * switches isolate cursors while same-principal secret rotation preserves them.
 * When `harness-connection.json` records `replaced_at` after a principal switch,
 * non-paged cursor writes whose `tStart` precedes `replaced_at` are fenced so an
 * in-flight recall against the old host cannot seed the replacement principal.
 *
 * Standalone `--since-last-run` reads + writes the briefing cursor. `--watch`
 * ticks write only the watch cursor. Operator who quits a watch session does
 * not lose their briefing position.
 *
 * Atomic write: unique tmp filename per call (Codex round 1 #7), rename(2)
 * into place. Failure is non-fatal (stderr warn + return). Read failures
 * (missing / corrupt JSON / future-shifted timestamp) return null; caller
 * falls back to the documented 24h default.
 *
 * #6945: the record stays schema_version 1. After a full --limit window it
 * also carries after_created_at/after_id, the keyset of the newest fact shown,
 * and last_run_iso holds that fact's created_at. Files without the keyset
 * (all older ones) read as an inclusive wall-clock cursor; an older gbrain
 * reading a keyset file uses last_run_iso. Either way the worst case is a
 * repeat, never a skipped fact.
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { gbrainPath } from './config.ts';
import { assertNoSymlinks } from './agent-install/state.ts';
import type { SavedPoint } from './facts/saved-page.ts';

export type CursorVariant = 'briefing' | 'watch';

interface CursorRecord {
  schema_version: 1;
  last_run_iso: string;
  /** Written only after a full --limit window: the keyset of the newest delivered row (#6945). */
  after_created_at?: string;
  after_id?: number;
  /** True when written by an explicitly pinned single-source recall (--source / GBRAIN_SOURCE). */
  pinned?: true;
}

/** The `(created_at, id)` of a delivered fact, created_at at column (microsecond) precision. */
export type RecallResumePoint = SavedPoint;

/**
 * Where `--since-last-run` picks up: `since` (inclusive wall clock) and, when
 * the last run filled its window, `resumeAfter`, the row to page strictly past.
 */
export interface RecallCursor {
  since: Date;
  resumeAfter: RecallResumePoint | null;
}

const CURSOR_DIR_SEGMENT = 'recall-cursors';

export function activeRemoteConnectionKey(): string | null {
  const cfgPath = gbrainPath('config.json');
  if (!existsSync(cfgPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf8')) as {
      remote_mcp?: { mcp_url?: unknown; oauth_client_id?: unknown };
    };
    const remote = parsed?.remote_mcp;
    if (typeof remote?.mcp_url !== 'string' || typeof remote?.oauth_client_id !== 'string') return null;
    if (!remote.mcp_url || !remote.oauth_client_id) return null;
    return createHash('sha256')
      .update(`${remote.mcp_url}|${remote.oauth_client_id}`)
      .digest('hex')
      .slice(0, 16);
  } catch { // silent-read-ok: uninitialized or non-JSON config falls back to unscoped local cursor path
    return null;
  }
}

function activeConnectionReplacedAtMs(): number | null {
  const receiptPath = gbrainPath('harness-connection.json');
  if (!existsSync(receiptPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(receiptPath, 'utf8')) as { replaced_at?: unknown };
    if (typeof parsed?.replaced_at !== 'string') return null;
    const ms = Date.parse(parsed.replaced_at);
    return Number.isFinite(ms) ? ms : null;
  } catch { // silent-read-ok: missing or unreadable harness receipt has no replacement fence timestamp
    return null;
  }
}

function cursorPath(sourceId: string, variant: CursorVariant, connKey?: string | null): string {
  const key = connKey === undefined ? activeRemoteConnectionKey() : connKey;
  const stem = key ? `${sourceId}.${key}` : sourceId;
  const basename = variant === 'watch' ? `${stem}.watch.json` : `${stem}.json`;
  return gbrainPath(CURSOR_DIR_SEGMENT, basename);
}

/**
 * Read the cursor for a (source, variant). Returns null on:
 *  - missing file (first run)
 *  - corrupt JSON / unexpected shape
 *  - timestamp parses but lands in the future (clock-skew sanity check). A paged position is a stored fact's save time
 *    on the brain host's clock, so it may be up to an hour ahead of this one
 * Each null-return path emits a stderr warn (except missing-file, which is
 * the normal first-run case).
 */
function existingCursorReadPath(sourceId: string, variant: CursorVariant): string | null {
  const connKey = activeRemoteConnectionKey();
  const primary = cursorPath(sourceId, variant, connKey);
  if (existsSync(primary)) return primary;
  // Upgrade continuity: before any principal --replace (replaced_at absent),
  // read a pre-upgrade unscoped <source>[.watch].json checkpoint once so
  // remote thin-clients never drop saved recall history on upgrade.
  if (connKey && activeConnectionReplacedAtMs() === null) {
    const legacy = cursorPath(sourceId, variant, null);
    if (existsSync(legacy)) return legacy;
  }
  return null;
}

export function readCursor(sourceId: string, variant: CursorVariant = 'briefing'): Date | null {
  const path = existingCursorReadPath(sourceId, variant);
  if (!path) return null;
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    process.stderr.write(`[recall] cursor unreadable at ${path}: ${(e as Error).message}\n`);
    return null;
  }
  let rec: CursorRecord;
  try {
    rec = JSON.parse(raw) as CursorRecord;
  } catch {
    process.stderr.write(`[recall] cursor JSON corrupt at ${path}; falling back to default window\n`);
    return null;
  }
  if (!rec || typeof rec !== 'object' || rec.schema_version !== 1 || typeof rec.last_run_iso !== 'string') {
    process.stderr.write(`[recall] cursor shape unexpected at ${path}; falling back to default window\n`);
    return null;
  }
  const ms = Date.parse(rec.last_run_iso);
  if (!Number.isFinite(ms)) {
    process.stderr.write(`[recall] cursor timestamp unparseable at ${path}; falling back to default window\n`);
    return null;
  }
  if (ms > Date.now() + (pagedPoint(rec, ms) ? MAX_HOST_CLOCK_LEAD_MS : 60_000)) {
    process.stderr.write(`[recall] cursor timestamp is in the future at ${path}; falling back to default window\n`);
    return null;
  }
  return new Date(ms);
}

/**
 * readCursor plus the stored keyset; null exactly when readCursor is null.
 * The keyset counts only when it is well formed and names the same
 * millisecond as the validated last_run_iso (writePagedCursor writes both
 * from one row). Anything else drops it, leaving the inclusive wall-clock
 * cursor, which can re-deliver rows but never skip them.
 */
export function readRecallCursor(sourceId: string, variant: CursorVariant = 'briefing'): RecallCursor | null {
  const since = readCursor(sourceId, variant);
  if (!since) return null;
  const path = existingCursorReadPath(sourceId, variant);
  if (!path) return { since, resumeAfter: null };
  let rec: Partial<CursorRecord>;
  try {
    rec = JSON.parse(readFileSync(path, 'utf8')) as Partial<CursorRecord>;
  } catch {
    return { since, resumeAfter: null };
  }
  return { since, resumeAfter: pagedPoint(rec, since.getTime()) };
}

/** How far a paged position, a save time on the brain host's clock, may be ahead of this machine's. */
export const MAX_HOST_CLOCK_LEAD_MS = 3_600_000;

/** The record's keyset when it is well formed and names the millisecond of its last_run_iso, else null. */
function pagedPoint(rec: Partial<CursorRecord>, lastRunMs: number): RecallResumePoint | null {
  const { after_created_at: createdAt, after_id: id } = rec;
  const trusted = typeof createdAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(createdAt)
    && Date.parse(createdAt) === lastRunMs && Number.isSafeInteger(id) && id! >= 0;
  return trusted ? { createdAt, id: id! } : null;
}

/**
 * Write the cursor for a (source, variant). Atomic via mkdirSync(recursive)
 * + write-to-tmp + rename(2). Tmp filename includes pid + random suffix so
 * concurrent processes don't clobber each other's tmp files (Codex round 1
 * #7 regression guard).
 *
 * Failure is non-fatal: stderr warn and return. The cursor advance is a
 * best-effort durability hint, not a correctness invariant.
 */
/**
 * Upgrade-continuity helper (#12126): read a legacy unscoped cursor ONLY when
 * it was NOT written by an explicitly pinned single-source run (`pinned: true`).
 */
export function readUnpinnedRecallCursor(sourceId: string, variant: CursorVariant = 'briefing'): RecallCursor | null {
  const path = existingCursorReadPath(sourceId, variant);
  if (!path) return null;
  let rec: Partial<CursorRecord>;
  try {
    rec = JSON.parse(readFileSync(path, 'utf8')) as Partial<CursorRecord>;
  } catch { // silent-read-ok: delegate unreadable or corrupt legacy cursor to readRecallCursor for canonical stderr warning
    return readRecallCursor(sourceId, variant);
  }
  if (rec?.pinned === true) return null;
  return readRecallCursor(sourceId, variant);
}

export function writeCursor(
  sourceId: string,
  t: Date,
  variant: CursorVariant = 'briefing',
  opts?: CursorWriteOpts,
): void {
  writeRecord(sourceId, variant, {
    schema_version: 1,
    last_run_iso: t.toISOString(),
    ...(opts?.pinned ? { pinned: true as const } : {}),
  }, opts?.startedAt ?? t);
}

/**
 * Record a full --limit window: the next run pages strictly after
 * `resumeAfter`. last_run_iso is that row's created_at (to the millisecond),
 * so a reader that ignores the keyset only re-delivers from there.
 */
export function writePagedCursor(
  sourceId: string,
  variant: CursorVariant,
  resumeAfter: RecallResumePoint,
  opts?: CursorWriteOpts,
): void {
  writeRecord(sourceId, variant, {
    schema_version: 1,
    last_run_iso: new Date(Date.parse(resumeAfter.createdAt)).toISOString(),
    after_created_at: resumeAfter.createdAt,
    after_id: resumeAfter.id,
    ...(opts?.pinned ? { pinned: true as const } : {}),
  }, opts?.startedAt ?? null);
}

interface CursorWriteOpts {
  pinned?: boolean;
  /** When the writing run started, on this machine's clock: a run from before the connection was replaced writes nothing. */
  startedAt?: Date;
}

function writeRecord(sourceId: string, variant: CursorVariant, rec: CursorRecord, startedAt: Date | null): void {
  const connKey = activeRemoteConnectionKey();
  if (connKey && startedAt) {
    const replacedAtMs = activeConnectionReplacedAtMs();
    if (replacedAtMs !== null && startedAt.getTime() < replacedAtMs) {
      process.stderr.write('[recall] active remote connection changed mid-run; skipping stale cursor write\n');
      return;
    }
  }
  const path = cursorPath(sourceId, variant, connKey);
  const dir = dirname(path);
  try {
    mkdirSync(dir, { recursive: true });
  } catch (e) {
    process.stderr.write(`[recall] cursor mkdir failed at ${dir}: ${(e as Error).message}\n`);
    return;
  }
  const suffix = `${process.pid}.${randomBytes(6).toString('hex')}`;
  const tmp = `${path}.tmp.${suffix}`;
  try {
    writeFileSync(tmp, JSON.stringify(rec) + '\n', { mode: 0o600 });
  } catch (e) {
    process.stderr.write(`[recall] cursor write failed at ${tmp}: ${(e as Error).message}\n`);
    return;
  }
  try {
    renameSync(tmp, path);
  } catch (e) {
    process.stderr.write(`[recall] cursor rename failed at ${path}: ${(e as Error).message}\n`);
    // Best-effort cleanup of the orphaned tmp file.
    try { unlinkSync(tmp); } catch { // silent-read-ok: best-effort orphan tmp cleanup after rename failure
    }
  }
}

/**
 * Preflight check on `<gbrainStateDir>/recall-cursors` before any live
 * replacement mutation: rejects symlinks anywhere along the directory or its
 * cursor files so cleanup cannot fail mid-transaction.
 */
export function preflightRecallCursorsAt(gbrainStateDir: string): void {
  const dir = join(gbrainStateDir, CURSOR_DIR_SEGMENT);
  assertNoSymlinks(dir);
  if (!existsSync(dir)) return;
  const dirStat = lstatSync(dir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error('configuration_conflict: recall-cursors path is not a regular directory');
  }
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json') && !name.includes('.json.tmp.')) continue;
    assertNoSymlinks(join(dir, name));
  }
}

/**
 * Clear stored recall cursor files inside a managed `.gbrain` state directory.
 * Used on principal/host replacement (`gbrain connect --replace`) so a previous
 * host's timestamps never silently skip records on the new host. Confines to
 * regular cursor files under `<gbrainStateDir>/recall-cursors` without
 * following symlinks.
 */
export function clearRecallCursorsAt(gbrainStateDir: string): number {
  const dir = join(gbrainStateDir, CURSOR_DIR_SEGMENT);
  assertNoSymlinks(dir);
  if (!existsSync(dir)) return 0;
  const dirStat = lstatSync(dir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return 0;
  let cleared = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json') && !name.includes('.json.tmp.')) continue;
    const target = join(dir, name);
    assertNoSymlinks(target);
    const stat = lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    unlinkSync(target);
    cleared += 1;
  }
  return cleared;
}

/**
 * Test-only export. Returns the full cursor path for a (source, variant).
 * Exposed so tests can poke at the file directly to seed corrupt / stale states.
 */
export function _cursorPathForTests(sourceId: string, variant: CursorVariant = 'briefing'): string {
  return cursorPath(sourceId, variant);
}
