/**
 * PGLite WAL-repair orchestrator (#223 / #1670 / #2575).
 *
 * Wraps the pg_resetwal port (`pglite-resetwal.ts`) with everything that makes
 * it safe to run automatically from `PGLiteEngine.connect()`:
 *
 *   validate (read-only, fail-closed) → back up (copy the whole folder) →
 *   resetWal → retry create() once → restore on failure.
 *
 * Safety posture (eng-review 1A/2A/3A/4A + codex round):
 *  - WAL surgery only runs under a CLEANLY-acquired data-dir lock. A reaped
 *    acquisition (dead-PID or corrupt-lock-file reap — the only reaps that
 *    exist post-#2348) refuses with `'possibly-live-writer'`; this module
 *    never force-removes `.gbrain-lock`.
 *  - Backup is the whole old folder in a sibling dir (#14037): what the repair
 *    can't read, and what later writes change, is still there. It is a copy (a
 *    clone that takes no space where the file system can, as on macOS), made
 *    under another name and renamed when it is complete. No room for the copy:
 *    no repair, and the folder stays as it was.
 *  - `RESETTING_MARKER` names that copy in the dir while the repair, or a
 *    restore, changes files there. A run that finds it puts the whole copy back
 *    first, so a kill at any moment starts the repair over from the old folder.
 *  - Restore makes the dir equal to the copy again, file by file (tmp+rename, so
 *    pg_control is never missing or half written). The copy stays whole, and the
 *    reset pg_wal is renamed ASIDE into it.
 *  - A cooldown sidecar + episode-scoped backups bound the reconnect loops
 *    (autopilot ~10s tick under launchd KeepAlive; minion supervisor): repeated
 *    attempts inside one corruption episode reuse the episode's first backup
 *    (the pre-damage forensic state) instead of stacking new ones, and a
 *    recently-failed attempt skips repair entirely for the cooldown window.
 *
 * `attemptWalRepairAndRetry` NEVER throws — `connect()`'s catch consumes the
 * discriminated union, so no new code path can bypass the engine's single
 * lock-release-then-throw site.
 *
 * Env knobs (incident escape hatches, env-only by design):
 *   GBRAIN_PGLITE_WAL_REPAIR=off                 disable auto-repair
 *   GBRAIN_PGLITE_WAL_REPAIR_COOLDOWN_SECONDS    default 3600
 */
import {
  existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync,
  mkdirSync, rmSync, renameSync, constants, copyFileSync, openSync, closeSync, fsyncSync, readlinkSync, symlinkSync, type Dirent,
} from 'node:fs';
import { readFile, rename } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { flushDirectory } from './fs-durable.ts';
import { firstLostTransaction, resetWal, writeFileAtomicSynced, WalResetUnsupportedError, PG_CONTROL_FILE_SIZE, isWalSegmentName } from './pglite-resetwal.ts';
import { msSinceLastReap, isProcessAlive } from './pglite-lock.ts';

// A recent reap on this data dir — by ANY process — means a holder that may
// still be alive lost its lock; auto WAL surgery stays off until the window
// clears (security review: the in-process `reaped` flag alone let the NEXT
// acquirer look clean while the reaped holder was still writing).
const REAP_QUARANTINE_MS = 10 * 60 * 1000;

const BACKUP_DIR_MARKER = '.wal-repair-backup-';
const SIDECAR_SUFFIX = '.wal-repair-attempt.json';
const MAX_SIDECAR_ATTEMPTS = 10;
const KEEP_EPISODES = 3;
const DEFAULT_COOLDOWN_SECONDS = 3600;
/** How far past the last checkpoint the new log starts (1 TB of 16 million TB): the old one's end is unknown, or was behind the data after a repair by an older version. */
const SKIPPED_WAL_SEGMENTS = 65536n;
/** In the data dir from the reset until its indexes are rebuilt: one finished step per line (pglite-repair-rebuild.ts). */
export const REBUILD_MARKER = '.wal-repair-rebuild';
/** Starts the marker's first line: the first transaction whose outcome is lost, and the copy of the old folder. */
export const LOST_FROM = 'lost from ';
/** In the data dir while a repair changes its files: the name of the complete copy beside it. */
const RESETTING_MARKER = '.wal-repair-resetting';

export interface WalRepairReceipt {
  dataDir: string;
  /** Sibling dir holding the pre-repair state: `<dataDir>.wal-repair-backup-<ts>/` */
  backupPath: string;
  /** Relative paths preserved in the backup (e.g. 'pg_wal/', 'postmaster.pid', 'global/pg_control'). */
  backedUpFiles: string[];
  /** Always false: every repair takes its own backup. Kept for readers of `pglite-repair --json`. */
  reusedEpisodeBackup: boolean;
  resetSegment: string;
  timelineId: number;
  walSegSize: number;
  repairedAt: string; // ISO
}

export type WalRepairValidation =
  | { ok: true }
  | {
      ok: false;
      reason: 'missing-dir' | 'not-pglite-layout' | 'unsupported-pg-version' | 'bad-pg-control';
      detail: string;
    };

export interface RestoreResult {
  restored: boolean;
  steps: string[];
  detail?: string;
}

/**
 * Thrown by `repairPgliteWal` when the reset failed AFTER the backup was
 * taken. Carries the receipt and the result of the best-effort restore so the
 * seam can report `restored` HONESTLY instead of assuming the restore worked
 * (the `failed-not-restored` message arm depends on this being truthful).
 */
export class WalRepairError extends Error {
  constructor(
    message: string,
    readonly receipt: WalRepairReceipt,
    readonly restore: RestoreResult,
  ) {
    super(message);
    this.name = 'WalRepairError';
  }
}

export type WalRepairAttempt<T> =
  | { status: 'repaired'; db: T; receipt: WalRepairReceipt }
  | {
      status: 'skipped';
      reason: 'disabled' | 'validation-failed' | 'possibly-live-writer' | 'recently-failed';
      detail: string;
    }
  | { status: 'failed'; receipt: WalRepairReceipt | null; restored: boolean; repairError: string };

export interface PgliteDirDiagnosis {
  exists: boolean;
  postmasterPid: boolean;
  pgControlOk: boolean;
  pgVersion: string | null;
  walSegments: string[];
  lockHeld: boolean;
  lockHolderPid: number | null;
  /** Sibling `*.wal-repair-backup-*` dirs, newest first. */
  backupDirs: string[];
  /** Recent repair attempts from the sidecar, newest last. */
  recentAttempts: Array<{ ts: number; outcome: 'repaired' | 'failed' }>;
  verdict: 'looks-healthy' | 'wal-corruption-likely' | 'locked' | 'missing' | 'unsupported-layout';
  detail: string;
}

interface RepairSidecar {
  /** ts of the first failed attempt of the open episode; null = no open episode. */
  episodeStartedAt: number | null;
  /** The open episode's (first) backup dir — the pre-damage forensic state. */
  episodeBackupPath: string | null;
  attempts: Array<{ ts: number; outcome: 'repaired' | 'failed'; backupPath: string | null }>;
  /** Read from beside the data dir: it may be about another folder that was at this path. Never stored. */
  sibling?: true;
}

/**
 * Durable repair-failed marker: `.repair-failed.json` inside the data dir.
 * Written when automatic WAL repair failed (or a recently failed attempt put
 * it on cooldown); while it exists `PGLiteEngine.connect()` refuses before the
 * lock or PGLite touch the data dir, so no command keeps writing
 * pg_wal/pg_subtrans into a damaged brain. It is in the folder so that it goes
 * wherever the damaged brain goes (moved, copied, to another disk), and a
 * backup or a new brain at the same path opens (#13387). Older versions wrote
 * a sibling `<dataDir>.repair-failed.json`, still the place when the folder
 * can't be written; that one refuses whatever folder is there.
 * Cleared only by a completed `gbrain pglite-repair` (consented) or
 * `gbrain reinit-pglite`.
 */
const REPAIR_FAILED_SUFFIX = '.repair-failed.json';

/** Said plainly on every repair-failed refusal (an agent once rebuilt the catalog by hand and swapped it in). */
export const HANDS_OFF_BRAIN_FILES = 'Do not copy, rebuild, move or modify the brain.pglite files yourself (no manual WAL or catalog surgery, '
  + 'no swapping in a rebuilt copy, no moving the directory aside): ask the user which recovery they want.';

export interface RepairFailedMarker {
  ts: number;
  /** What the automatic repair did (PgliteInitRepairContext.repair). */
  repair: string;
  backup_path?: string;
  detail?: string;
}

/** The marker beside the data dir (an older version's, or the folder was not writable). */
export function repairFailedMarkerPath(dataDir: string): string {
  return `${resolve(dataDir)}${REPAIR_FAILED_SUFFIX}`;
}

function repairFailedMarkerCandidatePaths(dataDir: string): string[] {
  const resolved = resolve(dataDir);
  const paths = new Set<string>([
    repairFailedMarkerPath(dataDir),
    `${dataDir}${REPAIR_FAILED_SUFFIX}`,
    join(resolved, REPAIR_FAILED_SUFFIX),
  ]);
  try {
    const canonical = realpathSync(resolved);
    paths.add(`${canonical}${REPAIR_FAILED_SUFFIX}`);
    paths.add(join(canonical, REPAIR_FAILED_SUFFIX));
  } catch { // silent-read-ok: dataDir does not exist yet or cannot resolve canonically; direct and legacy marker paths already included
  }
  return [...paths];
}

/** In a folder that was created while a marker of another folder was beside it: that marker's text. It doesn't apply to this folder. */
const OTHER_FOLDER_MARKER = '.gbrain-other-folder-repair-failed.json';

function resolveExistingRepairFailedMarkerPath(dataDir: string): string | null {
  let other: string | null = null;
  try { other = readFileSync(join(resolve(dataDir), OTHER_FOLDER_MARKER), 'utf-8'); } catch { /* none */ } // silent-read-ok: without it every marker applies
  for (const candidate of repairFailedMarkerCandidatePaths(dataDir)) {
    if (!existsSync(candidate)) continue;
    try { if (other !== null && basename(candidate) !== REPAIR_FAILED_SUFFIX && readFileSync(candidate, 'utf-8') === other) continue; } catch { /* unreadable */ } // silent-read-ok: a marker that can't be read applies
    return candidate;
  }
  return null;
}

/** The marker, or null when absent. An unreadable marker still counts (fail closed). */
export function readRepairFailedMarker(dataDir: string): RepairFailedMarker | null {
  const path = resolveExistingRepairFailedMarkerPath(dataDir);
  if (!path) return null;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as Partial<RepairFailedMarker>;
    return {
      ts: typeof raw.ts === 'number' ? raw.ts : 0,
      repair: typeof raw.repair === 'string' ? raw.repair : 'unknown',
      ...(typeof raw.backup_path === 'string' ? { backup_path: raw.backup_path } : {}),
      ...(typeof raw.detail === 'string' ? { detail: raw.detail } : {}),
    };
  } catch {
    return { ts: 0, repair: 'unknown' };
  }
}

/**
 * The marker an open of `dataDir` refuses on. A marker beside the folder is about a folder that was there: with nothing there,
 * a new brain may be created. Once this process holds the lock (`locked`) and the folder it created is still empty, the new
 * folder notes that the marker isn't about it. The marker stays, so the damaged folder is refused when it is put back.
 */
export function repairFailedMarkerForOpen(dataDir: string, locked = false): RepairFailedMarker | null {
  const path = resolveExistingRepairFailedMarkerPath(dataDir);
  if (!path) return null;
  const folder = resolve(dataDir);
  try {
    if (!locked) { readFileSync(path); if (folderIsAbsent(folder)) return null; }
    else if (readdirSync(folder).every(name => name === '.gbrain-lock')) writeFileSync(join(folder, OTHER_FOLDER_MARKER), readFileSync(path));
  } catch { // silent-read-ok: a marker that can't be read or noted keeps refusing
  }
  return readRepairFailedMarker(dataDir);
}

/** Nothing at all at `path`; a link whose disk is not connected is something. */
function folderIsAbsent(path: string): boolean {
  try { lstatSync(path); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; } // silent-read-ok: any other error keeps the refusal
}

export function writeRepairFailedMarker(dataDir: string, marker: RepairFailedMarker): void {
  if (!writeRepairState(join(resolve(dataDir), REPAIR_FAILED_SUFFIX), marker)) writeRepairState(repairFailedMarkerPath(dataDir), marker);
}

/** Atomic: a torn write must not read as no state. Best-effort: a failed write must never block recovery. */
function writeRepairState(path: string, state: object): boolean {
  try {
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o644 });
    renameSync(tmp, path);
    return true;
  } catch { return false; }
}

/**
 * After a failed open: automatic repair ran and failed, or a recent failure put
 * it on cooldown. Records the marker (so later commands refuse before touching
 * the data dir) and returns it; null for every other outcome.
 */
export function recordFailedAutoRepair(dataDir: string, repair: string, backupPath: string | undefined, original: string): RepairFailedMarker | null {
  if (repair !== 'failed-restored' && repair !== 'failed-not-restored' && repair !== 'skipped-cooldown') return null;
  const marker: RepairFailedMarker = { ts: Date.now(), repair, ...(backupPath ? { backup_path: backupPath } : {}), detail: original.slice(0, 500) };
  writeRepairFailedMarker(dataDir, marker);
  return marker;
}

export function clearRepairFailedMarker(dataDir: string): void {
  for (const candidate of repairFailedMarkerCandidatePaths(dataDir)) {
    try { rmSync(candidate, { force: true }); } catch { /* best-effort */ }
  }
}

/** The attempts file is in the data dir, so a brain never inherits the attempts of another one that was at its path (#13387). */
const sidecarPath = (dataDir: string): string => join(resolve(dataDir), SIDECAR_SUFFIX);
/** Where older versions wrote it, maybe about another folder that was there. It is read and never changed: its open episode's backups stay. */
const siblingSidecarPath = (dataDir: string): string => `${resolve(dataDir)}${SIDECAR_SUFFIX}`;

function readSidecarFile(path: string): RepairSidecar | null | 'unreadable' {
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as Partial<RepairSidecar>;
    return {
      episodeStartedAt: typeof raw.episodeStartedAt === 'number' ? raw.episodeStartedAt : null,
      episodeBackupPath: typeof raw.episodeBackupPath === 'string' ? raw.episodeBackupPath : null,
      attempts: Array.isArray(raw.attempts)
        ? raw.attempts.filter(
            (a): a is RepairSidecar['attempts'][number] =>
              !!a && typeof a.ts === 'number' && (a.outcome === 'repaired' || a.outcome === 'failed'),
          )
        : [],
    };
  } catch { return 'unreadable'; }
}

/** The folder's own attempts; before it has any, the ones an older version wrote beside it (cooldown and open episode only). */
export function readRepairSidecar(dataDir: string): RepairSidecar {
  const own = readSidecarFile(sidecarPath(dataDir));
  const read = own ?? readSidecarFile(siblingSidecarPath(dataDir));
  if (!read || read === 'unreadable') return { episodeStartedAt: null, episodeBackupPath: null, attempts: [] };
  return own ? read : { ...read, attempts: read.attempts.map(a => ({ ...a, backupPath: null })), sibling: true };
}

function writeRepairSidecar(dataDir: string, { sibling: _, ...sidecar }: RepairSidecar): void {
  writeRepairState(sidecarPath(dataDir), sidecar);
}

/** In every repair backup until the repaired folder has opened, so that cleaning up for another folder at its path keeps it. */
const UNRESOLVED_BACKUP = '.unresolved';

/** For keeping a backup its name is enough: the backups are all beside the brain folder, and the recorded path may be relative or go through a link. */
const backupNames = (paths: Array<string | null | undefined>): Set<string> => new Set(paths.flatMap(p => typeof p === 'string' ? [basename(p)] : []));

const realPath = (path: string): string => { try { return realpathSync(path); } catch { return resolve(path); } }; // silent-read-ok: a path that is gone matches nothing on disk

/** The folder has opened: its backups count as ordinary old ones again. By full path: after a move, another folder's backup may have the same name. */
function resolveBackups(dataDir: string, sidecar: RepairSidecar): void {
  const resolved = new Set([sidecar.episodeBackupPath, ...sidecar.attempts.map(a => a.backupPath)].flatMap(p => typeof p === 'string' ? [realPath(p)] : []));
  for (const dir of listRepairBackups(dataDir)) {
    try { if (resolved.has(realPath(dir))) rmSync(join(dir, UNRESOLVED_BACKUP), { force: true }); } catch { /* best-effort: it stays longer */ }
  }
}

/**
 * Record a real repair attempt (repaired|failed) and manage episode state:
 * a `failed` attempt opens an episode (if none is open) pinning its backup as
 * the episode backup; a VERIFIED `repaired` attempt closes the episode and
 * prunes retained backups to the newest KEEP_EPISODES. The manual command
 * passes `closeEpisode: false` — its "repaired" is unverified (the next
 * connect proves it), and closing+pruning on unverified success let repeated
 * manual runs delete the pre-damage forensic backup (red-team finding); the
 * episode instead closes on the next successful connect
 * (`closeRepairEpisodeIfOpen`).
 *
 * Re-pin rule (red-team finding): a restore MOVES pg_wal back out of the
 * backup, gutting it — if a later failed attempt took a FRESH backup while an
 * episode pinned a gutted dir, the pin moves to the fresh backup so the
 * episode's protected copy is always one that still holds pg_wal.
 */
export function recordRepairAttempt(
  dataDir: string,
  outcome: 'repaired' | 'failed',
  backupPath: string | null,
  opts?: { closeEpisode?: boolean },
): void {
  const sidecar = readRepairSidecar(dataDir);
  if (sidecar.sibling) sidecar.episodeStartedAt = sidecar.episodeBackupPath = null; // maybe another folder's episode
  sidecar.attempts.push({ ts: Date.now(), outcome, backupPath });
  if (sidecar.attempts.length > MAX_SIDECAR_ATTEMPTS) {
    sidecar.attempts = sidecar.attempts.slice(-MAX_SIDECAR_ATTEMPTS);
  }
  if (outcome === 'failed') {
    if (sidecar.episodeStartedAt === null) {
      sidecar.episodeStartedAt = Date.now();
      sidecar.episodeBackupPath = backupPath;
    } else if (
      backupPath &&
      backupPath !== sidecar.episodeBackupPath &&
      (!sidecar.episodeBackupPath || !existsSync(join(sidecar.episodeBackupPath, 'pg_wal')))
    ) {
      sidecar.episodeBackupPath = backupPath;
    }
  }
  if (outcome === 'repaired' && opts?.closeEpisode !== false) closeEpisode(dataDir, sidecar);
  else writeRepairSidecar(dataDir, sidecar);
}

function closeEpisode(dataDir: string, sidecar: RepairSidecar, prune = true): void {
  const first = sidecar.episodeBackupPath;
  if (!sidecar.sibling) resolveBackups(dataDir, sidecar);
  sidecar.episodeStartedAt = null;
  sidecar.episodeBackupPath = null;
  writeRepairSidecar(dataDir, sidecar);
  if (prune) pruneRepairBackups(dataDir, first);
}

/**
 * Close any open repair episode after a HEALTHY connect (red-team finding: a
 * plain successful open never touched the sidecar, so an episode stayed open
 * forever — doctor kept reporting corruption-likely, and a weeks-stale
 * episode backup could be reused over much newer data). Cheap no-op when no
 * sidecar exists. Called by PGLiteEngine.connect() on every non-repaired
 * success and by the seam's 'repaired' arm via recordRepairAttempt.
 * `prune: false` (an open nobody asked for) deletes no older backup.
 */
export function closeRepairEpisodeIfOpen(dataDir: string, prune = true): void {
  try {
    const sidecar = readRepairSidecar(dataDir);
    if (sidecar.episodeStartedAt !== null) closeEpisode(dataDir, sidecar, prune);
  } catch { /* best-effort */ }
}

/**
 * Cooldown: true when the last FAILED attempt is inside the cooldown window.
 * DELIBERATE: a later successful repair does NOT clear the cooldown — repeated
 * corruption right after a "success" usually means the unclean-shutdown
 * genesis is still active, and looping surgery would silently eat a WAL tail
 * per cycle. The manual `gbrain pglite-repair` command bypasses the cooldown.
 */
export function repairCooldownActive(dataDir: string): { active: boolean; detail: string } {
  const seconds = Number(process.env.GBRAIN_PGLITE_WAL_REPAIR_COOLDOWN_SECONDS ?? DEFAULT_COOLDOWN_SECONDS);
  const windowMs = (Number.isFinite(seconds) && seconds >= 0 ? seconds : DEFAULT_COOLDOWN_SECONDS) * 1000;
  if (windowMs === 0) return { active: false, detail: 'cooldown disabled (0s)' };
  const sidecar = readRepairSidecar(dataDir);
  // Repaired-loop guard (red-team finding): a crash loop where every reopen
  // aborts but repair "succeeds" each time would silently discard a WAL tail
  // per cycle with no failed attempt ever recorded. Two successful repairs
  // inside one window = the corruption genesis is active — stop auto-repair
  // and let doctor escalate.
  const repairedInWindow = sidecar.attempts.filter(
    (a) => a.outcome === 'repaired' && Date.now() - a.ts >= 0 && Date.now() - a.ts < windowMs,
  ).length;
  if (repairedInWindow >= 2) {
    return {
      active: true,
      detail:
        `auto-repair already ran ${repairedInWindow}x in the last ${windowMs / 1000}s — repeated ` +
        'corruption means the unclean-shutdown genesis is still active; refusing to silently ' +
        'discard another WAL tail. Run `gbrain doctor`, or `gbrain pglite-repair` manually.',
    };
  }
  const lastFailed = [...sidecar.attempts].reverse().find((a) => a.outcome === 'failed');
  if (!lastFailed) return { active: false, detail: 'no prior failed attempt' };
  const ageMs = Date.now() - lastFailed.ts;
  // Clock skew (unclean-reboot recovery is exactly when clocks step): a
  // negative age means the recorded ts is in the future — treat as expired
  // rather than suppressing auto-repair until wall-clock catches up.
  if (ageMs >= 0 && ageMs < windowMs) {
    return {
      active: true,
      detail:
        `last auto-repair attempt failed ${Math.round(ageMs / 1000)}s ago ` +
        `(cooldown ${windowMs / 1000}s — set GBRAIN_PGLITE_WAL_REPAIR_COOLDOWN_SECONDS=0 to bypass, ` +
        `or run \`gbrain pglite-repair\` manually)`,
    };
  }
  return { active: false, detail: 'cooldown expired' };
}

/** Sibling `*.wal-repair-backup-*` dirs for this data dir, newest first. */
export function listRepairBackups(dataDir: string): string[] {
  try {
    const parent = dirname(resolve(dataDir));
    const prefix = `${basename(resolve(dataDir))}${BACKUP_DIR_MARKER}`;
    return readdirSync(parent)
      .filter((name) => name.startsWith(prefix))
      .sort()
      .reverse()
      .map((name) => join(parent, name));
  } catch {
    return [];
  }
}

/**
 * Keep the newest KEEP_EPISODES backups and `alsoKeep` (the first backup of the episode that just closed: the state before
 * the damage). Never prune the backup of an unresolved repair, of this folder or of another one that was at its path.
 * Runs only after a successful repair (episode close) — never mid-incident.
 */
export function pruneRepairBackups(dataDir: string, alsoKeep: string | null = null): void {
  const own = readSidecarFile(sidecarPath(dataDir)), sibling = readSidecarFile(siblingSidecarPath(dataDir));
  if (own === 'unreadable' || sibling === 'unreadable') return; // unknown which backups are still needed
  const backups = listRepairBackups(dataDir); // newest first
  const keep = backupNames([...backups.slice(0, KEEP_EPISODES), alsoKeep, own?.episodeBackupPath,
    ...(sibling?.episodeStartedAt != null ? [sibling.episodeBackupPath, ...sibling.attempts.map(a => a.backupPath)] : [])]);
  for (const dir of backups) {
    if (!keep.has(basename(dir)) && !existsSync(join(dir, UNRESOLVED_BACKUP))) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  }
}

export function walRepairEnabled(): boolean {
  return process.env.GBRAIN_PGLITE_WAL_REPAIR !== 'off';
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Read-only, fail-closed: does this look like a PG17 pglite data dir we know
 * how to repair? Tolerates the `.gbrain-lock` entry (the lock lives INSIDE the
 * data dir). Refuses symlinked components (codex 14.8 — a symlinked `pg_wal`
 * or `pg_control` could redirect the backup/restore renames at unrelated
 * files; same confinement discipline as the v0.42.55.0 security wave).
 */
export function validateWalRepairTarget(dataDir: string): WalRepairValidation {
  if (!dataDir) return { ok: false, reason: 'missing-dir', detail: 'no data dir configured (in-memory engine)' };
  if (!existsSync(dataDir)) return { ok: false, reason: 'missing-dir', detail: `${dataDir} does not exist` };
  if (
    isSymlink(dataDir) ||
    ['pg_wal', 'pg_xact', 'pg_multixact'].some(name => isSymlink(join(dataDir, name))) ||
    // `global/` itself must be checked too: lstat on global/pg_control follows
    // the INTERMEDIATE symlink, so a symlinked global/ would pass and surgery
    // would write a forged pg_control through it into a foreign directory
    // (security review finding).
    isSymlink(join(dataDir, 'global')) ||
    isSymlink(join(dataDir, 'global', 'pg_control'))
  ) {
    return { ok: false, reason: 'not-pglite-layout', detail: 'data dir, pg_wal, pg_xact, pg_multixact, global, or pg_control is a symlink — refusing to run rename-based repair through symlinks' };
  }
  let pgVersion: string;
  try {
    pgVersion = readFileSync(join(dataDir, 'PG_VERSION'), 'utf-8').trim();
  } catch {
    return { ok: false, reason: 'not-pglite-layout', detail: `no readable PG_VERSION in ${dataDir}` };
  }
  if (pgVersion !== '17') {
    return { ok: false, reason: 'unsupported-pg-version', detail: `PG_VERSION is ${pgVersion}, this repair understands 17 only` };
  }
  if (!existsSync(join(dataDir, 'base'))) {
    return { ok: false, reason: 'not-pglite-layout', detail: `no base/ directory in ${dataDir}` };
  }
  // Live-postmaster refusal (red-team finding): real pg_resetwal refuses when
  // postmaster.pid exists. A LIVE native Postgres 17 data dir passes every
  // layout check here — without this guard, `gbrain pglite-repair --path` at
  // such a dir would rename pg_wal out from under a running postmaster the
  // gbrain lock cannot see. A stale pid file (dead process) stays repairable.
  try {
    const pidRaw = readFileSync(join(dataDir, 'postmaster.pid'), 'utf-8').split('\n')[0]?.trim();
    const pid = Number(pidRaw);
    if (Number.isInteger(pid) && pid > 0 && isProcessAlive(pid)) {
      return {
        ok: false,
        reason: 'not-pglite-layout',
        detail: `postmaster.pid names a LIVE process (PID ${pid}) — refusing WAL surgery on a possibly-running database`,
      };
    }
  } catch { /* no postmaster.pid or unreadable — fine */ }
  const controlPath = join(dataDir, 'global', 'pg_control');
  try {
    const size = statSync(controlPath).size;
    if (size !== PG_CONTROL_FILE_SIZE) {
      return { ok: false, reason: 'bad-pg-control', detail: `pg_control is ${size} bytes, expected ${PG_CONTROL_FILE_SIZE}` };
    }
  } catch {
    return { ok: false, reason: 'bad-pg-control', detail: `no readable ${controlPath}` };
  }
  return { ok: true };
}

/** Read-only diagnosis for `gbrain doctor` and `pglite-repair --dry-run`. */
export function inspectPgliteDataDir(dataDir: string): PgliteDirDiagnosis {
  const sidecar = readRepairSidecar(dataDir);
  const base: Omit<PgliteDirDiagnosis, 'verdict' | 'detail'> = {
    exists: !!dataDir && existsSync(dataDir),
    postmasterPid: !!dataDir && existsSync(join(dataDir, 'postmaster.pid')),
    pgControlOk: false,
    pgVersion: null,
    walSegments: [],
    lockHeld: false,
    lockHolderPid: null,
    backupDirs: listRepairBackups(dataDir),
    recentAttempts: sidecar.attempts.map(({ ts, outcome }) => ({ ts, outcome })),
  };
  if (!base.exists) {
    return { ...base, verdict: 'missing', detail: `${dataDir || '(in-memory)'} does not exist` };
  }
  try {
    base.pgVersion = readFileSync(join(dataDir, 'PG_VERSION'), 'utf-8').trim();
  } catch { /* leave null */ }
  try {
    base.pgControlOk = statSync(join(dataDir, 'global', 'pg_control')).size === PG_CONTROL_FILE_SIZE;
  } catch { /* leave false */ }
  try {
    base.walSegments = readdirSync(join(dataDir, 'pg_wal')).filter(isWalSegmentName).sort();
  } catch { /* leave empty */ }
  try {
    const lockData = JSON.parse(readFileSync(join(dataDir, '.gbrain-lock', 'lock'), 'utf-8')) as { pid?: number };
    if (typeof lockData.pid === 'number' && isProcessAlive(lockData.pid)) {
      base.lockHeld = true;
      base.lockHolderPid = lockData.pid;
    }
  } catch { /* no lock / unreadable — not held */ }

  if (base.lockHeld) {
    return { ...base, verdict: 'locked', detail: `data dir lock held by live PID ${base.lockHolderPid}` };
  }
  const validation = validateWalRepairTarget(dataDir);
  if (!validation.ok) {
    return { ...base, verdict: 'unsupported-layout', detail: validation.detail };
  }
  const cutShort = cutShortRepairBackup(dataDir);
  if (cutShort) return { ...base, verdict: 'wal-corruption-likely', detail: `a repair was cut short; the next command that opens the brain starts it over from the copy at ${cutShort}` };
  if (base.postmasterPid || sidecar.episodeStartedAt !== null) {
    return {
      ...base,
      verdict: 'wal-corruption-likely',
      detail: base.postmasterPid
        ? 'stale postmaster.pid present — an unclean shutdown left WAL/checkpoint state torn'
        : 'an unresolved repair episode is open (a prior auto-repair attempt failed)',
    };
  }
  return { ...base, verdict: 'looks-healthy', detail: 'layout validates; no unclean-shutdown markers on disk' };
}

/** The complete copy of the old folder, when a repair or a restore of `dataDir` was cut short: the files there are half changed. */
export function cutShortRepairBackup(dataDir: string): string | null {
  let name: string;
  try { name = readFileSync(join(dataDir, RESETTING_MARKER), 'utf-8'); } catch { return null; } // silent-read-ok: no repair was running
  const backup = join(dirname(resolve(dataDir)), basename(name));
  return name.includes(BACKUP_DIR_MARKER) && existsSync(join(backup, 'PG_VERSION')) && !isSymlink(backup) ? backup : null;
}

/**
 * Mechanical repair: copy the whole folder (#14037), then resetWal. Every
 * repair takes its own backup, so no WAL is ever removed without a copy
 * (#13387): an earlier backup says nothing about what is in the dir now,
 * because another folder or a healthy open by any version may have come since.
 * The one exception is a repair that was cut short: it starts over from the
 * copy it made. If resetWal throws, a best-effort restore runs before the error
 * propagates.
 */
export async function repairPgliteWal(path: string): Promise<WalRepairReceipt> {
  const dataDir = resolve(path);
  const validation = validateWalRepairTarget(dataDir);
  if (!validation.ok) {
    throw new WalResetUnsupportedError(`refusing repair: ${validation.detail}`);
  }
  const cutShort = cutShortRepairBackup(dataDir);
  const backupPath = cutShort ?? copyWholeFolder(dataDir);
  const receipt: WalRepairReceipt = {
    dataDir,
    backupPath,
    backedUpFiles: [...existsSync(join(backupPath, 'pg_wal')) ? ['pg_wal/'] : [], ...existsSync(join(backupPath, 'postmaster.pid')) ? ['postmaster.pid'] : [], 'global/pg_control'],
    reusedEpisodeBackup: false,
    resetSegment: '',
    timelineId: 0,
    walSegSize: 0,
    repairedAt: new Date().toISOString(),
  };
  try {
    if (cutShort) await putBack(dataDir, backupPath);
    await writeFileAtomicSynced(dataDir, RESETTING_MARKER, Buffer.from(basename(backupPath)));
    writeFileSync(join(dataDir, REBUILD_MARKER), `${LOST_FROM}${firstLostTransaction(dataDir)}\t${backupPath}\n`);
    const result = await resetWal(dataDir, { skipSegments: SKIPPED_WAL_SEGMENTS });
    removeResettingMarker(dataDir);
    receipt.resetSegment = result.resetSegment;
    receipt.timelineId = result.timelineId;
    receipt.walSegSize = result.walSegSize;
  } catch (err) {
    // The result is THREADED OUT via WalRepairError so callers can report
    // `restored` honestly (review finding: discarding it let 'failed-restored' lie).
    const restore = await restoreWalBackup(receipt);
    throw new WalRepairError(String((err as Error)?.message ?? err), receipt, restore);
  }
  return receipt;
}

/** Synced: if a power cut brought the marker back, the copy would replace what was saved since. */
function removeResettingMarker(dataDir: string): void {
  rmSync(join(dataDir, RESETTING_MARKER), { force: true });
  flushDirectory(dataDir, { bestEffort: true });
}

/** Copied under another name first: a copy cut short is never taken for a backup. */
function copyWholeFolder(dataDir: string): string {
  const copying = `${dataDir}.wal-repair-copying`;
  try {
    rmSync(copying, { recursive: true, force: true }); // from a repair that was cut short
    copyTree(dataDir, copying, new Set(['.gbrain-lock', RESETTING_MARKER]));
    copyFileSync(join(dataDir, 'global', 'pg_control'), join(copying, 'pg_control'));
    writeFileSync(join(copying, UNRESOLVED_BACKUP), '');
    // A name that is taken (even by a link) is never written into.
    let backupPath = `${dataDir}${BACKUP_DIR_MARKER}${Date.now()}`;
    for (let attempt = 1; !folderIsAbsent(backupPath); attempt++) backupPath = `${dataDir}${BACKUP_DIR_MARKER}${Date.now()}-${attempt}`;
    renameSync(copying, backupPath);
    return backupPath;
  } catch (error) {
    try { rmSync(copying, { recursive: true, force: true }); } catch { /* best-effort: the next repair removes it */ }
    const full = ['ENOSPC', 'EDQUOT'].includes((error as NodeJS.ErrnoException)?.code ?? '');
    throw new BackupCopyError(`before a repair gbrain copies the whole brain folder, and ${full ? 'the disk has no room for the copy. Make room and run the command again' : 'that failed'}. The brain is as it was. (${String((error as Error)?.message ?? error)})`);
  }
}

/** A `gbrain serve` that was killed leaves its sockets in the brain folder. They hold nothing and can't be copied. */
const holdsData = (entry: Dirent): boolean => entry.isFile() || entry.isDirectory() || entry.isSymbolicLink();

/** Copies a folder with everything in it but `skip`. Each file is written under another name, synced and renamed, so one that is there already is whole at every moment. */
function copyTree(from: string, to: string, skip = new Set<string>()): void {
  mkdirSync(to, { recursive: true, mode: statSync(from).mode & 0o777 });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (skip.has(entry.name) || !holdsData(entry)) continue;
    const source = join(from, entry.name), target = join(to, entry.name), partial = `${target}.wal-repair-new`;
    if (entry.isDirectory()) { copyTree(source, target); continue; }
    rmSync(partial, { force: true });
    if (entry.isSymbolicLink()) symlinkSync(readlinkSync(source), partial);
    else {
      copyFileSync(source, partial, constants.COPYFILE_FICLONE);
      const file = openSync(partial, 'r+');
      try { fsyncSync(file); } finally { closeSync(file); }
    }
    renameSync(partial, target);
  }
}

/** Removes what `copy` does not have. */
function removeOthers(dir: string, copy: string, keep = new Set<string>()): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (keep.has(entry.name) || !holdsData(entry)) continue;
    if (!existsSync(join(copy, entry.name))) rmSync(join(dir, entry.name), { recursive: true, force: true });
    else if (entry.isDirectory()) removeOthers(join(dir, entry.name), join(copy, entry.name));
  }
}

/** Makes the brain folder what it was before the repair. Cut short, the next repair does it again: the marker is there until the end. */
async function putBack(dataDir: string, backupPath: string): Promise<void> {
  await writeFileAtomicSynced(dataDir, RESETTING_MARKER, Buffer.from(basename(backupPath)));
  const walDir = join(dataDir, 'pg_wal');
  if (existsSync(walDir)) renameSync(walDir, join(backupPath, `pg_wal.reset-aside-${Date.now()}`));
  removeOthers(dataDir, backupPath, new Set(['.gbrain-lock', RESETTING_MARKER]));
  // postmaster.pid is of a process that is gone.
  const ours = readdirSync(backupPath).filter(name => /^(pg_wal\.reset-aside-.*|pg_control|postmaster\.pid)$/.test(name));
  copyTree(backupPath, dataDir, new Set([...ours, UNRESOLVED_BACKUP]));
  removeResettingMarker(dataDir);
}

/** The copy that comes before a repair could not be made: nothing was changed. */
export class BackupCopyError extends Error {}

/**
 * Put the data dir back to the backed-up state (`putBack`). Mtime guard
 * (eng-review 1A): refuses when the current pg_wal contains segments newer
 * than the backup that this repair did not write — a live writer advanced the
 * dir; renaming it away would destroy real WAL.
 * Never throws — reports `{restored:false, detail}` instead.
 */
export async function restoreWalBackup(receipt: WalRepairReceipt): Promise<RestoreResult> {
  const steps: string[] = [];
  try {
    const { dataDir, backupPath } = receipt;
    const walDir = join(dataDir, 'pg_wal');
    const backupWal = join(backupPath, 'pg_wal');
    const backupControl = join(backupPath, 'pg_control');

    // Symlinked backup CHILDREN would let restore read attacker-chosen
    // pg_control bytes or rename a foreign pg_wal into the data dir
    // (red-team) — the top-level checks don't cover them.
    if (isSymlink(backupWal) || isSymlink(backupControl)) {
      return { restored: false, steps, detail: `backup at ${backupPath} contains symlinked components — refusing restore` };
    }

    // Mtime guard: any foreign WAL segment newer than this repair's start?
    const backupTs = Date.parse(receipt.repairedAt);
    if (receipt.resetSegment && existsSync(walDir)) { // before that only this process wrote there
      for (const f of readdirSync(walDir)) {
        if (!isWalSegmentName(f) || f === receipt.resetSegment) continue;
        try {
          if (statSync(join(walDir, f)).mtimeMs > backupTs) {
            return {
              restored: false,
              steps,
              detail: `mtime-guard: ${f} in pg_wal is newer than the backup — a live writer may have advanced this dir; refusing to swap WAL back`,
            };
          }
        } catch { /* statable race — ignore */ }
      }
    }

    if (!existsSync(join(backupPath, 'PG_VERSION'))) {
      // Nothing was put back — never claim restoration that did not happen (the 'failed-not-restored' honesty arm).
      return { restored: false, steps, detail: `nothing to restore from backup at ${backupPath} (missing or empty)` };
    }
    await putBack(dataDir, backupPath);
    steps.push('the whole folder restored');
    return { restored: true, steps };
  } catch (err) {
    return {
      restored: false,
      steps,
      detail: `restore failed after [${steps.join(', ') || 'nothing'}]: ${String((err as Error)?.message ?? err)}`,
    };
  }
}

/**
 * The engine seam. NEVER throws. Gates (in order): kill-switch → live-writer
 * (reaped lock) → layout validation → cooldown. Then: repair → retry create() ONCE → on failure, restore
 * and record. Prints a repair-start stderr line the instant surgery begins so
 * a timeout-killed attempt is self-explaining (eng-review 4A).
 */
export async function attemptWalRepairAndRetry<T>(
  dataDir: string,
  retryCreate: () => Promise<T>,
  opts?: { reaped?: boolean },
): Promise<WalRepairAttempt<T>> {
  try {
    if (!walRepairEnabled()) {
      return { status: 'skipped', reason: 'disabled', detail: 'GBRAIN_PGLITE_WAL_REPAIR=off' };
    }
    if (opts?.reaped) {
      return {
        status: 'skipped',
        reason: 'possibly-live-writer',
        detail:
          'this process acquired the data-dir lock by reaping a prior holder — ' +
          'another gbrain process may still be using this brain. Stop it (or confirm ' +
          'none is running), then re-run; a cleanly-acquired lock enables auto-repair.',
      };
    }
    const sinceReap = msSinceLastReap(dataDir);
    // `>= 0` guard (adversarial review F5): a future-dated marker (clock step
    // during the unclean-reboot recovery this feature exists for) yields a
    // negative age; treat it as expired rather than quarantining forever —
    // same policy as repairCooldownActive.
    if (sinceReap !== null && sinceReap >= 0 && sinceReap < REAP_QUARANTINE_MS) {
      return {
        status: 'skipped',
        reason: 'possibly-live-writer',
        detail:
          `a lock on this brain was reaped ${Math.round(sinceReap / 1000)}s ago (possibly from a ` +
          'still-live process) — auto-repair stays off for ' +
          `${REAP_QUARANTINE_MS / 60000} minutes after any reap. Confirm no gbrain process is ` +
          'running, then re-run or use `gbrain pglite-repair`.',
      };
    }
    const validation = validateWalRepairTarget(dataDir);
    if (!validation.ok) {
      return { status: 'skipped', reason: 'validation-failed', detail: validation.detail };
    }
    const cooldown = repairCooldownActive(dataDir);
    if (cooldown.active) {
      return { status: 'skipped', reason: 'recently-failed', detail: cooldown.detail };
    }

    try {
      process.stderr.write(
        `gbrain: PGLite failed to open ${dataDir} — attempting automatic WAL repair ` +
        `(a copy of the whole folder goes to ${dataDir}${BACKUP_DIR_MARKER}*). If this command is cut short, ` +
        `run it again to finish. GBRAIN_PGLITE_WAL_REPAIR=off turns this off; \`gbrain pglite-repair\` then repairs it when you want.\n`,
      );
    } catch { /* EPIPE under a closed-pipe daemon parent must not read as surgery failure */ }

    let receipt: WalRepairReceipt;
    try {
      receipt = await repairPgliteWal(dataDir);
    } catch (err) {
      if (err instanceof BackupCopyError) return { status: 'skipped', reason: 'validation-failed', detail: err.message };
      if (err instanceof WalRepairError) {
        // Reset failed AFTER the backup was taken; report the best-effort
        // restore's REAL outcome (hardcoding restored:true here made the
        // 'failed-restored' message lie when the restore itself failed).
        recordRepairAttempt(dataDir, 'failed', err.receipt.backupPath);
        return {
          status: 'failed',
          receipt: err.receipt,
          restored: err.restore.restored,
          repairError: err.message +
            (err.restore.restored ? '' : ` [restore: ${err.restore.detail}]`),
        };
      }
      // Pre-backup refusal (validation) — the dir was never touched, so there
      // is nothing to restore and `restored: true` reads as "dir intact".
      recordRepairAttempt(dataDir, 'failed', null);
      return {
        status: 'failed',
        receipt: null,
        restored: true,
        repairError: String((err as Error)?.message ?? err),
      };
    }

    try {
      const db = await retryCreate();
      recordRepairAttempt(dataDir, 'repaired', receipt.backupPath);
      return { status: 'repaired', db, receipt };
    } catch (retryErr) {
      const restore = await restoreWalBackup(receipt);
      recordRepairAttempt(dataDir, 'failed', receipt.backupPath);
      return {
        status: 'failed',
        receipt,
        restored: restore.restored,
        repairError: String((retryErr as Error)?.message ?? retryErr) +
          (restore.restored ? '' : ` [restore: ${restore.detail}]`),
      };
    }
  } catch (err) {
    // The seam's never-throw contract is load-bearing (single lock-release site
    // in connect()'s catch) — any unexpected error degrades to 'failed'.
    // `restored: true` here is honest: repairPgliteWal/restoreWalBackup handle
    // their own mutation failures via WalRepairError above, so a throw landing
    // HERE happened outside surgery and the dir is untouched (red-team: the
    // old restored:false told users to manually restore a nonexistent backup).
    try { recordRepairAttempt(dataDir, 'failed', null); } catch { /* best-effort — cooldown still engages when possible */ }
    return {
      status: 'failed',
      receipt: null,
      restored: true,
      repairError: `unexpected repair-path error: ${String((err as Error)?.message ?? err)}`,
    };
  }
}
