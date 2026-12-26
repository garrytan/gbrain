/**
 * hermes-snapshot.ts — single-snapshot lifecycle and tmpdir free-space guard
 * for the Hermes SQLite store (#7067, #10853).
 *
 * A Hermes store (state.db + -wal + -shm) holds hundreds of sessions in one
 * SQLite database. Without a run-scoped snapshot pool, archiving N sessions
 * re-ran VACUUM INTO / copy N+1 times (once for scan, once per session load).
 * HermesSnapshotPool caches one transactional snapshot per store path for the
 * duration of an archive run and tears down every handle and temp directory in
 * close() (guaranteed in finally).
 *
 * Before writing any bytes to tmpdir, assertHermesTmpdirSpace verifies the
 * volume has at least ceil(1.25 * totalBytes) + 64 MiB available, failing
 * closed if space is insufficient or statfs cannot be read.
 */

import { copyFileSync, existsSync, mkdtempSync, rmSync, statfsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { Database } from 'bun:sqlite';
import {
  TRANSCRIPT_MAX_BYTES_CEILING,
  TRANSCRIPT_MAX_BYTES_CEILING_LABEL,
  validateTranscriptMaxBytes,
} from './byte-cap.ts';

/** Headroom multiplier for VACUUM INTO / snapshot copy overhead. */
export const HERMES_SNAPSHOT_SPACE_MULTIPLIER = 1.25;
/** Minimum free-space reserve (64 MiB) kept on the snapshot volume. */
export const HERMES_SNAPSHOT_FREE_RESERVE = 64 * 1024 * 1024;

export interface StatfsResult {
  bavail: number | bigint;
  bsize: number | bigint;
}

export type StatfsFn = (path: string) => StatfsResult;

export interface HermesSessionsSchema {
  parentSessionIdExpr: string;
}

export interface HermesMessagesSchema {
  toolColumns: boolean;
  toolCallsExpr: string;
  displayKindExpr: string;
  messageUidExpr: string;
  compressedSummaryExpr: string;
}

export interface HermesCachedSessionRow {
  id: string;
  title: string | null;
  display_name: string | null;
  started_at: number | null;
  cwd: string | null;
  model: string | null;
  source: string | null;
  parent_session_id: string | null;
}

export interface HermesSessionForest {
  readonly ordered: HermesCachedSessionRow[];
  readonly byId: Map<string, HermesCachedSessionRow>;
  readonly effectiveParentById: Map<string, string | null>;
  readonly tinById: Map<string, number>;
  readonly toutByTin: Int32Array;
  readonly referencedParentIds: Set<string>;
}

export interface HermesSessionDedupCache {
  forest: HermesSessionForest | null;
  readonly parsedParents: Set<string>;
  readonly uidKeyTins: Map<string, number | number[]>;
  readonly undatedUidKeyTins: Map<string, number | number[]>;
  readonly exactKeyTins: Map<string, number | number[]>;
  readonly failedSessions: Map<string, string>;
  /** Sessions where library text reached the assistant; a continued session inherits its parent's mark. */
  readonly libraryMarked: Set<string>;
}

export interface HermesSnapshotHandle {
  readonly db: Database;
  readonly mainSize: number;
  readonly totalBytes: number;
  getSessionsSchema(): HermesSessionsSchema;
  getMessagesSchema(): HermesMessagesSchema;
  getSessionDedupCache(): HermesSessionDedupCache;
  close(): void;
}

export interface OpenHermesSnapshotOpts {
  cap: number;
  statfs?: StatfsFn;
  tmpRoot?: string;
}

export interface HermesSnapshotPool {
  acquire(path: string, opts: OpenHermesSnapshotOpts): { handle: HermesSnapshotHandle; owned: boolean };
  close(): void;
  readonly stats: { readonly snapshotsCreated: number; readonly cacheHits: number };
}

/** Measure state.db plus its -wal and -shm sidecars. */
export function measureHermesStoreBytes(path: string): { mainSize: number; totalBytes: number } {
  const mainSize = statSync(path).size;
  let totalBytes = mainSize;
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(path + suffix)) totalBytes += statSync(path + suffix).size;
  }
  return { mainSize, totalBytes };
}

function capExceededError(totalBytes: number, cap: number): Error {
  const advice =
    totalBytes <= TRANSCRIPT_MAX_BYTES_CEILING
      ? `raise with --max-bytes or gbrain config set transcripts.archive.max_bytes <size> (up to ${TRANSCRIPT_MAX_BYTES_CEILING_LABEL})`
      : `exceeds hard ceiling ${TRANSCRIPT_MAX_BYTES_CEILING_LABEL}`;
  return new Error(
    `hermes store too large for import: ${totalBytes} bytes incl. sidecars (cap ${cap}); ${advice}`,
  );
}

/** Fail closed if tmpRoot does not have enough free space for a Hermes snapshot. */
export function assertHermesTmpdirSpace(tmpRoot: string, totalBytes: number, statfs?: StatfsFn): void {
  const requiredBytes = Math.ceil(totalBytes * HERMES_SNAPSHOT_SPACE_MULTIPLIER) + HERMES_SNAPSHOT_FREE_RESERVE;
  const probe = statfs ?? ((p: string) => statfsSync(p));
  let freeBytes: number;
  try {
    const s = probe(tmpRoot);
    freeBytes = Number(s.bavail) * Number(s.bsize);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `cannot verify free space in snapshot tmpdir ${tmpRoot} before snapshotting hermes store (${totalBytes} bytes): ${detail}; check permissions or set TMPDIR to a writable volume with room`,
    );
  }
  if (!Number.isFinite(freeBytes) || freeBytes < 0) {
    throw new Error(
      `cannot verify free space in snapshot tmpdir ${tmpRoot} before snapshotting hermes store (${totalBytes} bytes): invalid filesystem stats; set TMPDIR to a volume with room`,
    );
  }
  if (freeBytes < requiredBytes) {
    throw new Error(
      `insufficient free space in snapshot tmpdir ${tmpRoot} for hermes store (${totalBytes} bytes): need at least ${requiredBytes} bytes free, only ${freeBytes} bytes available; free disk space or set TMPDIR to a volume with room`,
    );
  }
}

/**
 * Snapshot a Hermes SQLite store into a fresh temp dir and open it read-only.
 * Caller owns the returned handle and MUST call handle.close() in finally.
 */
export function openHermesSnapshot(path: string, opts: OpenHermesSnapshotOpts): HermesSnapshotHandle {
  const checked = validateTranscriptMaxBytes(opts.cap, 'max-bytes');
  if (!checked.ok) throw new Error(checked.error);
  const cap = checked.bytes;

  const { mainSize, totalBytes } = measureHermesStoreBytes(path);
  if (totalBytes > cap) throw capExceededError(totalBytes, cap);

  const tmpRoot = opts.tmpRoot ?? tmpdir();
  assertHermesTmpdirSpace(tmpRoot, totalBytes, opts.statfs);

  // A store with both WAL sidecars may have a live writer: VACUUM INTO runs
  // inside one read transaction, so the snapshot holds exactly one committed
  // state (WAL frames included) even while it commits and checkpoints. A
  // store at rest, or one the read-only open cannot use (an unwritable
  // directory), is copied instead, so nothing is ever created beside it.
  // Any other failure, a busy writer included, surfaces: copying a store
  // mid-transaction is the torn read the snapshot exists to prevent.
  const tmpDir = mkdtempSync(join(tmpRoot, 'gbrain-hermes-'));
  const copyPath = join(tmpDir, basename(path));
  let db: Database | undefined;
  try {
    let vacuumed = false;
    if (existsSync(path + '-wal') && existsSync(path + '-shm')) {
      try {
        const source = new Database(path, { readonly: true });
        try {
          source.exec('PRAGMA busy_timeout = 5000');
          source.query('VACUUM INTO ?').run(copyPath);
          vacuumed = true;
        } finally {
          source.close();
        }
      } catch (err) {
        rmSync(copyPath, { force: true });
        const code = (err as { code?: unknown }).code;
        if (typeof code !== 'string' || !(code.startsWith('SQLITE_READONLY') || code === 'SQLITE_CANTOPEN')) {
          throw err;
        }
      }
    }
    if (!vacuumed) {
      copyFileSync(path, copyPath);
      for (const suffix of ['-wal', '-shm']) {
        if (existsSync(path + suffix)) copyFileSync(path + suffix, copyPath + suffix);
      }
    }

    db = new Database(copyPath, { readonly: true });
  } catch (err) {
    try {
      db?.close();
    } catch { // silent-read-ok: best-effort cleanup of half-opened snapshot db before rethrowing original error
    }
    rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }

  let closed = false;
  let sessionsSchemaCache: HermesSessionsSchema | null = null;
  let messagesSchemaCache: HermesMessagesSchema | null = null;
  let sessionDedupCache: HermesSessionDedupCache | null = null;
  const openDb = db;
  return {
    db: openDb,
    mainSize,
    totalBytes,
    getSessionsSchema(): HermesSessionsSchema {
      if (!sessionsSchemaCache) {
        const columns = new Set(
          openDb.query<{ name: string }, []>('PRAGMA table_info(sessions)').all().map((c) => c.name),
        );
        sessionsSchemaCache = {
          parentSessionIdExpr: columns.has('parent_session_id') ? 'parent_session_id' : 'NULL AS parent_session_id',
        };
      }
      return sessionsSchemaCache;
    },
    getMessagesSchema(): HermesMessagesSchema {
      if (!messagesSchemaCache) {
        const columns = new Set(
          openDb.query<{ name: string }, []>('PRAGMA table_info(messages)').all().map((c) => c.name),
        );
        messagesSchemaCache = {
          toolColumns: columns.has('tool_name') && columns.has('tool_call_id'),
          // Only short calls are read back: they are what fetches a result Hermes moved to a file, or filters gbrain's output.
          toolCallsExpr: columns.has('tool_calls') ? "CASE WHEN role = 'assistant' AND length(tool_calls) < 65536 THEN tool_calls END AS tool_calls" : 'NULL AS tool_calls',
          displayKindExpr: columns.has('display_kind') ? 'display_kind' : 'NULL AS display_kind',
          messageUidExpr: columns.has('message_uid') ? 'message_uid' : 'NULL AS message_uid',
          compressedSummaryExpr: columns.has('_compressed_summary') ? '_compressed_summary' : '0 AS _compressed_summary',
        };
      }
      return messagesSchemaCache;
    },
    getSessionDedupCache(): HermesSessionDedupCache {
      if (!sessionDedupCache) {
        sessionDedupCache = {
          forest: null,
          parsedParents: new Set(),
          uidKeyTins: new Map(),
          undatedUidKeyTins: new Map(),
          exactKeyTins: new Map(),
          failedSessions: new Map(),
          libraryMarked: new Set(),
        };
      }
      return sessionDedupCache;
    },
    close(): void {
      if (closed) return;
      closed = true;
      if (sessionDedupCache) {
        sessionDedupCache.forest = null;
        sessionDedupCache.parsedParents.clear();
        sessionDedupCache.uidKeyTins.clear();
        sessionDedupCache.undatedUidKeyTins.clear();
        sessionDedupCache.exactKeyTins.clear();
        sessionDedupCache.failedSessions.clear();
        sessionDedupCache.libraryMarked.clear();
      }
      sessionDedupCache = null;
      try {
        openDb.close();
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  };
}

/**
 * Create a run-scoped snapshot pool so one archive run snapshots each Hermes
 * store once and reuses it across scan and every session load.
 */
export function createHermesSnapshotPool(
  defaults: { statfs?: StatfsFn; tmpRoot?: string } = {},
): HermesSnapshotPool {
  const entries = new Map<string, HermesSnapshotHandle>();
  let closed = false;
  let snapshotsCreated = 0;
  let cacheHits = 0;

  return {
    acquire(path: string, opts: OpenHermesSnapshotOpts): { handle: HermesSnapshotHandle; owned: boolean } {
      const merged: OpenHermesSnapshotOpts = {
        cap: opts.cap,
        statfs: opts.statfs ?? defaults.statfs,
        tmpRoot: opts.tmpRoot ?? defaults.tmpRoot,
      };
      if (closed) {
        return { handle: openHermesSnapshot(path, merged), owned: true };
      }
      const checked = validateTranscriptMaxBytes(merged.cap, 'max-bytes');
      if (!checked.ok) throw new Error(checked.error);
      const key = resolve(path);
      const existing = entries.get(key);
      if (existing) {
        if (existing.totalBytes > checked.bytes) throw capExceededError(existing.totalBytes, checked.bytes);
        cacheHits++;
        return { handle: existing, owned: false };
      }
      const handle = openHermesSnapshot(path, merged);
      entries.set(key, handle);
      snapshotsCreated++;
      return { handle, owned: false };
    },

    close(): void {
      if (closed) return;
      closed = true;
      for (const handle of entries.values()) {
        try {
          handle.close();
        } catch {
          // Ensure every remaining handle and temp dir is cleaned up.
        }
      }
      entries.clear();
    },

    get stats() {
      return { snapshotsCreated, cacheHits };
    },
  };
}
