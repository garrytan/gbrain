/**
 * pglite-leftovers-check — detect PGLite stores remaining when config.json
 * selects Postgres (#3856, #12630).
 *
 * Fail-closed deletion posture (#12630):
 * A bare `brain.pglite/` directory beside `engine: "postgres"` in config.json
 * is NOT proof that the brain moved to Postgres — `gbrain config set database_url`,
 * `gbrain init --url`, and manual edits to config.json all flip config.json
 * without copying any pages, leaving `brain.pglite/` as the user's ONLY copy.
 *
 * Deletion advice (`rm -rf`) is therefore gated on POSITIVE PROOF of migration:
 *   1. Engine graduation's retained copy (`<path>.graduated-<run_id>`) backed
 *      by a valid regular-file graduation tombstone at `<path>` whose `runId`
 *      and `movedTo` match that directory.
 *   2. An explicit, non-symlink, non-stale legacy migration receipt
 *      (`.gbrain-legacy-migrated.json`) written inside the migrated PGLite
 *      store when the legacy copier completed cleanly.
 *
 * Without positive proof, this check emits a truthful warning with
 * `migration_proven: false` and NO `rm -rf` command; callers surface
 * `fix_unavailable_reason: 'operator_judgement'`.
 *
 * Pure assessment helpers (filesystem-only, no network, no shelling out). The
 * caller supplies the engine kind from DURABLE file config (never env-overridden
 * `DATABASE_URL`). Skips whenever `migrate-manifest.json` exists or a
 * graduation run is in flight (#3194).
 */
import { existsSync, lstatSync, opendirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { BrainFolderReplacedError } from './pglite-lifecycle.ts';
import { releaseLock, type LockHandle } from './pglite-lock.ts';
import { shellQuote } from './shell-quote.ts';

export interface PgliteLeftoverDir {
  path: string;
  /** Bytes summed over a bounded, symlink-free walk — a floor when size_incomplete. */
  approx_bytes: number;
  /** True when the walk hit its budget OR any entry was unreadable — approx_bytes is then a floor. */
  size_incomplete: boolean;
  /** The directory inode's own mtime (ISO) — labeled as such in the message: file
   *  contents can change without touching the parent dir's mtime. */
  dir_mtime: string | null;
}

export interface PgliteLeftoversAssessment {
  status: 'ok' | 'warn' | 'skip';
  message: string;
  leftovers: PgliteLeftoverDir[];
  /** Engine graduation's tombstone-verified retained source copies (`<path>.graduated-<run_id>`). */
  retained?: PgliteLeftoverDir[];
  /** True only when positive proof (graduation tombstone or fresh legacy migration receipt) confirms data moved. */
  migration_proven?: boolean;
}

/** Engine graduation's retained copy of a moved brain: `<data dir>.graduated-<run_id>`. */
export const GRADUATED_COPY_RE = /\.graduated-[A-Za-z0-9_-]+$/;
const GRADUATED_PATH_CAPTURE_RE = /^(.+)\.graduated-([A-Za-z0-9_-]+)$/;

/** What graduation's manifest tells this check (file read by the caller). */
export interface GraduationLeftoverContext {
  /** The manifest state is non-terminal: a move is in flight or interrupted. */
  inFlight: boolean;
  /** The retained copy path the manifest records (it can live outside the gbrain home). */
  retainedPath?: string;
}

/**
 * Bound on how many directory entries the size walk visits across the WHOLE
 * assessment (all leftover dirs share one budget). A PGLite store is a modest
 * number of large files, so real stores finish well under this; the cap exists
 * so a pathological tree cannot stall doctor's synchronous path.
 */
export const SIZE_WALK_MAX_ENTRIES = 20_000;

/** The resume manifest `gbrain migrate` writes at the gbrain home root; it
 *  survives an interrupted run and is cleared only on clean completion. */
export const MIGRATE_MANIFEST_NAME = 'migrate-manifest.json';

/** Explicit receipt written inside a PGLite store after a clean legacy PGLite -> Postgres copy. */
export const LEGACY_MIGRATION_RECEIPT_NAME = '.gbrain-legacy-migrated.json';

/** Grace window for post-copy PGLite shutdown checkpoint (pg_control flush) after writing the receipt. */
const LEGACY_RECEIPT_MTIME_TOLERANCE_MS = 5_000;

export interface LegacyMigrationReceipt {
  version: 1;
  kind: 'legacy_pglite_to_postgres';
  migrated_at: string;
  source_path: string;
}

function canonicalPath(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch { // silent-read-ok: path may not exist yet or parent may need resolution
    const parent = dirname(abs);
    if (parent === abs) return abs;
    try {
      return join(realpathSync(parent), basename(abs));
    } catch { // silent-read-ok: unresolvable parent keeps resolved literal path
      return abs;
    }
  }
}

/**
 * Write an explicit legacy PGLite -> Postgres migration receipt inside `dataDir`.
 * Best-effort: returns true on success, false if `dataDir` is missing, a symlink, or unwritable.
 */
/** Write the legacy migration receipt only on a PGLite -> Postgres move (exhaustive over SQL engine kinds). */
export function maybeWriteLegacyMigrationReceipt(
  sourceKind: 'pglite' | 'postgres',
  targetKind: 'pglite' | 'postgres',
  dataDir: string,
): void {
  switch (sourceKind) {
    case 'pglite':
      switch (targetKind) {
        case 'postgres': writeLegacyMigrationReceipt(dataDir); return;
        case 'pglite': return;
        default: { const unreachable: never = targetKind; return unreachable; }
      }
    case 'postgres': return;
    default: { const unreachable: never = sourceKind; return unreachable; }
  }
}

function normalizeNonSymlinkDir(dir: string): string | null {
  if (typeof dir !== 'string' || dir.trim().length === 0) return null;
  const normalized = resolve(dir);
  const st = lstatSync(normalized);
  return st.isDirectory() && !st.isSymbolicLink() ? normalized : null;
}

/**
 * Close a legacy PGLite source engine while retaining its kernel lock (when supported)
 * and stamp `.gbrain-legacy-migrated.json` before releasing the lock so no concurrent
 * writer can mutate `brain.pglite` between shutdown checkpoint and receipt timestamp.
 */
export async function stampLegacyMigrationReceiptAfterClose(
  sourceEngine: { disconnect(): Promise<void>; closeRetainingLock?: () => Promise<LockHandle> },
  sourceKind: 'pglite' | 'postgres',
  targetEngine: 'pglite' | 'postgres',
  dataDir: string,
): Promise<void> {
  if (sourceKind !== 'pglite' || targetEngine !== 'postgres') return;
  try {
    if (typeof sourceEngine.closeRetainingLock === 'function') {
      let lock: LockHandle | null = null;
      try {
        lock = await sourceEngine.closeRetainingLock();
      } catch (error) { // silent-read-ok: unlocked/in-memory PGLite engines fall back to ordinary disconnect
        if (error instanceof BrainFolderReplacedError) throw error;
        await sourceEngine.disconnect();
        maybeWriteLegacyMigrationReceipt(sourceKind, targetEngine, dataDir);
        return;
      }
      try {
        maybeWriteLegacyMigrationReceipt(sourceKind, targetEngine, dataDir);
      } finally {
        await releaseLock(lock);
      }
      return;
    }
    await sourceEngine.disconnect();
    maybeWriteLegacyMigrationReceipt(sourceKind, targetEngine, dataDir);
  } catch (e) {
    console.warn(`  WARN legacy migration receipt could not be stamped: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export function writeLegacyMigrationReceipt(dataDir: string, now: Date = new Date()): boolean {
  try {
    const normalizedDir = normalizeNonSymlinkDir(dataDir);
    if (!normalizedDir) return false;
    const receipt: LegacyMigrationReceipt = {
      version: 1,
      kind: 'legacy_pglite_to_postgres',
      migrated_at: now.toISOString(),
      source_path: canonicalPath(normalizedDir),
    };
    const dest = join(normalizedDir, LEGACY_MIGRATION_RECEIPT_NAME);
    const tmp = `${dest}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
    writeFileSync(tmp, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
    try {
      renameSync(tmp, dest);
    } catch { // silent-read-ok: clean up temp file on rename failure and fail closed
      rmSync(tmp, { force: true });
      return false;
    }
    return true;
  } catch { // silent-read-ok: receipt write is best-effort and never breaks a completed migration
    return false;
  }
}

/** Read and validate a legacy migration receipt inside `storeDir`. Fails closed on symlinks or corrupt JSON. */
export function readLegacyMigrationReceipt(storeDir: string): { receipt: LegacyMigrationReceipt; mtimeMs: number } | null {
  try {
    const normalizedDir = normalizeNonSymlinkDir(storeDir);
    if (!normalizedDir) return null;
    const receiptPath = join(normalizedDir, LEGACY_MIGRATION_RECEIPT_NAME);
    const st = lstatSync(receiptPath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const parsed = JSON.parse(readFileSync(receiptPath, 'utf8')) as Partial<LegacyMigrationReceipt>;
    if (
      parsed.version !== 1 ||
      parsed.kind !== 'legacy_pglite_to_postgres' ||
      typeof parsed.migrated_at !== 'string' ||
      !Number.isFinite(Date.parse(parsed.migrated_at)) ||
      typeof parsed.source_path !== 'string' ||
      parsed.source_path.length === 0
    ) {
      return null;
    }
    if (canonicalPath(parsed.source_path) !== canonicalPath(normalizedDir)) return null;
    return { receipt: parsed as LegacyMigrationReceipt, mtimeMs: st.mtimeMs };
  } catch { // silent-read-ok: missing or malformed receipt means no positive migration proof
    return null;
  }
}

/**
 * True ONLY when a valid, non-symlink regular-file graduation tombstone sits at
 * the original `<dataDir>` path and proves it moved to `retainedDir`.
 */
export function hasValidGraduationTombstone(retainedDir: string): boolean {
  const match = GRADUATED_PATH_CAPTURE_RE.exec(retainedDir);
  if (!match) return false;
  const sourcePath = match[1]!;
  const runId = match[2]!;
  try {
    const st = lstatSync(sourcePath);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    const parsed = JSON.parse(readFileSync(sourcePath, 'utf8')) as { kind?: unknown; runId?: unknown; movedTo?: unknown };
    if (parsed.kind !== 'gbrain-engine-graduated' || parsed.runId !== runId || typeof parsed.movedTo !== 'string') {
      return false;
    }
    return canonicalPath(parsed.movedTo) === canonicalPath(retainedDir);
  } catch { // silent-read-ok: missing or corrupt tombstone fails closed
    return false;
  }
}

/** True only for the one directory the engines themselves create: `brain.pglite`. */
export function isMigrationLeftoverName(name: string): boolean {
  return name === 'brain.pglite';
}

interface SizeWalkResult {
  bytes: number;
  incomplete: boolean;
  maxNonReceiptFileMtimeMs: number | null;
}

/** Iterative, symlink-free size walk. Shares `budget` across calls; flags
 *  incompleteness on budget exhaustion AND on any unreadable entry (an
 *  unreadable multi-GB store must never be reported as exactly 0 B). */
function walkSize(root: string, budget: { entries: number }): SizeWalkResult {
  let bytes = 0;
  let incomplete = false;
  let maxNonReceiptFileMtimeMs: number | null = null;
  const stack: string[] = [root];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let handle: ReturnType<typeof opendirSync>;
    try {
      handle = opendirSync(dir);
    } catch { // silent-read-ok: unreadable subdir marks floor incomplete
      incomplete = true;
      continue;
    }
    try {
      for (;;) {
        if (budget.entries <= 0) {
          incomplete = true;
          break;
        }
        let entry: ReturnType<typeof handle.readSync>;
        try {
          entry = handle.readSync();
        } catch { // silent-read-ok: mode-000 dir surfaces EACCES on readSync
          incomplete = true;
          break;
        }
        if (entry === null) break;
        budget.entries--;
        const p = join(dir, entry.name);
        if (entry.isSymbolicLink()) continue; // never follow — the walk must not escape the store
        if (entry.isDirectory()) {
          stack.push(p);
        } else if (entry.isFile()) {
          try {
            const st = lstatSync(p);
            bytes += st.size;
            const isRootReceipt = dir === root && entry.name === LEGACY_MIGRATION_RECEIPT_NAME;
            if (!isRootReceipt && (maxNonReceiptFileMtimeMs === null || st.mtimeMs > maxNonReceiptFileMtimeMs)) {
              maxNonReceiptFileMtimeMs = st.mtimeMs;
            }
          } catch { // silent-read-ok: stat raced or denied marks floor incomplete
            incomplete = true;
          }
        }
      }
    } finally {
      try {
        handle.closeSync();
      } catch { // silent-read-ok: handle already closed
        // already closed / racing unlink — nothing to do
      }
    }
    if (budget.entries <= 0 && stack.length > 0) {
      incomplete = true;
      break;
    }
  }
  return { bytes, incomplete, maxNonReceiptFileMtimeMs };
}

/** Best-effort removal of a stale legacy migration receipt when a PGLite store is reopened or targeted. */
export function clearLegacyMigrationReceipt(storeDir: string): boolean {
  try {
    const normalizedDir = normalizeNonSymlinkDir(storeDir);
    if (!normalizedDir) return false;
    const receiptPath = join(normalizedDir, LEGACY_MIGRATION_RECEIPT_NAME);
    const st = lstatSync(receiptPath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    unlinkSync(receiptPath);
    return true;
  } catch {
    return false;
  }
}

function isLegacyReceiptFresh(storeDir: string, walk: SizeWalkResult): boolean {
  const found = readLegacyMigrationReceipt(storeDir);
  if (!found || walk.incomplete) return false;
  const migratedMs = Date.parse(found.receipt.migrated_at);
  const cutoffMs = migratedMs + LEGACY_RECEIPT_MTIME_TOLERANCE_MS;
  if (found.mtimeMs > cutoffMs) return false;
  return walk.maxNonReceiptFileMtimeMs === null || walk.maxNonReceiptFileMtimeMs <= cutoffMs;
}

/** Human-readable size. For floors (incomplete walks) the value is rounded
 *  DOWN, so ">= 1.6 MB" can never display as ">= 2 MB". */
function humanBytes(n: number, floor: boolean): string {
  const fmt = (v: number, digits: number) => (floor ? Math.floor(v * 10 ** digits) / 10 ** digits : v).toFixed(digits);
  if (n >= 1024 ** 3) return `${fmt(n / 1024 ** 3, 1)} GB`;
  if (n >= 1024 ** 2) return `${fmt(n / 1024 ** 2, 0)} MB`;
  if (n >= 1024) return `${fmt(n / 1024, 0)} KB`;
  return `${n} B`;
}

/**
 * Assess a gbrain home for PGLite stores remaining under a durable `postgres` engine.
 *
 * Deletion advice is fail-closed on positive proof of migration:
 *   - graduation retained copy (`<path>.graduated-<run_id>`) + matching tombstone, or
 *   - fresh legacy migration receipt (`.gbrain-legacy-migrated.json`) inside `brain.pglite`.
 *
 * Without positive proof, warns truthfully with `migration_proven: false` and NO `rm -rf`.
 * `engineKind` must be the DURABLE file-config engine (never env-overridden).
 */
export function assessPgliteLeftovers(
  engineKind: string | null | undefined,
  gbrainHome: string,
  maxEntries: number = SIZE_WALK_MAX_ENTRIES,
  graduation: GraduationLeftoverContext | null = null,
): PgliteLeftoversAssessment {
  if (engineKind !== 'postgres') {
    return { status: 'skip', message: '', leftovers: [] };
  }
  if (graduation?.inFlight) {
    return {
      status: 'skip',
      message: 'An engine graduation is in flight or interrupted; its PGLite source and retained copy are not leftovers until it finishes.',
      leftovers: [],
    };
  }
  if (existsSync(join(gbrainHome, MIGRATE_MANIFEST_NAME))) {
    return {
      status: 'skip',
      message:
        `${MIGRATE_MANIFEST_NAME} is present: an engine migration is in progress or was ` +
        `interrupted, and brain.pglite may be the live migration target — not assessing leftovers.`,
      leftovers: [],
    };
  }
  const names: string[] = [];
  const retainedPaths = new Set<string>();
  const budget = { entries: maxEntries };
  try {
    const handle = opendirSync(gbrainHome);
    try {
      for (;;) {
        const entry = handle.readSync();
        if (entry === null) break;
        // Top-level symlinks are skipped too: a symlinked store is not owned by this check.
        if (entry.isDirectory() && !entry.isSymbolicLink() && isMigrationLeftoverName(entry.name)) {
          names.push(entry.name);
        } else if (entry.isDirectory() && !entry.isSymbolicLink() && GRADUATED_COPY_RE.test(entry.name)) {
          const candidate = join(gbrainHome, entry.name);
          if (hasValidGraduationTombstone(candidate)) retainedPaths.add(candidate);
        }
      }
    } finally {
      handle.closeSync();
    }
  } catch { // silent-read-ok: unreadable gbrain home skips best-effort hygiene check
    return { status: 'skip', message: '', leftovers: [] };
  }
  if (graduation?.retainedPath) {
    try {
      const st = lstatSync(graduation.retainedPath);
      if (st.isDirectory() && !st.isSymbolicLink() && hasValidGraduationTombstone(graduation.retainedPath)) {
        retainedPaths.add(graduation.retainedPath);
      }
    } catch { // silent-read-ok: retained copy already deleted
      // the user already deleted it — nothing to report
    }
  }
  const measure = (p: string): { dir: PgliteLeftoverDir; walk: SizeWalkResult } => {
    let mtime: string | null = null;
    try {
      const st = lstatSync(p);
      mtime = st.mtime ? st.mtime.toISOString() : null;
    } catch { // silent-read-ok: stat raced concurrent delete
      // stat raced a concurrent delete — still report the dir, without a date
    }
    const walk = walkSize(p, budget);
    return { dir: { path: p, approx_bytes: walk.bytes, size_incomplete: walk.incomplete, dir_mtime: mtime }, walk };
  };
  const measuredLeftovers = names.sort().map((name) => measure(join(gbrainHome, name)));
  const leftovers: PgliteLeftoverDir[] = measuredLeftovers.map((m) => m.dir);
  const retained: PgliteLeftoverDir[] = [...retainedPaths].sort().map((p) => measure(p).dir);
  if (retained.length > 0) {
    const listing = retained.map((l) => `${l.path} (${l.size_incomplete ? '>=' : ''}${humanBytes(l.approx_bytes, l.size_incomplete)})`).join('; ');
    const extra = leftovers.length ? ` Another PGLite directory also exists at ${leftovers.map((l) => l.path).join('; ')}; inspect it separately before removing.` : '';
    return {
      status: 'warn',
      message:
        `Engine graduation kept the PGLite brain it moved to Postgres: ${listing}. It still holds private ` +
        `memory and access-token hashes, and it is what a rollback to PGLite restores. Deleting it is the ` +
        `user's call; afterwards a rollback is no longer possible.${extra}`,
      leftovers,
      retained,
      migration_proven: true,
    };
  }
  if (leftovers.length === 0) {
    return {
      status: 'ok',
      message: 'No abandoned PGLite store under the gbrain home (engine: postgres).',
      leftovers,
    };
  }
  const total = leftovers.reduce((s, l) => s + l.approx_bytes, 0);
  const anyIncomplete = leftovers.some((l) => l.size_incomplete);
  const listing = leftovers
    .map(
      (l) =>
        `${l.path} (${l.size_incomplete ? '>=' : ''}${humanBytes(l.approx_bytes, l.size_incomplete)}` +
        `${l.dir_mtime ? `, dir mtime ${l.dir_mtime.slice(0, 10)}` : ''})`,
    )
    .join('; ');
  const allProven = measuredLeftovers.every((m) => isLegacyReceiptFresh(m.dir.path, m.walk));
  if (allProven) {
    return {
      status: 'warn',
      message:
        `Engine is postgres, and the legacy-migrated PGLite store remains: ${listing} — ` +
        `${anyIncomplete ? 'at least ' : ''}${humanBytes(total, anyIncomplete)} of reclaimable disk ` +
        `(legacy migration receipt verified). It also inflates any backup that archives the gbrain home. ` +
        `Your live data is in the postgres engine; once you have verified that (a recent restore or backup of it), ` +
        `the dir is safe to delete by hand — gbrain never deletes it for you. Preview: du -sh ${shellQuote(leftovers[0]!.path)}; ` +
        `then, after the user agrees: ${leftovers.map((l) => `rm -rf ${shellQuote(l.path)}`).join('; ')}.`,
      leftovers,
      migration_proven: true,
    };
  }
  return {
    status: 'warn',
    message:
      `Engine is postgres, but a PGLite store remains at ${listing} — ` +
      `${anyIncomplete ? 'at least ' : ''}${humanBytes(total, anyIncomplete)} on disk — with no graduation ` +
      `tombstone or legacy migration receipt proving its data was moved to Postgres. It may still hold the ` +
      `only copy of your local pages (for example after gbrain config set database_url, gbrain init --url, ` +
      `or editing config.json). Do not delete it until you have verified your Postgres brain; to move its ` +
      `pages, point config.json back at it (gbrain config set database_path ${shellQuote(leftovers[0]!.path)}), check ` +
      `gbrain stats, then run gbrain migrate --to postgres (docs/guides/move-to-postgres.md). ` +
      `Preview: du -sh ${shellQuote(leftovers[0]!.path)}.`,
    leftovers,
    migration_proven: false,
  };
}
